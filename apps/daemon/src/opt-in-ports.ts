import {
  DEFAULT_MAX_TUNNEL_MESSAGE_BYTES,
  isLoopbackRelayHost,
  RELAY_CODE_HEADER,
  RELAY_VIA_HEADER,
} from '@goodvibes/relay-protocol';
import { isCloudMetadataHost, isRestrictedHost } from '@goodvibes/sandbox';
import type * as ModCiWatch from '@goodvibes/mod-ci-watch';
import type * as ModCluster from '@goodvibes/mod-cluster';
import type * as ModKnowledge from '@goodvibes/mod-knowledge';
import type * as ModMemory from '@goodvibes/mod-memory';
import type * as ModOwnerProfile from '@goodvibes/mod-owner-profile';
import type * as ModRemoteAccess from '@goodvibes/mod-remote-access';
import type * as ModSkills from '@goodvibes/mod-skills';
import type * as ModWorkflows from '@goodvibes/mod-workflows';

export {
  DEFAULT_MAX_TUNNEL_MESSAGE_BYTES,
  RELAY_CODE_HEADER,
  RELAY_VIA_HEADER,
};

// ---------------------------------------------------------------------------
// Canonical Daemon Protocol Constants & Stateless Guards (Zero Module Imports)
// ---------------------------------------------------------------------------

export const STEP_UP_ASSERTION_HEADER = 'x-goodvibes-stepup-assertion';
export const OIDC_CLIENT_SECRET_KEY = 'oidc.clientSecret';
export const OIDC_TRANSACTION_TTL_MS = 10 * 60_000;

const NON_MUTATING_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function isMutatingMethod(httpMethod: string): boolean {
  return !NON_MUTATING_HTTP_METHODS.has(httpMethod.trim().toUpperCase());
}

export function callNeedsStepUp(
  method: ModRemoteAccess.StepUpMethodFacts | null | undefined,
  httpMethod: string,
): boolean {
  if (method?.effect !== undefined) return method.effect !== 'read';
  if (method?.riskClass !== undefined) return method.riskClass !== 'read';
  if (method?.scopes && method.scopes.length > 0) {
    return method.scopes.some((s) => !s.startsWith('read:') && s !== 'session:read');
  }
  return isMutatingMethod(httpMethod);
}

const NEXT_ACTION_GUIDANCE: Readonly<Record<ModRemoteAccess.StepUpNextAction, string>> = {
  sign: 'Mint a challenge for this call (stepup.challenge.mint with its method and path), sign it with a registered passkey, and retry with the x-goodvibes-stepup-assertion header.',
  'mint-again': 'Mint a fresh challenge for this exact method, path, and principal (stepup.challenge.mint), sign it, and retry.',
  're-sign': 'Sign the challenge again with a passkey registered on this daemon from an allowed origin with user verification.',
  'register-locally': 'Register a passkey while connected directly to the daemon (same network), then retry.',
};

export function describeStepUpRefusal(code: ModRemoteAccess.StepUpRefusalCode): {
  readonly nextAction: ModRemoteAccess.StepUpNextAction;
  readonly next: readonly string[];
} {
  const nextAction: ModRemoteAccess.StepUpNextAction =
    code === 'no-credentials-registered'
      ? 'register-locally'
      : code === 'missing-assertion'
        ? 'sign'
        : code === 'challenge-expired' || code === 'challenge-mismatch' || code === 'binding-mismatch'
          ? 'mint-again'
          : 're-sign';
  return { nextAction, next: [NEXT_ACTION_GUIDANCE[nextAction]] };
}

export function validateRelayUrl(
  rawUrl: string,
  options?: { readonly allowLoopback?: boolean | undefined },
): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new Error('Relay URL cannot be empty');
  const parsed = new URL(trimmed);
  if (parsed.username || parsed.password) {
    throw new Error('Embedded credentials are not allowed in relay URL');
  }
  const host = parsed.hostname.toLowerCase();
  if (isCloudMetadataHost(host)) {
    throw new Error(`Blocked cloud metadata host in relay URL: ${parsed.hostname}`);
  }
  const isLoopback = isLoopbackRelayHost(host);
  if (parsed.protocol === 'wss:') {
    if (isRestrictedHost(host) && !(options?.allowLoopback && isLoopback)) {
      throw new Error(`Blocked restricted relay host: ${parsed.hostname}`);
    }
    return parsed;
  }
  if (parsed.protocol === 'ws:') {
    if (options?.allowLoopback && isLoopback) {
      return parsed;
    }
    throw new Error(`Public relay URL must use wss:// (got ${parsed.protocol})`);
  }
  throw new Error(`Relay URL must use wss:// (got ${parsed.protocol})`);
}

// ---------------------------------------------------------------------------
// Lazy Opt-In Module Runtime Port Bindings
// ---------------------------------------------------------------------------

export interface RemoteAccessRuntimePort {
  readonly connectRelayWebSocket: typeof ModRemoteAccess.connectRelayWebSocket;
  readonly RelayReachabilityController: typeof ModRemoteAccess.RelayReachabilityController;
  readonly wrapDispatchWithStepUp: typeof ModRemoteAccess.wrapDispatchWithStepUp;
}

export interface ClusterRuntimePort {
  readonly assertNoRawSecretInReplica: typeof ModCluster.assertNoRawSecretInReplica;
  readonly classifyConfigPath: typeof ModCluster.classifyConfigPath;
  readonly isEffectivelyRevoked: typeof ModCluster.isEffectivelyRevoked;
  readonly ClusterJobLeaseManager: typeof ModCluster.ClusterJobLeaseManager;
  readonly computeEffectiveSessionPermissionMode: typeof ModCluster.computeEffectiveSessionPermissionMode;
  readonly emptyExposureState: typeof ModCluster.emptyExposureState;
  readonly emptyTaintState: typeof ModCluster.emptyTaintState;
  readonly getWorkerAuthToken: typeof ModCluster.getWorkerAuthToken;
  readonly MemoryReplicationBridge: typeof ModCluster.MemoryReplicationBridge;
  readonly sendMeshExecutionFrame: typeof ModCluster.sendMeshExecutionFrame;
  readonly SessionReplicationManager: typeof ModCluster.SessionReplicationManager;
}

export interface MemoryRuntimePort {
  readonly exportReplicableMemories: typeof ModMemory.exportReplicableMemories;
  readonly ingestReplicatedMemory: typeof ModMemory.ingestReplicatedMemory;
  readonly ingestReplicatedTombstone: typeof ModMemory.ingestReplicatedTombstone;
}

export interface WorkflowsRuntimePort {
  readonly RemoteWorkerDisconnectedError: typeof ModWorkflows.RemoteWorkerDisconnectedError;
}

export interface KnowledgeRuntimePort {
  readonly TurnInjectionHistory: typeof ModKnowledge.TurnInjectionHistory;
  readonly buildTurnKnowledgeInjection: typeof ModKnowledge.buildTurnKnowledgeInjection;
}

export interface SkillsRuntimePort {
  readonly buildAvailableSkillsIndex: typeof ModSkills.buildAvailableSkillsIndex;
  readonly SkillsIndexDeltaTracker: typeof ModSkills.SkillsIndexDeltaTracker;
}

export interface CiWatchRuntimePort {
  readonly formatFailingCheckSummary: typeof ModCiWatch.formatFailingCheckSummary;
}

export interface OwnerProfileRuntimePort {
  readonly sanitizeLegacyProfileMarkdown: typeof ModOwnerProfile.sanitizeLegacyProfileMarkdown;
}

export interface DaemonOptInRuntimes {
  remoteAccess: RemoteAccessRuntimePort | null;
  cluster: ClusterRuntimePort | null;
  memory: MemoryRuntimePort | null;
  workflows: WorkflowsRuntimePort | null;
  knowledge: KnowledgeRuntimePort | null;
  skills: SkillsRuntimePort | null;
  ciWatch: CiWatchRuntimePort | null;
  ownerProfile: OwnerProfileRuntimePort | null;
}

export function createEmptyOptInRuntimes(): DaemonOptInRuntimes {
  return {
    remoteAccess: null,
    cluster: null,
    memory: null,
    workflows: null,
    knowledge: null,
    skills: null,
    ciWatch: null,
    ownerProfile: null,
  };
}
