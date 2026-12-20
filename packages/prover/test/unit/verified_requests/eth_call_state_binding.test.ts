import {RLP} from "@ethereumjs/rlp";
import {Trie} from "@ethereumjs/trie";
import {Account, KECCAK256_RLP_S} from "@ethereumjs/util";
import {keccak256} from "ethereum-cryptography/keccak.js";
import {describe, expect, it} from "vitest";
import {createForkConfig} from "@lodestar/config";
import {networksChainConfig} from "@lodestar/config/networks";
import {getEmptyLogger} from "@lodestar/logger/empty";
import {ExecutionPayload, ssz} from "@lodestar/types";
import {ProofProvider} from "../../../src/proof_provider/proof_provider.js";
import {ELProof, ELTransaction, JsonRpcRequestPayload} from "../../../src/types.js";
import {bufferToHex, hexToBuffer, padLeft} from "../../../src/utils/conversion.js";
import {ELRpcProvider} from "../../../src/utils/rpc_provider.js";
import {eth_call} from "../../../src/verified_requests/eth_call.js";
import {eth_estimateGas} from "../../../src/verified_requests/eth_estimateGas.js";

// Runtime code that calls a contract which reverts, then returns the value of storage slot 0
// PUSH1 0 PUSH1 0 PUSH1 0 PUSH1 0 PUSH1 0 PUSH20 reverterAddress GAS CALL POP
// PUSH1 0 SLOAD PUSH1 0 MSTORE PUSH1 0x20 PUSH1 0 RETURN
const contractCode = "0x600060006000600060007300000000000000000000000000000000000000c25af15060005460005260206000f3";
const contractAddress = "0x00000000000000000000000000000000000000c1";
// PUSH1 0 PUSH1 0 REVERT
const reverterCode = "0x60006000fd";
const reverterAddress = "0x00000000000000000000000000000000000000c2";
const slot0 = `0x${"00".repeat(32)}`;
const slot0Value = 42n;

type ProofTampering = (proof: ELProof) => ELProof;

async function buildState(): Promise<{
  stateRoot: Uint8Array;
  getProof: (address: string, keys: string[]) => Promise<ELProof>;
}> {
  const storageTrie = new Trie();
  await storageTrie.put(Buffer.from(keccak256(padLeft(hexToBuffer(slot0), 32))), Buffer.from(RLP.encode(slot0Value)));
  const storageRoot = storageTrie.root();

  const trie = new Trie();
  const codeHash = keccak256(hexToBuffer(contractCode));
  const account = Account.fromAccountData({nonce: 1n, balance: 0n, codeHash, storageRoot});
  await trie.put(Buffer.from(keccak256(hexToBuffer(contractAddress))), account.serialize());
  const reverterCodeHash = keccak256(hexToBuffer(reverterCode));
  const reverter = Account.fromAccountData({nonce: 1n, balance: 0n, codeHash: reverterCodeHash});
  await trie.put(Buffer.from(keccak256(hexToBuffer(reverterAddress))), reverter.serialize());

  const accountProof = async (address: string): Promise<string[]> =>
    (await trie.createProof(Buffer.from(keccak256(hexToBuffer(address))))).map(bufferToHex);

  const getProof = async (address: string, keys: string[]): Promise<ELProof> => {
    if (address === contractAddress) {
      return {
        address,
        balance: "0x0",
        nonce: "0x1",
        codeHash: bufferToHex(codeHash),
        storageHash: bufferToHex(storageRoot),
        accountProof: await accountProof(address),
        storageProof: await Promise.all(
          keys.map(async (key) => ({
            key,
            value: `0x${slot0Value.toString(16)}`,
            proof: (await storageTrie.createProof(Buffer.from(keccak256(padLeft(hexToBuffer(key), 32))))).map(
              bufferToHex
            ),
          }))
        ),
      };
    }

    if (address === reverterAddress) {
      return {
        address,
        balance: "0x0",
        nonce: "0x1",
        codeHash: bufferToHex(reverterCodeHash),
        storageHash: `0x${KECCAK256_RLP_S}`,
        accountProof: await accountProof(address),
        storageProof: keys.map((key) => ({key, value: "0x0", proof: []})),
      };
    }

    // All other accounts do not exist, geth returns zero hashes for them
    return {
      address,
      balance: "0x0",
      nonce: "0x0",
      codeHash: `0x${"00".repeat(32)}`,
      storageHash: `0x${"00".repeat(32)}`,
      accountProof: await accountProof(address),
      storageProof: keys.map((key) => ({key, value: "0x0", proof: []})),
    };
  };

  return {stateRoot: trie.root(), getProof};
}

async function call({
  accessListKeys,
  accessListAddress = contractAddress,
  tamper,
  tx = {to: contractAddress} as ELTransaction,
  handler = eth_call,
}: {
  /** Storage keys of the contract in the access list, `null` to return an empty access list */
  accessListKeys: string[] | null;
  accessListAddress?: string;
  tamper?: ProofTampering;
  tx?: ELTransaction;
  handler?: typeof eth_call | typeof eth_estimateGas;
}): Promise<{result?: string; error?: unknown}> {
  const {stateRoot, getProof} = await buildState();
  const payload: ExecutionPayload = ssz.capella.ExecutionPayload.defaultValue();
  payload.stateRoot = stateRoot;
  payload.blockHash = new Uint8Array(32).fill(0xbb);
  payload.blockNumber = 1000;
  payload.gasLimit = 30_000_000;
  payload.feeRecipient = hexToBuffer("0x1111111111111111111111111111111111111111");

  const answer = async (method: string, params: unknown[]): Promise<unknown> => {
    switch (method) {
      case "eth_createAccessList":
        return {
          accessList: accessListKeys === null ? [] : [{address: accessListAddress, storageKeys: accessListKeys}],
          gasUsed: "0x0",
        };
      case "eth_getProof": {
        const proof = await getProof((params[0] as string).toLowerCase(), params[1] as string[]);
        return tamper ? tamper(proof) : proof;
      }
      case "eth_getCode": {
        const address = (params[0] as string).toLowerCase();
        return address === contractAddress ? contractCode : address === reverterAddress ? reverterCode : "0x";
      }
      default:
        throw new Error(`Unexpected method ${method}`);
    }
  };
  let id = 0;
  const rpc = {
    getRequestId: () => String(++id),
    request: async (method: string, params: unknown[]) => ({
      jsonrpc: "2.0",
      id: ++id,
      result: await answer(method, params),
    }),
    batchRequest: async (payloads: JsonRpcRequestPayload[]) =>
      Promise.all(
        payloads.map(async (request) => ({
          request,
          response: {jsonrpc: "2.0", id: request.id, result: await answer(request.method, request.params as unknown[])},
        }))
      ),
  } as unknown as ELRpcProvider;

  const config = {...createForkConfig(networksChainConfig.mainnet), PRESET_BASE: "mainnet"};
  return handler({
    payload: {
      jsonrpc: "2.0",
      id: 1,
      method: handler === eth_call ? "eth_call" : "eth_estimateGas",
      params: [tx, "latest"],
    },
    rpc,
    proofProvider: {getExecutionPayload: async () => payload, config, network: "mainnet"} as unknown as ProofProvider,
    logger: getEmptyLogger(),
  }) as Promise<{result?: string; error?: unknown}>;
}

describe("verified_requests / eth_call state binding", () => {
  it("should return the verified storage value", async () => {
    const response = await call({accessListKeys: [slot0]});
    expect(response.result && BigInt(response.result)).toBe(slot0Value);
  });

  it("should load an account listed with different address cases once", async () => {
    // The access list returns the call target in upper case, the request uses lower case
    const response = await call({
      accessListKeys: [slot0],
      accessListAddress: `0x${contractAddress.slice(2).toUpperCase()}`,
    });
    expect(response.result && BigInt(response.result)).toBe(slot0Value);
  });

  it("should prove storage that is read but not part of the access list", async () => {
    // The RPC omits the slot from the access list
    const response = await call({accessListKeys: []});
    expect(response.result && BigInt(response.result)).toBe(slot0Value);
  });

  it("should prove accounts that are read but not part of the access list", async () => {
    // The RPC returns an empty access list, the call target is proven and its storage on demand
    const response = await call({accessListKeys: null});
    expect(response.result && BigInt(response.result)).toBe(slot0Value);
  });

  it("should execute a contract creation", async () => {
    // Init code that returns 42, the account of the created contract is not part of the access list
    // PUSH1 0x2a PUSH1 0 MSTORE PUSH1 0x20 PUSH1 0 RETURN
    const response = await call({accessListKeys: null, tx: {data: "0x602a60005260206000f3"} as ELTransaction});
    expect(response.result && BigInt(response.result)).toBe(42n);
  });

  it("should execute a contract creation which writes storage", async () => {
    // Init code: PUSH1 0x2a PUSH1 0 SSTORE, then return the runtime code PUSH1 0 SLOAD ...
    const response = await call({
      accessListKeys: null,
      tx: {data: "0x602a600055600b6011600039600b6000f360005460005260206000f3"} as ELTransaction,
    });
    expect(response.result).toBe("0x60005460005260206000f3");
  });

  it("should prove the fee recipient if it is read during the execution of eth_estimateGas", async () => {
    // Init code: COINBASE BALANCE POP STOP
    const response = await call({
      accessListKeys: null,
      tx: {data: "0x413150000000"} as ELTransaction,
      handler: eth_estimateGas,
    });
    expect(response.result).toBeDefined();
  });

  it("should not use storage values for keys other than the proven ones", async () => {
    // A valid proof for slot 0 is followed by an unproven entry for the same slot
    const response = await call({
      accessListKeys: [slot0],
      tamper: (proof) => ({...proof, storageProof: [...proof.storageProof, {key: slot0, value: "0x99", proof: []}]}),
    });
    expect(response.result).toBeUndefined();
    expect(response.error).toBeDefined();
  });

  it("should not use a storage value under a different key than the proven one", async () => {
    const response = await call({
      accessListKeys: [slot0],
      tamper: (proof) => ({
        ...proof,
        storageProof: proof.storageProof.map((sp) => ({...sp, key: `0x${"00".repeat(31)}01`})),
      }),
    });
    expect(response.result).toBeUndefined();
    expect(response.error).toBeDefined();
  });
});
