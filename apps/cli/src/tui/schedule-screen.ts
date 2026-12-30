/** A schedule as pages of the terminal app, opened from the list of schedules: its switch, what it does and its history, or the form for a new one. */
import type { ClientRuntimeState } from '@goodvibes/client-runtime';
import {
  CRON_HELP,
  DATE_LANGUAGE,
  daysText,
  EMPTY_SCHEDULE,
  EVERY_UNITS,
  firstChars,
  isFailedScheduleRun,
  isScheduleOver,
  newScheduleOf,
  SCHEDULE_NODE_PREFIX,
  scheduleRunNote,
  scheduleRunText,
  SCHEDULES_AND_WATCHERS,
  WEEKDAYS,
  type ListedScheduleRun,
  type ScheduleDraft,
  type ScheduleList,
} from '@goodvibes/contracts';
import { reloadList, shownItems, type InspectorModal } from './modal-keys/inspector-items.ts';
import { doneNotice, failedNotice } from './modals/notice.ts';
import { PagedRows } from './paged-rows.ts';
import { PagesScreen, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type SchedulePage =
  | { readonly at: 'schedule' | 'prompt' | 'history' | 'delete' }
  | { readonly at: 'run'; readonly run: ListedScheduleRun }
  | { readonly at: 'new' | 'project' | 'when' | 'days' | 'unit' | 'zone' };

type Actions = Pick<TuiSessionActions, 'renderNow'>;
type Schedule = ScheduleList['schedules'][number];
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;

const WHEN_TEXTS: Readonly<Record<ScheduleDraft['when'], string>> = {
  once: 'Once, at a date and time',
  days: 'At a time on days of the week',
  every: 'Every so often',
  cron: 'By a cron line',
};
const ROW_CHARS = 200;

let zones: readonly string[] | undefined;
const timeZones = (): readonly string[] => (zones ??= Intl.supportedValuesOf('timeZone'));

const timeText = (at: number): string => new Date(at).toLocaleString(DATE_LANGUAGE);
const runTime = ({ ranAt }: ListedScheduleRun): string => timeText(ranAt);
const noteOf = (run: ListedScheduleRun): string => scheduleRunNote(run, timeText);

class ScheduleScreen extends PagesScreen<SchedulePage> {
  readonly name = 'Schedules';
  private draft: ScheduleDraft = EMPTY_SCHEDULE;
  private defaultTimeZone: string | undefined;
  private isMaking = false;
  private readonly history: PagedRows<ListedScheduleRun>;

  constructor(
    tui: TuiSessionState,
    renderNow: () => void,
    /** Where Esc leads back to. It holds the schedule as it was last read. */
    readonly list: InspectorModal,
    /** Missing for a new one. */
    private readonly scheduleId: string | undefined,
  ) {
    super(tui, renderNow, { at: scheduleId === undefined ? 'new' : 'schedule' });
    this.history = new PagedRows(async ({ limit, offset }) => {
      // A service up to 4.4.0 gives no total
      const { runs, total = runs.length } = await this.client.call<{ runs: ListedScheduleRun[]; total?: number }>('schedules.runs', { scheduleId, limit, offset });
      return { items: runs, total };
    }, () => this.follow(({ at }) => at === 'history', this.history.selectedIndex));
  }

  private get schedule(): Schedule | undefined {
    return this.list.items.find(({ id }) => id === this.scheduleId)?.schedule;
  }

  private get projects() {
    return this.client.getState().projects;
  }

  /** The list or a page of one of its schedules is still open. */
  readonly isShown = (): boolean => !this.isOver() || (!this.tui.closed && this.tui.hostGen === this.hostGen && this.tui.activeWorkspaceModal === this.list);

  protected leave(notice?: string): void {
    if (this.isOver()) return;
    this.list.statusNotice = notice;
    this.tui.activeWorkspaceModal = this.list;
    this.renderNow();
  }

  /** Something ran, or may have while there was no connection. */
  refresh(): void {
    void reloadList(this.tui, this.list, this.isShown).then((isNew) => { if (isNew) this.renderNow(); });
    this.history.follow();
  }

  /** The form begins with the project that is open and the time zone that counts now. */
  begin(): void {
    const { sessions } = this.client.getState();
    const openId = sessions.find(({ id }) => id === this.tui.activeSessionId)?.projectId;
    // The assistant's folder is none of the projects.
    this.draft = { ...this.draft, projectId: this.projects.find(({ id }) => id === openId)?.id };
    this.show();
    this.attemptHere(async () => {
      const { defaultTimeZone } = await this.client.call<ScheduleList>('schedules.list', {});
      this.defaultTimeZone = defaultTimeZone;
      if (this.draft.timeZone || !defaultTimeZone) return;
      // Without `change`, which would close the field that is typed in by now.
      this.draft = { ...this.draft, timeZone: defaultTimeZone };
      this.renderNow();
    });
  }

  private change(part: Partial<ScheduleDraft>): void {
    this.draft = { ...this.draft, ...part };
    this.screen.editor = undefined;
    this.renderNow();
  }

  /** What is wrong with a time that is typed in. */
  private readonly problemWith = (part: Partial<ScheduleDraft>): string | undefined =>
    newScheduleOf({ ...this.draft, name: '-', prompt: '-', ...part }, this.defaultTimeZone).problem;

  private toggle({ id, name, enabled }: Schedule): void {
    this.attempt(async () => {
      await this.call('schedules.toggle', { id, enabled: !enabled });
      await reloadList(this.tui, this.list, this.isShown);
    }, `"${name}" is ${enabled ? 'off' : 'on'}`);
  }

  private remove({ id, name }: Schedule): void {
    this.attempt(async () => {
      await this.call('schedules.delete', { id });
      this.leave(doneNotice(`Deleted "${name}"`));
      if (await reloadList(this.tui, this.list, this.isShown)) this.renderNow();
    });
  }

  private make(): void {
    const { problem, input } = newScheduleOf(this.draft, this.defaultTimeZone);
    if (problem !== undefined) {
      this.say(failedNotice(problem));
      return;
    }
    if (this.isMaking) return;
    this.isMaking = true;
    this.say('Creating…');
    this.attempt(async () => {
      try {
        const { id, name } = await this.client.call<Schedule>('schedules.create', input);
        this.leave(doneNotice(`Created "${name}"`));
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

  protected override isFilledIn(page: SchedulePage): boolean {
    const { name, prompt, onceAt } = this.draft;
    return page.at === 'new' && `${name}${prompt}${onceAt}`.trim() !== '';
  }

  protected override selected(page: SchedulePage, index: number): void {
    if (page.at === 'history') this.history.select(index);
  }

  protected view(page: SchedulePage): View {
    switch (page.at) {
      case 'new': return this.formView();
      case 'project': return this.projectView();
      case 'when': return this.choiceView('When it runs', WHEN_TEXTS, this.draft.when, (when) => ({ when }));
      case 'days': return this.daysView();
      case 'unit': return this.choiceView('Minutes, hours or days', { minutes: 'Minutes', hours: 'Hours', days: 'Days' }, this.draft.everyUnit, (everyUnit) => ({ everyUnit }));
      case 'zone': return this.zoneView();
    }
    const { schedule } = this;
    if (!schedule) return { title: 'Schedule', lines: [{ text: 'This schedule was deleted.', isWarning: true }], rows: [] };
    const { name, prompt } = schedule;
    switch (page.at) {
      case 'schedule': return this.scheduleView(schedule);
      case 'prompt': return { title: `${name}: what it does`, lines: [], rows: [], written: { text: prompt } };
      case 'history': return this.historyView(name);
      case 'run': return { title: `${name}: ${scheduleRunText(page.run.status)}, ${runTime(page.run)}`, lines: [], rows: [], written: { text: noteOf(page.run) } };
      case 'delete': return {
        title: `Delete ${name}?`,
        lines: [{ text: 'The history of its runs is deleted with it.' }],
        rows: [
          { id: 'keep', label: 'Leave it as it is', run: () => this.back() },
          { id: 'delete', label: 'Delete', isDanger: true, decides: true, run: () => this.remove(schedule) },
        ],
      };
    }
  }

  private scheduleView(schedule: Schedule): View {
    const { name, prompt, enabled } = schedule;
    const { desc, detailLines = [] } = this.list.items.find(({ id }) => id === schedule.id) ?? {};
    const areOff = detailLines.find((line) => line.startsWith(SCHEDULES_AND_WATCHERS.whenOff));
    return {
      title: name,
      lines: [...(desc ? [{ text: desc }] : []), ...(areOff ? [{ text: areOff, isWarning: true }] : [])],
      rows: [
        ...(isScheduleOver(schedule) ? [] : [{ id: 'enabled', label: enabled ? 'Turn it off' : 'Turn it on', right: enabled ? 'on' : 'off', decides: true, run: () => this.toggle(schedule) }]),
        { id: 'prompt', label: 'What it does', detail: firstChars(prompt, ROW_CHARS), run: () => this.open({ at: 'prompt' }) },
        {
          id: 'history',
          label: 'History',
          run: () => {
            this.open({ at: 'history' });
            void this.history.reload();
          },
        },
        { id: 'delete', label: 'Delete it…', isDanger: true, run: () => this.open({ at: 'delete' }) },
      ],
    };
  }

  private historyView(name: string): View {
    const { rows, total, problem } = this.history;
    return {
      title: `${name}: history`,
      lines: [
        ...(problem === undefined ? [] : [{ text: problem, isWarning: true }]),
        ...(rows ? [{ text: total === 0 ? 'It has not run yet.' : total === 1 ? '1 run' : `${total} runs` }] : problem === undefined ? [{ text: 'Loading…' }] : []),
      ],
      rowsToCome: total - (rows?.length ?? 0),
      rows: (rows ?? []).map((run): Row => ({
        id: run.id,
        label: runTime(run),
        right: scheduleRunText(run.status),
        isDanger: isFailedScheduleRun(run),
        ...(noteOf(run) ? { detail: firstChars(noteOf(run), ROW_CHARS), run: () => this.open({ at: 'run', run }) } : {}),
      })),
    };
  }

  private formView(): View {
    const { draft } = this;
    const project = this.projects.find(({ id }) => id === draft.projectId);
    const line = (part: 'name' | 'onceAt' | 'dayTime' | 'everyCount' | 'cron', label: string, help?: string): Row => ({
      id: part,
      label,
      detail: draft[part] || 'missing',
      run: () => this.edit({
        label,
        help,
        before: draft[part],
        problemOf: (text) => (part !== 'name' && text.trim() ? this.problemWith({ [part]: text }) : undefined),
        save: (_, text) => this.change({ [part]: text.trim() }),
      }),
    });
    return {
      title: 'New schedule',
      lines: [{ text: 'At its time it starts a chat with what you write here.' }],
      rows: [
        line('name', 'Name'),
        {
          id: 'prompt',
          label: 'What it does',
          detail: firstChars(draft.prompt, ROW_CHARS) || 'missing',
          run: () => this.write({
            label: 'What it does',
            help: 'Such as: Look through yesterday\'s changes and write a summary.',
            before: draft.prompt,
            save: (_, prompt) => this.change({ prompt }),
          }),
        },
        {
          id: 'project',
          label: 'Project',
          detail: project?.name ?? 'the project used last',
          run: () => this.open({ at: 'project' }, 1 + this.projects.findIndex(({ id }) => id === draft.projectId)),
        },
        { id: 'when', label: 'When', detail: WHEN_TEXTS[draft.when], run: () => this.open({ at: 'when' }, Object.keys(WHEN_TEXTS).indexOf(draft.when)) },
        ...(draft.when === 'once' ? [line('onceAt', 'Date and time', 'Such as 2030-12-31 09:00, on the clock of the time zone below.')] : []),
        ...(draft.when === 'days'
          ? [
              { id: 'days', label: 'Days', detail: draft.days.length > 0 ? daysText(draft.days) : 'missing', run: () => this.open({ at: 'days' }) },
              line('dayTime', 'Time', 'Such as 09:00, on the clock of the time zone below.'),
            ]
          : []),
        ...(draft.when === 'every'
          ? [
              line('everyCount', 'How many', 'It runs for the first time when this time has gone by.'),
              { id: 'unit', label: 'Minutes, hours or days', detail: draft.everyUnit, run: () => this.open({ at: 'unit' }, Object.keys(EVERY_UNITS).indexOf(draft.everyUnit)) },
            ]
          : []),
        ...(draft.when === 'cron' ? [line('cron', 'Cron line', CRON_HELP)] : []),
        ...(draft.when === 'every'
          ? []
          : [{ id: 'zone', label: 'Time zone', detail: draft.timeZone, run: () => this.open({ at: 'zone' }, Math.max(0, timeZones().indexOf(draft.timeZone))) }]),
        { id: 'create', label: 'Create it', run: () => this.make() },
      ],
    };
  }

  private choiceView<Choice extends string>(title: string, texts: Readonly<Record<Choice, string>>, chosen: Choice, partOf: (choice: Choice) => Partial<ScheduleDraft>): View {
    return {
      title,
      lines: [],
      rows: (Object.keys(texts) as Choice[]).map((choice) => ({
        id: choice,
        label: texts[choice],
        ...(choice === chosen ? { right: '✓' } : {}),
        run: () => {
          this.back();
          this.change(partOf(choice));
        },
      })),
    };
  }

  private daysView(): View {
    const { days } = this.draft;
    return {
      title: 'Days it runs on',
      lines: [],
      rows: WEEKDAYS.map(({ day, name }) => {
        const isOn = days.includes(day);
        return {
          id: name,
          label: name,
          ...(isOn ? { right: '✓' } : {}),
          run: () => this.change({ days: isOn ? days.filter((other) => other !== day) : [...days, day] }),
        };
      }),
    };
  }

  /** The rows of a page to choose from that have what is typed in them. */
  private foundRows(rows: readonly Row[]): readonly Row[] {
    const query = this.screen.search.trim().toLowerCase();
    return query ? rows.filter(({ label, detail }) => `${label.replace(/_/g, ' ')} ${label} ${detail ?? ''}`.toLowerCase().includes(query)) : rows;
  }

  private projectView(): View {
    const { draft } = this;
    const row = (id: string | undefined, label: string, detail?: string): Row => ({
      id: id ?? 'last',
      label,
      detail,
      ...(id === draft.projectId ? { right: '✓' } : {}),
      run: () => {
        this.back();
        this.change({ projectId: id });
      },
    });
    return {
      title: 'Project it runs in',
      lines: [],
      search: this.screen.search,
      rows: this.foundRows([row(undefined, 'The project used last'), ...this.projects.map(({ id, name, path }) => row(id, name, path))]),
    };
  }

  private zoneView(): View {
    const { timeZone } = this.draft;
    return {
      title: 'Time zone',
      lines: [],
      search: this.screen.search,
      rows: this.foundRows(timeZones().map((zone) => ({
        id: zone,
        label: zone,
        ...(zone === timeZone ? { right: '✓' } : {}),
        run: () => {
          this.back();
          this.change({ timeZone: zone });
        },
      }))),
    };
  }
}

/** Opens a schedule of the list, or without an id the form for a new one. */
export function openSchedule(tui: TuiSessionState, { renderNow }: Actions, list: InspectorModal, scheduleId?: string): void {
  const screen = new ScheduleScreen(tui, renderNow, list, scheduleId);
  if (scheduleId === undefined) screen.begin();
  else screen.show();
}

const newsOf = ({ fleet, listChanges }: Pick<ClientRuntimeState, 'fleet' | 'listChanges'>): string =>
  `${listChanges?.schedules} ${fleet.filter(({ id }) => id.startsWith(SCHEDULE_NODE_PREFIX)).map(({ id, updatedAt }) => `${id} ${updatedAt}`).join()}`;

/** Shows it when a schedule ran, changed or came while they are open. Without `before` that may have been while there was no connection. */
export function refreshSchedules(tui: TuiSessionState, { renderNow }: Actions, before?: ClientRuntimeState): void {
  const open = tui.activeWorkspaceModal;
  const list = open?.kind === 'inspector' ? open : open instanceof ScheduleScreen ? open.list : undefined;
  if (list?.resourceKind !== 'schedules') return;
  if (before && newsOf(before) === newsOf(tui.client.getState())) return;
  if (open instanceof ScheduleScreen) {
    open.refresh();
    return;
  }
  void reloadList(tui, list, () => !tui.closed && tui.activeWorkspaceModal === list).then((isNew) => { if (isNew) renderNow(); });
}
