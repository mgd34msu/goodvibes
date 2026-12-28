/** The triggers as pages of the terminal app: what each one waits for and does, what runs for it now, with a way to stop it, and what it did before. */
import { isUnknownMethod, whyNotDone, whyNotLoaded } from '@goodvibes/client-runtime';
import { DATE_LANGUAGE, firstChars } from '@goodvibes/contracts';
import {
  isFailedFiring,
  triggerEventText,
  triggerFiringNote,
  triggerFiringText,
  triggerText,
  type ListedTrigger,
  type TriggerCommand,
  type TriggerFiring,
} from '@goodvibes/contracts/triggers';
import { doneNotice, failedNotice } from './modals/notice.ts';
import { askFirst, headed, switchedOff } from './page-parts.ts';
import { PagedRows } from './paged-rows.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'list' }
  | { readonly at: 'trigger' | 'does' | 'delete'; readonly id: string }
  | { readonly at: 'run'; readonly id: string; readonly run: TriggerFiring };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

const ROW_CHARS = 200;

const timeText = (at: number): string => new Date(at).toLocaleString(DATE_LANGUAGE);
const nowText = ({ running = [], waiting = 0 }: ListedTrigger): string =>
  [running.length > 1 ? `${running.length} running` : running.length === 1 ? 'running' : '', waiting > 0 ? `${waiting} waiting` : ''].filter(Boolean).join(', ');

class TriggerScreen extends PagesScreen<Page> {
  readonly name = 'Triggers';
  private triggers: readonly ListedTrigger[] | undefined;
  private commands: readonly TriggerCommand[] | undefined;
  private problem: string | undefined;
  private isOff = false;
  /** Counts the readings; the newest is shown. */
  private turn = 0;
  /** What the trigger did whose page was opened last. */
  private history: PagedRows<TriggerFiring> | undefined;

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'list' });
  }

  begin(): void {
    this.show();
    void this.load();
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind !== undefined && kind !== 'triggers') return;
    void this.load();
    if (this.history?.rows) void this.history.reload();
  }

  private async load(): Promise<void> {
    const turn = ++this.turn;
    const put = (change: () => void): void => { if (turn === this.turn) this.keepingRows(change); };
    try {
      const [{ triggers }, { grants }] = await Promise.all([
        this.client.call<{ triggers: readonly ListedTrigger[] }>('triggers.list', {}),
        this.client.call<{ grants: readonly TriggerCommand[] }>('triggers.grants.list', {}),
      ]);
      put(() => {
        this.triggers = triggers;
        this.commands = grants;
        this.problem = undefined;
        this.isOff = false;
      });
    } catch (err) {
      put(() => {
        this.isOff = isUnknownMethod(err);
        this.problem = this.isOff ? undefined : whyNotLoaded(err);
      });
    }
  }

  private openTrigger(id: string): void {
    const history: PagedRows<TriggerFiring> = new PagedRows(async ({ limit, offset }) => {
      const { firings, total } = await this.client.call<{ firings: readonly TriggerFiring[]; total?: number }>('triggers.firings', { triggerId: id, limit, offset });
      // A service up to 4.4.0 gives no total and always the newest
      return { items: offset > 0 && total === undefined ? [] : firings, total: total ?? firings.length };
    }, () => this.history === history && this.showHistory(id, history));
    this.history = history;
    this.open({ at: 'trigger', id });
    void history.reload();
  }

  /** The history was read again: the run selected stays selected. */
  private showHistory(id: string, { selectedIndex }: PagedRows<TriggerFiring>): boolean {
    const { path, selectedIndex: selected } = this.screen;
    const at = path.at(-1)?.page.at === 'trigger' ? selected : path.find(({ page }) => page.at === 'trigger')?.selectedIndex ?? 0;
    const above = this.rowsAbove(id).length;
    return this.follow((page) => page.at === 'trigger', at < above ? at : above + selectedIndex);
  }

  protected override selected(page: Page, index: number): void {
    if (page.at === 'trigger') this.history?.select(index - this.rowsAbove(page.id).length);
  }

  private stop(commandId: string): void {
    this.attempt(async () => {
      const { stopped } = await this.call('triggers.stop', { id: commandId }) as { stopped: boolean };
      await this.load();
      this.say(stopped ? doneNotice('Stopped the command') : failedNotice('This command is over already'));
    });
  }

  private takeOutWaiting(triggerId: string): void {
    this.attempt(async () => {
      const { takenOut } = await this.call('triggers.takeOutWaiting', { triggerId }) as { takenOut: number };
      await this.load();
      this.say(takenOut > 0 ? doneNotice('What waited will not run') : failedNotice('Nothing waits any more'));
    });
  }

  private remove({ id, name }: ListedTrigger): void {
    this.attempt(async () => {
      await this.call('triggers.delete', { id });
      if (!this.isOver() && this.page.at === 'delete') this.back(2);
      await this.load();
    }, `Deleted "${name}"`);
  }

  private switchOn(): void {
    this.work('Switching them on', async () => {
      await this.call('modules.setEnabled', { moduleId: 'mod-triggers', enabled: true });
      await this.load();
      return 'Triggers are switched on';
    });
  }

  protected view(page: Page): View {
    if (page.at === 'list') return this.listView();
    if (page.at === 'run') {
      return { title: `${triggerFiringText(page.run.status)}, ${timeText(page.run.firedAt)}`, lines: [], rows: [], written: { text: triggerFiringNote(page.run) } };
    }
    const trigger = this.triggers?.find(({ id }) => id === page.id);
    if (!trigger) return { title: 'Trigger', lines: [{ text: 'This trigger was deleted.', isWarning: true }], rows: [] };
    switch (page.at) {
      case 'trigger': return this.triggerView(trigger);
      case 'does': return { title: `${trigger.name}: what it does`, lines: [], rows: [], written: { text: triggerText(trigger, this.commands) } };
      case 'delete': return askFirst({
        title: `Delete ${trigger.name}?`,
        about: 'What runs or waits for it now is stopped.',
        label: 'Delete',
        back: () => this.back(),
        act: () => this.remove(trigger),
      });
    }
  }

  private listView(): View {
    const { triggers, problem, isOff } = this;
    if (isOff) return switchedOff('Triggers are switched off.', () => this.switchOn());
    return {
      title: '',
      lines: [
        ...(problem === undefined ? [] : [{ text: whyNotDone('The triggers could not be loaded', problem), isWarning: true }]),
        ...(triggers
          ? (triggers.length === 0 ? [{ text: 'There are no triggers yet. You make them in the web app, under Work, Automation.' }] : [])
          : problem === undefined ? [{ text: 'Loading…' }] : []),
      ],
      rows: [
        ...(triggers ?? []).map((trigger): Row => ({
          id: trigger.id,
          label: trigger.name,
          right: nowText(trigger),
          detail: `${triggerEventText(trigger.eventType)}: ${firstChars(triggerText(trigger, this.commands), ROW_CHARS)}`,
          run: () => this.openTrigger(trigger.id),
        })),
        ...(problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: () => void this.load() }]),
      ],
    };
  }

  /** The rows of a trigger's page that stand above what it did. */
  private rowsAbove(id: string): readonly Row[] {
    const trigger = this.triggers?.find((one) => one.id === id);
    if (!trigger) return [];
    const { running = [], waiting = 0 } = trigger;
    return [
      ...headed('Runs now', running.map((command) => ({
        id: `stop ${command.id}`, label: 'Stop its command', right: `since ${timeText(command.startedAt)}`, isDanger: true, decides: true, run: () => this.stop(command.id),
      }))),
      ...(waiting > 0
        ? headed('Waits for a free place', [{ id: 'waiting', label: 'Do not run what waits', right: String(waiting), isDanger: true, decides: true, run: () => this.takeOutWaiting(id) }])
        : []),
      ...headed('This trigger', [
        { id: 'does', label: 'What it does', detail: firstChars(triggerText(trigger, this.commands), ROW_CHARS), run: () => this.open({ at: 'does', id }) },
        { id: 'delete', label: 'Delete it…', isDanger: true, run: () => this.open({ at: 'delete', id }) },
      ]),
    ];
  }

  private triggerView({ id, name, eventType, projectId }: ListedTrigger): View {
    const { rows, total = 0, problem } = this.history ?? {};
    const project = this.client.getState().projects.find((one) => one.id === projectId)?.name;
    return {
      title: name,
      lines: [
        { text: `${triggerEventText(eventType)}. It runs in ${project ?? (projectId === undefined ? 'the project of the event' : 'a project that is gone')}.` },
        ...(problem === undefined ? [] : [{ text: whyNotDone('What it did could not be loaded', problem), isWarning: true }]),
        ...(rows ? (total === 0 ? [{ text: 'It has not run yet.' }] : []) : problem === undefined ? [{ text: 'What it did is loading…' }] : []),
      ],
      rowsToCome: total - (rows?.length ?? 0),
      rows: [
        ...this.rowsAbove(id),
        ...headed(total === 1 ? '1 run' : `${total.toLocaleString()} runs`, (rows ?? []).map((run): Row => ({
          id: run.id,
          label: timeText(run.firedAt),
          right: triggerFiringText(run.status),
          isDanger: isFailedFiring(run),
          detail: firstChars(triggerFiringNote(run), ROW_CHARS),
          run: () => this.open({ at: 'run', id, run }),
        }))),
      ],
    };
  }
}

export function openTriggerScreen(tui: TuiSessionState, actions: Actions): void {
  new TriggerScreen(tui, actions).begin();
}
