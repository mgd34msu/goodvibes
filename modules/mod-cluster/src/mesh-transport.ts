/**
 * Authenticated Cluster Mesh Transport & Group Runtime barrel.
 *
 * Re-exports all public symbols from the decomposed mesh submodules:
 * - `./mesh-types.ts` — shared interfaces, types, secret store & wire constants
 * - `./mesh-framing.ts` — frame/payload validation, digesting & persistence parsers
 * - `./mesh-peer-link.ts` — `MemoryClusterMesh` & `WsMeshTransport`
 * - `./mesh-group-runtime.ts` — `ClusterGroupRuntime` (state, reconciliation, admission & rotation)
 */

export {
  createEphemeralClusterSecretStore,
  DEFAULT_PRE_AUTH_TIMEOUT_MS,
  MAX_INBOUND_SOCKETS,
  MAX_KEY_EPOCH_JUMP,
  MAX_PEER_WRITE_BUFFER_BYTES,
  MAX_PRE_AUTH_CHALLENGES_PER_OUTBOUND_CONN,
  MAX_REVISION_JUMP,
  MAX_UNAUTHENTICATED_INBOUND_PER_IP,
  MAX_UNAUTHENTICATED_INBOUND_SOCKETS,
  MAX_WIRE_FRAME_BYTES,
  type ClusterGroupRuntimeOptions,
  type ClusterGroupStatus,
  type ClusterMemberView,
  type ClusterRuntimeTelemetry,
  type ClusterSecretScope,
  type ClusterSecretStore,
  type ClusterTransport,
  type InboundAuthAttempt,
  type InboundAuthDecision,
  type InboundPeerAuthenticator,
  type OutboundAuthAttempt,
  type OutboundAuthDecision,
  type OutboundPeerAuthenticator,
  type WsLikeSocket,
  type WsMeshListeningInfo,
  type WsMeshListenOptions,
  type WsMeshPeerConfig,
  type WsMeshTransportOptions,
} from './mesh-types.ts';

export {
  computeActiveAudienceDigest,
  computeRevokedMembersDigest,
  parseValidConfigReplicaEntry,
  parseValidHeldConfigEdit,
} from './mesh-framing.ts';

export {
  MemoryClusterMesh,
  WsMeshTransport,
} from './mesh-peer-link.ts';

export { ClusterGroupRuntime } from './mesh-group-runtime.ts';
