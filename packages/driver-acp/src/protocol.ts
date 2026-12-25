import type { ApprovalScope, RiskClass } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import type { DriverTurnUsage } from '@goodvibes/driver-core';

/**
 * Core ACP JSON-RPC 2.0 protocol constants, option validation, permission outcome
 * selection, chunk decoding, and usage mapping
 * lifted from `main@0793f5bee:platform/acp/protocol.ts`.
 */

/** What GoodVibes speaks when it is the agent itself. */
export const ACP_PROTOCOL_VERSION = 1;
export const ACP_HANDSHAKE_TIMEOUT_MS = 15_000;
/** A sign-in may have to be finished by a person in a browser. */
export const ACP_SIGN_IN_TIMEOUT_MS = 5 * 60_000;
/** JSON-RPC error code an agent answers with when it needs a sign-in. */
export const ACP_AUTH_REQUIRED_CODE = -32000;

/** An error the agent answered a request with, keeping its code and what it says beside its message. */
export class AcpRequestError extends Error {
  constructor(message: string, readonly code?: number, readonly details?: string) {
    super(message);
  }
}

/** What every agent is offered. It answers with the version it knows. */
const OFFERED_PROTOCOL_VERSION = 2;

/**
 * The opening message. An agent that knows version 2 reads `info` and `capabilities`; every other one
 * reads `clientInfo` and `clientCapabilities`, so the message carries both.
 */
export function acpInitializeParams(input: {
  readonly version: string;
  readonly readsFiles: boolean;
  readonly promptSuggestions: boolean;
}): Record<string, unknown> {
  const info = { name: 'goodvibes', title: 'GoodVibes', version: input.version };
  const elicitation = { form: {} };
  const suggestions = input.promptSuggestions ? { promptSuggestions: {} } : {};
  return {
    protocolVersion: OFFERED_PROTOCOL_VERSION,
    info,
    capabilities: { ...(input.promptSuggestions ? { session: suggestions } : {}), elicitation },
    clientInfo: info,
    clientCapabilities: {
      fs: { readTextFile: input.readsFiles, writeTextFile: false },
      terminal: false,
      session: { ...suggestions, notices: {}, compaction: {} },
      elicitation,
    },
  };
}

/** The opening message to an agent that is only to be signed in or out. */
export function acpSignInInitializeParams(): Record<string, unknown> {
  const info = { name: 'goodvibes', title: 'GoodVibes', version: GOODVIBES_VERSION };
  const capabilities = { auth: { terminal: true }, elicitation: { url: {} } };
  return {
    protocolVersion: OFFERED_PROTOCOL_VERSION,
    info,
    capabilities,
    clientInfo: info,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, ...capabilities },
  };
}

export const MAX_ACP_NDJSON_LINE_CHARS = 16 * 1024 * 1024;
export const ACP_CHILD_GRACE_MS = 250;
export const ACP_CHILD_FORCED_EXIT_MS = 5_000;
export const MAX_ACP_OUTPUT_BYTES = 4 * 1024 * 1024;

export type AcpPermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: AcpPermissionOptionKind;
  /** What the agent wants the user to know before this answer is chosen. */
  readonly warning?: string | undefined;
}

const MAX_WARNING_CHARS = 512;

/** Antigravity explains with an answer what allowing it for good opens up. */
function optionWarning(option: Readonly<Record<string, unknown>>): string | undefined {
  const warning = asRecord(asRecord(option['_meta'])?.['agy.security.warning']);
  const said = [warning?.['message'], warning?.['title']].find((part) => typeof part === 'string' && part.trim() !== '');
  return typeof said === 'string' ? said.trim().slice(0, MAX_WARNING_CHARS) : undefined;
}

export const PERMISSION_OPTIONS: readonly AcpPermissionOption[] = [
  { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
  { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
  { optionId: 'reject-always', name: 'Reject always', kind: 'reject_always' },
];

const VALID_OPTION_KINDS = new Set<string>(['allow_once', 'allow_always', 'reject_once', 'reject_always']);

export type AcpPermissionResponseResult =
  | { readonly outcome: { readonly outcome: 'selected'; readonly optionId: string } }
  | { readonly outcome: { readonly outcome: 'cancelled' } };

/** Validate that `options` is a non-empty array of well-formed permission options with unique `optionId`s. */
export function wellFormedPermissionOptions(raw: unknown): AcpPermissionOption[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const seenIds = new Set<string>();
  const out: AcpPermissionOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const rec = item as Record<string, unknown>;
    const optionId = typeof rec['optionId'] === 'string' ? rec['optionId'].trim() : '';
    const kind = typeof rec['kind'] === 'string' ? rec['kind'] : '';
    const name = typeof rec['name'] === 'string' ? rec['name'] : optionId;
    if (!optionId || !VALID_OPTION_KINDS.has(kind) || seenIds.has(optionId)) {
      return null;
    }
    seenIds.add(optionId);
    const warning = optionWarning(rec);
    out.push({ optionId, name, kind: kind as AcpPermissionOptionKind, ...(warning && { warning }) });
  }
  return out;
}

/** The approvals the agent's options can carry out: once for `allow_once`, the session for `allow_always`. */
export function permissionScopesFor(options: readonly AcpPermissionOption[]): ApprovalScope[] {
  return [
    ...(options.some((o) => o.kind === 'allow_once') ? ['once' as const] : []),
    ...(options.some((o) => o.kind === 'allow_always') ? ['session' as const] : []),
  ];
}

/**
 * Select the exact ACP permission outcome for an answer:
 * - Approved once: ONLY `'allow_once'`; approved for longer: `'allow_always'`, else `'allow_once'`.
 * - Denied + remembered: prefers `'reject_always'`, falls back to `'reject_once'`.
 * - Denied one-shot: ONLY `'reject_once'`.
 * - Of several options of one kind the first is taken; with none it is `'cancelled'`.
 */
export function permissionOutcomeFor(
  options: readonly AcpPermissionOption[],
  decision: { readonly approved: boolean; readonly scope?: ApprovalScope | undefined },
): AcpPermissionResponseResult {
  const remembered = decision.scope !== undefined && decision.scope !== 'once';
  const preference: readonly AcpPermissionOptionKind[] = decision.approved
    ? (remembered ? ['allow_always', 'allow_once'] : ['allow_once'])
    : (remembered ? ['reject_always', 'reject_once'] : ['reject_once']);

  for (const kind of preference) {
    const match = options.find((o) => o.kind === kind);
    if (match) {
      return { outcome: { outcome: 'selected', optionId: match.optionId } };
    }
  }
  return { outcome: { outcome: 'cancelled' } };
}

/** Map a client's ACP `session/request_permission` response back to a GoodVibes `{ approved, scope }` decision. */
export function mapPermissionOutcome(
  responseResult: unknown,
  sentOptions: readonly AcpPermissionOption[] = PERMISSION_OPTIONS,
): { readonly approved: boolean; readonly scope: ApprovalScope } {
  if (!responseResult || typeof responseResult !== 'object') {
    return { approved: false, scope: 'once' };
  }
  const outcome = (responseResult as { outcome?: unknown }).outcome;
  if (!outcome || typeof outcome !== 'object') {
    return { approved: false, scope: 'once' };
  }
  const o = outcome as { outcome?: unknown; optionId?: unknown };
  if (o.outcome !== 'selected' || typeof o.optionId !== 'string') {
    return { approved: false, scope: 'once' };
  }
  const matched = sentOptions.find((opt) => opt.optionId === o.optionId);
  if (!matched) {
    return { approved: false, scope: 'once' };
  }
  switch (matched.kind) {
    case 'allow_once':
      return { approved: true, scope: 'once' };
    case 'allow_always':
      return { approved: true, scope: 'session' };
    case 'reject_always':
      return { approved: false, scope: 'session' };
    case 'reject_once':
    default:
      return { approved: false, scope: 'once' };
  }
}

export function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** The first of an agent's suggestions for the next message that is text alone; empty when there is none. */
export function acpSuggestedPrompt(suggestions: unknown): string {
  for (const suggestion of Array.isArray(suggestions) ? suggestions : []) {
    const blocks = asRecord(suggestion)?.['prompt'];
    if (!Array.isArray(blocks) || !blocks.every((block) => asRecord(block)?.['type'] === 'text')) continue;
    return messageChunkText({ content: blocks });
  }
  return '';
}

/** Extract text from an ACP `agent_message_chunk` or `agent_thought_chunk` update (single ContentBlock or array). */
export function messageChunkText(update: Record<string, unknown>): string {
  const content = update['content'];
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string'
        ? (block as { text: string }).text
        : ''))
      .join('');
  }
  if (content && typeof content === 'object' && typeof (content as { text?: unknown }).text === 'string') {
    return (content as { text: string }).text;
  }
  if (typeof update['text'] === 'string') return update['text'];
  return '';
}

/** Recursively extract plain text from ACP tool call `error`, `content`, or `rawOutput` payloads. */
export function extractAcpPlainText(value: unknown, maxChars = 8_192): string {
  const chunks: string[] = [];
  let length = 0;
  const visit = (node: unknown, depth: number): void => {
    if (length >= maxChars || depth > 5 || node === null || node === undefined) return;
    if (typeof node === 'string') {
      const trimmed = node.trim();
      if (!trimmed) return;
      const sep = chunks.length > 0 ? '\n' : '';
      const remaining = maxChars - length - sep.length;
      if (remaining <= 0) return;
      const slice = trimmed.length <= remaining ? trimmed : trimmed.slice(0, remaining);
      if (slice) {
        if (sep) {
          chunks.push(sep);
          length += sep.length;
        }
        chunks.push(slice);
        length += slice.length;
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item, depth + 1);
        if (length >= maxChars) break;
      }
      return;
    }
    if (typeof node !== 'object') return;
    const rec = node as Record<string, unknown>;
    for (const key of ['text', 'message', 'error', 'content', 'output', 'combinedOutput', 'combined_output', 'stderr', 'stdout', 'result']) {
      if (Object.hasOwn(rec, key)) {
        visit(rec[key], depth + 1);
        if (length >= maxChars) break;
      }
    }
  };
  visit(value, 0);
  return chunks.join('');
}

/** The stop reasons with which a reply is not whole, in words. */
const CUT_SHORT: ReadonlyMap<string, string> = new Map([
  ['refusal', 'The agent would not answer this message and leaves it out of the conversation.'],
  ['max_tokens', 'The reply breaks off here: it became longer than the model may write.'],
  ['max_turn_requests', 'The agent broke off here: it has used up the steps it may take for one message.'],
]);

export function acpUnfinishedReason(stopReason: string): string | undefined {
  return CUT_SHORT.get(stopReason);
}

/**
 * Map ACP usage payloads (`cachedReadTokens`/`cachedWriteTokens`) onto `DriverTurnUsage`, whose input
 * tokens include the cached ones. `countsCachedApart`: the agent's do not.
 */
export function mapAcpUsage(raw: unknown, countsCachedApart = false): DriverTurnUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, unknown>;
  const nonNegFinite = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
  const inputTokens = nonNegFinite(u['inputTokens']) ?? nonNegFinite(u['input_tokens']) ?? 0;
  const outputTokens = nonNegFinite(u['outputTokens']) ?? nonNegFinite(u['output_tokens']) ?? 0;
  const cacheReadTokens =
    nonNegFinite(u['cachedReadTokens'])
    ?? nonNegFinite(u['cacheReadTokens'])
    ?? nonNegFinite(u['cache_read_input_tokens']);
  const cacheWriteTokens = nonNegFinite(u['cachedWriteTokens']);
  const thinkingTokens = nonNegFinite(u['thoughtTokens']);
  const costUsd = nonNegFinite(u['costUsd']);
  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === undefined && costUsd === undefined) {
    return undefined;
  }
  return {
    inputTokens: inputTokens + (countsCachedApart ? (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0) : 0),
    outputTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

const COUNTS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'thinkingTokens', 'costUsd'] as const;

/** What a turn has used with one more of its prompts. A number no prompt has named stays unnamed. */
export function usageWithPrompt(turn: DriverTurnUsage | undefined, prompt: DriverTurnUsage): DriverTurnUsage {
  const together = { ...prompt };
  for (const name of COUNTS) {
    const before = turn?.[name];
    if (before !== undefined) together[name] = before + (prompt[name] ?? 0);
  }
  return together;
}

const FIRST_TAKING_PROMPTS_WHILE_BUSY = '1.5.0';

/** An older Antigravity only looks at a second prompt once it is done with the first. */
export function antigravityTakesPromptsWhileBusy(version: unknown): boolean {
  const named = typeof version === 'string' ? /^(?:v|agy_acp_server_)?(\d+\.\d+)/.exec(version.trim())?.[1] : undefined;
  return named !== undefined && Bun.semver.order(`${named}.0`, FIRST_TAKING_PROMPTS_WHILE_BUSY) >= 0;
}

/** Map ACP `toolCall.kind` onto GoodVibes `RiskClass`. */
export function mapAcpKindToRiskClass(acpKind?: string): RiskClass {
  switch ((acpKind ?? '').trim().toLowerCase()) {
    case 'read':
    case 'search':
    case 'think':
      return 'read';
    case 'fetch':
      return 'network';
    case 'edit':
    case 'delete':
    case 'move':
      return 'write';
    case 'execute':
      return 'exec';
    default:
      // Unrecognized/missing ACP tool kinds MUST NOT fast-path as read-only `'exec'`.
      return 'write';
  }
}
