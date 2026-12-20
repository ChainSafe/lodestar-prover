import {Trie} from "@ethereumjs/trie";
import {Account, KECCAK256_NULL_S, KECCAK256_RLP_S} from "@ethereumjs/util";
import {keccak256} from "ethereum-cryptography/keccak.js";
import {describe, expect, it} from "vitest";
import {createForkConfig} from "@lodestar/config";
import {networksChainConfig} from "@lodestar/config/networks";
import {getEmptyLogger} from "@lodestar/logger/empty";
import {ExecutionPayload, ssz} from "@lodestar/types";
import {ZERO_ADDRESS} from "../../../src/constants.js";
import {ProofProvider} from "../../../src/proof_provider/proof_provider.js";
import {ELBlock, ELProof, ELTransaction, JsonRpcRequestPayload} from "../../../src/types.js";
import {bufferToHex, hexToBuffer} from "../../../src/utils/conversion.js";
import {ELRpcProvider} from "../../../src/utils/rpc_provider.js";
import {eth_call} from "../../../src/verified_requests/eth_call.js";
import {eth_estimateGas} from "../../../src/verified_requests/eth_estimateGas.js";

// Runtime code that returns
// abi.encode(block.number, block.timestamp, block.coinbase, block.gaslimit, block.basefee, block.prevrandao)
// NUMBER PUSH1 0 MSTORE TIMESTAMP PUSH1 0x20 MSTORE COINBASE PUSH1 0x40 MSTORE GASLIMIT PUSH1 0x60 MSTORE
// BASEFEE PUSH1 0x80 MSTORE PREVRANDAO PUSH1 0xa0 MSTORE PUSH1 0xc0 PUSH1 0 RETURN
const contractCode = "0x43600052426020524160405245606052486080524460a05260c06000f3";
const contractAddress = "0x00000000000000000000000000000000000000c0";

async function buildState(): Promise<{stateRoot: Uint8Array; proofs: Record<string, ELProof>}> {
  const trie = new Trie();
  const codeHash = keccak256(hexToBuffer(contractCode));
  const account = Account.fromAccountData({nonce: 1n, balance: 0n, codeHash});
  await trie.put(Buffer.from(keccak256(hexToBuffer(contractAddress))), account.serialize());

  const proofs: Record<string, ELProof> = {};
  for (const [address, acc] of [
    [contractAddress, account],
    [ZERO_ADDRESS, undefined],
  ] as const) {
    const proof = await trie.createProof(Buffer.from(keccak256(hexToBuffer(address))));
    proofs[address] = {
      address,
      balance: "0x0",
      nonce: acc ? "0x1" : "0x0",
      codeHash: acc ? bufferToHex(codeHash) : `0x${KECCAK256_NULL_S}`,
      storageHash: `0x${KECCAK256_RLP_S}`,
      accountProof: proof.map(bufferToHex),
      storageProof: [],
    };
  }

  return {stateRoot: trie.root(), proofs};
}

function buildPayload(stateRoot: Uint8Array): ExecutionPayload {
  const payload = ssz.capella.ExecutionPayload.defaultValue();
  payload.stateRoot = stateRoot;
  payload.blockHash = new Uint8Array(32).fill(0xbb);
  payload.parentHash = new Uint8Array(32).fill(0xaa);
  payload.prevRandao = new Uint8Array(32).fill(0x11);
  payload.feeRecipient = hexToBuffer("0x1111111111111111111111111111111111111111");
  payload.blockNumber = 1000;
  payload.timestamp = 1700000000;
  payload.gasLimit = 30_000_000;
  payload.baseFeePerGas = 7n;
  return payload;
}

/** EL block response for `payload`, with `overrides` applied by a (possibly malicious) RPC */
function buildELBlock(payload: ExecutionPayload, overrides: Partial<Record<keyof ELBlock, string>> = {}): ELBlock {
  return {
    hash: bufferToHex(payload.blockHash),
    parentHash: bufferToHex(payload.parentHash),
    stateRoot: bufferToHex(payload.stateRoot),
    number: `0x${payload.blockNumber.toString(16)}`,
    timestamp: `0x${payload.timestamp.toString(16)}`,
    gasLimit: `0x${payload.gasLimit.toString(16)}`,
    baseFeePerGas: `0x${payload.baseFeePerGas.toString(16)}`,
    miner: bufferToHex(payload.feeRecipient),
    difficulty: "0x0",
    mixHash: bufferToHex(payload.prevRandao),
    transactions: [],
    ...overrides,
  } as unknown as ELBlock;
}

function buildRpc(block: ELBlock, proofs: Record<string, ELProof>): ELRpcProvider {
  let id = 0;
  const answer = (method: string, params: unknown[]): unknown => {
    switch (method) {
      case "eth_getBlockByHash":
      case "eth_getBlockByNumber":
        return block;
      case "eth_createAccessList":
        return {accessList: [], gasUsed: "0x0"};
      case "eth_getProof":
        return proofs[(params[0] as string).toLowerCase()];
      case "eth_getCode":
        return (params[0] as string).toLowerCase() === contractAddress ? contractCode : "0x";
      default:
        throw new Error(`Unexpected method ${method}`);
    }
  };

  return {
    getRequestId: () => String(++id),
    request: async (method: string, params: unknown[]) => ({jsonrpc: "2.0", id: ++id, result: answer(method, params)}),
    batchRequest: async (payloads: JsonRpcRequestPayload[]) =>
      payloads.map((request) => ({
        request,
        response: {jsonrpc: "2.0", id: request.id, result: answer(request.method, request.params as unknown[])},
      })),
  } as unknown as ELRpcProvider;
}

function decodeWords(result: string): bigint[] {
  const hex = result.slice(2);
  return Array.from({length: hex.length / 64}, (_, i) => BigInt(`0x${hex.slice(i * 64, (i + 1) * 64)}`));
}

describe("verified_requests / eth_call block context", () => {
  const config = {...createForkConfig(networksChainConfig.mainnet), PRESET_BASE: "mainnet"};

  async function call(overrides: Partial<Record<keyof ELBlock, string>>) {
    const {stateRoot, proofs} = await buildState();
    const payload = buildPayload(stateRoot);
    const proofProvider = {
      getExecutionPayload: async () => payload,
      config,
      network: "mainnet",
    } as unknown as ProofProvider;

    const response = await eth_call({
      payload: {
        jsonrpc: "2.0",
        id: 1,
        method: "eth_call",
        params: [{to: contractAddress} as ELTransaction, bufferToHex(payload.blockHash)],
      },
      rpc: buildRpc(buildELBlock(payload, overrides), proofs),
      proofProvider,
      logger: getEmptyLogger(),
    });
    return {payload, response};
  }

  it("should execute the call in the block context of the verified execution payload", async () => {
    const {payload, response} = await call({});
    expect("result" in response).toBe(true);
    const [number, timestamp, coinbase, gasLimit, baseFee, prevRandao] = decodeWords(
      (response as {result: string}).result
    );
    expect(number).toBe(BigInt(payload.blockNumber));
    expect(timestamp).toBe(BigInt(payload.timestamp));
    expect(coinbase).toBe(BigInt(bufferToHex(payload.feeRecipient)));
    expect(gasLimit).toBe(BigInt(payload.gasLimit));
    expect(baseFee).toBe(payload.baseFeePerGas);
    expect(prevRandao).toBe(BigInt(bufferToHex(payload.prevRandao)));
  });

  it("should not take the block context from the RPC block", async () => {
    const {payload, response} = await call({
      number: "0x186a0",
      timestamp: "0x7fffffff",
      miner: "0x2222222222222222222222222222222222222222",
      gasLimit: "0x7fffffff",
      baseFeePerGas: "0x3b9aca00",
    });

    if ("result" in response) {
      // If the call succeeds, it must have used the verified values
      const [number, timestamp, coinbase, gasLimit, baseFee] = decodeWords(response.result as string);
      expect(number).toBe(BigInt(payload.blockNumber));
      expect(timestamp).toBe(BigInt(payload.timestamp));
      expect(coinbase).toBe(BigInt(bufferToHex(payload.feeRecipient)));
      expect(gasLimit).toBe(BigInt(payload.gasLimit));
      expect(baseFee).toBe(payload.baseFeePerGas);
    } else {
      // Rejecting the inconsistent RPC block is acceptable too
      expect(response).toHaveProperty("error");
    }
  });

  it("should not use the RPC block for eth_estimateGas", async () => {
    const {stateRoot, proofs} = await buildState();
    const payload = buildPayload(stateRoot);
    const proofProvider = {
      getExecutionPayload: async () => payload,
      config,
      network: "mainnet",
    } as unknown as ProofProvider;
    const estimate = async (overrides: Partial<Record<keyof ELBlock, string>>) =>
      eth_estimateGas({
        payload: {
          jsonrpc: "2.0",
          id: 1,
          method: "eth_estimateGas",
          params: [{to: contractAddress} as ELTransaction, bufferToHex(payload.blockHash)],
        },
        rpc: buildRpc(buildELBlock(payload, overrides), proofs),
        proofProvider,
        logger: getEmptyLogger(),
      });

    const honest = await estimate({});
    const tampered = await estimate({gasLimit: "0x5208", baseFeePerGas: "0x3b9aca00"});
    expect("result" in honest).toBe(true);
    if ("result" in tampered) expect(tampered.result).toBe((honest as {result: string}).result);
  });
});
