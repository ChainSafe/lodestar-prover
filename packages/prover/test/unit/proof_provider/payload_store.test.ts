import {MockedObject, beforeEach, describe, expect, it, vi} from "vitest";
import {when} from "vitest-when";
import {ApiClient, ApiResponse, HttpStatusCode, routes} from "@lodestar/api";
import {createChainForkConfig} from "@lodestar/config";
import {Logger} from "@lodestar/logger";
import {ForkName} from "@lodestar/params";
import {ExecutionPayload, capella, ssz} from "@lodestar/types";
import {hash, toHex} from "@lodestar/utils";
import {MAX_PAYLOAD_HISTORY} from "../../../src/constants.js";
import {PayloadStore} from "../../../src/proof_provider/payload_store.js";

const slotNumber = 10;
const createHash = (input: string): Uint8Array => hash(Buffer.from(input, "utf8"));
const config = createChainForkConfig({ALTAIR_FORK_EPOCH: 0, BELLATRIX_FORK_EPOCH: 0, CAPELLA_FORK_EPOCH: 0});

const buildBlock = ({
  slot,
  blockNumber,
  parentRoot,
}: {
  slot: number;
  blockNumber: number;
  parentRoot?: Uint8Array;
}): capella.SignedBeaconBlock => {
  const block = ssz.capella.SignedBeaconBlock.defaultValue();
  block.signature = createHash(`"beacon-block-signature-${slot}`);
  block.message.slot = slot;
  block.message.parentRoot = parentRoot ?? createHash(`"beacon-parent-root-${slot}`);
  block.message.stateRoot = createHash(`"beacon-state-root-${slot}`);
  const payload = block.message.body.executionPayload;
  payload.blockNumber = blockNumber;
  payload.blockHash = createHash(`"block-hash-${blockNumber}`);
  payload.parentHash = createHash(`"parent-hash-${blockNumber}`);
  return block;
};

const blockRoot = (block: capella.SignedBeaconBlock): Uint8Array => ssz.capella.BeaconBlock.hashTreeRoot(block.message);

const buildPayload = ({blockNumber}: {blockNumber: number}): ExecutionPayload =>
  buildBlock({slot: blockNumber, blockNumber}).message.body.executionPayload;

const buildLCHeaderFromBlock = (block: capella.SignedBeaconBlock): capella.LightClientHeader => {
  const {transactions, withdrawals, ...payloadHeader} = block.message.body.executionPayload;
  return {
    beacon: {
      slot: block.message.slot,
      proposerIndex: block.message.proposerIndex,
      parentRoot: block.message.parentRoot,
      stateRoot: block.message.stateRoot,
      bodyRoot: ssz.capella.BeaconBlockBody.hashTreeRoot(block.message.body),
    },
    execution: {
      ...payloadHeader,
      transactionsRoot: ssz.bellatrix.Transactions.hashTreeRoot(transactions),
      withdrawalsRoot: ssz.capella.Withdrawals.hashTreeRoot(withdrawals),
    },
    executionBranch: ssz.capella.LightClientHeader.fields.executionBranch.defaultValue(),
  };
};

const buildLCHeader = ({slot, blockNumber}: {slot: number; blockNumber: number}): capella.LightClientHeader =>
  buildLCHeaderFromBlock(buildBlock({slot, blockNumber}));

const blockId = ({slot, blockNumber}: {slot: number; blockNumber: number}): string =>
  toHex(blockRoot(buildBlock({slot, blockNumber})));

const buildBlockResponse = (
  block: capella.SignedBeaconBlock | {slot: number; blockNumber: number}
): ApiResponse<routes.beacon.Endpoints["getBlockV2"]> => {
  const signedBlock = "message" in block ? block : buildBlock(block);
  const response = new Response(null, {status: HttpStatusCode.OK});
  const apiResponse = new ApiResponse<routes.beacon.Endpoints["getBlockV2"]>({} as any, null, response);
  apiResponse.value = () => signedBlock;
  apiResponse.meta = () => ({version: ForkName.capella, executionOptimistic: true, finalized: false});
  return apiResponse;
};

describe("proof_provider/payload_store", () => {
  let api: ApiClient & {beacon: MockedObject<ApiClient["beacon"]>};
  let logger: Logger;
  let store: PayloadStore;

  beforeEach(() => {
    api = {beacon: {getBlockV2: vi.fn()}} as unknown as ApiClient & {beacon: MockedObject<ApiClient["beacon"]>};
    logger = console as unknown as Logger;
    store = new PayloadStore({api, config, logger});
  });

  describe("finalized", () => {
    it("should return undefined for an empty store", () => {
      expect(store.finalized).toBeUndefined();
    });

    it("should return undefined if no finalized block", () => {
      store.set(buildPayload({blockNumber: 10}), slotNumber, false);

      expect(store.finalized).toBeUndefined();
    });

    it("should return finalized payload", () => {
      const payload = buildPayload({blockNumber: 10});
      store.set(payload, slotNumber, true);

      expect(store.finalized).toEqual(payload);
    });

    it("should return highest finalized payload", () => {
      const payload1 = buildPayload({blockNumber: 10});
      const payload2 = buildPayload({blockNumber: 11});
      store.set(payload1, slotNumber, true);
      store.set(payload2, slotNumber, true);

      expect(store.finalized).toEqual(payload2);
    });
  });

  describe("latest", () => {
    it("should return undefined for an empty store", () => {
      expect(store.latest).toBeUndefined();
    });

    it("should return latest payload if finalized", () => {
      const payload1 = buildPayload({blockNumber: 10});
      const payload2 = buildPayload({blockNumber: 11});
      store.set(payload1, slotNumber, true);
      store.set(payload2, slotNumber, true);

      expect(store.latest).toEqual(payload2);
    });

    it("should return latest payload if not finalized", () => {
      const payload1 = buildPayload({blockNumber: 10});
      const payload2 = buildPayload({blockNumber: 11});
      store.set(payload1, slotNumber, false);
      store.set(payload2, slotNumber, false);

      expect(store.latest).toEqual(payload2);
    });
  });

  describe("get", () => {
    it("should return undefined for an empty store", async () => {
      await expect(store.get(10)).resolves.toBeUndefined();
    });

    it("should return undefined for non existing block id", async () => {
      const payload1 = buildPayload({blockNumber: 10});
      store.set(payload1, slotNumber, false);

      await expect(store.get(11)).resolves.toBeUndefined();
    });

    it("should return undefined for non existing block hash", async () => {
      const payload1 = buildPayload({blockNumber: 10});
      store.set(payload1, slotNumber, false);
      const nonExistingBlockHash = createHash("non-existing-block-hash");

      await expect(store.get(toHex(nonExistingBlockHash))).resolves.toBeUndefined();
    });

    describe("block hash as blockId", () => {
      it("should return payload for a block hash", async () => {
        const payload1 = buildPayload({blockNumber: 10});
        store.set(payload1, slotNumber, false);

        await expect(store.get(toHex(payload1.blockHash))).resolves.toEqual(payload1);
      });
    });

    describe("block number as blockId", () => {
      it("should throw error to use block hash for un-finalized blocks", async () => {
        const finalizedPayload = buildPayload({blockNumber: 10});
        store.set(finalizedPayload, slotNumber, true);

        await expect(store.get(11)).rejects.toThrow(
          "Block number 11 is higher than the latest finalized block number. We recommend to use block hash for unfinalized blocks."
        );
      });

      it("should return undefined if payload exists but not-finalized", async () => {
        const payload1 = buildPayload({blockNumber: 10});
        store.set(payload1, slotNumber, false);

        await expect(store.get(10)).resolves.toBeUndefined();
      });

      it("should return payload for a block number in hex", async () => {
        const payload1 = buildPayload({blockNumber: 10});
        store.set(payload1, slotNumber, true);

        await expect(store.get(`0x${payload1.blockNumber.toString(16)}`)).resolves.toEqual(payload1);
      });

      it("should return payload for a block number as string", async () => {
        const payload1 = buildPayload({blockNumber: 10});
        store.set(payload1, slotNumber, true);

        await expect(store.get(payload1.blockNumber.toString())).resolves.toEqual(payload1);
      });

      it("should return payload for a block number as integer", async () => {
        const payload1 = buildPayload({blockNumber: 10});
        store.set(payload1, slotNumber, true);

        await expect(store.get(10)).resolves.toEqual(payload1);
      });

      it("should fetch the finalized payload from API if payload root not exists", async () => {
        // It should be less than the finalized block to considered as finalized
        const unavailableBlock = buildBlock({slot: 9, blockNumber: 9});
        const availableBlock = buildBlock({slot: 10, blockNumber: 10, parentRoot: blockRoot(unavailableBlock)});

        when(api.beacon.getBlockV2)
          .calledWith({blockId: toHex(blockRoot(availableBlock))})
          .thenResolve(buildBlockResponse(availableBlock));

        when(api.beacon.getBlockV2)
          .calledWith({blockId: toHex(blockRoot(unavailableBlock))})
          .thenResolve(buildBlockResponse(unavailableBlock));

        store.set(availableBlock.message.body.executionPayload, slotNumber, true, toHex(blockRoot(availableBlock)));

        const result = await store.get(unavailableBlock.message.body.executionPayload.blockNumber);

        // Ancestors are fetched by parent root starting from the verified finalized block
        expect(api.beacon.getBlockV2).toHaveBeenCalledTimes(2);
        expect(api.beacon.getBlockV2).toHaveBeenCalledWith({blockId: toHex(blockRoot(availableBlock))});
        expect(api.beacon.getBlockV2).toHaveBeenCalledWith({blockId: toHex(blockRoot(unavailableBlock))});
        expect(result).toEqual(unavailableBlock.message.body.executionPayload);
      });

      it("should not fetch the finalized payload without a verified finalized block root", async () => {
        store.set(buildPayload({blockNumber: 10}), slotNumber, true);

        await expect(store.get(9)).resolves.toBeUndefined();
        expect(api.beacon.getBlockV2).not.toHaveBeenCalled();
      });
    });
  });

  describe("set", () => {
    it("should set the payload for non-finalized blocks", async () => {
      const payload1 = buildPayload({blockNumber: 10});
      store.set(payload1, slotNumber, false);

      // Unfinalized blocks are not indexed by block hash
      await expect(store.get(toHex(payload1.blockHash))).resolves.toEqual(payload1);
      expect(store.finalized).toEqual(undefined);
    });

    it("should set the payload for finalized blocks", async () => {
      const payload1 = buildPayload({blockNumber: 10});
      store.set(payload1, slotNumber, true);

      await expect(store.get(payload1.blockNumber.toString())).resolves.toEqual(payload1);
      expect(store.finalized).toEqual(payload1);
    });
  });

  describe("processLCHeader", () => {
    describe("unfinalized header", () => {
      it("should process lightclient header for un-finalized block", () => {});
    });

    describe("finalized header", () => {
      it("should process lightclient header for finalized block which does not exists in store", async () => {
        const blockNumber = 10;
        const slot = 20;
        const header = buildLCHeader({slot, blockNumber});
        const blockResponse = buildBlockResponse({blockNumber, slot});
        const executionPayload = (blockResponse.value() as capella.SignedBeaconBlock).message.body.executionPayload;
        api.beacon.getBlockV2.mockResolvedValue(blockResponse);

        await store.processLCHeader(header, true);

        expect(api.beacon.getBlockV2).toHaveBeenCalledOnce();
        expect(api.beacon.getBlockV2).toHaveBeenCalledWith({blockId: blockId({slot, blockNumber})});
        expect(store.finalized).toEqual(executionPayload);
      });

      it("should process lightclient header for finalized block which exists as un-finalized in store", async () => {
        const blockNumber = 10;
        const slot = 20;
        const header = buildLCHeader({slot, blockNumber});
        const blockResponse = buildBlockResponse({blockNumber, slot});
        const executionPayload = (blockResponse.value() as capella.SignedBeaconBlock).message.body.executionPayload;
        api.beacon.getBlockV2.mockResolvedValue(blockResponse);
        expect(store.finalized).toBeUndefined();
        // First process as unfinalized
        await store.processLCHeader(header, false);

        // Then process as finalized
        await store.processLCHeader(header, true);

        // Called only once when we process unfinalized
        expect(api.beacon.getBlockV2).toHaveBeenCalledOnce();
        expect(store.finalized).toEqual(executionPayload);
      });
    });

    it("should fetch non-existing payload for lightclient header", async () => {
      const blockNumber = 10;
      const slot = 20;
      const header = buildLCHeader({slot, blockNumber});
      api.beacon.getBlockV2.mockResolvedValue(buildBlockResponse({blockNumber, slot}));

      await store.processLCHeader(header);

      expect(api.beacon.getBlockV2).toHaveBeenCalledOnce();
      expect(api.beacon.getBlockV2).toHaveBeenCalledWith({blockId: blockId({slot, blockNumber})});
    });

    it("should not fetch existing payload for lightclient header", async () => {
      const blockNumber = 10;
      const slot = 20;
      const header = buildLCHeader({slot, blockNumber});
      api.beacon.getBlockV2.mockResolvedValue(buildBlockResponse({blockNumber, slot}));

      await store.processLCHeader(header);

      // Process same header twice
      await store.processLCHeader(header);

      // The network fetch should be done once
      expect(api.beacon.getBlockV2).toHaveBeenCalledOnce();
      expect(api.beacon.getBlockV2).toHaveBeenCalledWith({blockId: blockId({slot, blockNumber})});
    });

    it("should prune the existing payloads", async () => {
      const blockNumber = 10;
      const slot = 20;
      const header = buildLCHeader({slot, blockNumber});
      api.beacon.getBlockV2.mockResolvedValue(buildBlockResponse({blockNumber, slot}));

      vi.spyOn(store, "prune");

      await store.processLCHeader(header);

      expect(store.prune).toHaveBeenCalledOnce();
    });
  });

  describe("prune", () => {
    it("should prune without error for empty store", () => {
      expect(() => store.prune()).not.toThrow();
    });

    it("should prune the existing payloads if larger than MAX_PAYLOAD_HISTORY", () => {
      const numberOfPayloads = MAX_PAYLOAD_HISTORY + 2;

      for (let i = 1; i <= numberOfPayloads; i++) {
        store.set(buildPayload({blockNumber: i}), slotNumber, true);
      }

      expect(store["payloads"].size).toEqual(numberOfPayloads);

      store.prune();

      expect(store["payloads"].size).toEqual(MAX_PAYLOAD_HISTORY);
    });

    it("should not prune the existing payloads if equal to MAX_PAYLOAD_HISTORY", () => {
      const numberOfPayloads = MAX_PAYLOAD_HISTORY;

      for (let i = 1; i <= numberOfPayloads; i++) {
        store.set(buildPayload({blockNumber: i}), slotNumber, true);
      }

      expect(store["payloads"].size).toEqual(MAX_PAYLOAD_HISTORY);

      store.prune();

      expect(store["payloads"].size).toEqual(MAX_PAYLOAD_HISTORY);
    });

    it("should not prune the existing payloads if less than MAX_PAYLOAD_HISTORY", () => {
      const numberOfPayloads = MAX_PAYLOAD_HISTORY - 1;

      for (let i = 1; i <= numberOfPayloads; i++) {
        store.set(buildPayload({blockNumber: i}), slotNumber, true);
      }

      expect(store["payloads"].size).toEqual(numberOfPayloads);

      store.prune();

      expect(store["payloads"].size).toEqual(numberOfPayloads);
    });

    it("should prune finalized roots", () => {
      const numberOfPayloads = MAX_PAYLOAD_HISTORY + 2;

      for (let i = 1; i <= numberOfPayloads; i++) {
        store.set(buildPayload({blockNumber: i}), slotNumber, true);
      }

      expect(store["finalizedRoots"].size).toEqual(numberOfPayloads);

      store.prune();

      expect(store["finalizedRoots"].size).toEqual(MAX_PAYLOAD_HISTORY);
    });

    it("should prune unfinalized roots", async () => {
      const numberOfPayloads = MAX_PAYLOAD_HISTORY + 2;

      for (let i = 1; i <= numberOfPayloads; i++) {
        when(api.beacon.getBlockV2)
          .calledWith({blockId: blockId({blockNumber: 500 + i, slot: i})})
          .thenResolve(buildBlockResponse({blockNumber: 500 + i, slot: i}));

        await store.processLCHeader(buildLCHeader({blockNumber: 500 + i, slot: i}), false);
      }

      // Because all payloads are unfinalized, they are not pruned
      expect(store["unfinalizedRoots"].size).toEqual(numberOfPayloads);

      // Let make some payloads finalized
      await store.processLCHeader(buildLCHeader({blockNumber: 500 + 1, slot: 1}), true);
      await store.processLCHeader(buildLCHeader({blockNumber: 500 + 2, slot: 2}), true);

      // store.processLCHeader will call the prune method internally and clean the unfinalized roots
      expect(store["unfinalizedRoots"].size).toEqual(numberOfPayloads - 2);
    });
  });
});
