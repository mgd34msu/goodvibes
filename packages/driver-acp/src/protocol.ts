import type { ApprovalScope, RiskClass } from '@goodvibes/contracts';
import type { DriverTurnUsage } from '@goodvibes/driver-core';

/**
 * Core ACP JSON-RPC 2.0 protocol constants, option validation, permission outcome
 * selection (never widening one-shot approvals), chunk decoding, and usage mapping
 * lifted from `main@0793f5bee:platform/acp/protocol.ts`.
 */

export const ACP_PROTOCOL_VERSION = 1;
export const ACP_HANDSHAKE_TIMEOUT_MS = 15_000;
export const MAX_ACP_NDJSON_LINE_CHARS = 16 * 1024 * 1024;
export const ACP_CHILD_GRACE_MS = 250;
export const ACP_CHILD_FORCED_EXIT_MS = 5_000;
export const MAX_ACP_OUTPUT_BYTES = 64 * 1024;

export type AcpPermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: AcpPermissionOptionKind;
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
    out.push({ optionId, name, kind: kind as AcpPermissionOptionKind });
  }
  return out;
}

/**
 * Select the exact ACP permission outcome for a GoodVibes decision:
 * - Approved + remembered (`scope === 'session' | 'workspace' | 'always'`): prefers `'allow_always'`, falls back to `'allow_once'`.
 * - Approved one-shot (`scope === 'once'`): ONLY `'allow_once'` (NEVER widens one-shot approval to `'allow_always'`!).
 * - Denied + remembered: prefers `'reject_always'`, falls back to `'reject_once'`.
 * - Denied one-shot: ONLY `'reject_once'`.
 * - If duplicate options share the chosen kind, or no matching option exists, fails closed with `{ outcome: { outcome: 'cancelled' } }`.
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
    const matches = options.filter((o) => o.kind === kind);
    if (matches.length === 1) {
      return { outcome: { outcome: 'selected', optionId: matches[0]!.optionId } };
    }
    if (matches.length > 1) {
      // Ambiguous duplicate options of the same kind -> fail closed
      return { outcome: { outcome: 'cancelled' } };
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
    for (const key of ['text', 'message', 'error', 'content', 'output', 'stderr', 'stdout', 'result']) {
      if (Object.hasOwn(rec, key)) {
        visit(rec[key], depth + 1);
        if (length >= maxChars) break;
      }
    }
  };
  visit(value, 0);
  return chunks.join('');
}

/** Map ACP usage payloads (`cachedReadTokens`/`cachedWriteTokens`) onto `DriverTurnUsage`. */
export function mapAcpUsage(raw: unknown): DriverTurnUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, unknown>;
  const inputTokens = typeof u['inputTokens'] === 'number'
    ? u['inputTokens']
    : typeof u['input_tokens'] === 'number'
      ? u['input_tokens']
      : 0;
  const outputTokens = typeof u['outputTokens'] === 'number'
    ? u['outputTokens']
    : typeof u['output_tokens'] === 'number'
      ? u['output_tokens']
      : 0;
  const cacheReadTokens = typeof u['cachedReadTokens'] === 'number'
    ? u['cachedReadTokens']
    : typeof u['cacheReadTokens'] === 'number'
      ? u['cacheReadTokens']
      : typeof u['cache_read_input_tokens'] === 'number'
        ? u['cache_read_input_tokens']
        : undefined;
  const costUsd = typeof u['costUsd'] === 'number' ? u['costUsd'] : undefined;
  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === undefined && costUsd === undefined) {
    return undefined;
  }
  return {
    inputTokens,
    outputTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

/** Map ACP `toolCall.kind` onto GoodVibes `RiskClass`. */
export function mapAcpKindToRiskClass(acpKind?: string): RiskClass {
  switch ((acpKind ?? '').toLowerCase()) {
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
    default:
      return 'exec';
  }
}
