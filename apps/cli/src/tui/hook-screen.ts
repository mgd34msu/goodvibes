/** The hooks as pages of the terminal app, opened from their list: when one is ended, removing it, stopping one that runs, and the form for a new one. */
import { followRunningHooks } from '@goodvibes/client-runtime';
import {
  DATE_LANGUAGE,
  EMPTY_HOOK,
  HOOK_HELP,
  HOOK_NO_HELP,
  HOOK_RUNNERS,
  HOOK_STAGES,
  HOOK_TIMEOUT_HELP,
  hookActionOf,
  hookActionsFor,
  hookEndText,
  hookText,
  hookTimeoutOf,
  isAboutTools,
  isToldNo,
  newHookOf,
  refusesSomething,
  runningHookText,
  takesTime,
  type HookDraft,
  type ListedHook,
  type RunningHook,
} from '@goodvibes/contracts';
import { keepSelected, reloadList, shownItems, type InspectorModal } from './modal-keys/inspector-items.ts';
import { doneNotice, failedNotice, listNotLoaded } from './modals/notice.ts';
import { PagesScreen, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type HookPage = { readonly at: 'hook' | 'remove' | 'run' | 'new' | 'stage' | 'action' | 'runner' };

type Actions = Pick<TuiSessionActions, 'renderNow'>;
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;

const PROBLEM_HERE = 'Seconds are written as a number, such as 30.';

const whatItDoes = ({ command, url, message }: ListedHook): string => command ?? url ?? message;

const whatItDoesLabel = ({ runner }: HookDraft): string => (isToldNo(runner) ? 'What it does when that says no' : 'What it does');

export class HookScreen extends PagesScreen<HookPage> {
  readonly name = 'Hooks';
  private draft: HookDraft = EMPTY_HOOK;
  private isMaking = false;

  constructor(
    tui: TuiSessionState,
    renderNow: () => void,
    /** Where Esc leads back to. It holds the hooks as they were last read. */
    readonly list: InspectorModal,
    first: HookPage,
    /** The hook, or the run of one. */
    private readonly id: string,
  ) {
    super(tui, renderNow, first);
  }

  private get hook(): ListedHook | undefined {
    return this.list.items.find(({ id }) => id === this.id)?.hook;
  }

  private get run(): RunningHook | undefined {
    return this.list.runningHooks?.find(({ id }) => id === this.id);
  }

  /** The list or a page of one of its hooks is still open. */
  readonly isShown = (): boolean => !this.isOver() || (!this.tui.closed && this.tui.hostGen === this.hostGen && this.tui.activeWorkspaceModal === this.list);

  protected leave(notice?: string): void {
    if (this.isOver()) return;
    this.list.statusNotice = notice;
    this.tui.activeWorkspaceModal = this.list;
    this.renderNow();
  }

  private change(part: Partial<HookDraft>): void {
    this.draft = { ...this.draft, ...part };
    this.screen.editor = undefined;
    this.renderNow();
  }

  protected override isFilledIn(page: HookPage): boolean {
    const { name, command, url, message } = this.draft;
    return page.at === 'new' && `${name}${command}${url}${message}`.trim() !== '';
  }

  private setEnd(id: string, timeout: number | null): void {
    const close = this.closeOnceTaken();
    this.attempt(async () => {
      await this.call('hooks.update', { id, timeout });
      close();
      await reloadList(this.tui, this.list, this.isShown);
    }, `It ${hookEndText(timeout ?? undefined)}`);
  }

  private remove({ id, name }: ListedHook): void {
    this.attempt(async () => {
      await this.call('hooks.remove', { id });
      this.leave(doneNotice(`Removed "${name}"`));
      if (await reloadList(this.tui, this.list, this.isShown)) this.renderNow();
    });
  }

  private make(): void {
    const { problem, input } = newHookOf(this.draft);
    if (problem !== undefined) {
      this.say(failedNotice(problem));
      return;
    }
    if (this.isMaking) return;
    this.isMaking = true;
    this.say('Adding…');
    this.attempt(async () => {
      try {
        const { id, name } = await this.client.call<ListedHook>('hooks.register', input);
        this.leave(doneNotice(`Added "${name}"`));
        const { list } = this;
        list.query = '';
        if (!await reloadList(this.tui, list, this.isShown)) return;
        list.selectedIndex = Math.max(0, shownItems(list).findIndex((item) => item.id === id));
        this.renderNow();
      } finally {
        this.isMaking = false;
      }
    });
  }

  protected view(page: HookPage): View {
    switch (page.at) {
      case 'new': return this.formView();
      case 'stage': return this.choiceView('When it runs', HOOK_STAGES, (stage) => ({ stage }));
      case 'action': return this.choiceView(whatItDoesLabel(this.draft), hookActionsFor(this.draft), (action) => ({ action }));
      case 'runner': return this.choiceView('How it decides', HOOK_RUNNERS, (runner) => ({ runner }));
      case 'run': return this.runView();
    }
    const { hook } = this;
    if (!hook) return { title: 'Hook', lines: [{ text: 'This hook was removed.', isWarning: true }], rows: [] };
    if (page.at === 'hook') return this.hookView(hook);
    return {
      title: `Remove ${hook.name}?`,
      lines: refusesSomething(hook) ? [{ text: 'What it refuses is not refused any more then.', isWarning: true }] : [],
      rows: [
        { id: 'keep', label: 'Leave it as it is', run: () => this.back() },
        { id: 'remove', label: 'Remove', isDanger: true, decides: true, run: () => this.remove(hook) },
      ],
    };
  }

  private runView(): View {
    const { run } = this;
    if (!run) return { title: 'Hook', lines: [{ text: 'It has ended.' }], rows: [] };
    return {
      title: run.name,
      lines: [{ text: `${runningHookText(run, this.client.serviceNow())}, since ${new Date(run.startedAt).toLocaleTimeString(DATE_LANGUAGE)}` }],
      rows: [{ id: 'stop', label: 'Stop it', isDanger: true, decides: true, run: () => this.attempt(() => this.call('hooks.stop', { id: run.id })) }],
    };
  }

  private hookView(hook: ListedHook): View {
    const { id, name, timeout } = hook;
    return {
      title: name,
      lines: [{ text: hookText(hook) }, { text: whatItDoes(hook) }],
      rows: [
        ...(takesTime(hook)
          ? [{
              id: 'end',
              label: 'When it is ended',
              detail: hookEndText(timeout),
              run: () => this.edit({
                label: 'When it is ended',
                help: HOOK_TIMEOUT_HELP,
                before: String(timeout ?? ''),
                problemOf: (text) => (hookTimeoutOf(text) === undefined ? PROBLEM_HERE : undefined),
                save: (_, text) => this.setEnd(id, hookTimeoutOf(text) ?? null),
              }),
            }]
          : []),
        { id: 'remove', label: 'Remove it…', isDanger: true, run: () => this.open({ at: 'remove' }) },
      ],
    };
  }

  private formView(): View {
    const { draft } = this;
    const line = (part: 'name' | 'toolPattern' | 'command' | 'url' | 'message', label: string, help?: string): Row => ({
      id: part,
      label,
      detail: draft[part] || 'missing',
      run: () => this.edit({ label, help, before: draft[part], save: (_, text) => this.change({ [part]: text.trim() }) }),
    });
    return {
      title: 'New hook',
      lines: [{ text: HOOK_HELP }],
      rows: [
        line('name', 'Name'),
        { id: 'stage', label: 'When it runs', detail: HOOK_STAGES[draft.stage], run: () => this.open({ at: 'stage' }) },
        ...(isAboutTools(draft.stage) ? [line('toolPattern', 'For which tools', '* for all of them, or a name such as exec.')] : []),
        { id: 'runner', label: 'How it decides', detail: HOOK_RUNNERS[draft.runner], run: () => this.open({ at: 'runner' }) },
        ...(draft.runner === 'command'
          ? [line('command', 'Command', `Such as ./scripts/check-hook.sh. It gets what it is called for on its standard input. ${HOOK_NO_HELP.command}`)]
          : []),
        ...(draft.runner === 'http' ? [line('url', 'Address', `Such as https://hooks.example.com/policy. ${HOOK_NO_HELP.http}`)] : []),
        { id: 'action', label: whatItDoesLabel(draft), detail: hookActionsFor(draft)[hookActionOf(draft)], run: () => this.open({ at: 'action' }) },
        line('message', 'Message', 'What is said when it warns, refuses or asks.'),
        ...(takesTime(draft)
          ? [{
              id: 'timeout',
              label: 'When it is ended',
              detail: hookEndText(hookTimeoutOf(draft.timeout) ?? undefined),
              run: () => this.edit({
                label: 'When it is ended',
                help: HOOK_TIMEOUT_HELP,
                before: draft.timeout,
                problemOf: (text) => (hookTimeoutOf(text) === undefined ? PROBLEM_HERE : undefined),
                save: (_, timeout) => this.change({ timeout }),
              }),
            }]
          : []),
        { id: 'create', label: 'Add it', run: () => this.make() },
      ],
    };
  }

  private choiceView<Choice extends string>(title: string, labels: { readonly [Each in Choice]?: string }, partOf: (choice: Choice) => Partial<HookDraft>): View {
    return {
      title,
      lines: [],
      rows: (Object.keys(labels) as Choice[]).map((choice) => ({
        id: choice,
        label: labels[choice] ?? choice,
        run: () => {
          this.back();
          this.change(partOf(choice));
        },
      })),
    };
  }
}

/** Opens what is selected in the list: a hook, one that runs, or without an id the form for a new one. */
export function openHook(tui: TuiSessionState, { renderNow }: Actions, list: InspectorModal, id = ''): void {
  const at = list.runningHooks?.some((run) => run.id === id) ? 'run' : id ? 'hook' : 'new';
  new HookScreen(tui, renderNow, list, { at }, id).show();
}

/** Shows the hooks that run right now above the list, for as long as it or one of its pages is open. */
export function followHooks(tui: TuiSessionState, { renderNow }: Actions, list: InspectorModal): void {
  const { client, hostGen } = tui;
  followRunningHooks(client, (method, params, options) => client.call(method, params, options), {
    isGone: () => {
      const open: unknown = tui.activeWorkspaceModal;
      return tui.closed || tui.hostGen !== hostGen || (open !== list && !(open instanceof HookScreen && open.list === list));
    },
    onHooks: (hooks) => {
      keepSelected(list, () => { list.runningHooks = hooks; });
      renderNow();
    },
    onCannotRun: (hooks) => {
      keepSelected(list, () => { list.hooksThatCannotRun = hooks; });
      renderNow();
    },
    onProblem: (err) => {
      list.statusNotice = listNotLoaded(err);
      renderNow();
    },
  });
}
