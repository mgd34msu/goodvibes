import { requestJson } from './transport';

// ─── Hosted CLI Harnesses ────────────────────────────────────────────────────

export type HostedHarnessSelectionId =
  | 'native'
  | 'claude-code'
  | 'codex'
  | 'antigravity'
  | 'opencode'
  | 'acp';

export type HostedHarnessTransport =
  | 'native'
  | 'claude-agent-sdk'
  | 'codex-app-server'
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

/** Static baseline used before the first `harnesses.list` response lands. */
export const DEFAULT_HARNESS_OPTIONS: readonly HarnessOptionRecord[] = [
  { id: 'native', title: 'GoodVibes Native', transport: 'native', available: true },
  { id: 'claude-code', title: 'Claude Code', transport: 'claude-agent-sdk', available: false },
  { id: 'codex', title: 'Codex', transport: 'codex-app-server', available: false },
  { id: 'antigravity', title: 'Antigravity (agy)', transport: 'acp', available: false },
  { id: 'opencode', title: 'OpenCode', transport: 'opencode-http', available: false },
  { id: 'acp', title: 'ACP', transport: 'acp', available: false },
];

/**
 * List available interactive session harnesses (GoodVibes Native plus
 * locally discovered ToS-safe CLI harnesses) and the active selection for an
 * optional session.
 */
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

/**
 * Select or clear (`'native'`) the active hosted CLI harness for a session.
 */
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

export const harnessesClient = {
  list: listHarnesses,
  select: selectHarness,
};
