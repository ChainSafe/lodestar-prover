import {Block} from "@ethereumjs/block";
import {RLP} from "@ethereumjs/rlp";
import {Trie} from "@ethereumjs/trie";
import {Account, KECCAK256_NULL_S, KECCAK256_RLP_S, bigIntToUnpaddedBuffer} from "@ethereumjs/util";
import {keccak256} from "ethereum-cryptography/keccak.js";
import {ChainForkConfig} from "@lodestar/config";
import {Bytes32, ExecutionPayload, capella} from "@lodestar/types";
import {Logger} from "@lodestar/utils";
import {ELBlock, ELProof, ELStorageProof, HexString} from "../types.js";
import {blockDataFromELBlock, bufferToHex, hexToBigInt, hexToBuffer, padLeft} from "./conversion.js";
import {getChainCommon} from "./execution.js";

const emptyAccountSerialize = new Account().serialize();
const storageKeyLength = 32;

export function isBlockNumber(block: number | string): boolean {
  if (typeof block === "number") {
    return true;
  }

  // If block is hex and less than 32 byte long it is a block number, else it's a block hash
  return hexToBuffer(block).byteLength < 32;
}

export async function isValidAccount({
  address,
  stateRoot,
  proof,
  logger,
}: {
  address: HexString;
  stateRoot: Bytes32;
  proof: ELProof;
  logger: Logger;
}): Promise<boolean> {
  const trie = await Trie.create();
  const key = keccak256(hexToBuffer(address));

  try {
    const expectedAccountRLP = await trie.verifyProof(
      Buffer.from(stateRoot),
      Buffer.from(key),
      proof.accountProof.map(hexToBuffer)
    );

    // Shresth Agrawal (2022) Patronum source code. https://github.com/lightclients/patronum
    const account = Account.fromAccountData({
      nonce: BigInt(proof.nonce),
      balance: BigInt(proof.balance),
      storageRoot: proof.storageHash,
      codeHash: proof.codeHash,
    });
    return account.serialize().equals(expectedAccountRLP ? expectedAccountRLP : emptyAccountSerialize);
  } catch (err) {
    logger.error("Error verifying account proof", undefined, err as Error);
    return false;
  }
}

export async function isValidStorageKeys({
  storageKeys,
  proof,
  logger,
}: {
  storageKeys: HexString[];
  proof: ELStorageProof;
  logger: Logger;
}): Promise<boolean> {
  const trie = await Trie.create();

  // Every returned entry must be the proof of the requested key at the same index,
  // otherwise unproven entries could be used as storage values
  if (proof.storageProof.length !== storageKeys.length) return false;

  // All values of an empty storage trie are zero, execution clients return an empty proof for them
  const isEmptyStorage = proof.storageHash === `0x${KECCAK256_RLP_S}`;

  for (let i = 0; i < storageKeys.length; i++) {
    const sp = proof.storageProof[i];
    if (
      !padLeft(hexToBuffer(sp.key), storageKeyLength).equals(padLeft(hexToBuffer(storageKeys[i]), storageKeyLength))
    ) {
      return false;
    }
    if (isEmptyStorage) {
      if (sp.value !== "0x" && hexToBigInt(sp.value) !== BigInt(0)) return false;
      continue;
    }

    const key = keccak256(padLeft(hexToBuffer(storageKeys[i]), storageKeyLength));
    try {
      const expectedStorageRLP = await trie.verifyProof(
        hexToBuffer(proof.storageHash),
        Buffer.from(key),
        sp.proof.map(hexToBuffer)
      );

      // buffer.equals is not compatible with Uint8Array for browser
      // so we need to convert the output of RLP.encode to Buffer first
      const isStorageValid =
        (!expectedStorageRLP && sp.value === "0x0") ||
        (!!expectedStorageRLP && expectedStorageRLP.equals(Buffer.from(RLP.encode(sp.value))));
      if (!isStorageValid) return false;
    } catch (err) {
      logger.error("Error verifying storage keys", undefined, err as Error);
      return false;
    }
  }

  return true;
}

/**
 * Header fields added by later forks, in the order they are appended to the RLP encoded header.
 * A block from a fork that added a field not listed here produces a different hash and fails verification.
 */
const forkHeaderFields: [keyof ELBlock, "quantity" | "data"][] = [
  ["baseFeePerGas", "quantity"], // London
  ["withdrawalsRoot", "data"], // Shanghai
  ["blobGasUsed", "quantity"], // Cancun
  ["excessBlobGas", "quantity"], // Cancun
  ["parentBeaconBlockRoot", "data"], // Cancun
  ["requestsHash", "data"], // Prague
  ["blockAccessListHash", "data"], // Amsterdam
  ["slotNumber", "quantity"], // Amsterdam
];

/**
 * Compute the execution block hash from the header fields of a JSON-RPC block
 */
export function computeELBlockHash(block: ELBlock): Uint8Array {
  const quantity = (value: string): Uint8Array => bigIntToUnpaddedBuffer(hexToBigInt(value));
  const data = (value: string | Buffer | undefined): Uint8Array =>
    value === undefined ? new Uint8Array() : Buffer.isBuffer(value) ? value : hexToBuffer(value);

  const fields: Uint8Array[] = [
    data(block.parentHash),
    data(block.sha3Uncles),
    data(block.miner),
    data(block.stateRoot),
    data(block.transactionsRoot),
    data(block.receiptsRoot),
    data(block.logsBloom),
    quantity(block.difficulty),
    quantity(block.number),
    quantity(block.gasLimit),
    quantity(block.gasUsed),
    quantity(block.timestamp),
    data(block.extraData),
    data(block.mixHash),
    data(block.nonce),
  ];

  let previousFieldMissing = false;
  for (const [name, type] of forkHeaderFields) {
    const value = block[name] as string | undefined | null;
    if (value === undefined || value === null) {
      previousFieldMissing = true;
      continue;
    }
    if (previousFieldMissing) {
      throw new Error(`Unexpected block header field ${name}`);
    }
    fields.push(type === "quantity" ? quantity(value) : data(value));
  }

  return keccak256(RLP.encode(fields));
}

function isValidWithdrawals(executionPayload: ExecutionPayload, block: ELBlock): boolean {
  if (!("withdrawals" in executionPayload)) return true;

  const expected = (executionPayload as capella.ExecutionPayload).withdrawals;
  const received = block.withdrawals;
  if (!received || received.length !== expected.length) return false;

  return expected.every(
    (w, i) =>
      hexToBigInt(received[i].index) === BigInt(w.index) &&
      hexToBigInt(received[i].validatorIndex) === BigInt(w.validatorIndex) &&
      received[i].address.toLowerCase() === bufferToHex(w.address) &&
      hexToBigInt(received[i].amount) === BigInt(w.amount)
  );
}

export async function isValidBlock({
  executionPayload,
  block,
  logger,
  config,
}: {
  executionPayload: ExecutionPayload;
  block: ELBlock;
  logger: Logger;
  config: ChainForkConfig;
}): Promise<boolean> {
  if (bufferToHex(executionPayload.blockHash) !== block.hash) {
    logger.error("Block hash does not match", {
      rpcBlockHash: block.hash,
      beaconExecutionBlockHash: bufferToHex(executionPayload.blockHash),
    });

    return false;
  }

  if (bufferToHex(executionPayload.parentHash) !== block.parentHash) {
    logger.error("Block parent hash does not match", {
      rpcBlockHash: block.parentHash,
      beaconExecutionBlockHash: bufferToHex(executionPayload.parentHash),
    });

    return false;
  }

  // The block hash must be computed from the returned header fields, otherwise any field could be altered
  const computedBlockHash = bufferToHex(computeELBlockHash(block));
  if (computedBlockHash !== bufferToHex(executionPayload.blockHash)) {
    logger.error("Block header does not match block hash", {
      computedBlockHash,
      beaconExecutionBlockHash: bufferToHex(executionPayload.blockHash),
    });

    return false;
  }

  if (!isValidWithdrawals(executionPayload, block)) {
    logger.error("Block withdrawals do not match", {blockHash: block.hash});

    return false;
  }

  const common = getChainCommon(config.PRESET_BASE);
  common.setHardforkByBlockNumber(executionPayload.blockNumber, undefined, executionPayload.timestamp);
  const blockObject = Block.fromBlockData(blockDataFromELBlock(block), {common});

  if (!(await blockObject.validateTransactionsTrie())) {
    logger.error("Block transactions could not be verified.", {
      blockHash: bufferToHex(blockObject.hash()),
      blockNumber: blockObject.header.number,
    });

    return false;
  }

  // The transactions trie only covers the signed transactions, the other returned fields are derived from them
  for (const [index, tx] of block.transactions.entries()) {
    const txObject = blockObject.transactions[index];
    if (
      tx.hash !== bufferToHex(txObject.hash()) ||
      tx.from.toLowerCase() !== txObject.getSenderAddress().toString() ||
      tx.blockHash !== block.hash ||
      hexToBigInt(tx.blockNumber) !== BigInt(executionPayload.blockNumber) ||
      hexToBigInt(tx.transactionIndex) !== BigInt(index)
    ) {
      logger.error("Block transaction does not match", {blockHash: block.hash, index});

      return false;
    }
  }

  // There are no uncles since the merge
  if (block.uncles.length > 0) {
    logger.error("Block uncles must be empty", {blockHash: block.hash});

    return false;
  }

  return true;
}

export async function isValidCodeHash({
  codeHash,
  codeResponse,
}: {
  codeHash: string;
  codeResponse: string;
  logger: Logger;
}): Promise<boolean> {
  // if there is no code hash for that address
  if (codeResponse === "0x" && codeHash === `0x${KECCAK256_NULL_S}`) return true;

  return bufferToHex(keccak256(hexToBuffer(codeResponse))) === codeHash;
}

export function isNullish<T>(val: T | undefined | null): val is null | undefined {
  return val === null || val === undefined;
}

export function isPresent<T>(val: T | undefined | null): val is T {
  return !isNullish(val);
}
