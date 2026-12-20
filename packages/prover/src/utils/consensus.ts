import {ApiClient} from "@lodestar/api/beacon";
import {ChainForkConfig} from "@lodestar/config";
import {GenesisData, Lightclient} from "@lodestar/light-client";
import {Bytes32, ExecutionPayload, LightClientHeader, capella, ssz} from "@lodestar/types";
import {Logger, byteArrayEquals, toHex} from "@lodestar/utils";
import {MAX_PAYLOAD_HISTORY} from "../constants.js";
import {hexToBuffer} from "./conversion.js";

export type VerifiedBlock = {blockRoot: Uint8Array; block: capella.SignedBeaconBlock};

/**
 * Root of the beacon block a light client header was created from
 */
export function getBeaconBlockRoot(header: LightClientHeader): Uint8Array {
  return ssz.phase0.BeaconBlockHeader.hashTreeRoot(header.beacon);
}

/**
 * Fetch a beacon block by root and check that the returned block hashes to that root.
 *
 * The beacon API is not trusted, the execution payload of a block can only be used
 * if the block root is verified by the light client or by a verified descendant.
 */
export async function fetchVerifiedBlock(
  api: ApiClient,
  config: ChainForkConfig,
  blockRoot: Uint8Array
): Promise<capella.SignedBeaconBlock> {
  const res = await api.beacon.getBlockV2({blockId: toHex(blockRoot)});
  const block = res.value() as capella.SignedBeaconBlock;
  const computedRoot = config.getForkTypes(block.message.slot).BeaconBlock.hashTreeRoot(block.message);

  if (!byteArrayEquals(computedRoot, blockRoot)) {
    throw new Error(`Block does not match root=${toHex(blockRoot)} slot=${block.message.slot}`);
  }

  return block;
}

export async function getUnFinalizedRangeForPayloads(lightClient: Lightclient): Promise<{start: number; end: number}> {
  const headSlot = lightClient.getHead().beacon.slot;
  const finalizeSlot = lightClient.getFinalized().beacon.slot;
  const endSlot = headSlot - MAX_PAYLOAD_HISTORY;

  return {
    start: headSlot,
    end: endSlot < finalizeSlot ? finalizeSlot : endSlot,
  };
}

/**
 * Fetch the execution payloads of the block at `blockRoot` and its ancestors down to `minSlot`.
 * Ancestors are fetched by parent root, so every payload is anchored to `blockRoot`.
 */
export async function getExecutionPayloads({
  api,
  config,
  blockRoot,
  minSlot,
  logger,
}: {
  api: ApiClient;
  config: ChainForkConfig;
  blockRoot: Uint8Array;
  minSlot: number;
  logger: Logger;
}): Promise<Map<number, ExecutionPayload>> {
  logger.debug("Fetching EL payloads", {blockRoot: toHex(blockRoot), minSlot});

  const payloads = new Map<number, ExecutionPayload>();
  let root = blockRoot;

  while (true) {
    const block = await fetchVerifiedBlock(api, config, root);
    if (block.message.slot < minSlot) break;

    payloads.set(block.message.slot, block.message.body.executionPayload);
    if (block.message.slot <= minSlot || block.message.slot === 0) break;

    root = block.message.parentRoot;
  }

  return payloads;
}

/**
 * Walk back from the block at `blockRoot` by parent root until the block with execution `blockNumber`
 */
export async function getExecutionPayloadForBlockNumber({
  api,
  config,
  blockRoot,
  blockNumber,
}: {
  api: ApiClient;
  config: ChainForkConfig;
  blockRoot: Uint8Array;
  blockNumber: number;
}): Promise<VerifiedBlock[]> {
  const blocks: VerifiedBlock[] = [];
  let root = blockRoot;

  while (true) {
    const block = await fetchVerifiedBlock(api, config, root);
    blocks.push({blockRoot: root, block});

    if (block.message.body.executionPayload.blockNumber <= blockNumber || block.message.slot === 0) break;

    root = block.message.parentRoot;
  }

  return blocks;
}

export async function getGenesisData(api: Pick<ApiClient, "beacon">): Promise<GenesisData> {
  const {genesisTime, genesisValidatorsRoot} = (await api.beacon.getGenesis()).value();

  return {
    genesisTime,
    genesisValidatorsRoot,
  };
}

export async function getSyncCheckpoint(api: Pick<ApiClient, "beacon">, checkpoint?: string): Promise<Bytes32> {
  let syncCheckpoint: Bytes32 | undefined = checkpoint ? hexToBuffer(checkpoint) : undefined;

  if (syncCheckpoint && syncCheckpoint.byteLength !== 32) {
    throw Error(`Checkpoint root must be 32 bytes. length=${syncCheckpoint.byteLength}`);
  }

  if (!syncCheckpoint) {
    const res = await api.beacon.getStateFinalityCheckpoints({stateId: "head"});
    syncCheckpoint = res.value().finalized.root;
  }

  return syncCheckpoint;
}
