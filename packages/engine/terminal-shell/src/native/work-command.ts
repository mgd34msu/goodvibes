/**
 * `/work`, described once (command-actions/) for both terminal apps. Typed
 * bare it opens the Work place; its actions are the Work place's controls and
 * what find and run reach:
 *
 *  - your work on the daemon's one runner (builtin/work.ts): see it, start,
 *    check, stop and resume a piece of work, answer what it asks, run a failed
 *    step again, change what it may spend. Each runs through its daemon method
 *    as the person's own request; nothing of it runs in this program.
 *  - asking for work: in your own words (the daemon decides whether it is an
 *    answer or a piece of work), or as new work with what done means, written
 *    in the form or read from a file; this program keeps a copy of the work
 *    asked for and of the message typed until the daemon answers, shown in
 *    the place's Unanswered list (`unansweredSource`).
 *  - the project's checklist (builtin/checklist.ts), kept by this program in
 *    the shared file.
 */
import {
  CHECKLIST_CAPABILITIES, CHECKLIST_ITEMS_LIST, TASKS_CAPABILITIES, WORK_INTAKE_CAPABILITIES, WORK_ITEMS_LIST, WORK_METHOD_CAPABILITIES, WORK_QUESTIONS_LIST,
  WORK_ANSWERS_LIST, WORK_STEPS_LIST, WORK_FAILED_STEPS_LIST, checklistStateWords,
  type CapabilityDefinition, type ChecklistCapabilityServices, type TasksCapabilityServices, type WorkIntakeCapabilityServices,
} from '@goodvibes/engine/platform/platform/capabilities';
import { stripAllAnsi } from '../ansi-sanitize.js';
import { tasksServices } from '../tasks-runtime-commands.js';
import {
  NO_TYPED_MESSAGE_WAITS,
  nativeConversationIntakeLines,
  type NativeConversationIntakeActions,
  type NativeConversationIntakeState,
} from './native-conversation-intake.js';
import { NO_SENT_WORK_WAITS, nativeWorkSubmissionLines } from './native-work-submission.js';
import { NATIVE_SUBMISSION_MAX_BYTES, NativeWorkSourceError, validateNativeWorkSource, type NativeWorkSource } from './native-work-submission-source.js';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFileAtomic } from '@goodvibes/engine/platform/platform/utils';
import type { NativeWorkLedgerView } from './work-ledger-view.js';
import { commandRefusal } from '../command-confirmation.js';
import type { TerminalCommandRegistry } from '../command-registry.js';
import { defineCommand } from '../command-actions/define.js';
import { defineList, type ListRow } from '../command-actions/lists.js';
import { daemonCapabilityAction, runDaemonCapability, sessionCapabilityAction, type DaemonCapabilityBinding } from '../command-actions/capability-actions.js';
import type { ActionDescription, CommandActionContext, CommandDescription } from '../command-actions/types.js';

/** What one app does for `/work`. */
export interface WorkHost<Ctx> {
  /** The submission and intake view of this app's link to the host, or undefined where this shell has none. */
  readonly view: (ctx: Ctx) => NativeWorkLedgerView | undefined;
  /** Whether a hosted turn found by an intake step may be resumed in this app. */
  readonly allowHostedDispatch: boolean;
  /** Asking for work in your own words, or why this app cannot. */
  readonly requests: { readonly unavailable: string } | { submit(ctx: Ctx, goal: string): Promise<void> };
}

interface IntakeContext {
  readonly nativeConversationIntake?: NativeConversationIntakeActions | undefined;
  readonly dispatchNativeIntakeTurn?: ((state: NativeConversationIntakeState) => void | Promise<void>) | undefined;
}
interface ChecklistContext { readonly workspace?: { readonly workPlan?: ChecklistCapabilityServices['checklist'] } | undefined }

let installed: WorkHost<CommandActionContext> | undefined;
let binding: DaemonCapabilityBinding<CommandActionContext> | undefined;
function hostOf(): WorkHost<CommandActionContext> {
  if (!installed) throw commandRefusal('Work is not available in this session.');
  return installed;
}
function requestsOf() {
  const requests = hostOf().requests;
  if ('unavailable' in requests) throw commandRefusal(requests.unavailable);
  return requests;
}
const clean = (lines: readonly string[]): string => lines.map((line) => stripAllAnsi(line).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')).join('\n');

/** This program's link to the daemon for work asked for, or why there is none. */
function sentView(ctx: CommandActionContext): Required<Pick<NativeWorkLedgerView, 'submitFile' | 'submissionStatus' | 'retrySubmission' | 'discardSubmission'>> {
  const view = hostOf().view(ctx);
  if (!view?.submitFile || !view.submissionStatus || !view.retrySubmission || !view.discardSubmission) throw commandRefusal('Asking for new work is not available in this program.');
  return view as Required<Pick<NativeWorkLedgerView, 'submitFile' | 'submissionStatus' | 'retrySubmission' | 'discardSubmission'>>;
}

async function submission(ctx: CommandActionContext, act: 'submit' | 'status' | 'retry' | 'discard', path: string): Promise<string> {
  const view = sentView(ctx);
  const result = act === 'submit' ? await view.submitFile(path)
    : act === 'status' ? await view.submissionStatus()
      : act === 'retry' ? await view.retrySubmission() : await view.discardSubmission();
  // Told to every screen showing the Unanswered list: what waits here changed.
  noteUnansweredChanged();
  return clean(nativeWorkSubmissionLines(result));
}

/** A path typed in quotes ("my file.json" or 'my file.json') is the path without them. */
function unquote(path: string): string {
  const trimmed = path.trim();
  return /^(["']).*\1$/.test(trimmed) ? trimmed.slice(1, -1) : trimmed;
}

/**
 * The New work form: the goal and its criteria become the same JSON a file
 * takes, checked by the same rule (1 to 100 criteria, each and the goal at
 * most 20,000 characters, 262,144 bytes in all), kept in a private file, and
 * submitted the way a file is.
 */
async function submitNewWork(ctx: CommandActionContext, goal: string, criteriaText: string): Promise<string> {
  const criteria = criteriaText.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  let source: NativeWorkSource;
  let tempDir: string | undefined;
  try {
    source = validateNativeWorkSource({ goal: goal.trim(), criteria });
    const json = `${JSON.stringify(source, null, 2)}\n`;
    if (new TextEncoder().encode(json).byteLength > NATIVE_SUBMISSION_MAX_BYTES) throw new NativeWorkSourceError('The work is longer than 262,144 bytes.');
    tempDir = mkdtempSync(join(tmpdir(), 'goodvibes-new-work-'));
    const path = join(tempDir, `${randomUUID()}.json`);
    writeFileAtomic(path, json, { mkdirp: false, mode: 0o600 });
    return await submission(ctx, 'submit', path);
  } catch (error) {
    if (error instanceof NativeWorkSourceError) throw commandRefusal(`Nothing was sent: ${error.message}`);
    throw error;
  } finally {
    if (tempDir !== undefined) rmSync(tempDir, { recursive: true, force: true });
  }
}

/** Asking for work and what has no answer yet (builtin/work-intake.ts), over this program's link to the daemon, for one command context. */
export function workIntakeServices(ctx: CommandActionContext): NonNullable<WorkIntakeCapabilityServices['workIntake']> | undefined {
  if (!installed) return undefined;
  return {
    async request(goal) { await requestsOf().submit(ctx, goal); return ''; },
    newWork: (input) => input.file !== undefined && input.file.trim() !== ''
      ? submission(ctx, 'submit', unquote(input.file))
      : submitNewWork(ctx, input.goal ?? '', input.criteria ?? ''),
    sent: (act) => submission(ctx, act, ''),
    typed: (act) => intake(ctx, act),
  };
}

async function intake(context: CommandActionContext, act: 'status' | 'retry' | 'resume' | 'cancel'): Promise<string> {
  const ctx = context as CommandActionContext & IntakeContext;
  const actions = ctx.nativeConversationIntake;
  if (!actions) throw commandRefusal('Messages are not sent through the daemon in this program.');
  const result = await (act === 'status' ? actions.status() : act === 'retry' ? actions.retry() : act === 'resume' ? actions.resume() : actions.cancel());
  noteUnansweredChanged();
  const said = clean(nativeConversationIntakeLines(result));
  if (result?.turnReady || (hostOf().allowHostedDispatch && result?.hostedTurn)) {
    await ctx.dispatchNativeIntakeTurn?.(result);
    // A local turn dispatched here has ended: its saved copy has nothing left to guard.
    if (result.turnReady && ctx.dispatchNativeIntakeTurn) await result.finishTurn?.();
  }
  return said;
}

// ---------------------------------------------------------------------------
// Unanswered: the work you asked for and the message you typed that have no answer yet
// ---------------------------------------------------------------------------

/** One thing in the Unanswered list: its kind decides its controls. */
export interface UnansweredItem {
  readonly id: string;
  /** `sent-work`: work you asked for; `typed-message`: a message you typed. */
  readonly kind: 'sent-work' | 'typed-message';
  readonly state: 'sent-work' | 'typed-message';
  readonly title: string;
  readonly said: string;
}

const unansweredListeners = new Set<() => void>();
function noteUnansweredChanged(): void { for (const listener of unansweredListeners) listener(); }
const firstLine = (text: string): string => {
  const line = text.split('\n').map((part) => part.trim()).find(Boolean) ?? '';
  return line.length > 72 ? `${line.slice(0, 69)}...` : line;
};

/**
 * The Work place's Unanswered list (session source `unanswered`): read when the place opens and on `r`,
 * and again after each of its controls. Each read asks the daemon once for each kind; work it already has
 * is settled by that read and leaves the list (it is in Work).
 */
export function unansweredSource(ctx: CommandActionContext): { read(): Promise<readonly UnansweredItem[]>; subscribe(onChange: () => void): () => void } {
  return {
    async read() {
      const items: UnansweredItem[] = [];
      const view = installed ? hostOf().view(ctx) : undefined;
      if (view?.submissionStatus) {
        let state = await view.submissionStatus();
        // Another act on the same request is in flight (check, send again, drop: one at a time): its answer carries
        // no request, and read as such the kept request would vanish from the list. Wait for that act to end.
        for (let tries = 0; tries < 40 && state?.status === 'pending' && !state.request; tries += 1) {
          await new Promise<void>((resolve) => { setTimeout(resolve, 250); });
          state = await view.submissionStatus();
        }
        if (state?.status === 'pending' && !state.request) throw new Error('Work you asked for is being checked; it is listed again once that is done.');
        // What is kept here that could not be read is never shown as nothing waiting: the list says why.
        if (state && !state.request && state.status === 'unavailable' && state.message !== NO_SENT_WORK_WAITS) throw new Error(state.message);
        if (state?.request && state.status !== 'submitted' && state.status !== 'discarded') {
          items.push({ id: `sent:${state.request.requestId}`, kind: 'sent-work', state: 'sent-work', title: firstLine(state.request.goal) || 'Work you asked for', said: state.message });
        }
      }
      const intakeActions = (ctx as CommandActionContext & IntakeContext).nativeConversationIntake;
      if (intakeActions) {
        let state = await intakeActions.status();
        // As above: an act in flight on the same message answers with no message; wait for it.
        for (let tries = 0; tries < 40 && state?.status === 'pending' && !state.request; tries += 1) {
          await new Promise<void>((resolve) => { setTimeout(resolve, 250); });
          state = await intakeActions.status();
        }
        if (state && !state.request && state.status === 'unavailable' && state.message !== NO_TYPED_MESSAGE_WAITS) throw new Error(state.message);
        if (state?.request && (state.status !== 'recorded' || state.nextStep !== undefined)) {
          items.push({ id: `typed:${state.request.requestId}`, kind: 'typed-message', state: 'typed-message', title: firstLine(state.request.text ?? '') || 'A message you typed', said: state.message });
        }
      }
      return items;
    },
    subscribe(onChange) { unansweredListeners.add(onChange); return () => { unansweredListeners.delete(onChange); }; },
  };
}

// ---------------------------------------------------------------------------
// The lists a Work input chooses from
// ---------------------------------------------------------------------------

interface ListedWork {
  readonly id?: unknown; readonly title?: unknown; readonly state?: unknown;
  readonly run?: {
    readonly questions?: readonly { readonly id?: unknown; readonly question?: unknown }[];
    readonly answerChoices?: readonly { readonly question?: unknown; readonly value?: unknown; readonly label?: unknown }[];
    readonly steps?: readonly { readonly id?: unknown; readonly title?: unknown; readonly status?: unknown }[];
    readonly failedSteps?: readonly { readonly id?: unknown; readonly title?: unknown }[];
  } | null;
  readonly plan?: { readonly steps?: readonly { readonly id?: unknown; readonly title?: unknown }[] } | null;
}
const text = (value: unknown): string => typeof value === 'string' ? value : '';

async function listedWork(ctx: CommandActionContext): Promise<readonly ListedWork[]> {
  if (!binding) return [];
  const answer = await runDaemonCapability('work.list', {}, ctx, binding);
  const works = (answer.data as { readonly works?: unknown } | undefined)?.works;
  return Array.isArray(works) ? works as ListedWork[] : [];
}

defineList<CommandActionContext>({
  name: WORK_ITEMS_LIST,
  async read(ctx) {
    return (await listedWork(ctx)).filter((work) => text(work.id)).map((work): ListRow => ({ value: text(work.id), label: text(work.title) || text(work.id), state: text(work.state).replace('-', ' ') }));
  },
  operator: { method: 'capabilities.run', input: { id: 'work.list' }, rows: { from: 'data.works', value: 'id', label: 'title', state: 'state' } },
});
defineList<CommandActionContext>({
  name: WORK_QUESTIONS_LIST,
  async read(ctx, earlier) {
    const work = (await listedWork(ctx)).find((entry) => text(entry.id) === earlier.work);
    // A question is chosen by its first line (what it is about); its whole text, with its answers, is in the work's detail.
    return (work?.run?.questions ?? []).filter((entry) => text(entry.id)).map((entry): ListRow => ({ value: text(entry.id),
      label: text(String(entry.question ?? '').split('\n').find((line) => line.trim() !== '') ?? '') || text(entry.question) }));
  },
  operator: { method: 'capabilities.run', input: { id: 'work.list' }, rows: { from: 'data.works', where: { field: 'id', equals: '{work}' }, each: 'run.questions', value: 'id', label: 'question' } },
});
defineList<CommandActionContext>({
  name: WORK_ANSWERS_LIST,
  async read(ctx, earlier) {
    const work = (await listedWork(ctx)).find((entry) => text(entry.id) === earlier.work);
    // The answers the chosen question takes as choices (the stuck conflict's three); none for a question answered in words.
    return (work?.run?.answerChoices ?? []).filter((entry) => text(entry.question) === earlier.question && text(entry.value))
      .map((entry): ListRow => ({ value: text(entry.value), label: text(entry.label) || text(entry.value) }));
  },
  // Picked by the question alone: a form hands a list only the answer it depends on (the question), and a question's id
  // names its one work (`<contract>.e<n>`), so no `{work}` blank is needed (the web's sheet does not fill it).
  operator: { method: 'capabilities.run', input: { id: 'work.list' }, rows: { from: 'data.works', each: 'run.answerChoices', eachWhere: { field: 'question', equals: '{question}' }, value: 'value', label: 'label' } },
});
defineList<CommandActionContext>({
  name: WORK_STEPS_LIST,
  async read(ctx, earlier) {
    const work = (await listedWork(ctx)).find((entry) => text(entry.id) === earlier.work);
    // A running work's steps, else the steps of its plan waiting for you.
    const steps: readonly { readonly id?: unknown; readonly title?: unknown; readonly status?: unknown }[] = work?.run?.steps ?? work?.plan?.steps ?? [];
    return steps.filter((entry) => text(entry.id)).map((entry): ListRow => ({ value: text(entry.id), label: text(entry.title) || text(entry.id), ...(text(entry.status) ? { state: text(entry.status) } : {}) }));
  },
  operator: { method: 'capabilities.run', input: { id: 'work.list' }, rows: { from: 'data.works', where: { field: 'id', equals: '{work}' }, each: 'run.steps', value: 'id', label: 'title', state: 'status' } },
});
defineList<CommandActionContext>({
  name: WORK_FAILED_STEPS_LIST,
  async read(ctx, earlier) {
    const work = (await listedWork(ctx)).find((entry) => text(entry.id) === earlier.work);
    // The step the work stopped at when it failed: what running a step again and going on without one choose from.
    return (work?.run?.failedSteps ?? []).filter((entry) => text(entry.id))
      .map((entry): ListRow => ({ value: text(entry.id), label: text(entry.title) || text(entry.id), state: 'failed' }));
  },
  operator: { method: 'capabilities.run', input: { id: 'work.list' }, rows: { from: 'data.works', where: { field: 'id', equals: '{work}' }, each: 'run.failedSteps', value: 'id', label: 'title' } },
});
defineList<CommandActionContext>({
  name: CHECKLIST_ITEMS_LIST,
  async read(ctx) {
    const store = (ctx as CommandActionContext & ChecklistContext).workspace?.workPlan;
    if (!store) return [];
    return (await store.snapshot()).tasks.map((task): ListRow => ({
      value: task.taskId, label: task.title, state: checklistStateWords(task.status), ...(task.owner ? { detail: `for ${task.owner}` } : {}),
    }));
  },
  operator: { terminalOnly: 'The checklist is read by the program holding the conversation in its project.' },
});

// ---------------------------------------------------------------------------
// The description
// ---------------------------------------------------------------------------

type WorkAction = ActionDescription<CommandActionContext>;

/** Asking for work and its journal, run here through this program's link to the host. */
function onIntake(definition: CapabilityDefinition<WorkIntakeCapabilityServices>): WorkAction {
  return sessionCapabilityAction<CommandActionContext, WorkIntakeCapabilityServices>(definition, (ctx) => ({ workIntake: workIntakeServices(ctx) }),
    { terminalOnly: 'It runs in the program you typed in, which keeps a copy of what it sent until the daemon answers.' });
}

/** A Work capability that runs on the daemon: through `capabilities.run`, as the person's own request. */
function onDaemon<S>(definition: CapabilityDefinition<S>): WorkAction {
  return daemonCapabilityAction<CommandActionContext>(definition as CapabilityDefinition<never>, {
    daemon: (ctx) => { if (!binding) throw commandRefusal('Work is not available in this session.'); return binding.daemon(ctx); },
    caller: (ctx) => binding?.caller(ctx) ?? {},
  });
}

/** A task capability, run here on this program's tasks (and the daemon's through its methods). */
function onTasks(definition: CapabilityDefinition<TasksCapabilityServices>): WorkAction {
  return sessionCapabilityAction<CommandActionContext, TasksCapabilityServices>(definition, (ctx) => ({ tasks: tasksServices(ctx) }),
    { terminalOnly: 'Tasks are run by the program that started them; the daemon\'s are reached through it.' });
}

/** A checklist capability, run here on this program's view of the shared file. */
function onChecklist(definition: CapabilityDefinition<ChecklistCapabilityServices>): WorkAction {
  return sessionCapabilityAction<CommandActionContext, ChecklistCapabilityServices>(definition,
    (ctx) => ({ checklist: (ctx as CommandActionContext & ChecklistContext).workspace?.workPlan }),
    { terminalOnly: 'The checklist is kept by the program holding the conversation, in its project.' });
}

export const WORK_COMMAND: CommandDescription<CommandActionContext> = {
  name: 'work',
  // --yes confirms only right after the action word: the same word in the text is text.
  leadingFlagsOnly: true,
  title: 'Work',
  // Unlisted: bare `/work` opens the Work place; every action is a control there.
  firstScreen: false,
  opens: 'work',
  summary: 'Your work: ask for it, start, check, stop or resume it, answer what it asks, run a failed step again or go on without it, its spending limit, and the project\'s checklist',
  group: 'Agents and work',
  firstScreenRows: [
    'list', 'new', 'request',
    { label: 'Start, check, stop or resume work…', actions: ['start', 'status', 'cancel', 'resume', 'branch-merge', 'branch-discard'] },
    { label: 'Answer it, run a failed step again or go on without it, its spending limit…', actions: ['answer', 'retry', 'go-on-without', 'budget'] },
    { label: 'A plan waiting for you…', actions: ['propose', 'approve', 'step-edit', 'step-drop', 'step-move', 'plan-redo', 'plan-discard'] },
    { label: 'Tasks running in the background…', actions: TASKS_CAPABILITIES.map((definition) => definition.actionId) },
    { label: 'Work you asked for that has no answer…', actions: ['submission', 'submission-retry', 'submission-discard'] },
    { label: 'A message that has no answer…', actions: ['intake', 'intake-retry', 'intake-resume', 'intake-cancel'] },
    { label: 'The checklist…', actions: CHECKLIST_CAPABILITIES.map((definition) => definition.actionId) },
  ],
  actions: [
    ...WORK_METHOD_CAPABILITIES.map(onDaemon),
    ...WORK_INTAKE_CAPABILITIES.map(onIntake),
    ...CHECKLIST_CAPABILITIES.map(onChecklist),
    ...TASKS_CAPABILITIES.map(onTasks),
  ],
};

const WORK_SLASH_COMMAND = defineCommand(WORK_COMMAND);

/** Register `/work` (the one description) with this app's host and its way to the daemon. */
export function registerWorkCommand<Ctx extends CommandActionContext>(
  registry: Pick<TerminalCommandRegistry<Ctx>, 'register'>, host: WorkHost<Ctx>, daemon: DaemonCapabilityBinding<Ctx>,
): void {
  installed = host as unknown as WorkHost<CommandActionContext>;
  binding = daemon as unknown as DaemonCapabilityBinding<CommandActionContext>;
  registry.register(WORK_SLASH_COMMAND as never);
}
