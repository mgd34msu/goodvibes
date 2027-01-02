/**
 * The triggers as pages of the terminal app: what each one waits for and does, what runs for it now, with a way to stop it, and what it did
 * before. New ones are made here, and the commands they can run.
 */
import { isUnknownMethod, whyNotDone, whyNotLoaded } from '@goodvibes/client-runtime';
import { DATE_LANGUAGE, firstChars, listedProjects, splitCommandLine } from '@goodvibes/contracts';
import {
  commandFolderText,
  commandOfTrigger,
  isFailedFiring,
  placeOfWords,
  savedCommandText,
  TRIGGER_EVENTS,
  triggerCommandLine,
  triggerEventText,
  triggerFiringNote,
  triggerFiringText,
  triggerText,
  triggerWhenText,
  type ListedTrigger,
  type TriggerCommand,
  type TriggerFiring,
} from '@goodvibes/contracts/triggers';
import { doneNotice, failedNotice } from './modals/notice.ts';
import { askFirst, headed, projectPage, ROW_CHARS, switchedOff } from './page-components.ts';
import { PagedRows } from './paged-list.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'list' | 'new' | 'event' | 'project' | 'commands' | 'new command' | 'replace' }
  | { readonly at: 'trigger' | 'does' | 'delete'; readonly id: string }
  /** What a trigger is to do. Without `id` it is the new one. */
  | { readonly at: 'action'; readonly id?: string | undefined }
  | { readonly at: 'command' | 'take back'; readonly commandId: string }
  | { readonly at: 'run'; readonly id: string; readonly run: TriggerFiring };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

/** A new trigger as it is filled in. */
interface TypedTrigger {
  readonly name: string;
  readonly eventType: string;
  readonly contains: string;
  readonly prompt: string;
  /** The command it runs, else it sends the prompt. */
  readonly commandId?: string | undefined;
  readonly projectId?: string | undefined;
}
const NEW_TRIGGER: TypedTrigger = { name: '', eventType: Object.keys(TRIGGER_EVENTS)[0]!, contains: '', prompt: '' };

/** A new command for triggers as it is filled in. */
interface TypedCommand {
  readonly id: string;
  readonly description: string;
  readonly line: string;
  readonly folder: string;
}
const NEW_COMMAND: TypedCommand = { id: '', description: '', line: '', folder: '' };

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
  private typed = NEW_TRIGGER;
  private typedCommand = NEW_COMMAND;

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
    this.history?.follow();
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
    const back = this.backFromHere(2);
    this.attempt(async () => {
      await this.call('triggers.delete', { id });
      back();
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

  private get projects() {
    return listedProjects(this.client.getState().projects, this.typed.projectId);
  }

  private commandOf(id: string | undefined): TriggerCommand | undefined {
    return this.commands?.find((command) => command.id === id);
  }

  /** It begins with the project that is open. */
  private openNew(): void {
    const { sessions } = this.client.getState();
    const openId = sessions.find(({ id }) => id === this.tui.activeSessionId)?.projectId;
    // The assistant's folder is none of the projects.
    this.typed = { ...NEW_TRIGGER, projectId: this.client.getState().projects.find(({ id }) => id === openId)?.id };
    this.open({ at: 'new' });
  }

  private make(): void {
    const { typed } = this;
    const { name, eventType, contains, prompt, projectId } = typed;
    const command = this.commandOf(typed.commandId);
    const back = this.backFromHere();
    this.work('Creating it', async () => {
      const { id } = await this.client.call<ListedTrigger>('triggers.create', {
        name,
        ...(projectId ? { from: { projectId } } : {}),
        eventType,
        ...(contains ? { contains } : {}),
        ...(command ? { actionPrompt: prompt.trim() || command.description, grantId: command.id, grantDigest: command.digest } : { actionPrompt: prompt.trim() }),
      });
      if (this.typed === typed) this.typed = NEW_TRIGGER;
      back();
      await this.load();
      const at = this.triggers?.findIndex((one) => one.id === id) ?? -1;
      if (at >= 0 && this.page.at === 'list') this.follow((page) => page.at === 'list', at + 1);
      return `Created "${name}"`;
    });
  }

  private setAction({ id, name }: ListedTrigger, commandId: string | undefined): void {
    const back = this.backFromHere();
    this.attempt(async () => {
      await this.call('triggers.setGrant', { id, grantId: commandId ?? null });
      back();
      await this.load();
    }, commandId === undefined ? `"${name}" now sends its prompt` : `"${name}" now runs ${commandId}`);
  }

  private openNewCommand(): void {
    this.typedCommand = NEW_COMMAND;
    this.open({ at: 'new command' });
  }

  /** One of the same name with something else to run is only replaced when the person says so. */
  private saveCommand(isSure = false): void {
    const { typedCommand } = this;
    const { id, description, line, folder } = typedCommand;
    const [command = '', ...args] = splitCommandLine(line);
    const same = this.commandOf(id);
    if (same && !isSure && (triggerCommandLine(same) !== triggerCommandLine({ command, args }) || (same.cwd ?? '') !== folder)) {
      this.open({ at: 'replace' });
      return;
    }
    const back = this.backFromHere(isSure ? 2 : 1);
    this.work('Saving', async () => {
      const saved = await this.client.call<TriggerCommand>('triggers.grants.register', {
        id,
        description,
        command,
        ...(args.length > 0 ? { args } : {}),
        ...(folder ? { cwd: folder } : {}),
        confirmedBy: 'owner',
        ...(same ? { replaces: true } : {}),
      });
      if (this.typedCommand === typedCommand) this.typedCommand = NEW_COMMAND;
      back();
      await this.load();
      return { said: savedCommandText(saved, same !== undefined), isPartly: saved.isFolderMissing === true };
    });
  }

  private takeBack(id: string): void {
    const back = this.backFromHere(2);
    this.attempt(async () => {
      await this.call('triggers.grants.revoke', { id });
      back();
      await this.load();
    }, `Took back the command ${id}`);
  }

  protected override isFilledIn(page: Page): boolean {
    if (page.at === 'new') {
      const { name, contains, prompt, commandId = '' } = this.typed;
      return `${name}${contains}${prompt}${commandId}`.trim() !== '';
    }
    return page.at === 'new command' && Object.values(this.typedCommand).some((text) => text.trim() !== '');
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'list': return this.listView();
      case 'new': return this.formView();
      case 'event': return this.eventView();
      case 'project': return projectPage({
        projects: this.projects,
        chosenId: this.typed.projectId,
        search: this.screen.search,
        choose: (projectId) => {
          this.back();
          this.fill({ projectId });
        },
      });
      case 'commands': return this.commandsView();
      case 'new command': return this.commandFormView();
      case 'replace': {
        const same = this.commandOf(this.typedCommand.id);
        return askFirst({
          title: 'Replace the command?',
          about: `There is a command "${this.typedCommand.id}" already${same ? ` (${triggerCommandLine(same)})` : ''}. Triggers that run it will run nothing until you choose the new one for them.`,
          label: 'Replace',
          back: () => this.back(),
          act: () => this.saveCommand(true),
        });
      }
      case 'command':
      case 'take back': return this.commandView(page);
      case 'run': return { title: `${triggerFiringText(page.run.status)}, ${timeText(page.run.firedAt)}`, lines: [], rows: [], written: { text: triggerFiringNote(page.run) } };
      case 'action': if (page.id === undefined) return this.actionView();
    }
    const trigger = this.triggers?.find(({ id }) => id === page.id);
    if (!trigger) return { title: 'Trigger', lines: [{ text: 'This trigger was deleted.', isWarning: true }], rows: [] };
    switch (page.at) {
      case 'trigger': return this.triggerView(trigger);
      case 'action': return this.actionView(trigger);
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
          ? (triggers.length === 0 ? [{ text: 'When something happens, a trigger lets the agent do something or runs a command. There are none yet.' }] : [])
          : problem === undefined ? [{ text: 'Loading…' }] : []),
      ],
      rows: [
        ...(this.mayDoEverything ? [{ id: 'new', label: 'New trigger', run: () => this.openNew() }] : []),
        ...headed(triggers?.length === 1 ? '1 trigger' : `${triggers?.length ?? 0} triggers`, (triggers ?? []).map((trigger): Row => ({
          id: trigger.id,
          label: trigger.name,
          right: nowText(trigger),
          detail: firstChars(`${triggerWhenText(trigger)}: ${triggerText(trigger, this.commands)}`, ROW_CHARS),
          run: () => this.openTrigger(trigger.id),
        }))),
        ...(this.commands ? headed('What they can run', [{
          id: 'commands', label: 'Commands for triggers', right: String(this.commands.length), run: () => this.open({ at: 'commands' }),
        }]) : []),
        ...(problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: () => void this.load() }]),
      ],
    };
  }

  private fill(part: Partial<TypedTrigger>): void {
    this.typed = { ...this.typed, ...part };
    this.renderNow();
  }

  private formView(): View {
    const { typed } = this;
    const command = this.commandOf(typed.commandId);
    return {
      title: 'New trigger',
      lines: [],
      rows: [
        this.field({ id: 'name', label: 'Name', value: typed.name }, (name) => this.fill({ name })),
        {
          id: 'event',
          label: 'What starts it',
          detail: triggerEventText(typed.eventType),
          run: () => this.open({ at: 'event' }, Object.keys(TRIGGER_EVENTS).indexOf(typed.eventType)),
        },
        this.field(
          {
            id: 'contains', label: `Only if these words occur in ${placeOfWords(typed.eventType)}`, value: typed.contains,
            help: 'Leave it empty for every time.', whenEmpty: 'every time',
          },
          (contains) => this.fill({ contains }),
        ),
        {
          id: 'action',
          label: 'What it does',
          detail: command ? `Runs ${triggerCommandLine(command)}` : 'Sends a prompt',
          run: () => this.open({ at: 'action' }, 1 + (this.commands?.findIndex(({ id }) => id === command?.id) ?? -1)),
        },
        ...(command ? [] : [this.field(
          {
            id: 'prompt', label: 'What the agent should do then', value: typed.prompt, isLong: true,
            help: 'Such as: Look at what was changed and run the tests that go with it.',
          },
          (prompt) => this.fill({ prompt }),
        )]),
        {
          id: 'project',
          label: 'Project',
          detail: this.projects.find(({ id }) => id === typed.projectId)?.name ?? 'the project used last',
          run: () => this.open({ at: 'project' }, 1 + this.projects.findIndex(({ id }) => id === typed.projectId)),
        },
        ...(typed.name && (command || typed.prompt.trim()) ? [{ id: 'create', label: 'Create it', decides: true, run: () => this.make() }] : []),
      ],
    };
  }

  private eventView(): View {
    return {
      title: 'What starts it',
      lines: [],
      rows: Object.entries(TRIGGER_EVENTS).map(([eventType, label]) => ({
        id: eventType,
        label,
        ...(eventType === this.typed.eventType ? { right: '✓' } : {}),
        run: () => {
          this.back();
          this.fill({ eventType });
        },
      })),
    };
  }

  /** Without a trigger it is the new one. */
  private actionView(trigger?: ListedTrigger): View {
    const chosenId = trigger ? commandOfTrigger(trigger, this.commands ?? [])?.id : this.commandOf(this.typed.commandId)?.id;
    const isPrompt = trigger ? !trigger.grantId : chosenId === undefined;
    const choose = (commandId: string | undefined): void => {
      if (trigger) {
        this.setAction(trigger, commandId);
        return;
      }
      this.back();
      this.fill({ commandId });
    };
    return {
      title: trigger ? `${trigger.name}: what it does` : 'What it does',
      lines: [],
      rows: [
        {
          id: 'prompt',
          label: trigger ? 'Send its prompt' : 'Send a prompt',
          ...(trigger ? { detail: firstChars(trigger.actionPrompt, ROW_CHARS), decides: true } : {}),
          ...(isPrompt ? { right: '✓' } : {}),
          run: () => choose(undefined),
        },
        ...headed('Run a command', [
          ...(this.commands ?? []).map((command): Row => ({
            id: `command ${command.id}`,
            label: command.id,
            detail: triggerCommandLine(command),
            decides: trigger !== undefined,
            ...(command.id === chosenId ? { right: '✓' } : {}),
            run: () => choose(command.id),
          })),
          { id: 'new command', label: 'New command…', run: () => this.openNewCommand() },
        ]),
      ],
    };
  }

  private commandsView(): View {
    const { commands = [] } = this;
    return {
      title: 'Commands for triggers',
      lines: [{ text: 'A trigger can run a command instead of asking the agent.' }],
      rows: [
        ...(this.mayDoEverything ? [{ id: 'new command', label: 'New command', run: () => this.openNewCommand() }] : []),
        ...headed(commands.length === 1 ? '1 command' : `${commands.length} commands`, commands.map((command): Row => ({
          id: `command ${command.id}`,
          label: command.id,
          detail: `${firstChars(triggerCommandLine(command), ROW_CHARS)}. ${commandFolderText(command)}`,
          ...(command.isFolderMissing ? { right: 'its folder isn\'t there', isDanger: true } : {}),
          run: () => this.open({ at: 'command', commandId: command.id }),
        }))),
      ],
    };
  }

  private commandView({ at, commandId }: { readonly at: 'command' | 'take back'; readonly commandId: string }): View {
    const command = this.commandOf(commandId);
    if (!command) return { title: commandId, lines: [{ text: 'This command was taken back.', isWarning: true }], rows: [] };
    const line = triggerCommandLine(command);
    if (at === 'take back') {
      return askFirst({
        title: 'Take back the command?',
        about: `Triggers that run "${commandId}" (${line}) will run nothing then.`,
        label: 'Take it back',
        back: () => this.back(),
        act: () => this.takeBack(commandId),
      });
    }
    const users = (this.triggers ?? []).filter((trigger) => commandOfTrigger(trigger, [command])).map(({ name }) => `"${name}"`);
    return {
      title: commandId,
      lines: [
        { text: command.description },
        { text: `It runs ${line}` },
        { text: commandFolderText(command), ...(command.isFolderMissing ? { isWarning: true } : {}) },
        { text: users.length > 0 ? `Triggers that run it: ${users.join(', ')}` : 'No trigger runs it.' },
      ],
      rows: this.mayDoEverything ? [{ id: 'take back', label: 'Take it back…', isDanger: true, run: () => this.open({ at: 'take back', commandId }) }] : [],
    };
  }

  private commandFormView(): View {
    const { typedCommand: typed } = this;
    const put = (part: Partial<TypedCommand>): void => { this.typedCommand = { ...this.typedCommand, ...part }; };
    const isWhole = typed.id !== '' && typed.description !== '' && splitCommandLine(typed.line).length > 0;
    return {
      title: 'New command',
      lines: [{ text: 'It runs exactly what you enter here.' }],
      rows: [
        this.field({ id: 'id', label: 'Short name', value: typed.id, help: 'Such as lint-check.' }, (id) => put({ id })),
        this.field({ id: 'description', label: 'What it does', value: typed.description }, (description) => put({ description })),
        this.field({ id: 'line', label: 'Command', value: typed.line, help: 'The program and what it is given, such as: bun run lint' }, (line) => put({ line })),
        this.field({ id: 'folder', label: 'Folder', value: typed.folder, help: 'If it is not that of the project, such as tools for a folder in it, or ~/scripts.', whenEmpty: 'that of the project' }, (folder) => put({ folder })),
        ...(isWhole ? [{ id: 'save', label: 'Add it', decides: true, run: () => this.saveCommand() }] : []),
      ],
    };
  }

  /** The rows of a trigger's page that stand above what it did. */
  private rowsAbove(id: string): readonly Row[] {
    const trigger = this.triggers?.find((one) => one.id === id);
    if (!trigger) return [];
    const { running = [], waiting = 0 } = trigger;
    const { mayDoEverything } = this;
    return [
      ...headed('Runs now', running.map(({ id: commandId, startedAt }) => ({
        id: `stop ${commandId}`,
        right: `since ${timeText(startedAt)}`,
        ...(mayDoEverything ? { label: 'Stop its command', isDanger: true, decides: true, run: () => this.stop(commandId) } : { label: 'Its command' }),
      }))),
      ...(waiting > 0
        ? headed('Waits for a free place', [{
          id: 'waiting',
          right: String(waiting),
          ...(mayDoEverything ? { label: 'Do not run what waits', isDanger: true, decides: true, run: () => this.takeOutWaiting(id) } : { label: waiting === 1 ? 'A run' : 'Runs' }),
        }])
        : []),
      ...headed('This trigger', [
        { id: 'does', label: 'What it does', detail: firstChars(triggerText(trigger, this.commands), ROW_CHARS), run: () => this.open({ at: 'does', id }) },
        ...(mayDoEverything ? [
          { id: 'action', label: 'Let it do something else…', run: () => this.open({ at: 'action', id }) },
          { id: 'delete', label: 'Delete it…', isDanger: true, run: () => this.open({ at: 'delete', id }) },
        ] : []),
      ]),
    ];
  }

  private triggerView(trigger: ListedTrigger): View {
    const { id, name, projectId, grantId } = trigger;
    const { rows, total = 0, problem } = this.history ?? {};
    const project = this.client.getState().projects.find((one) => one.id === projectId)?.name;
    const runsNothing = grantId !== undefined && this.commands !== undefined && !commandOfTrigger(trigger, this.commands);
    return {
      title: name,
      lines: [
        { text: `${triggerWhenText(trigger)}. It runs in ${project ?? (projectId === undefined ? 'the project of the event' : 'a project that is gone')}.` },
        ...(runsNothing ? [{ text: triggerText(trigger, this.commands), isWarning: true }] : []),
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
