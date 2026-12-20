import {beforeEach, describe, expect, it} from "vitest";
import {ApiClient, ApiResponse, HttpStatusCode, routes} from "@lodestar/api";
import {createChainForkConfig} from "@lodestar/config";
import {getEmptyLogger} from "@lodestar/logger/empty";
import {ForkName} from "@lodestar/params";
import {ExecutionPayload, capella, ssz} from "@lodestar/types";
import {toHex} from "@lodestar/utils";
import {PayloadStore} from "../../../src/proof_provider/payload_store.js";

// All forks up to capella at genesis
const config = createChainForkConfig({
  ALTAIR_FORK_EPOCH: 0,
  BELLATRIX_FORK_EPOCH: 0,
  CAPELLA_FORK_EPOCH: 0,
});

function buildBlock({
  slot,
  blockNumber,
  parentRoot,
  tag,
}: {
  slot: number;
  blockNumber: number;
  parentRoot: Uint8Array;
  tag: number;
}): capella.SignedBeaconBlock {
  const signed = ssz.capella.SignedBeaconBlock.defaultValue();
  signed.message.slot = slot;
  signed.message.parentRoot = parentRoot;
  const payload = signed.message.body.executionPayload;
  payload.blockNumber = blockNumber;
  payload.blockHash = new Uint8Array(32).fill(tag);
  payload.stateRoot = new Uint8Array(32).fill(tag + 1);
  payload.parentHash = new Uint8Array(32).fill(tag - 1);
  return signed;
}

function blockRoot(block: capella.SignedBeaconBlock): Uint8Array {
  return ssz.capella.BeaconBlock.hashTreeRoot(block.message);
}

function toLCHeader(block: capella.SignedBeaconBlock): capella.LightClientHeader {
  const {message} = block;
  const payload = message.body.executionPayload;
  const {transactions: _t, withdrawals: _w, ...rest} = payload;
  return {
    beacon: {
      slot: message.slot,
      proposerIndex: message.proposerIndex,
      parentRoot: message.parentRoot,
      stateRoot: message.stateRoot,
      bodyRoot: ssz.capella.BeaconBlockBody.hashTreeRoot(message.body),
    },
    execution: {
      ...rest,
      transactionsRoot: ssz.bellatrix.Transactions.hashTreeRoot(payload.transactions),
      withdrawalsRoot: ssz.capella.Withdrawals.hashTreeRoot(payload.withdrawals),
    },
    executionBranch: ssz.capella.LightClientHeader.fields.executionBranch.defaultValue(),
  };
}

function okResponse(block: capella.SignedBeaconBlock): ApiResponse<routes.beacon.Endpoints["getBlockV2"]> {
  const response = new Response(null, {status: HttpStatusCode.OK});
  const apiResponse = new ApiResponse<routes.beacon.Endpoints["getBlockV2"]>({} as any, null, response);
  apiResponse.value = () => block;
  apiResponse.meta = () => ({version: ForkName.capella, executionOptimistic: false, finalized: true});
  return apiResponse;
}

/** Beacon API which answers every block request with `served(blockId)` */
function buildApi(served: (blockId: string | number) => capella.SignedBeaconBlock): ApiClient {
  return {
    beacon: {
      getBlockV2: async ({blockId}: {blockId: string | number}) => okResponse(served(blockId)),
    },
  } as unknown as ApiClient;
}

function sameExecutionPayload(a: ExecutionPayload | undefined, b: ExecutionPayload): boolean {
  return a !== undefined && toHex(a.blockHash) === toHex(b.blockHash) && toHex(a.stateRoot) === toHex(b.stateRoot);
}

describe("proof_provider/payload_store verification of fetched blocks", () => {
  let genesis: capella.SignedBeaconBlock;
  let parent: capella.SignedBeaconBlock;
  let head: capella.SignedBeaconBlock;
  let forgedHead: capella.SignedBeaconBlock;
  let forgedParent: capella.SignedBeaconBlock;

  beforeEach(() => {
    genesis = buildBlock({slot: 8, blockNumber: 98, parentRoot: new Uint8Array(32), tag: 0x10});
    parent = buildBlock({slot: 9, blockNumber: 99, parentRoot: blockRoot(genesis), tag: 0x20});
    head = buildBlock({slot: 10, blockNumber: 100, parentRoot: blockRoot(parent), tag: 0x30});
    // Same slot and block number as the honest blocks, different execution payload (e.g. an older state root)
    forgedHead = buildBlock({slot: 10, blockNumber: 100, parentRoot: blockRoot(parent), tag: 0x60});
    forgedParent = buildBlock({slot: 9, blockNumber: 99, parentRoot: blockRoot(genesis), tag: 0x70});
  });

  it("should store the payload of a fetched block that matches the light client header", async () => {
    const store = new PayloadStore({api: buildApi(() => head), logger: getEmptyLogger(), config} as never);
    await store.processLCHeader(toLCHeader(head), true);
    expect(sameExecutionPayload(store.finalized, head.message.body.executionPayload)).toBe(true);
  });

  it("should not store a finalized payload that does not match the light client header", async () => {
    const store = new PayloadStore({api: buildApi(() => forgedHead), logger: getEmptyLogger(), config} as never);
    await store.processLCHeader(toLCHeader(head), true).catch(() => {});

    expect(sameExecutionPayload(store.finalized, forgedHead.message.body.executionPayload)).toBe(false);
    await expect(store.get(toHex(head.message.body.executionPayload.blockHash))).resolves.not.toSatisfy((p) =>
      sameExecutionPayload(p as ExecutionPayload | undefined, forgedHead.message.body.executionPayload)
    );
  });

  it("should not store an unfinalized payload that does not match the light client header", async () => {
    const store = new PayloadStore({api: buildApi(() => forgedHead), logger: getEmptyLogger(), config} as never);
    await store.processLCHeader(toLCHeader(head), false).catch(() => {});

    expect(sameExecutionPayload(store.latest, forgedHead.message.body.executionPayload)).toBe(false);
    await expect(store.get(toHex(forgedHead.message.body.executionPayload.blockHash))).resolves.toBeUndefined();
  });

  it("should fetch the payload again if a previous fetch for the header failed", async () => {
    let available = false;
    const api = buildApi(() => {
      if (!available) throw new Error("unavailable");
      return head;
    });
    const store = new PayloadStore({api, logger: getEmptyLogger(), config} as never);

    await expect(store.processLCHeader(toLCHeader(head), false)).rejects.toThrow();
    available = true;
    await store.processLCHeader(toLCHeader(head), false);
    expect(sameExecutionPayload(store.latest, head.message.body.executionPayload)).toBe(true);

    // Finalization of the same header uses the stored payload
    await store.processLCHeader(toLCHeader(head), true);
    expect(sameExecutionPayload(store.finalized, head.message.body.executionPayload)).toBe(true);
  });

  it("should fetch a finalized payload by number if fetching it for the light client header failed", async () => {
    let available = false;
    const api = buildApi(() => {
      if (!available) throw new Error("unavailable");
      return head;
    });
    const store = new PayloadStore({api, logger: getEmptyLogger(), config} as never);

    await expect(store.processLCHeader(toLCHeader(head), true)).rejects.toThrow();
    expect(store.finalized).toBeUndefined();
    available = true;

    const payload = await store.get(head.message.body.executionPayload.blockNumber);
    expect(sameExecutionPayload(payload, head.message.body.executionPayload)).toBe(true);
  });

  it("should only backfill finalized payloads that are ancestors of a verified block", async () => {
    const honestRoots = new Map([
      [toHex(blockRoot(head)), head],
      [toHex(blockRoot(parent)), parent],
      [toHex(blockRoot(genesis)), genesis],
    ]);
    // The API is honest for the light client header block and forges its ancestors
    const api = buildApi((blockId) => {
      if (blockId === toHex(blockRoot(head)) || blockId === head.message.slot) return head;
      return forgedParent;
    });
    const store = new PayloadStore({api, logger: getEmptyLogger(), config} as never);
    await store.processLCHeader(toLCHeader(head), true);
    expect(honestRoots.size).toBe(3);

    const payload = await store.get(99).catch(() => undefined);
    expect(sameExecutionPayload(payload, forgedParent.message.body.executionPayload)).toBe(false);
  });

  it("should backfill finalized payloads of verified ancestors", async () => {
    const byRootOrSlot = new Map<string | number, capella.SignedBeaconBlock>();
    for (const b of [head, parent, genesis]) {
      byRootOrSlot.set(toHex(blockRoot(b)), b);
      byRootOrSlot.set(b.message.slot, b);
    }
    const api = buildApi((blockId) => {
      const b = byRootOrSlot.get(blockId);
      if (!b) throw new Error(`unknown block ${blockId}`);
      return b;
    });
    const store = new PayloadStore({api, logger: getEmptyLogger(), config} as never);
    await store.processLCHeader(toLCHeader(head), true);

    const payload = await store.get(98);
    expect(sameExecutionPayload(payload, genesis.message.body.executionPayload)).toBe(true);
  });
});
