import type { OneUseSecretPromptRecord, SessionEvent } from '@goodvibes/contracts';
import { sanitizeDisplayText } from './ansi-sanitize.ts';
import type { TerminalEvent } from './compositor.ts';
import {
  appendTextToTranscript,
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
}

export interface SecretPromptQueueState {
  readonly queue: OneUseSecretPromptRecord[];
  active: ActiveSecretPromptBuffer | null;
}

const secretPromptStatesByTui = new WeakMap<TuiSessionState, SecretPromptQueueState>();

function getOrCreateQueueState(tui: TuiSessionState): SecretPromptQueueState {
  let st = secretPromptStatesByTui.get(tui);
  if (!st) {
    st = { queue: [], active: null };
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

/**
 * Format a safe masked prompt banner showing ONLY bullet counts (never raw secret chars).
 */
export function formatMaskedSecretPromptStatus(
  prompt: OneUseSecretPromptRecord,
  enteredCharCount: number,
): string {
  const mask = enteredCharCount > 0 ? '•'.repeat(Math.min(enteredCharCount, 32)) : '(hidden input)';
  const scopeParts: string[] = [];
  if (prompt.allowedToolName) scopeParts.push(`tool=${sanitizeDisplayText(prompt.allowedToolName)}`);
  if (prompt.allowedHost) scopeParts.push(`host=${sanitizeDisplayText(prompt.allowedHost)}`);
  const scopeText = scopeParts.length > 0 ? ` [${scopeParts.join(' ')}]` : '';
  return `Secret required (${sanitizeDisplayText(prompt.label)})${scopeText}: ${mask}  [Enter=submit, Esc=cancel]`;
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

function promoteNextPrompt(st: SecretPromptQueueState): OneUseSecretPromptRecord | null {
  if (st.active) return st.active.prompt;
  const next = st.queue.shift();
  if (!next) return null;
  st.active = { prompt: next, draft: '', submitting: false };
  return next;
}

/**
 * Standalone masked hidden-echo keystroke controller for CLI/TUI secret prompts.
 * Accepts decoded terminal events (`key` / `paste`), NEVER echoes input characters to stdout,
 * and calls `secretPrompt.submit` or `secretPrompt.cancel` via the daemon RPC client.
 */
export class MaskedSecretPromptController {
  private readonly queue: OneUseSecretPromptRecord[] = [];
  private active: ActiveSecretPromptBuffer | null = null;
  private readonly client: SecretPromptRpcClient;
  private readonly onStatus: (line: string) => void;

  constructor(client: SecretPromptRpcClient, onStatus: (line: string) => void) {
    this.client = client;
    this.onStatus = onStatus;
  }

  hasActivePrompt(): boolean {
    return this.active !== null;
  }

  getActiveMetadata(): { readonly prompt: OneUseSecretPromptRecord; readonly enteredLength: number } | null {
    if (!this.active) return null;
    return {
      prompt: this.active.prompt,
      enteredLength: [...this.active.draft].length,
    };
  }

  enqueue(prompt: OneUseSecretPromptRecord): void {
    const clean = sanitizePromptMetadata(prompt);
    if (clean.status !== 'pending') return;
    if (this.active?.prompt.id === clean.id || this.queue.some((q) => q.id === clean.id)) return;
    this.queue.push(clean);
    if (!this.active) {
      const next = this.queue.shift()!;
      this.active = { prompt: next, draft: '', submitting: false };
      this.onStatus(formatMaskedSecretPromptStatus(next, 0));
    }
  }

  resolveExternal(promptId: string): void {
    if (this.active?.prompt.id === promptId) {
      this.active.draft = '';
      this.active = null;
      const next = this.queue.shift();
      if (next) {
        this.active = { prompt: next, draft: '', submitting: false };
        this.onStatus(formatMaskedSecretPromptStatus(next, 0));
      }
      return;
    }
    const idx = this.queue.findIndex((q) => q.id === promptId);
    if (idx !== -1) this.queue.splice(idx, 1);
  }

  /**
   * Consume a single terminal input event while a secret prompt is active.
   * Returns `true` if intercepted (guaranteed zero echo of secret characters).
   */
  async handleTerminalInput(ev: TerminalEvent): Promise<boolean> {
    if (!this.active) return false;
    const current = this.active;
    if (current.submitting) return true;

    if (ev.kind === 'paste') {
      const cleanPaste = ev.text.replace(/[\r\n\x00-\x1f\x7f]/g, '');
      if (cleanPaste.length > 0) {
        current.draft += cleanPaste;
        this.onStatus(formatMaskedSecretPromptStatus(current.prompt, [...current.draft].length));
      }
      return true;
    }

    if (ev.kind !== 'key') return false;

    if (ev.name === 'escape' || (ev.ctrl && ev.name.toLowerCase() === 'c')) {
      current.submitting = true;
      current.draft = '';
      try {
        await this.client.call('secretPrompt.cancel', {
          promptId: current.prompt.id,
        });
        this.onStatus(`Cancelled secret prompt "${sanitizeDisplayText(current.prompt.label)}".`);
      } finally {
        this.resolveExternal(current.prompt.id);
      }
      return true;
    }

    if (ev.name === 'enter' || ev.name === 'return') {
      if (!current.draft) {
        this.onStatus(`Secret cannot be empty (${sanitizeDisplayText(current.prompt.label)}). Press Esc to cancel.`);
        return true;
      }
      current.submitting = true;
      const valueToSend = current.draft;
      current.draft = '';
      try {
        await this.client.call('secretPrompt.submit', {
          promptId: current.prompt.id,
          value: valueToSend,
        });
        this.onStatus(`Submitted one-use secret for "${sanitizeDisplayText(current.prompt.label)}".`);
      } finally {
        this.resolveExternal(current.prompt.id);
      }
      return true;
    }

    if (ev.name === 'backspace') {
      current.draft = deleteLastCodePoint(current.draft);
      this.onStatus(formatMaskedSecretPromptStatus(current.prompt, [...current.draft].length));
      return true;
    }

    if (!ev.ctrl && !ev.alt && ev.char && !/[\r\n\x00-\x1f\x7f]/.test(ev.char)) {
      current.draft += ev.char;
      this.onStatus(formatMaskedSecretPromptStatus(current.prompt, [...current.draft].length));
      return true;
    }

    return true;
  }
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

/**
 * Intercept keystrokes/paste events while a hidden-echo secret prompt is active in TUI.
 * Returns `true` if handled (preventing characters from ever reaching the composer or stdout).
 */
export function handleTuiSecretPromptInput(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  ev: TerminalEvent,
): boolean {
  const st = secretPromptStatesByTui.get(tui);
  if (!st?.active) return false;
  if (ev.kind !== 'key' && ev.kind !== 'paste') return false;
  const current = st.active;
  if (current.submitting) return true;

  if (ev.kind === 'paste') {
    const cleanPaste = ev.text.replace(/[\r\n\x00-\x1f\x7f]/g, '');
    if (cleanPaste.length > 0) {
      current.draft += cleanPaste;
      actions.setTransientStatus(formatMaskedSecretPromptStatus(current.prompt, [...current.draft].length), 15_000);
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
      const next = promoteNextPrompt(st);
      actions.setTransientStatus(
        next ? formatMaskedSecretPromptStatus(next, 0) : `Cancelled secret prompt "${sanitizeDisplayText(label)}"`,
        next ? 15_000 : 3_000,
      );
      actions.renderNow();
    });
    return true;
  }

  if (ev.name === 'enter' || ev.name === 'return') {
    if (!current.draft) {
      actions.setTransientStatus(`Secret value cannot be empty (${sanitizeDisplayText(current.prompt.label)}). Press Esc to cancel.`, 4_000);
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
        const next = promoteNextPrompt(st);
        actions.setTransientStatus(
          next ? formatMaskedSecretPromptStatus(next, 0) : `Submitted one-use secret for "${sanitizeDisplayText(label)}"`,
          next ? 15_000 : 3_000,
        );
        actions.renderNow();
      })
      .catch((err) => {
        current.submitting = false;
        const msg = err instanceof Error ? err.message : String(err);
        actions.setTransientStatus(`Secret prompt error: ${sanitizeDisplayText(msg)}`, 5_000);
        actions.renderNow();
      });
    return true;
  }

  if (ev.name === 'backspace') {
    current.draft = deleteLastCodePoint(current.draft);
    actions.setTransientStatus(formatMaskedSecretPromptStatus(current.prompt, [...current.draft].length), 15_000);
    actions.renderNow();
    return true;
  }

  if (!ev.ctrl && !ev.alt && ev.char && !/[\r\n\x00-\x1f\x7f]/.test(ev.char)) {
    current.draft += ev.char;
    actions.setTransientStatus(formatMaskedSecretPromptStatus(current.prompt, [...current.draft].length), 15_000);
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
): boolean {
  if (event.type === 'secret_prompt.requested') {
    const st = getOrCreateQueueState(tui);
    const clean = sanitizePromptMetadata(event.prompt);
    if (clean.status !== 'pending') return true;
    if (st.active?.prompt.id !== clean.id && !st.queue.some((q) => q.id === clean.id)) {
      st.queue.push(clean);
    }
    const active = promoteNextPrompt(st);
    if (active) {
      actions.setTransientStatus(formatMaskedSecretPromptStatus(active, 0), 30_000);
      appendTextToTranscript(
        tui,
        `[One-use secret prompt] ${sanitizeDisplayText(active.label)} (hidden-echo active; type secret + Enter, or Esc to cancel)`,
      );
      actions.renderNow();
    }
    return true;
  }

  if (event.type === 'secret_prompt.resolved') {
    const st = secretPromptStatesByTui.get(tui);
    if (st) {
      if (st.active?.prompt.id === event.promptId) {
        st.active.draft = '';
        st.active = null;
      } else {
        const idx = st.queue.findIndex((q) => q.id === event.promptId);
        if (idx !== -1) st.queue.splice(idx, 1);
      }
      const next = promoteNextPrompt(st);
      if (next) {
        actions.setTransientStatus(formatMaskedSecretPromptStatus(next, 0), 30_000);
      }
      actions.renderNow();
    }
    return true;
  }

  if (event.type === 'turn.suspended') {
    if (event.sessionId === tui.activeSessionId) {
      tui.turnActive = false;
      const sigHint = event.signalName ? ` (waiting for signal "${sanitizeDisplayText(event.signalName)}")` : '';
      appendTextToTranscript(tui, `[Turn suspended] ${sanitizeDisplayText(event.reason)}${sigHint}`);
      actions.syncSpinner();
      actions.renderNow();
    }
    return true;
  }

  if (event.type === 'turn.resumed') {
    if (event.sessionId === tui.activeSessionId) {
      tui.turnActive = true;
      const sanitizedBy = event.resumedBy ? sanitizeDisplayText(event.resumedBy) : '';
      const by = sanitizedBy ? ` (${sanitizedBy})` : '';
      appendTextToTranscript(tui, `[Turn resumed${by}]`);
      actions.syncSpinner();
      actions.renderNow();
    }
    return true;
  }

  if (event.type === 'signal.delivered') {
    if (event.sessionId === tui.activeSessionId) {
      appendTextToTranscript(tui, `[Signal delivered] ${sanitizeDisplayText(event.signalName)}`);
      actions.renderNow();
    }
    return true;
  }

  // Non-blocking observation: append clean text fallback when a tool result contains an MCP Apps `ui://` URI
  if (event.type === 'turn.tool_result' && event.sessionId === tui.activeSessionId && event.detail) {
    const uiUri = extractMcpAppUiUri(event.detail);
    if (uiUri) {
      const prevTool = tui.activeTools.get(event.callId);
      const rawName = prevTool?.toolName ?? event.callId;
      const serverId = parseMcpServerNameFromToolName(rawName);
      appendTextToTranscript(tui, formatMcpAppTextFallback({ serverId, resourceUri: uiUri }));
    }
  }

  return false;
}
