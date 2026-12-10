export {
  DEFAULT_REPL_RESOURCE_LIMITS,
  FORBIDDEN_CARD_TOKEN_PATTERN,
  IpcFrameDecoder,
  REPL_PROTOCOL_VERSION,
  containsForbiddenCardToken,
  encodeIpcFrame,
  opaqueDriverTargetSchema,
  opaquePageHandleSchema,
  replRpcMethodSchema,
  truncateUtf8,
  type HostToWorkerMessage,
  type ReplResourceLimits,
  type ReplTurnResult,
  type WorkerToHostMessage,
} from "./protocol.js";
export {
  ReplBrokerBridge,
  type ReplBrokerBridgeOptions,
  type ReplDriverBackend,
  type ReplVaultProvider,
  type RpcDispatchResult,
  type VaultCardSecret,
  type VaultCardSummary,
  type VaultEntrySummary,
  type VaultLoginSecret,
} from "./broker-bridge.js";
export { ReplWorkerHost, buildWorkerArgs, type ReplWorkerHostOptions } from "./worker-host.js";
