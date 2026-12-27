import { secretEndText, secretPromptIn, whyNotDone } from '@goodvibes/client-runtime';
import { pastedSecret, type OneUseSecretPromptRecord, type SessionEvent } from '@goodvibes/contracts';
import { sanitizeDisplayText, stripAllAnsi } from './ansi-sanitize.ts';
import type { SecretPromptRow, TerminalEvent } from './compositor.ts';
import {
  appendTextToTranscript,
  showNote,
  type TuiSessionActions,
  type TuiSessionState,
} from './tui-state.ts';
import { cursorIn, pressedInLine, typedInLine } from './typed-line.ts';

// ---------------------------------------------------------------------------
// Masked Hidden-Echo Secret Prompt Handler
// ---------------------------------------------------------------------------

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
  // Afterwards the same key would send the message that is being written, or stop the turn.
  const spendAgain = tui.onePress.spend();
  void tui.client.call(method, { promptId: field.prompt.id, ...params }).then(() => {
    spendAgain();
    closeSecretField(tui, field);
    actions.setTransientStatus(`${done} "${sanitizeDisplayText(field.prompt.label)}"`, 3_000);
    actions.renderNow();
  }, (err: unknown) => {
    field.submitting = false;
    const problem = sanitizeDisplayText(whyNotDone(notDone, err));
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
      text: problem ?? '•'.repeat(draft.length),
      ...(problem === undefined ? { cursor: cursorIn(field, draft) } : {}),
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
    if (ev.kind === 'key' && (ev.name === 'escape' || ev.name === 'enter' || ev.name === 'return')) {
      tui.onePress.spend();
      switchSecretField(fields, current, actions);
    }
    return true;
  }

  if (ev.kind === 'paste') {
    const cleanPaste = stripAllAnsi(pastedSecret(ev.text));
    if (cleanPaste.length > 0) {
      current.draft = typedInLine(current, cleanPaste)(current.draft);
      actions.renderNow();
    }
    return true;
  }

  if (ev.name === 'escape' || (ev.ctrl && ev.name.toLowerCase() === 'c')) {
    answerSecretPrompt(tui, actions, current, 'secretPrompt.cancel', {}, "The agent doesn't get", "The request for the secret wasn't cancelled");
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

  const press = ev.char && /[\x00-\x1f\x7f]/.test(ev.char) ? undefined : pressedInLine(current, ev);
  if (press) {
    current.draft = press(current.draft);
    actions.renderNow();
  }
  return true;
}

/**
 * Handle interactive session-control daemon events in TUI:
 * - `secret_prompt.requested` / `secret_prompt.resolved`
 * - `turn.suspended` / `turn.resumed` / `signal.delivered`
 */
export function handleTuiSessionControlEvent(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  event: SessionEvent,
  noteId?: string,
): boolean {
  if (event.type === 'secret_prompt.requested') {
    if (event.prompt.status === 'pending' && secretPromptIn([event.prompt], tui.activeSessionId)) {
      appendTextToTranscript(tui, `Secret wanted: ${sanitizeDisplayText(event.prompt.label)}`);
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
      const { reason, signalName, wakeAt } = event;
      const goesOn = [
        ...(signalName ? [` It goes on with the signal "${sanitizeDisplayText(signalName)}".`] : []),
        ...(wakeAt ? [` It goes on by itself at ${new Date(wakeAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}.`] : []),
      ].join('');
      showNote(tui, `This chat waits: ${sanitizeDisplayText(reason).replace(/\.$/, '')}.${goesOn}`, false, noteId);
      actions.syncSpinner();
      actions.renderNow();
    }
    return true;
  }

  if (event.type === 'turn.resumed') {
    if (event.sessionId === tui.activeSessionId) {
      showNote(tui, 'This chat goes on.', false, noteId);
      actions.syncSpinner();
      actions.renderNow();
    }
    return true;
  }

  if (event.type === 'signal.delivered') {
    if (event.sessionId === tui.activeSessionId) {
      showNote(tui, `The signal "${sanitizeDisplayText(event.signalName)}" came.`, false, noteId);
      actions.renderNow();
    }
    return true;
  }

  return false;
}
