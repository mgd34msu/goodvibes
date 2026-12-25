import type { OneUseSecretPromptRecord, SessionEvent } from '@goodvibes/contracts';
import { sanitizeDisplayText } from './ansi-sanitize.ts';
import type { SecretPromptRow, TerminalEvent } from './compositor.ts';
import {
  appendTextToTranscript,
  showNote,
  type TuiSessionActions,
  type TuiSessionState,
} from './tui-state.ts';
import { deleteLastCodePoint } from './width.ts';

// ---------------------------------------------------------------------------
// Masked Hidden-Echo Secret Prompt Handler
// ---------------------------------------------------------------------------

export interface SecretPromptRpcClient {
  call<TResult = unknown>(method: string, params?: Record<string, unknown>): Promise<TResult>;
}

export interface ActiveSecretPromptBuffer {
  readonly prompt: OneUseSecretPromptRecord;
  /** Ephemeral in-memory input buffer — NEVER echoed to terminal or logged. */
  draft: string;
  submitting: boolean;
  /** Set when the prompt ended elsewhere while the person was in the field: what they still type must not reach the message. */
  over?: string | undefined;
}

export interface SecretPromptQueueState {
  readonly queue: OneUseSecretPromptRecord[];
  active: ActiveSecretPromptBuffer | null;
  /** Whether the person went to the field. Until they do, their keys belong to the message. */
  inField: boolean;
}

const secretPromptStatesByTui = new WeakMap<TuiSessionState, SecretPromptQueueState>();

function getOrCreateQueueState(tui: TuiSessionState): SecretPromptQueueState {
  let st = secretPromptStatesByTui.get(tui);
  if (!st) {
    st = { queue: [], active: null, inField: false };
    secretPromptStatesByTui.set(tui, st);
  }
  return st;
}

function sanitizePromptMetadata(prompt: OneUseSecretPromptRecord): OneUseSecretPromptRecord {
  return {
    id: prompt.id,
    sessionId: prompt.sessionId,
    ...(prompt.turnId !== undefined ? { turnId: prompt.turnId } : {}),
    label: prompt.label,
    ...(prompt.description !== undefined ? { description: prompt.description } : {}),
    ...(prompt.allowedToolName !== undefined ? { allowedToolName: prompt.allowedToolName } : {}),
    ...(prompt.allowedHost !== undefined ? { allowedHost: prompt.allowedHost } : {}),
    status: prompt.status,
    expiresAt: prompt.expiresAt,
    createdAt: prompt.createdAt,
    ...(prompt.resolvedAt !== undefined ? { resolvedAt: prompt.resolvedAt } : {}),
  };
}

/** What the row over the message box shows of the asked-for secret: never what was typed, only dots for it. */
export function getSecretPromptRow(tui: TuiSessionState): SecretPromptRow | undefined {
  const st = secretPromptStatesByTui.get(tui);
  if (!st?.active) return undefined;
  const { prompt, draft, submitting, over } = st.active;
  const label = sanitizeDisplayText(prompt.label);
  const fieldKey = (tui.keybindings.getBindings('secret.field')[0] ?? 'ctrl+s').toLowerCase();
  if (over) return { title: label, text: over, controls: [{ id: 'back', key: 'esc', label: 'back to your message' }], inField: true };
  if (submitting) return { title: label, text: '…', controls: [], inField: true };
  if (st.inField) {
    return {
      title: label,
      text: draft ? '•'.repeat(Math.min([...draft].length, 32)) : '',
      controls: [
        { id: 'send', key: 'enter', label: 'send' },
        { id: 'cancel', key: 'esc', label: 'cancel' },
        { id: 'back', key: fieldKey, label: 'back' },
      ],
      inField: true,
    };
  }
  const about = [
    prompt.description ?? '',
    prompt.allowedToolName ? `only for ${prompt.allowedToolName}` : '',
    prompt.allowedHost ? `only for ${prompt.allowedHost}` : '',
  ].filter(Boolean).map(sanitizeDisplayText).join(' · ');
  return {
    title: 'Secret wanted',
    text: about ? `${label} · ${about}` : label,
    controls: [{ id: 'field', key: fieldKey, label: 'type it' }],
    inField: false,
  };
}

/**
 * Return the active masked secret prompt (metadata only — never returns draft text) for a TUI session.
 */
export function getActiveTuiSecretPrompt(tui: TuiSessionState): {
  readonly prompt: OneUseSecretPromptRecord;
  readonly enteredLength: number;
  readonly submitting: boolean;
} | null {
  const st = secretPromptStatesByTui.get(tui);
  if (!st?.active) return null;
  return {
    prompt: st.active.prompt,
    enteredLength: [...st.active.draft].length,
    submitting: st.active.submitting,
  };
}

function promoteNextPrompt(st: SecretPromptQueueState): void {
  if (st.active) return;
  st.inField = false;
  const next = st.queue.shift();
  if (next) st.active = { prompt: next, draft: '', submitting: false };
}

// ---------------------------------------------------------------------------
// MCP Apps `ui://` Text Fallback for CLI / TUI
// ---------------------------------------------------------------------------

/**
 * Parse an MCP server name from a registered daemon tool name:
 * supports `mcp:<serverName>:<tool>`, `mcp__<serverName>__<tool>`, and `mcp_<serverName>_<tool>`.
 */
export function parseMcpServerNameFromToolName(toolName: string): string {
  const trimmed = toolName.trim();
  const colonMatch = /^mcp:([^:]+):/.exec(trimmed);
  if (colonMatch?.[1]) return colonMatch[1];
  const doubleUnderscoreMatch = /^mcp__([^_]+)__/.exec(trimmed);
  if (doubleUnderscoreMatch?.[1]) return doubleUnderscoreMatch[1];
  const singleUnderscoreMatch = /^mcp_([^_]+)_/.exec(trimmed);
  if (singleUnderscoreMatch?.[1]) return singleUnderscoreMatch[1];
  return trimmed;
}

/**
 * Extract a valid `ui://...` MCP App resource URI from tool result text.
 */
export function extractMcpAppUiUri(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const match = /\b(ui:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+)\b/.exec(text);
  const uri = match?.[1]?.trim();
  if (!uri || uri.includes('..') || /[\x00-\x1f\x7f\s]/.test(uri)) return undefined;
  return uri;
}

/**
 * Strip HTML/script markup and ANSI sequences into clean bounded plain text for terminal display.
 */
export function stripHtmlToPlainText(raw: string, maxChars = 1_200): string {
  const withoutScripts = raw
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return sanitizeDisplayText(withoutScripts).slice(0, maxChars);
}

/**
 * Format a concise CLI/TUI text fallback block for MCP tools referencing `ui://` resources.
 */
export function formatMcpAppTextFallback(opts: {
  readonly serverId: string;
  readonly resourceUri: string;
  readonly previewText?: string | undefined;
}): string {
  const safeServer = sanitizeDisplayText(opts.serverId);
  const safeUri = sanitizeDisplayText(opts.resourceUri);
  const lines = [
    `[MCP App UI Fallback] server=${safeServer} uri=${safeUri}`,
    '  Interactive ui:// sandboxed iframe is available in WebUI/Desktop; terminal shows read-only text fallback.',
  ];
  if (opts.previewText) {
    const cleanPreview = stripHtmlToPlainText(opts.previewText, 600);
    if (cleanPreview) {
      lines.push(`  Preview: ${cleanPreview}`);
    }
  }
  return lines.join('\n');
}

/**
 * Fetch an MCP App `ui://` resource via `mcp.apps.readResource` and render a clean plain-text fallback.
 */
export async function inspectMcpAppResourceFallback(
  client: SecretPromptRpcClient,
  opts: {
    readonly serverId: string;
    readonly resourceUri: string;
    readonly sessionId?: string | undefined;
  },
): Promise<string> {
  const res = await client.call<{
    readonly contents?: ReadonlyArray<{ readonly text?: string | undefined; readonly mimeType?: string | undefined }>;
  }>('mcp.apps.readResource', {
    serverName: opts.serverId,
    uri: opts.resourceUri,
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
  });
  const firstText = Array.isArray(res?.contents)
    ? res.contents.map((c) => c.text).find((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : undefined;
  return formatMcpAppTextFallback({
    serverId: opts.serverId,
    resourceUri: opts.resourceUri,
    previewText: firstText,
  });
}

// ---------------------------------------------------------------------------
// TUI Session Loop Integration Hooks
// ---------------------------------------------------------------------------

/** Whether what is typed goes into the hidden field. A window or the search over it has the keys first. */
export function isInSecretField(tui: TuiSessionState): boolean {
  const st = secretPromptStatesByTui.get(tui);
  return Boolean(st?.active && st.inField) && !tui.modal && !tui.activeWorkspaceModal && !tui.search.active;
}

/** Go between the message and the hidden field. What stands in either of them stays. */
function switchSecretField(st: SecretPromptQueueState, actions: TuiSessionActions): void {
  if (st.active?.over) {
    st.active = null;
    promoteNextPrompt(st);
  } else {
    st.inField = !st.inField;
  }
  actions.renderNow();
}

/** A click on one of the controls in the row of the asked-for secret. */
export function clickSecretPrompt(tui: TuiSessionState, actions: TuiSessionActions, control: string): void {
  const st = secretPromptStatesByTui.get(tui);
  if (!st?.active || st.active.submitting) return;
  if (control === 'field' || control === 'back') switchSecretField(st, actions);
  else handleTuiSecretPromptInput(tui, actions, { kind: 'key', name: control === 'send' ? 'return' : 'escape' });
}

/**
 * Take the keys and pastes that are meant for the hidden field: the key that goes to it and back, and
 * everything while the person is in it. Returns `true` if handled, so that nothing of it reaches the
 * message or the screen.
 */
export function handleTuiSecretPromptInput(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  ev: TerminalEvent,
): boolean {
  const st = secretPromptStatesByTui.get(tui);
  if (!st?.active) return false;
  if (ev.kind !== 'key' && ev.kind !== 'paste') return false;
  if (tui.modal || tui.activeWorkspaceModal || tui.search.active) return false;
  const current = st.active;
  if (ev.kind === 'key' && !current.submitting && tui.keybindings.isBoundTo(ev, 'secret.field')) {
    switchSecretField(st, actions);
    return true;
  }
  if (!st.inField) return false;
  if (current.submitting) return true;
  if (current.over) {
    if (ev.kind === 'key' && (ev.name === 'escape' || ev.name === 'enter' || ev.name === 'return')) switchSecretField(st, actions);
    return true;
  }

  if (ev.kind === 'paste') {
    const cleanPaste = ev.text.replace(/[\r\n\x00-\x1f\x7f]/g, '');
    if (cleanPaste.length > 0) {
      current.draft += cleanPaste;
      actions.renderNow();
    }
    return true;
  }

  if (ev.name === 'escape' || (ev.ctrl && ev.name.toLowerCase() === 'c')) {
    current.submitting = true;
    current.draft = '';
    const promptId = current.prompt.id;
    const label = current.prompt.label;
    void tui.client.call('secretPrompt.cancel', { promptId }).catch(() => {}).finally(() => {
      if (st.active?.prompt.id === promptId) st.active = null;
      promoteNextPrompt(st);
      actions.setTransientStatus(`Cancelled secret prompt "${sanitizeDisplayText(label)}"`, 3_000);
      actions.renderNow();
    });
    return true;
  }

  if (ev.name === 'enter' || ev.name === 'return') {
    if (!current.draft) {
      actions.setTransientStatus('Type the secret first, or press Esc to cancel', 4_000);
      return true;
    }
    current.submitting = true;
    const promptId = current.prompt.id;
    const label = current.prompt.label;
    const valueToSend = current.draft;
    current.draft = '';
    void tui.client.call('secretPrompt.submit', { promptId, value: valueToSend })
      .then(() => {
        if (st.active?.prompt.id === promptId) st.active = null;
        promoteNextPrompt(st);
        actions.setTransientStatus(`Sent the secret "${sanitizeDisplayText(label)}"`, 3_000);
        actions.renderNow();
      })
      .catch((err) => {
        current.submitting = false;
        const msg = err instanceof Error ? err.message : String(err);
        actions.setTransientStatus(`The secret wasn't sent: ${sanitizeDisplayText(msg)}`, 5_000);
        actions.renderNow();
      });
    return true;
  }

  if (ev.name === 'backspace') {
    current.draft = deleteLastCodePoint(current.draft);
    actions.renderNow();
    return true;
  }

  if (!ev.ctrl && !ev.alt && ev.char && !/[\r\n\x00-\x1f\x7f]/.test(ev.char)) {
    current.draft += ev.char;
    actions.renderNow();
    return true;
  }

  return true;
}

/**
 * Handle interactive session-control daemon events in TUI:
 * - `secret_prompt.requested` / `secret_prompt.resolved`
 * - `turn.suspended` / `turn.resumed` / `signal.delivered`
 * - `turn.tool_result` containing an MCP Apps `ui://` URI (appends clean text fallback notice)
 */
export function handleTuiSessionControlEvent(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  event: SessionEvent,
  noteId?: string,
): boolean {
  if (event.type === 'secret_prompt.requested') {
    const st = getOrCreateQueueState(tui);
    const clean = sanitizePromptMetadata(event.prompt);
    if (clean.status !== 'pending') return true;
    if (st.active?.prompt.id !== clean.id && !st.queue.some((q) => q.id === clean.id)) {
      st.queue.push(clean);
      appendTextToTranscript(tui, `[Secret wanted] ${sanitizeDisplayText(clean.label)}`);
    }
    promoteNextPrompt(st);
    actions.renderNow();
    return true;
  }

  if (event.type === 'secret_prompt.resolved') {
    const st = secretPromptStatesByTui.get(tui);
    if (st) {
      if (st.active?.prompt.id === event.promptId) {
        st.active.draft = '';
        if (st.inField && !st.active.submitting) {
          st.active.over = event.status === 'submitted' ? 'given somewhere else' : event.status === 'expired' ? 'the time ran out' : 'no longer wanted';
        } else {
          st.active = null;
        }
      } else {
        const idx = st.queue.findIndex((q) => q.id === event.promptId);
        if (idx !== -1) st.queue.splice(idx, 1);
      }
      promoteNextPrompt(st);
      actions.renderNow();
    }
    return true;
  }

  if (event.type === 'turn.suspended') {
    if (event.sessionId === tui.activeSessionId) {
      const sigHint = event.signalName ? ` (waiting for signal "${sanitizeDisplayText(event.signalName)}")` : '';
      showNote(tui, `[Turn suspended] ${sanitizeDisplayText(event.reason)}${sigHint}`, false, noteId);
      actions.syncSpinner();
      actions.renderNow();
    }
    return true;
  }

  if (event.type === 'turn.resumed') {
    if (event.sessionId === tui.activeSessionId) {
      const sanitizedBy = event.resumedBy ? sanitizeDisplayText(event.resumedBy) : '';
      const by = sanitizedBy ? ` (${sanitizedBy})` : '';
      showNote(tui, `[Turn resumed${by}]`, false, noteId);
      actions.syncSpinner();
      actions.renderNow();
    }
    return true;
  }

  if (event.type === 'signal.delivered') {
    if (event.sessionId === tui.activeSessionId) {
      showNote(tui, `[Signal delivered] ${sanitizeDisplayText(event.signalName)}`, false, noteId);
      actions.renderNow();
    }
    return true;
  }

  // Non-blocking observation: append clean text fallback when a tool result contains an MCP Apps `ui://` URI
  if (event.type === 'turn.tool_result' && event.sessionId === tui.activeSessionId && event.detail) {
    const uiUri = extractMcpAppUiUri(event.detail);
    if (uiUri) {
      const calls = tui.client.getState().messagesBySession[event.sessionId]?.flatMap((m) => m.tools ?? []) ?? [];
      const rawName = calls.findLast((t) => t.callId === event.callId)?.toolName ?? event.callId;
      const serverId = parseMcpServerNameFromToolName(rawName);
      showNote(tui, formatMcpAppTextFallback({ serverId, resourceUri: uiUri }), false, noteId);
    }
  }

  return false;
}
