import {describe, expect, it} from "vitest";
import {createForkConfig} from "@lodestar/config";
import {NetworkName, networksChainConfig} from "@lodestar/config/networks";
import {VERIFICATION_FAILED_RESPONSE_CODE} from "../../../src/constants.js";
import {ELBlock} from "../../../src/types.js";
import {getVerificationFailedMessage} from "../../../src/utils/json_rpc.js";
import {eth_getBlockByHash} from "../../../src/verified_requests/eth_getBlockByHash.js";
import {eth_getBlockByNumber} from "../../../src/verified_requests/eth_getBlockByNumber.js";
import ethGetBlockWithContractCreation from "../../fixtures/sepolia/eth_getBlock_with_contractCreation.json" with {
  type: "json",
};
import ethGetBlockWithNoAccessList from "../../fixtures/sepolia/eth_getBlock_with_no_accessList.json" with {
  type: "json",
};
import {TestFixture, cloneTestFixture, generateReqHandlerOptionsMock} from "../../mocks/request_handler.js";

const EMPTY_TRIE_ROOT = "0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421";

const testCases = [ethGetBlockWithNoAccessList, ethGetBlockWithContractCreation] as unknown as TestFixture<ELBlock>[];

const tamperings: {label: string; block: (block: ELBlock) => Partial<ELBlock>}[] = [
  {label: "timestamp", block: (b) => ({timestamp: `0x${(BigInt(b.timestamp) + 100000n).toString(16)}`})},
  {label: "number", block: (b) => ({number: `0x${(BigInt(b.number) + 100000n).toString(16)}`})},
  {label: "gasUsed", block: () => ({gasUsed: "0x0"})},
  {label: "miner", block: () => ({miner: "0x2222222222222222222222222222222222222222"})},
  {label: "stateRoot", block: () => ({stateRoot: `0x${"22".repeat(32)}`})},
  {
    label: "transaction sender",
    block: (b) =>
      ({
        transactions: b.transactions.map((tx, i) =>
          i === 0 ? {...tx, from: "0x2222222222222222222222222222222222222222"} : tx
        ),
      }) as unknown as Partial<ELBlock>,
  },
  {
    label: "transaction hash",
    block: (b) =>
      ({
        transactions: b.transactions.map((tx, i) => (i === 0 ? {...tx, hash: `0x${"22".repeat(32)}`} : tx)),
      }) as unknown as Partial<ELBlock>,
  },
  {
    label: "uncles",
    block: () => ({uncles: [`0x${"22".repeat(32)}`]}) as unknown as Partial<ELBlock>,
  },
  {
    label: "transaction list emptied together with transactionsRoot",
    block: () => ({transactions: [], transactionsRoot: EMPTY_TRIE_ROOT}) as unknown as Partial<ELBlock>,
  },
];

describe("verified_requests / eth_getBlockBy* header binding", () => {
  for (const t of testCases) {
    for (const {label, block} of tamperings) {
      for (const [method, handler] of [
        ["eth_getBlockByHash", eth_getBlockByHash],
        ["eth_getBlockByNumber", eth_getBlockByNumber],
      ] as const) {
        it(`${t.label}: ${method} should reject a block with tampered ${label}`, async () => {
          const original = cloneTestFixture(t);
          const testCase = cloneTestFixture(t, {execution: {block: block(original.execution.block as ELBlock)}});
          const tamperedBlock = testCase.execution.block as {transactions: unknown[]; uncles: unknown[]; hash: string};
          // deepmerge concatenates arrays, tampered lists must replace the original ones
          const tampered = block(original.execution.block as ELBlock) as {transactions?: unknown[]; uncles?: unknown[]};
          if (tampered.transactions) tamperedBlock.transactions = tampered.transactions;
          if (tampered.uncles) tamperedBlock.uncles = tampered.uncles;
          if (label.startsWith("transaction list")) tamperedBlock.transactions = [];
          // keep the block hash the request is routed by
          tamperedBlock.hash = original.execution.block.hash;
          const config = createForkConfig(networksChainConfig[testCase.network as NetworkName]);
          const options = generateReqHandlerOptionsMock(testCase, config);

          const blockId =
            method === "eth_getBlockByHash" ? original.execution.block.hash : testCase.execution.block.number;
          const response = await handler({
            ...options,
            payload: {jsonrpc: "2.0", id: 1, method, params: [blockId, true]},
          });

          expect(response).toEqual({
            jsonrpc: "2.0",
            id: 1,
            error: {code: VERIFICATION_FAILED_RESPONSE_CODE, message: getVerificationFailedMessage(method)},
          });
        });
      }
    }
  }
});
