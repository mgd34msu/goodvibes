export {
  buildFts5MatchQuery,
  EventSink,
  type EventSinkDiagnostics,
  type EventSinkOptions,
  type EventSubscriber,
  type OutboxEffectInput,
  type OutboxReplayClass,
  type OutboxRow,
  type QueuedMessageWithAttachments,
} from './event-sink.ts';
export {
  acquireHomeSingleWriterLock,
  detectFilesystemTypeForPath,
  HomeLockBusyError,
  HomeLockUnavailableError,
  isWalUnsafeFilesystem,
  parseProcMountInfo,
  type AcquireHomeLockOptions,
  type DetectFilesystemOptions,
  type HeldHomeLock,
  type HomeOwnerClaim,
  type MountInfoEntry,
} from './home-lock.ts';
export {
  SessionEngine,
  type EnqueueOutboxEffectOptions,
  type OutboxEffectHandler,
  type OutboxHandlerOptions,
  type SessionEngineOptions,
  type TurnExecutionContext,
  type TurnExecutor,
} from './session-engine.ts';
export { KernelWsHub, ModuleRegistry, type KernelWsHubMetrics, type WsConnectionAdapter } from './module-registry.ts';
export {
  encodeWebSocketMessage,
  sweepStaleWebSocketOutboxes,
  WebSocketMessageAssembler,
  WebSocketOutbox,
  type BackpressureSocketLike,
} from './ws-transport.ts';
