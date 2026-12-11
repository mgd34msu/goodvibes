export { EventSink, type EventSubscriber, type OutboxEffectInput, type OutboxRow } from './event-sink.ts';
export {
  acquireHomeSingleWriterLock,
  HomeLockBusyError,
  HomeLockUnavailableError,
  type AcquireHomeLockOptions,
  type HeldHomeLock,
  type HomeOwnerClaim,
} from './home-lock.ts';
export { SessionEngine, type TurnExecutionContext, type TurnExecutor } from './session-engine.ts';
export { KernelWsHub, ModuleRegistry, type KernelWsHubMetrics, type WsConnectionAdapter } from './module-registry.ts';
export {
  encodeWebSocketMessage,
  sweepStaleWebSocketOutboxes,
  WebSocketMessageAssembler,
  WebSocketOutbox,
  type BackpressureSocketLike,
} from './ws-transport.ts';
