import { requestJson } from './transport';

// ─── Hosted CLI Harnesses ────────────────────────────────────────────────────

export type HostedHarnessId =
  | 'claude-code'
  | 'codex'
  | 'antigravity'
  | 'muse'
  | 'opencode'
  | 'acp';

export type HostedHarnessSelectionId = 'native' | HostedHarnessId;

export type HostedHarnessTransport =
  | 'native'
  | 'claude-agent-sdk'
  | 'claude-cli'
  | 'codex-app-server'
  | 'muse-msp'
  | 'opencode-http'
  | 'acp';

export interface HarnessOptionRecord {
  readonly id: HostedHarnessSelectionId;
  readonly title: string;
  readonly transport: HostedHarnessTransport;
  readonly available: boolean;
  readonly binaryPath?: string;
  readonly setupNote?: string;
}

export interface HarnessesListResult {
  readonly harnesses: readonly HarnessOptionRecord[];
  readonly activeHarness: HostedHarnessSelectionId;
  readonly sessionId?: string;
}

export interface HarnessesSelectResult {
  readonly sessionId: string;
  readonly harness: HostedHarnessSelectionId;
  readonly previousHarness: HostedHarnessSelectionId;
  readonly available: boolean;
  readonly binaryPath?: string;
}

export interface HarnessAuthMethodSpec {
  readonly id: string;
  readonly name: string;
  readonly description: string;
}

export interface HarnessAuthFlowSnapshot {
  readonly flowId: string;
  readonly harnessId: HostedHarnessId;
  readonly profileId: string;
  readonly methodId: string;
  readonly phase: 'idle' | 'starting' | 'waiting' | 'verifying' | 'succeeded' | 'failed' | 'cancelled';
  readonly authorizationUrl?: string;
  readonly acceptsCode: boolean;
  readonly message?: string;
  readonly expiresAt?: string;
}

export interface HarnessAuthAccountInfo {
  readonly email?: string;
  readonly subscriptionType?: string;
  readonly planLabel?: string;
  readonly tokenSource?: string;
  readonly apiKeySource?: string;
}

export interface HarnessAuthStatusResult {
  readonly harnessId: HostedHarnessId;
  readonly profileId: string;
  readonly loggedIn: boolean;
  readonly available: boolean;
  readonly binaryPath?: string;
  readonly account?: HarnessAuthAccountInfo;
  readonly authMethods: readonly HarnessAuthMethodSpec[];
  readonly activeFlow?: HarnessAuthFlowSnapshot;
  readonly message?: string;
}

export interface HarnessUsageWindow {
  readonly id: string;
  readonly kind: 'session' | 'weekly' | 'spend' | 'other';
  readonly label: string;
  readonly usedPercent: number;
  readonly resetsAt?: string;
  readonly windowDurationMins?: number;
}

export interface HarnessUsageLimitsResult {
  readonly harnessId: HostedHarnessId;
  readonly profileId: string;
  readonly checkedAt: string;
  readonly windows: readonly HarnessUsageWindow[];
  readonly unavailableReason?: 'unsupported' | 'unauthenticated' | 'probeFailed';
  readonly message?: string;
}

export interface HarnessDiscoveredModel {
  readonly id: string;
  readonly resolvedModel?: string;
  readonly name: string;
  readonly description?: string;
  readonly isDefault?: boolean;
  readonly effortLevels?: readonly string[];
  readonly defaultEffort?: string;
}

export interface HarnessModelsResult {
  readonly harnessId: HostedHarnessId;
  readonly profileId: string;
  readonly models: readonly HarnessDiscoveredModel[];
}

/** Static baseline used before the first `harnesses.list` response lands. */
export const DEFAULT_HARNESS_OPTIONS: readonly HarnessOptionRecord[] = [
  { id: 'native', title: 'GoodVibes Native', transport: 'native', available: true },
  { id: 'claude-code', title: 'Claude Code', transport: 'claude-agent-sdk', available: false },
  { id: 'codex', title: 'Codex', transport: 'codex-app-server', available: false },
  { id: 'muse', title: 'Muse Code', transport: 'muse-msp', available: false },
  { id: 'opencode', title: 'OpenCode', transport: 'opencode-http', available: false },
  { id: 'acp', title: 'ACP', transport: 'acp', available: false },
];

export function listHarnesses(
  sessionId?: string,
  signal?: AbortSignal,
): Promise<HarnessesListResult> {
  const body = sessionId && sessionId.trim().length > 0 ? { sessionId: sessionId.trim() } : {};
  return requestJson<HarnessesListResult>('/api/control-plane/methods/harnesses.list/invoke', {
    method: 'POST',
    body: { body },
    signal,
  });
}

export function selectHarness(
  sessionId: string,
  harness: HostedHarnessSelectionId,
  signal?: AbortSignal,
): Promise<HarnessesSelectResult> {
  return requestJson<HarnessesSelectResult>('/api/control-plane/methods/harnesses.select/invoke', {
    method: 'POST',
    body: { body: { sessionId, harness } },
    signal,
    explicitUserRequest: true,
  });
}

export function getHarnessAuthStatus(
  harness: HostedHarnessId,
  profileId?: string,
  signal?: AbortSignal,
): Promise<HarnessAuthStatusResult> {
  const body = profileId ? { harness, profileId } : { harness };
  return requestJson<HarnessAuthStatusResult>('/api/control-plane/methods/harnesses.auth.status/invoke', {
    method: 'POST',
    body: { body },
    signal,
  });
}

export function startHarnessAuth(
  harness: 'claude-code' | 'antigravity',
  options: { readonly methodId?: string; readonly profileId?: string; readonly sameMachine?: boolean } = {},
  signal?: AbortSignal,
): Promise<HarnessAuthFlowSnapshot> {
  return requestJson<HarnessAuthFlowSnapshot>('/api/control-plane/methods/harnesses.auth.start/invoke', {
    method: 'POST',
    body: { body: { harness, ...options } },
    signal,
    explicitUserRequest: true,
  });
}

export function submitHarnessAuthCode(
  harness: 'claude-code' | 'antigravity',
  flowId: string,
  code: string,
  profileId?: string,
  signal?: AbortSignal,
): Promise<HarnessAuthFlowSnapshot> {
  const body = profileId ? { harness, flowId, code, profileId } : { harness, flowId, code };
  return requestJson<HarnessAuthFlowSnapshot>('/api/control-plane/methods/harnesses.auth.submitCode/invoke', {
    method: 'POST',
    body: { body },
    signal,
    explicitUserRequest: true,
  });
}

export function cancelHarnessAuth(
  harness: 'claude-code' | 'antigravity',
  flowId?: string,
  profileId?: string,
  signal?: AbortSignal,
): Promise<{ readonly cancelled: boolean }> {
  const body: Record<string, unknown> = { harness };
  if (flowId) body.flowId = flowId;
  if (profileId) body.profileId = profileId;
  return requestJson<{ readonly cancelled: boolean }>('/api/control-plane/methods/harnesses.auth.cancel/invoke', {
    method: 'POST',
    body: { body },
    signal,
    explicitUserRequest: true,
  });
}

export function logoutHarnessAuth(
  harness: 'claude-code' | 'antigravity',
  profileId?: string,
  signal?: AbortSignal,
): Promise<{ readonly ok: boolean; readonly message: string }> {
  const body = profileId ? { harness, profileId } : { harness };
  return requestJson<{ readonly ok: boolean; readonly message: string }>('/api/control-plane/methods/harnesses.auth.logout/invoke', {
    method: 'POST',
    body: { body },
    signal,
    explicitUserRequest: true,
  });
}

export function getHarnessUsage(
  harness: HostedHarnessId,
  options: { readonly profileId?: string; readonly forceRefresh?: boolean } = {},
  signal?: AbortSignal,
): Promise<HarnessUsageLimitsResult> {
  return requestJson<HarnessUsageLimitsResult>('/api/control-plane/methods/harnesses.usage/invoke', {
    method: 'POST',
    body: { body: { harness, ...options } },
    signal,
  });
}

export function getHarnessModels(
  harness: HostedHarnessId,
  options: { readonly profileId?: string; readonly forceRefresh?: boolean } = {},
  signal?: AbortSignal,
): Promise<HarnessModelsResult> {
  return requestJson<HarnessModelsResult>('/api/control-plane/methods/harnesses.models/invoke', {
    method: 'POST',
    body: { body: { harness, ...options } },
    signal,
  });
}

export const harnessesClient = {
  list: listHarnesses,
  select: selectHarness,
  authStatus: getHarnessAuthStatus,
  authStart: startHarnessAuth,
  authSubmitCode: submitHarnessAuthCode,
  authCancel: cancelHarnessAuth,
  authLogout: logoutHarnessAuth,
  usage: getHarnessUsage,
  models: getHarnessModels,
};
