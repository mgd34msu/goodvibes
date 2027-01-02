/** A workflow as pages of the terminal app, opened from their list: starting it, its steps, its runs with what they wait for, and the question before it is deleted. */
import { stateWords, STEP_ANSWERED_ELSEWHERE } from '@goodvibes/client-runtime';
import { aboutDeletingWorkflow, DATE_LANGUAGE, firstChars, mayCall, RUNS_KEPT, type WorkflowUse } from '@goodvibes/contracts';
import { reloadList, type InspectorModal } from './modal-keys/inspector-items.ts';
import { doneNotice, failedNotice, failure } from './modals/notice.ts';
import type { ListedWorkflow } from './modals/inspectors.ts';
import { openChatOfAgent, type OpenChatActions } from './open-chat.ts';
import { headed } from './page-components.ts';
import { PagedRows } from './paged-list.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

interface RunStep {
  readonly stepId: string;
  readonly status: string;
  readonly output?: string | undefined;
  readonly error?: string | undefined;
  /** The other machine it runs on, or why it runs here although it was meant for one. */
  readonly where?: string | undefined;
  /** The chat it works in, on whatever machine that is. */
  readonly sessionId?: string | undefined;
}

interface AskedStep {
  readonly stepId: string;
  readonly stepName: string;
  readonly prompt: string;
  readonly choices?: readonly string[] | undefined;
}

interface WorkflowRun {
  readonly runId: string;
  readonly status: string;
  readonly startedAt: number;
  readonly finishedAt?: number | undefined;
  readonly waitsOn?: string | undefined;
  readonly pendingApprovals?: readonly AskedStep[] | undefined;
  readonly results?: readonly RunStep[] | undefined;
}

type WorkflowPage =
  | { readonly at: 'workflow' | 'steps' | 'delete' }
  | { readonly at: 'step'; readonly id: string }
  | { readonly at: 'run'; readonly runId: string }
  | { readonly at: 'answer' | 'result'; readonly runId: string; readonly stepId: string };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = OpenChatActions & Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

const CAN_BE_CANCELLED: ReadonlySet<string> = new Set(['running', 'waiting_approval', 'interrupted']);
const ROW_CHARS = 200;
const KINDS: Readonly<Record<string, string>> = { tool: 'a tool runs', approval: 'you decide' };

const timeOf = (at: number): string => new Date(at).toLocaleString(DATE_LANGUAGE);
const wordsOf = ({ status, waitsOn, pendingApprovals = [] }: WorkflowRun): string => (
  status !== 'running' ? stateWords(status) : pendingApprovals.length > 0 ? stateWords('waiting_approval') : waitsOn ?? stateWords(status)
);

export class WorkflowScreen extends PagesScreen<WorkflowPage> {
  readonly name = 'Workflows';
  private readonly runs: PagedRows<WorkflowRun & { readonly id: string }>;
  /** The run that is open, with what its steps wrote. */
  private opened: WorkflowRun | undefined;

  constructor(
    tui: TuiSessionState,
    private readonly actions: Actions,
    /** Where Esc leads back to. It holds the workflows as they were last read. */
    readonly list: InspectorModal,
    private readonly id: string,
    private readonly label: string,
    private use?: WorkflowUse,
  ) {
    super(tui, actions.renderNow, { at: use ? 'delete' : 'workflow' });
    this.runs = new PagedRows(async ({ limit, offset }) => {
      const page = await this.client.call<{ runs: readonly WorkflowRun[]; total?: number }>('workflows.runs', { workflowId: id, limit, offset, withOutput: false });
      // A service up to 4.4.0 gives no total and always the newest
      return { items: offset > 0 && page.total === undefined ? [] : page.runs.map((run) => ({ ...run, id: run.runId })), total: page.total ?? page.runs.length };
    }, () => this.showRuns());
  }

  private get workflow(): ListedWorkflow | undefined {
    return this.list.items.find(({ id }) => id === this.id)?.workflow;
  }

  /** The list or a page of one of its workflows is still open. */
  private readonly isShown = (): boolean => !this.isOver() || (!this.tui.closed && this.tui.hostGen === this.hostGen && this.tui.activeWorkspaceModal === this.list);

  protected leave(notice?: string): void {
    if (this.isOver()) return;
    this.list.statusNotice = notice;
    this.tui.activeWorkspaceModal = this.list;
    this.renderNow();
  }

  /** The runs were read again: the one selected stays selected. */
  private showRuns(): boolean {
    const { path, selectedIndex } = this.screen;
    const at = path.length === 1 ? selectedIndex : path[0]!.selectedIndex;
    const above = this.rowsAbove.length;
    return this.follow((page) => page.at === 'workflow', at < above ? at : above + this.runs.selectedIndex);
  }

  /** The rows of the first page above its runs. */
  private get rowsAbove(): readonly Row[] {
    return [
      ...(mayCall(this.client.getState().rights, 'workflows.start') ? [{ id: 'start', label: 'Run it now', decides: true, run: () => this.start() }] : []),
      { id: 'steps', label: 'Steps', right: String(this.workflow?.steps.length ?? 0), run: () => this.open({ at: 'steps' }) },
      ...(this.mayDoEverything ? [{ id: 'delete', label: 'Delete it…', isDanger: true, run: () => this.askToDelete() }] : []),
    ];
  }

  begin(): void {
    this.show();
    void this.runs.reload();
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind !== undefined && kind !== 'workflowRuns') return;
    // What stands there stays until the next change. The list of runs says itself when it can't be read.
    void this.loadRuns().catch(() => {});
  }

  private async loadRuns(): Promise<void> {
    this.runs.follow();
    const { opened } = this;
    if (opened) await this.readRun(opened.runId);
  }

  private async readRun(runId: string): Promise<void> {
    const run = await this.client.call<WorkflowRun>('workflows.runDetail', { runId });
    if (this.opened?.runId === runId) this.keepingRows(() => { this.opened = run; });
  }

  private openRun(run: WorkflowRun): void {
    this.opened = run;
    this.open({ at: 'run', runId: run.runId });
    this.attemptHere(() => this.readRun(run.runId));
  }

  /** What the list says of it, or all of it once that is read. */
  private runOf(runId: string): WorkflowRun | undefined {
    return this.opened?.runId === runId ? this.opened : this.runs.rows?.find((run) => run.runId === runId);
  }

  private start(): void {
    this.attempt(async () => {
      const { status } = await this.call('workflows.start', { workflowId: this.id, from: { sessionId: this.tui.activeSessionId } }) as { status: string };
      this.say(doneNotice(`"${this.label}" ${status === 'running' ? 'is running' : `was started: ${stateWords(status)}`}`));
      await this.runs.reload();
    });
  }

  private cancel(runId: string): void {
    this.attempt(async () => {
      const { cancelled } = await this.call('workflows.cancel', { runId }) as { cancelled: boolean };
      await this.loadRuns();
      this.say(cancelled ? doneNotice('Cancelled this run') : failedNotice('This run is over already'));
    });
  }

  private answer(runId: string, { stepId, stepName }: AskedStep, decision: 'approve' | 'reject', choice?: string): void {
    const back = this.backFromHere();
    this.attempt(async () => {
      await this.call('workflows.approveStep', { runId, stepId, decision, ...(choice === undefined ? {} : { choice }), wait: false });
      back();
      this.say(doneNotice(`${decision === 'approve' ? 'Approved' : 'Rejected'} "${stepName}"`));
      await this.loadRuns();
    });
  }

  private askToDelete(): void {
    this.attemptHere(async () => {
      const use = await this.client.call<WorkflowUse>('workflows.usedBy', { id: this.id });
      if (this.isOver() || this.page.at !== 'workflow') return;
      this.use = use;
      this.open({ at: 'delete' });
    });
  }

  private remove(): void {
    this.attempt(async () => {
      await this.call('workflows.delete', { id: this.id });
      this.leave(doneNotice(`Deleted "${this.label}"`));
      if (await reloadList(this.tui, this.list, this.isShown)) this.renderNow();
    });
  }

  protected override selected(page: WorkflowPage, index: number): void {
    if (page.at === 'workflow') this.runs.select(index - this.rowsAbove.length);
  }

  protected view(page: WorkflowPage): View {
    const { workflow } = this;
    if (page.at === 'run' || page.at === 'answer' || page.at === 'result') {
      const run = this.runOf(page.runId);
      if (!run) return { title: 'Run', lines: [{ text: 'This run is not in the list any more.', isWarning: true }], rows: [] };
      return page.at === 'run' ? this.runView(run) : page.at === 'answer' ? this.answerView(run, page.stepId) : this.resultView(run, page.stepId);
    }
    if (!workflow) return { title: this.label, lines: [{ text: 'This workflow was deleted.', isWarning: true }], rows: [] };
    switch (page.at) {
      case 'workflow': return this.workflowView(workflow);
      case 'steps': return {
        title: `${workflow.name}: steps`,
        lines: [],
        rows: workflow.steps.map(({ id, name, kind, prompt }) => ({
          id,
          label: name,
          detail: firstChars(prompt, ROW_CHARS),
          right: kind && KINDS[kind],
          run: () => this.open({ at: 'step', id }),
        })),
      };
      case 'step': return { title: this.stepName(page.id), lines: [], rows: [], written: { text: workflow.steps.find(({ id }) => id === page.id)?.prompt ?? '' } };
      case 'delete': return {
        title: `Delete ${this.label}?`,
        lines: aboutDeletingWorkflow(this.use ?? { unfinishedRuns: 0, namedIn: [] }).map((text) => ({ text })),
        rows: [
          { id: 'keep', label: 'Leave it as it is', run: () => this.back() },
          { id: 'delete', label: 'Delete', isDanger: true, decides: true, run: () => this.remove() },
        ],
      };
    }
  }

  private workflowView({ name }: ListedWorkflow): View {
    const { rows, total, problem } = this.runs;
    const { right } = this.list.items.find(({ id }) => id === this.id) ?? {};
    return {
      title: name,
      lines: [
        ...(right ? [{ text: `It runs in ${right}.` }] : []),
        ...(problem === undefined ? [] : [{ text: problem, isWarning: true }]),
        ...(rows || problem !== undefined ? [] : [{ text: 'Its runs are loading…' }]),
        ...(rows && total === 0 ? [{ text: 'It has not run yet.' }] : []),
      ],
      rowsToCome: total - (rows?.length ?? 0),
      rows: [
        ...this.rowsAbove,
        ...headed(`${total === 1 ? '1 run' : `${total.toLocaleString()} runs`}, the newest ${RUNS_KEPT} are kept`, (rows ?? []).map((run): Row => {
          const failed = run.results?.find(({ status, error }) => status === 'failed' && error);
          return {
            id: run.runId,
            label: timeOf(run.startedAt),
            right: wordsOf(run),
            isDanger: run.status === 'failed',
            detail: failed ? firstChars(failed.error ?? '', ROW_CHARS) : run.pendingApprovals?.map(({ stepName }) => stepName).join(', '),
            run: () => this.openRun(run),
          };
        })),
      ],
    };
  }

  private stepName(id: string): string {
    return this.workflow?.steps.find((step) => step.id === id)?.name ?? id;
  }

  /** The chat of a step can have been deleted, or be on another machine. */
  private canOpen(sessionId: string | undefined): boolean {
    return sessionId !== this.tui.activeSessionId && this.client.getState().sessions.some(({ id }) => id === sessionId);
  }

  private openChat(sessionId: string): void {
    const { tui, actions } = this;
    actions.closeModal(null);
    void openChatOfAgent(tui, actions, sessionId, [...tui.openedFrom, tui.activeSessionId]);
  }

  private runView(run: WorkflowRun): View {
    const { runId, status, startedAt, finishedAt, pendingApprovals = [], results = [] } = run;
    return {
      title: `${this.label}: ${wordsOf(run)}`,
      lines: [{ text: `Started ${timeOf(startedAt)}${finishedAt === undefined ? '' : `, ended ${timeOf(finishedAt)}`}` }],
      rows: [
        ...headed('Waits for you', pendingApprovals.map(({ stepId, stepName, prompt }) => ({
          id: `answer ${stepId}`, label: stepName, detail: firstChars(prompt, ROW_CHARS), run: () => this.open({ at: 'answer', runId, stepId }),
        }))),
        ...headed('Steps', results.map(({ stepId, status: state, output, error, where, sessionId }): Row => {
          const text = error ?? output ?? '';
          return {
            id: stepId,
            label: this.stepName(stepId),
            detail: where ?? firstChars(text, ROW_CHARS),
            right: stateWords(state),
            isDanger: state === 'failed',
            ...(text || where || this.canOpen(sessionId) ? { run: () => this.open({ at: 'result', runId, stepId }) } : {}),
          };
        })),
        ...(CAN_BE_CANCELLED.has(status) ? headed('This run', [{ id: 'cancel', label: 'Cancel it', isDanger: true, decides: true, run: () => this.cancel(runId) }]) : []),
      ],
    };
  }

  private answerView({ runId, pendingApprovals }: WorkflowRun, stepId: string): View {
    const asked = pendingApprovals?.find((step) => step.stepId === stepId);
    if (!asked) return { title: this.stepName(stepId), lines: [{ text: 'This step does not wait for you any more.' }], rows: [] };
    const { choices = [] } = asked;
    return {
      title: asked.stepName,
      lines: this.mayDoEverything ? [] : [{ text: STEP_ANSWERED_ELSEWHERE }],
      written: { text: asked.prompt },
      rows: !this.mayDoEverything ? [] : [
        ...(choices.length > 0
          ? headed('Approve the step with', choices.map((choice, at) => ({ id: `choice ${at}`, label: choice, decides: true, run: () => this.answer(runId, asked, 'approve', choice) })))
          : [{ id: 'approve', label: 'Approve the step', decides: true, run: () => this.answer(runId, asked, 'approve') }]),
        ...(choices.length > 0 ? headed('Or', [this.rejectRow(runId, asked)]) : [this.rejectRow(runId, asked)]),
      ],
    };
  }

  private rejectRow(runId: string, asked: AskedStep): Row {
    return { id: 'reject', label: 'Reject the step', isDanger: true, decides: true, run: () => this.answer(runId, asked, 'reject') };
  }

  private resultView({ results = [] }: WorkflowRun, stepId: string): View {
    const { status = '', where, error, output, sessionId } = results.find((step) => step.stepId === stepId) ?? {};
    return {
      title: `${this.stepName(stepId)}: ${stateWords(status)}`,
      lines: where ? [{ text: where }] : [],
      rows: sessionId !== undefined && this.canOpen(sessionId) ? [{ id: 'chat', label: 'Open its chat', run: () => this.openChat(sessionId) }] : [],
      written: { text: [error, output].filter((part) => part?.trim()).join('\n\n') },
    };
  }
}

export function openWorkflow(tui: TuiSessionState, actions: Actions, list: InspectorModal, { id, label }: { readonly id: string; readonly label: string }): void {
  new WorkflowScreen(tui, actions, list, id, label).begin();
}

/** Asks what still needs it, and then whether it may go. */
export function askToDeleteWorkflow(tui: TuiSessionState, actions: Actions, list: InspectorModal, { id, label }: { readonly id: string; readonly label: string }): void {
  const { client, hostGen } = tui;
  const isShown = (): boolean => !tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === list;
  client.call<WorkflowUse>('workflows.usedBy', { id }).then(
    (use) => { if (isShown()) new WorkflowScreen(tui, actions, list, id, label, use).show(); },
    (err: unknown) => {
      if (!isShown()) return;
      list.statusNotice = failure(err, `"${label}" could not be deleted`);
      actions.renderNow();
    },
  );
}
