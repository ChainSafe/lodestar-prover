import {Block, BlockHeader} from "@ethereumjs/block";
import {Blockchain} from "@ethereumjs/blockchain";
import {TransactionFactory} from "@ethereumjs/tx";
import {Account, Address} from "@ethereumjs/util";
import {RunTxResult, VM} from "@ethereumjs/vm";
import {NetworkName} from "@lodestar/config/networks";
import {ExecutionPayload} from "@lodestar/types";
import {Logger} from "@lodestar/utils";
import {ZERO_ADDRESS} from "../constants.js";
import {ProofProvider} from "../proof_provider/proof_provider.js";
import {ELProof, ELTransaction, JsonRpcVersion} from "../types.js";
import {
  bigIntToHex,
  bufferToHex,
  chunkIntoN,
  cleanObject,
  hexToBigInt,
  hexToBuffer,
  numberToHex,
  padLeft,
} from "./conversion.js";
import {getChainCommon, getTxType, normalizeELProof} from "./execution.js";
import {isValidResponse} from "./json_rpc.js";
import {ELRpcProvider} from "./rpc_provider.js";
import {isNullish, isValidAccount, isValidCodeHash, isValidStorageKeys} from "./validation.js";

export async function createVM({proofProvider}: {proofProvider: ProofProvider}): Promise<VM> {
  const common = getChainCommon(proofProvider.config.PRESET_BASE as string);
  const blockchain = await Blockchain.create({common});

  // Connect blockchain object with existing proof provider for block history
  // biome-ignore lint/suspicious/noExplicitAny: We need to use `any` type here
  (blockchain as any).getBlock = async (blockId: number) => {
    const payload = await proofProvider.getExecutionPayload(blockId);
    return {
      hash: () => payload.blockHash,
    };
  };
  const vm = await VM.create({common, blockchain});

  return vm;
}

/** Storage keys to prove per account address */
export type StateKeys = Record<string, string[]>;

export async function getAccessListState({
  rpc,
  executionPayload,
  tx,
}: {
  rpc: ELRpcProvider;
  executionPayload: ExecutionPayload;
  tx: ELTransaction;
}): Promise<StateKeys> {
  const {blockHash, gasLimit} = executionPayload;
  const blockHashHex = bufferToHex(blockHash);

  // If tx does not have a from address then it must be initiated via zero address
  const from = tx.from ?? ZERO_ADDRESS;
  const to = tx.to;

  // Create Access List for the contract call
  const accessListTx = cleanObject({
    to,
    from,
    data: tx.input ? tx.input : tx.data,
    value: tx.value,
    gas: tx.gas ? tx.gas : numberToHex(gasLimit),
    gasPrice: "0x0",
  }) as ELTransaction;
  const response = await rpc.request("eth_createAccessList", [accessListTx, blockHashHex], {raiseError: false});

  if (!isValidResponse(response) || response.result.error) {
    throw new Error(`Invalid response from RPC. method: eth_createAccessList, params: ${JSON.stringify(tx)}`);
  }

  // Addresses are normalized, the same account must be loaded into the VM once
  const storageKeysMap: StateKeys = {};
  const addState = (address: string, storageKeys: string[]): void => {
    const key = address.toLowerCase();
    storageKeysMap[key] = [...new Set([...(storageKeysMap[key] ?? []), ...storageKeys])];
  };

  for (const {address, storageKeys} of response.result.accessList) {
    addState(address, storageKeys);
  }

  // From and to accounts are always loaded
  addState(from, []);
  if (to) {
    addState(to, []);
  }

  return storageKeysMap;
}

export async function getVMWithState({
  rpc,
  executionPayload,
  tx,
  vm,
  logger,
  state,
}: {
  rpc: ELRpcProvider;
  vm: VM;
  executionPayload: ExecutionPayload;
  tx: ELTransaction;
  logger: Logger;
  /** State to prove, defaults to the access list of the transaction */
  state?: StateKeys;
}): Promise<VM> {
  const {stateRoot, blockHash} = executionPayload;
  const blockHashHex = bufferToHex(blockHash);
  const storageKeysMap = state ?? (await getAccessListState({rpc, executionPayload, tx}));

  const batchRequests = [];
  for (const [address, storageKeys] of Object.entries(storageKeysMap)) {
    batchRequests.push({
      jsonrpc: "2.0" as JsonRpcVersion,
      id: rpc.getRequestId(),
      method: "eth_getProof",
      params: [address, storageKeys, blockHashHex],
    });

    batchRequests.push({
      jsonrpc: "2.0" as JsonRpcVersion,
      id: rpc.getRequestId(),
      method: "eth_getCode",
      params: [address, blockHashHex],
    });
  }

  // If all responses are valid then we will have even number of responses
  // For each address, one response for eth_getProof and one for eth_getCode
  const batchResponse = await rpc.batchRequest(batchRequests, {raiseError: true});
  const batchResponseInChunks = chunkIntoN(batchResponse, 2);

  const vmState: VMState = {};
  for (const [proofResponse, codeResponse] of batchResponseInChunks) {
    const addressHex = proofResponse.request.params[0] as string;
    if (!isNullish(vmState[addressHex])) continue;

    const proof = normalizeELProof(proofResponse.response.result as ELProof);
    const storageKeys = proofResponse.request.params[1] as string[];
    const code = codeResponse.response.result as string;

    const validAccount = await isValidAccount({address: addressHex, proof, logger, stateRoot});
    const validStorage = validAccount && (await isValidStorageKeys({storageKeys, proof, logger}));
    if (!validAccount || !validStorage) {
      throw new Error(`Invalid account: ${addressHex}`);
    }

    if (!(await isValidCodeHash({codeResponse: code, logger, codeHash: proof.codeHash}))) {
      throw new Error(`Invalid code hash: ${addressHex}`);
    }

    vmState[addressHex] = {code, proof};
  }

  await updateVMWithState({vm, state: vmState, logger});
  restrictVMToProvenState(vm, vmState);
  return vm;
}

/**
 * Thrown by the VM when it reads an account or storage slot that was not proven
 */
export class UnverifiedStateError extends Error {
  constructor(
    readonly address: string,
    readonly storageKey?: string
  ) {
    super(
      storageKey === undefined
        ? `Account ${address} is not verified`
        : `Storage ${storageKey} of account ${address} is not verified`
    );
  }
}

/** Upper bound of executions, each execution proves the state the previous one read but was not proven */
const MAX_VM_EXECUTIONS = 16;

/**
 * Run `fn` in a VM which only reads state proven against the verified execution payload.
 * The access list from the execution RPC is used to prefetch state, state that is read but not
 * part of it is proven before the execution is repeated.
 */
export async function runWithVerifiedState<T>({
  proofProvider,
  rpc,
  executionPayload,
  tx,
  logger,
  fn,
}: {
  proofProvider: ProofProvider;
  rpc: ELRpcProvider;
  executionPayload: ExecutionPayload;
  tx: ELTransaction;
  logger: Logger;
  fn: (vm: VM) => Promise<T>;
}): Promise<T> {
  const state = await getAccessListState({rpc, executionPayload, tx});

  for (let execution = 1; ; execution++) {
    const vm = await createVM({proofProvider});
    await getVMWithState({rpc, executionPayload, tx, vm, logger, state});

    try {
      return await fn(vm);
    } catch (e) {
      if (!(e instanceof UnverifiedStateError) || execution >= MAX_VM_EXECUTIONS) throw e;

      logger.debug("Proving state not included in the access list", {address: e.address, storageKey: e.storageKey});
      state[e.address] = [...(state[e.address] ?? []), ...(e.storageKey === undefined ? [] : [e.storageKey])];
    }
  }
}

/**
 * Make the VM fail on reads of accounts or storage that were not proven against the verified state root.
 * The execution RPC decides which state is proven (eth_createAccessList), anything it leaves out would
 * otherwise read as empty. State written during execution can be read back.
 */
const verifiedAccountsByVM = new WeakMap<VM, Set<string>>();

export function restrictVMToProvenState(vm: VM, state: VMState): void {
  const stateManager = vm.stateManager;
  const accounts = new Set<string>();
  const slots = new Set<string>();
  verifiedAccountsByVM.set(vm, accounts);
  const slotId = (address: Address, key: Uint8Array): string =>
    `${address.toString()}:${bufferToHex(padLeft(key, 32))}`;

  for (const [addressHex, {proof}] of Object.entries(state)) {
    const address = Address.fromString(addressHex);
    accounts.add(address.toString());
    for (const {key} of proof.storageProof) {
      slots.add(slotId(address, hexToBuffer(key)));
    }
  }

  const assertAccount = (address: Address): void => {
    if (!accounts.has(address.toString())) {
      throw new UnverifiedStateError(address.toString());
    }
  };

  const getAccount = stateManager.getAccount.bind(stateManager);
  const accountExists = stateManager.accountExists.bind(stateManager);
  const putAccount = stateManager.putAccount.bind(stateManager);
  const getContractStorage = stateManager.getContractStorage.bind(stateManager);
  const putContractStorage = stateManager.putContractStorage.bind(stateManager);

  stateManager.getAccount = async (address) => {
    assertAccount(address);
    return getAccount(address);
  };
  stateManager.accountExists = async (address) => {
    assertAccount(address);
    return accountExists(address);
  };
  stateManager.putAccount = async (address, account) => {
    accounts.add(address.toString());
    return putAccount(address, account);
  };
  stateManager.getContractStorage = async (address, key) => {
    if (!slots.has(slotId(address, key))) {
      throw new UnverifiedStateError(address.toString(), bufferToHex(padLeft(key, 32)));
    }
    return getContractStorage(address, key);
  };
  stateManager.putContractStorage = async (address, key, value) => {
    slots.add(slotId(address, key));
    return putContractStorage(address, key, value);
  };
}
export type VMState = Record<string, {code: string; proof: ELProof}>;
export async function updateVMWithState({vm, state}: {logger: Logger; state: VMState; vm: VM}): Promise<VM> {
  await vm.stateManager.checkpoint();
  for (const [addressHex, {proof, code}] of Object.entries(state)) {
    const address = Address.fromString(addressHex);
    const codeBuffer = hexToBuffer(code);

    const account = Account.fromAccountData({
      nonce: BigInt(proof.nonce),
      balance: BigInt(proof.balance),
      codeHash: proof.codeHash,
    });

    await vm.stateManager.putAccount(address, account);

    for (const {key, value} of proof.storageProof) {
      await vm.stateManager.putContractStorage(address, padLeft(hexToBuffer(key), 32), padLeft(hexToBuffer(value), 32));
    }
    if (codeBuffer.byteLength !== 0) await vm.stateManager.putContractCode(address, codeBuffer);
  }

  await vm.stateManager.commit();
  return vm;
}

export async function executeVMCall({
  tx,
  vm,
  executionPayload,
  network,
}: {
  tx: ELTransaction;
  vm: VM;
  executionPayload: ExecutionPayload;
  network: NetworkName;
}): Promise<RunTxResult["execResult"]> {
  const {from, to, gas, gasPrice, maxPriorityFeePerGas, value, data, input} = tx;

  const {execResult} = await vm.evm.runCall({
    caller: from ? Address.fromString(from) : undefined,
    to: to ? Address.fromString(to) : undefined,
    gasLimit: gas ? hexToBigInt(gas) : BigInt(executionPayload.gasLimit),
    gasPrice: hexToBigInt(gasPrice ?? maxPriorityFeePerGas ?? "0x0"),
    value: hexToBigInt(value ?? "0x0"),
    data: input ? hexToBuffer(input) : data ? hexToBuffer(data) : undefined,
    block: {
      header: getVMBlockHeaderFromExecutionPayload(executionPayload, network),
    },
  });

  if (execResult.exceptionError) {
    throw new Error(execResult.exceptionError.error);
  }

  return execResult;
}

export async function executeVMTx({
  tx,
  vm,
  executionPayload,
  network,
}: {
  tx: ELTransaction;
  vm: VM;
  executionPayload: ExecutionPayload;
  network: NetworkName;
}): Promise<RunTxResult> {
  const baseFeePerGas = bigIntToHex(executionPayload.baseFeePerGas);
  const txType = getTxType(tx);
  const from = tx.from ? Address.fromString(tx.from) : Address.zero();
  const to = tx.to ? Address.fromString(tx.to) : undefined;

  const txData = {
    ...tx,
    from,
    to,
    type: txType,
    // If no gas limit is specified use the last block gas limit as an upper bound.
    gasLimit: tx.gas ? hexToBigInt(tx.gas) : BigInt(executionPayload.gasLimit),
  };

  if (txType === 2) {
    // Handle EIP-1559 transactions
    // To fix the vm error: Transaction's maxFeePerGas (0) is less than the block's baseFeePerGas
    txData.maxFeePerGas = txData.maxFeePerGas ?? baseFeePerGas;
  } else {
    // Legacy transaction
    txData.gasPrice = isNullish(txData.gasPrice) || txData.gasPrice === "0x0" ? baseFeePerGas : txData.gasPrice;
  }

  const txObject = TransactionFactory.fromTxData(txData, {common: getChainCommon(network), freeze: false});

  // The VM credits the transaction fee to the fee recipient after the execution, which reads its account.
  // Its state does not affect the result, reads of it during the execution still need a proof.
  const runCall = vm.evm.runCall.bind(vm.evm);
  vm.evm.runCall = async (opts) => {
    const result = await runCall(opts);
    verifiedAccountsByVM.get(vm)?.add(new Address(Buffer.from(executionPayload.feeRecipient)).toString());
    return result;
  };

  // Override to avoid tx signature verification
  txObject.getSenderAddress = () => (tx.from ? Address.fromString(tx.from) : Address.zero());

  const result = await vm.runTx({
    tx: txObject,
    skipNonce: true,
    skipBalance: true,
    skipBlockGasLimitValidation: true,
    skipHardForkValidation: true,
    block: {
      header: getVMBlockHeaderFromExecutionPayload(executionPayload, network),
    } as Block,
  });

  return result;
}

/**
 * Build the block header the VM executes in from the execution payload verified by the light client,
 * so the values exposed to the EVM (NUMBER, TIMESTAMP, COINBASE, GASLIMIT, BASEFEE, PREVRANDAO)
 * can not be altered by the execution RPC.
 */
export function getVMBlockHeaderFromExecutionPayload(
  executionPayload: ExecutionPayload,
  network: NetworkName
): BlockHeader {
  return BlockHeader.fromHeaderData(
    {
      number: BigInt(executionPayload.blockNumber),
      timestamp: BigInt(executionPayload.timestamp),
      gasLimit: BigInt(executionPayload.gasLimit),
      baseFeePerGas: executionPayload.baseFeePerGas,
      coinbase: new Address(Buffer.from(executionPayload.feeRecipient)),
      difficulty: BigInt(0),
      // The EVM reads PREVRANDAO from mixHash after the merge
      mixHash: Buffer.from(executionPayload.prevRandao),
      stateRoot: Buffer.from(executionPayload.stateRoot),
      parentHash: Buffer.from(executionPayload.parentHash),
    },
    {common: getChainCommon(network)}
  );
}
