import { secretEndText, secretPromptIn } from '@goodvibes/client-runtime';
import { MCP_APP_NOTE, type OneUseSecretPromptRecord, type SessionEvent } from '@goodvibes/contracts';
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

interface SecretField {
  readonly prompt: OneUseSecretPromptRecord;
  /** Ephemeral in-memory input buffer — NEVER echoed to terminal or logged. */
  draft: string;
  submitting: boolean;
  /** Why the service has not taken the answer. It stands in place of the dots until the next key. */
  problem?: string | undefined;
  /** Set when the prompt ended elsewhere while the person was in the field: what they still type must not reach the message. */
  over?: string | undefined;
}

interface SecretFields {
  readonly byPrompt: Map<string, SecretField>;
  /** The field the person is in. Until they go to one, their keys belong to the message. */
  entered?: SecretField | undefined;
  /** Prompts answered here of which the client's state doesn't know yet that they are over. */
  readonly answered: Set<string>;
}

const secretFieldsByTui = new WeakMap<TuiSessionState, SecretFields>();

function secretFieldsOf(tui: TuiSessionState): SecretFields {
  let fields = secretFieldsByTui.get(tui);
  if (!fields) {
    fields = { byPrompt: new Map(), answered: new Set() };
    secretFieldsByTui.set(tui, fields);
  }
  return fields;
}

/** The field the person is in, or else the one for the first secret that is asked for in the session of this window. */
function shownSecretField(tui: TuiSessionState): SecretField | undefined {
  const fields = secretFieldsOf(tui);
  const { pendingSecretPrompts } = tui.client.getState();
  const isWanted = (field: SecretField): boolean => pendingSecretPrompts.some(({ id }) => id === field.prompt.id);
  const { entered } = fields;
  for (const [id, field] of fields.byPrompt) if (field !== entered && !isWanted(field)) fields.byPrompt.delete(id);
  if (entered) {
    if (!entered.submitting && !entered.over && !isWanted(entered)) {
      // It ended while there was no connection to hear of it.
      entered.over = secretEndText('cancelled');
      entered.draft = '';
    }
    return entered;
  }
  if (pendingSecretPrompts.length === 0) return undefined;
  const prompt = secretPromptIn(pendingSecretPrompts.filter(({ id }) => !fields.answered.has(id)), tui.activeSessionId);
  if (!prompt) return undefined;
  let field = fields.byPrompt.get(prompt.id);
  if (!field) {
    field = { prompt, draft: '', submitting: false };
    fields.byPrompt.set(prompt.id, field);
  }
  return field;
}

/** The person answered a prompt here. */
function closeSecretField(tui: TuiSessionState, field: SecretField): void {
  const fields = secretFieldsOf(tui);
  const { id } = field.prompt;
  field.draft = '';
  fields.byPrompt.delete(id);
  if (fields.entered === field) fields.entered = undefined;
  if (tui.client.getState().pendingSecretPrompts.some((prompt) => prompt.id === id)) fields.answered.add(id);
}

/** The request and what was typed stay until the service has taken the answer. */
function answerSecretPrompt(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  field: SecretField,
  method: string,
  params: Record<string, unknown>,
  done: string,
  notDone: string,
): void {
  field.submitting = true;
  void tui.client.call(method, { promptId: field.prompt.id, ...params }).then(() => {
    closeSecretField(tui, field);
    actions.setTransientStatus(`${done} "${sanitizeDisplayText(field.prompt.label)}"`, 3_000);
    actions.renderNow();
  }, (err: unknown) => {
    field.submitting = false;
    const problem = `${notDone}: ${sanitizeDisplayText(err instanceof Error ? err.message : String(err))}`;
    if (secretFieldsOf(tui).entered === field) field.problem = problem;
    else actions.setTransientStatus(problem, 5_000);
    actions.renderNow();
  });
}

/** The window goes to another session: keys belong to the message again. What was typed stays for when it comes back. */
export function leaveSecretField(tui: TuiSessionState): void {
  secretFieldsOf(tui).entered = undefined;
}

/** What the row over the message box shows of the asked-for secret: never what was typed, only dots for it. */
export function getSecretPromptRow(tui: TuiSessionState): SecretPromptRow | undefined {
  const field = shownSecretField(tui);
  if (!field) return undefined;
  const { prompt, draft, submitting, problem, over } = field;
  const label = sanitizeDisplayText(prompt.label);
  const fieldKey = (tui.keybindings.getBindings('secret.field')[0] ?? 'ctrl+s').toLowerCase();
  if (over) return { title: label, text: over, controls: [{ id: 'back', key: 'esc', label: 'back to your message' }], inField: true };
  if (submitting) return { title: label, text: '…', controls: [], inField: true };
  if (secretFieldsOf(tui).entered === field) {
    return {
      title: label,
      text: problem ?? '•'.repeat(Math.min([...draft].length, 32)),
      controls: [
        { id: 'send', key: 'enter', label: 'send' },
        { id: 'cancel', key: 'esc', label: 'cancel' },
        { id: 'back', key: fieldKey, label: 'back' },
      ],
      inField: true,
    };
  }
  return {
    title: 'Secret wanted',
    text: prompt.description ? `${label} · ${sanitizeDisplayText(prompt.description)}` : label,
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
  const field = shownSecretField(tui);
  return field ? { prompt: field.prompt, enteredLength: [...field.draft].length, submitting: field.submitting } : null;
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
    `${MCP_APP_NOTE} server=${safeServer} uri=${safeUri}`,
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
  return secretFieldsOf(tui).entered !== undefined && !tui.modal && !tui.activeWorkspaceModal && !tui.search.active;
}

/** Go between the message and the hidden field. What stands in either of them stays. */
function switchSecretField(fields: SecretFields, field: SecretField, actions: TuiSessionActions): void {
  fields.entered = fields.entered === field ? undefined : field;
  actions.renderNow();
}

/** A click on one of the controls in the row of the asked-for secret. */
export function clickSecretPrompt(tui: TuiSessionState, actions: TuiSessionActions, control: string): void {
  const field = shownSecretField(tui);
  if (!field || field.submitting) return;
  if (control === 'field' || control === 'back') switchSecretField(secretFieldsOf(tui), field, actions);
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
  if (ev.kind !== 'key' && ev.kind !== 'paste') return false;
  if (tui.modal || tui.activeWorkspaceModal || tui.search.active) return false;
  const current = shownSecretField(tui);
  if (!current) return false;
  const fields = secretFieldsOf(tui);
  if (ev.kind === 'key' && !current.submitting && tui.keybindings.isBoundTo(ev, 'secret.field')) {
    switchSecretField(fields, current, actions);
    return true;
  }
  if (fields.entered !== current) return false;
  if (current.submitting) return true;
  current.problem = undefined;
  if (current.over) {
    if (ev.kind === 'key' && (ev.name === 'escape' || ev.name === 'enter' || ev.name === 'return')) switchSecretField(fields, current, actions);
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
    answerSecretPrompt(tui, actions, current, 'secretPrompt.cancel', {}, 'Cancelled secret prompt', "The request for the secret wasn't cancelled");
    return true;
  }

  if (ev.name === 'enter' || ev.name === 'return') {
    if (!current.draft) {
      actions.setTransientStatus('Type the secret first, or press Esc to cancel', 4_000);
      return true;
    }
    answerSecretPrompt(tui, actions, current, 'secretPrompt.submit', { value: current.draft }, 'Sent the secret', "The secret wasn't sent");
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
    if (event.prompt.status === 'pending' && secretPromptIn([event.prompt], tui.activeSessionId)) {
      appendTextToTranscript(tui, `[Secret wanted] ${sanitizeDisplayText(event.prompt.label)}`);
    }
    actions.renderNow();
    return true;
  }

  if (event.type === 'secret_prompt.resolved') {
    const fields = secretFieldsOf(tui);
    const field = fields.byPrompt.get(event.promptId);
    fields.byPrompt.delete(event.promptId);
    fields.answered.delete(event.promptId);
    if (field) field.draft = '';
    if (field && fields.entered === field) {
      if (field.submitting) fields.entered = undefined;
      else field.over = secretEndText(event.status);
    }
    actions.renderNow();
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
