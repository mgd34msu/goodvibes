/** The assistant as pages of the terminal app: setting it up in one go, its list, and all of its settings. Its chat is a chat like any other. */
import { existsSync } from 'node:fs';
import {
  anotherFigure, ASSISTANT_WORDS, askForBriefing, canOpenAbout, changeAssistant, FIGURE_COLORS, FIGURE_PARTS, figureChoiceName, isUnknownMethod,
  itemDraft, itemLine, itemProblem, itemToSave, loadAssistant, loadAssistantItems, MANNER_WORDS, NEW_ITEM, openAboutLabel, readMachineGroup, saveAssistantItem,
  setAssistantItemState, setAssistantPicture, speechServiceName, startAssistant, whyNotDone, withSettings, type AssistantFigureLook, type ItemDraft, type MachineGroup,
  type MessagingChannel,
} from '@goodvibes/client-runtime';
import { VOICE_CHOICE_WORDS } from '@goodvibes/client-runtime/speech-voices';
import { answeringLine, programsOfChat } from '@goodvibes/client-runtime/voice-parts';
import { firstChars, type AssistantAbout, type AssistantItem, type AssistantLook, type AssistantSettings, type AssistantState } from '@goodvibes/contracts';
import { ASSISTANT_MANNERS, ASSISTANT_MODULE, ASSISTANT_NAME, BRIEFING_TIME, FIRST_LOOK, isOpenItem, MAX_ASSISTANT_NAME } from '@goodvibes/contracts/assistant-calls';
import { openAnsweringScreen } from './answering-screen.ts';
import { openAbout } from './assistant-about.ts';
import type { ChosenAtFirst } from './assistant-here.ts';
import { AssistantParts, briefingRows, channelView, lookText, rowText } from './assistant-parts.ts';
import { FilePicker } from './file-picker.ts';
import { withModule } from './modal-keys/loaders.ts';
import { oneLine } from './modals/mail.ts';
import { failedNotice } from './modals/notice.ts';
import { openChat, openChatOfAgent } from './open-chat.ts';
import { headed, KeptRows, ROW_CHARS, switchedOff } from './page-parts.ts';
import { PagedRows } from './paged-rows.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import { downloadsFolder } from './received-files.ts';
import { smallPicture } from './small-picture.ts';
import { sessionFolderHere, type TuiSessionActions, type TuiSessionState } from './tui-state.ts';
import { openVoiceScreen } from './voice-screen.ts';

type FigurePart = (typeof FIGURE_PARTS)[number];
type Page =
  /** Setting it up, and its list once that is done. */
  | { readonly at: 'home' | 'over' | 'customize' | 'look' | 'manner' | 'picture' | 'machine' }
  | { readonly at: 'part'; readonly part: FigurePart }
  | { readonly at: 'channel'; readonly channel: MessagingChannel }
  | { readonly at: 'item'; readonly item: AssistantItem }
  /** Without an entry a new one. */
  | { readonly at: 'form'; readonly item?: AssistantItem | undefined };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;

const NEEDS_YOU = 'Waits for you';
/** What stands above the channels. */
const WRITES_TO = 'It writes to your phone, and to';

const switched = (isOn: boolean): string => (isOn ? 'on' : 'off');

class AssistantScreen extends PagesScreen<Page> {
  private readonly parts: AssistantParts;
  private readonly open_: PagedRows<AssistantItem>;
  private readonly over: PagedRows<AssistantItem>;
  private draft: ItemDraft = NEW_ITEM;
  private group: MachineGroup | undefined;
  /** When it is switched on again, the briefing comes when it came before. */
  private lastBriefing: string = BRIEFING_TIME;
  /** Counts the changes of its settings, as only the answer to the last one says how they are. */
  private changes = 0;
  /** What the service said last, while a change is on its way to it. */
  private saved: AssistantState | undefined;
  private folder = '';
  private readonly picker = new FilePicker({
    screen: this.screen,
    from: () => this.folder,
    show: () => { if (!this.isOver() && this.page.at === 'picture') this.renderNow(); },
    take: (paths) => this.takePicture(paths),
  });

  constructor(tui: TuiSessionState, private readonly actions: TuiSessionActions, first: 'home' | 'customize') {
    super(tui, actions.renderNow, { at: first });
    this.parts = new AssistantParts({
      tui,
      renderNow: this.renderNow,
      showAgain: () => this.show(),
      work: (doing, work) => this.work(doing, work),
      keepingRows: (change) => this.keepingRows(change),
    });
    const listOf = (over: boolean): PagedRows<AssistantItem> => new PagedRows(
      ({ limit, offset }) => loadAssistantItems(this.call, { ...(over ? { over } : {}), limit, offset }),
      () => this.showList(over),
    );
    this.open_ = listOf(false);
    this.over = listOf(true);
  }

  get name(): string {
    return this.tui.assistant.name;
  }

  private get state(): AssistantState | undefined {
    return this.tui.assistant.state;
  }

  begin(): void {
    this.show();
    void this.load();
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined) void this.load();
    else if (kind === 'assistant') {
      this.open_.follow();
      this.over.follow();
    } else if (kind === 'mail' || kind === 'calendar' || kind === 'dates') void this.parts.load();
    else if (kind === 'machines') void this.loadGroup();
  }

  /** On a fresh installation it is switched off like everything that is optional, and opening it is what switches it on. */
  private async load(): Promise<void> {
    const { assistant } = this.tui;
    const wasSetUp = this.client.getState().assistantProject !== undefined;
    const ask = (): Promise<AssistantState> => loadAssistant(this.call);
    try {
      const state = wasSetUp ? await ask() : await withModule(this.tui, ASSISTANT_MODULE, ask);
      this.keepingRows(() => assistant.put(state));
      void this.parts.load();
      if (!state.chat) return;
      void this.loadGroup();
      await this.open_.reload();
    } catch (err) {
      this.keepingRows(() => assistant.fail(err));
    }
  }

  /** Without an answer there is one thing less to choose. */
  private async loadGroup(): Promise<void> {
    const group = await readMachineGroup(this.call).catch(() => undefined);
    if (group) this.keepingRows(() => { this.group = group; });
  }

  /** The list was read again: the entry that is selected stays selected. */
  private showList(isOver: boolean): boolean {
    const at = isOver ? 'over' : 'home';
    const above = isOver ? 0 : this.rowsAbove().length;
    const { path, selectedIndex } = this.screen;
    const shown = path.findLastIndex(({ page }) => page.at === at);
    const now = shown === path.length - 1 ? selectedIndex : path[shown]?.selectedIndex ?? 0;
    return this.follow((page) => page.at === at, now < above ? now : above + (isOver ? this.over : this.open_).selectedIndex);
  }

  protected override selected(page: Page, index: number): void {
    if (page.at === 'home' && this.state?.chat) this.open_.select(index - this.rowsAbove().length);
    if (page.at === 'over') this.over.select(index);
  }

  override type(text: string): void {
    if (this.page.at === 'picture' && this.picker.drop(text)) return;
    super.type(text);
  }

  protected override searched(page: Page): void {
    if (page.at === 'picture') this.picker.look();
  }

  protected override isFilledIn(page: Page): boolean {
    return page.at === 'form' && !Bun.deepEquals(this.draft, page.item ? itemDraft(page.item) : NEW_ITEM);
  }

  protected view(page: Page): View {
    const { state } = this;
    const { assistant } = this.tui;
    if (assistant.isOff && this.client.getState().assistantProject) {
      return switchedOff(ASSISTANT_WORDS.isOff, () => this.work('Switching it on', async () => {
        await this.call('modules.setEnabled', { moduleId: ASSISTANT_MODULE, enabled: true });
        await this.load();
        return `${this.name} is switched on`;
      }));
    }
    if (!state) {
      const { problem } = assistant;
      return {
        title: '',
        lines: [problem === undefined ? { text: 'Loading…' } : { text: whyNotDone('The assistant could not be loaded', problem), isWarning: true }],
        rows: problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: () => void this.load() }],
      };
    }
    if (!state.chat) return page.at === 'channel' ? this.channelView(page.channel, this.chosen(state)) : this.setupView(state);
    switch (page.at) {
      case 'home': return this.listView();
      case 'over': return this.overView();
      case 'item': return this.itemView(this.asItIsNow(page.item));
      case 'form': return this.formView(page.item);
      case 'customize': return this.customizeView(state);
      case 'look': return this.lookView(state.settings);
      case 'part': return this.partView(state.settings.look, page.part);
      case 'picture': return this.picker.view('Your own picture', 'The square in the middle of it is shown.');
      case 'manner': return this.mannerView(state.settings);
      case 'channel': return this.channelView(page.channel, state.settings);
      case 'machine': return this.machineView(state.settings);
    }
  }

  // Setting it up

  /** What is chosen for it before it is started. The name stays empty until one is typed. */
  private chosen({ settings }: AssistantState): ChosenAtFirst {
    const { name, look, briefingTime, looksAt, channels } = settings;
    return this.tui.assistant.setup ?? { name: name === ASSISTANT_NAME ? '' : name, look, briefingTime, looksAt, channels };
  }

  private choose(part: Partial<ChosenAtFirst>): void {
    const { state } = this;
    if (state) this.keepingRows(() => { this.tui.assistant.setup = { ...this.chosen(state), ...part }; });
  }

  private setupView(state: AssistantState): View {
    const chosen = this.chosen(state);
    return {
      title: '',
      lines: [{ text: ASSISTANT_WORDS.whatItIs }],
      rows: [
        this.nameField(chosen.name, (name) => this.choose({ name })),
        this.anotherLook(chosen.look, (look) => this.choose({ look })),
        ...this.briefing(chosen.briefingTime, (briefingTime) => this.choose({ briefingTime })),
        ...headed('What it looks at', this.parts.looksAtRows(chosen.looksAt, (looksAt) => this.choose({ looksAt }))),
        ...headed(WRITES_TO, this.parts.channelRows(chosen.channels, (channel) => this.open({ at: 'channel', channel }))),
        { id: 'start', heading: '', label: 'Start', decides: true, run: () => this.start(chosen) },
      ],
    };
  }

  private start(chosen: ChosenAtFirst): void {
    this.work('Starting', async () => {
      const { assistant } = this.tui;
      const state = await startAssistant(this.call, { ...chosen, name: chosen.name.trim() || ASSISTANT_NAME });
      assistant.put(state);
      assistant.setup = undefined;
      this.goToChat();
      return `${state.settings.name} is here`;
    });
  }

  private goToChat(): void {
    if (this.isOver()) return;
    this.actions.closeModal(null);
    void goToAssistant(this.tui, this.actions);
  }

  private nameField(value: string, save: (name: string) => void): Row {
    return this.field({
      id: 'name', label: 'Name', value, whenEmpty: ASSISTANT_NAME,
      problemOf: (text) => (text.trim().length > MAX_ASSISTANT_NAME ? `No more than ${MAX_ASSISTANT_NAME} characters` : undefined),
    }, save);
  }

  private anotherLook(look: AssistantLook, change: (look: AssistantFigureLook) => void): Row {
    return { id: 'another', label: 'Another Look', detail: lookText(look), ...colorOf(look), run: () => change(anotherFigure(look)) };
  }

  private briefing(time: string | null, change: (time: string | null) => void): readonly Row[] {
    if (time !== null) this.lastBriefing = time;
    return briefingRows(time, this.lastBriefing, (field, save) => this.field(field, save), change);
  }

  // Its list

  private rowsAbove(): readonly Row[] {
    const { settings } = this.state!;
    const { assistant } = this.tui;
    return [
      ...(assistant.isItsChat(this.tui) ? [] : [{ id: 'write', label: `Write to ${this.name}`, run: () => this.goToChat() }]),
      { id: 'new', label: 'Add something…', run: () => this.openForm() },
      { id: 'over', label: 'What is done…', run: () => this.openOver() },
      this.worksRow(settings),
      { id: 'customize', label: `Customize ${this.name}…`, run: () => this.open({ at: 'customize' }) },
    ];
  }

  private listView(): View {
    const { rows, total, problem } = this.open_;
    return {
      title: '',
      lines: this.listLines(this.open_, 'Nothing is on its list now. It adds what it finds, and what you tell it in the chat.'),
      rowsToCome: total - (rows?.length ?? 0),
      rows: [
        ...this.rowsAbove(),
        ...headed('What it has an eye on', this.rowsOf(rows ?? [])),
        ...(problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: () => void this.open_.reload() }]),
      ],
    };
  }

  private overView(): View {
    const { rows, total, problem } = this.over;
    return {
      title: 'Done',
      lines: this.listLines(this.over, 'Nothing is done yet.'),
      rowsToCome: total - (rows?.length ?? 0),
      rows: problem === undefined ? this.rowsOf(rows ?? []) : [{ id: 'again', label: 'Try again', run: () => void this.over.reload() }],
    };
  }

  private listLines({ rows, total, problem }: PagedRows<AssistantItem>, whenEmpty: string): View['lines'] {
    if (problem !== undefined) return [{ text: whyNotDone('Its list could not be loaded', problem), isWarning: true }];
    return rows ? (total === 0 ? [{ text: whenEmpty }] : []) : [{ text: 'Loading…' }];
  }

  private readonly kept = new KeptRows<AssistantItem>();

  /** What stands beside a title changes with the hour. */
  private rowsOf(items: readonly AssistantItem[]): readonly Row[] {
    return this.kept.of(items, new Date().toISOString().slice(0, 13), (item) => ({
      id: item.id,
      label: oneLine(firstChars(item.title, ROW_CHARS)),
      ...(item.state === 'needsYou' ? { detail: NEEDS_YOU, isWarning: true } : { detail: itemLine(item) }),
      run: () => this.open({ at: 'item', item }),
    }));
  }

  private openOver(): void {
    this.open({ at: 'over' });
    void this.over.reload();
  }

  /** The entry as it was read last. */
  private asItIsNow(item: AssistantItem): AssistantItem {
    return [...this.open_.rows ?? [], ...this.over.rows ?? []].filter(({ id }) => id === item.id).sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? item;
  }

  private readonly notes = new WeakMap<AssistantItem, { readonly text: string }>();

  private itemView(item: AssistantItem): View {
    const { title, note, state, about, agentSessionId } = item;
    const line = itemLine(item);
    const written = note === undefined ? undefined : this.notes.get(item) ?? { text: note };
    if (written) this.notes.set(item, written);
    const isAgentThere = agentSessionId !== undefined && this.client.getState().sessions.some(({ id }) => id === agentSessionId);
    const set = (now: 'open' | 'done' | 'dropped', said: string): (() => void) => () => this.setState(item, now, said);
    return {
      title: 'On its list',
      lines: [{ text: title }, ...(line ? [{ text: line }] : []), ...(state === 'needsYou' ? [{ text: 'It can’t go on without you.', isWarning: true }] : [])],
      rows: [
        ...(isAgentThere ? [{ id: 'agent', label: 'Open Agent', run: () => this.openAgent(agentSessionId) }] : []),
        ...(about && canOpenAbout(about) && about.source !== 'agent'
          ? [{ id: 'about', label: openAboutLabel(about), detail: about.title, run: () => this.openAbout(about) }] : []),
        ...(isOpenItem(item) ? [
          { id: 'done', label: 'Done', run: set('done', 'Done') },
          { id: 'change', label: 'Change…', run: () => this.openForm(item) },
          { id: 'drop', label: 'Let Go', run: set('dropped', 'Let go') },
        ] : [{ id: 'back', label: 'Bring Back', run: set('open', 'Brought back') }]),
      ],
      written,
    };
  }

  private openAbout(about: AssistantAbout): void {
    const problem = openAbout(this.tui, this.actions, about, () => this.show());
    if (problem !== undefined) this.say(failedNotice(problem));
  }

  private openAgent(sessionId: string): void {
    this.actions.closeModal(null);
    void openChatOfAgent(this.tui, this.actions, sessionId, [...this.tui.openedFrom, this.tui.activeSessionId]);
  }

  private setState(item: AssistantItem, state: 'open' | 'done' | 'dropped', said: string): void {
    const back = this.backFromHere();
    this.work('One moment', async () => {
      await setAssistantItemState(this.call, item, state);
      back();
      this.over.follow();
      await this.open_.reload();
      return `${said}: "${firstChars(item.title, ROW_CHARS)}"`;
    });
  }

  private openForm(item?: AssistantItem): void {
    this.draft = item ? itemDraft(item) : NEW_ITEM;
    this.open({ at: 'form', item });
  }

  private formView(item: AssistantItem | undefined): View {
    const { draft } = this;
    const { title, day, time, note } = draft;
    const problem = title.trim() ? itemProblem(draft) : undefined;
    const fill = (part: Partial<ItemDraft>): void => { this.draft = { ...this.draft, ...part }; };
    return {
      title: item ? 'Change it' : 'Something to keep an eye on',
      lines: problem === undefined ? [] : [{ text: `${problem}.`, isWarning: true }],
      rows: [
        this.field({ id: 'title', label: 'What it is about', value: title }, (text) => fill({ title: text })),
        this.field({ id: 'day', label: 'Day', value: day, help: 'Written like 2027-01-31, or empty.', whenEmpty: 'none' }, (text) => fill({ day: text })),
        this.field({ id: 'time', label: 'Time', value: time, help: 'Written like 09:30, or empty.', whenEmpty: 'none' }, (text) => fill({ time: text })),
        this.field({ id: 'note', label: 'Notes', value: note, whenEmpty: 'none', isLong: true }, (text) => fill({ note: text })),
        ...(itemProblem(draft) === undefined ? [{ id: 'save', label: item ? 'Save' : 'Add', decides: true, run: () => this.save(item) }] : []),
      ],
    };
  }

  private save(item: AssistantItem | undefined): void {
    const { draft } = this;
    const back = this.backFromHere();
    this.work('Saving', async () => {
      await saveAssistantItem(this.call, itemToSave(draft, item));
      back();
      await this.open_.reload();
      return item ? 'Changed' : `${this.name} has an eye on it`;
    });
  }

  // Its settings

  /** Shows a change at once and sends it. What was typed for one that can't be saved stands in its line again. */
  private change(changed: Partial<AssistantSettings>): void {
    const { assistant } = this.tui;
    const { state } = assistant;
    if (!state) return;
    const openAgain = this.openAgain();
    this.saved ??= state;
    this.keepingRows(() => assistant.put(withSettings(state, changed)));
    this.attempt(() => this.send(() => changeAssistant(this.call, changed)).catch((err: unknown) => {
      openAgain();
      throw err;
    }));
  }

  private async send(ask: () => Promise<AssistantState>): Promise<void> {
    this.changes += 1;
    const { changes } = this;
    const { assistant } = this.tui;
    try {
      const state = await ask();
      this.saved = state;
      if (changes === this.changes) this.keepingRows(() => assistant.put(state));
    } catch (err) {
      // What is saved stands there again, also while the service can't be asked for it
      const { saved } = this;
      if (saved && changes === this.changes) this.keepingRows(() => assistant.put(saved));
      assistant.read(this.tui, this.renderNow);
      throw err;
    } finally {
      if (changes === this.changes) this.saved = undefined;
    }
  }

  private worksRow({ isPaused }: AssistantSettings): Row {
    return { id: 'works', label: ASSISTANT_WORDS.works, detail: rowText(ASSISTANT_WORDS.aboutWorks), right: switched(!isPaused), run: () => this.change({ isPaused: !isPaused }) };
  }

  private customizeView(state: AssistantState): View {
    const { settings } = state;
    const { look, manner, character, instructions, voice, looksAt, channels, briefingTime, mainMachine } = settings;
    const inCalls = Object.values(settings.answering ?? {});
    return {
      title: 'Customize',
      lines: [],
      rows: [
        this.nameField(settings.name, (name) => { if (name) this.change({ name }); }),
        { id: 'look', label: 'Look…', detail: lookText(look), ...colorOf(look), run: () => this.open({ at: 'look' }) },
        { id: 'manner', label: 'How it talks…', detail: MANNER_WORDS[manner].name, run: () => this.open({ at: 'manner' }, ASSISTANT_MANNERS.indexOf(manner)) },
        this.field({ id: 'character', label: ASSISTANT_WORDS.character, value: character, help: ASSISTANT_WORDS.characterExample, whenEmpty: 'if you like', isLong: true }, (text) => this.change({ character: text })),
        this.field({
          id: 'instructions', label: ASSISTANT_WORDS.instructions, value: instructions, help: `${ASSISTANT_WORDS.aboutInstructions} ${ASSISTANT_WORDS.instructionsExample}`, whenEmpty: 'if you like', isLong: true,
        }, (text) => this.change({ instructions: text })),
        { id: 'voice', label: `${VOICE_CHOICE_WORDS.title}…`, detail: voice ? `One of ${speechServiceName(voice.service)}` : 'The voice of all other chats', run: () => this.openVoice(voice) },
        {
          id: 'answering',
          label: `${ASSISTANT_WORDS.inCalls}…`,
          detail: inCalls.length > 1 ? `Chosen for ${inCalls.length} programs` : answeringLine(inCalls[0], ASSISTANT_WORDS.asInCalls),
          run: () => this.openAnswering(state),
        },
        ...headed('What it does by itself', [
          this.worksRow(settings),
          ...this.briefing(briefingTime, (time) => this.change({ briefingTime: time })),
          { id: 'brief', label: ASSISTANT_WORDS.briefNow, run: () => this.briefNow() },
        ]),
        ...headed('What it looks at', this.parts.looksAtRows(looksAt, (chosen) => this.change({ looksAt: chosen }))),
        ...headed(WRITES_TO, this.parts.hasNoChannel
          ? [{ id: 'channels', label: 'Set Up a Channel…', detail: 'Telegram, Slack and more', run: () => void this.actions.openWorkspaceModal('channels') }]
          : this.parts.channelRows(channels, (channel) => this.open({ at: 'channel', channel }))),
        ...headed('Where it is', (this.group?.machines.length ?? 0) > 1 ? [{
          id: 'machine', label: `${ASSISTANT_WORDS.mainMachine}…`, detail: this.group?.machines.find(({ id }) => id === mainMachine)?.name, run: () => this.open({ at: 'machine' }),
        }] : []),
        ...headed('What it knows', [
          { id: 'memory', label: `${ASSISTANT_WORDS.memory}…`, detail: 'What it and all chats know of you', run: () => void this.actions.openWorkspaceModal('memory') },
        ]),
      ],
    };
  }

  private openVoice(value: AssistantSettings['voice']): void {
    openVoiceScreen(this.tui, this.renderNow, {
      value,
      choose: (voice) => this.send(() => changeAssistant(this.call, { voice })),
      goBack: () => this.show(),
    });
  }

  /** For the program that answers in its chat, and those a model was chosen for. */
  private openAnswering({ chat, settings }: AssistantState): void {
    const answering = settings.answering ?? {};
    const { sessions, drivers } = this.client.getState();
    openAnsweringScreen(this.tui, this.renderNow, {
      programs: programsOfChat(drivers, sessions.find(({ id }) => id === chat?.sessionId), answering),
      value: answering,
      unset: ASSISTANT_WORDS.asInCalls,
      choose: (value) => this.send(() => changeAssistant(this.call, { answering: Object.keys(value).length > 0 ? value : null })),
      goBack: () => this.show(),
    });
  }

  private briefNow(): void {
    this.work('One moment', async () => {
      this.tui.assistant.put(await askForBriefing(this.call));
      this.goToChat();
      return `${this.name} writes your briefing`;
    });
  }

  private lookView({ look }: AssistantSettings): View {
    const change = (now: AssistantFigureLook): void => this.change({ look: now });
    return {
      title: 'Look',
      lines: [{ text: `It looks like this in the web app and on your phone.${look.kind === 'figure' ? ' Here its name has the color.' : ''}` }],
      rows: [
        ...(look.kind === 'picture' ? [{ id: 'figure', label: 'Back to a Figure', run: () => change(FIRST_LOOK) }] : [
          this.anotherLook(look, change),
          ...FIGURE_PARTS.map((part): Row => ({
            id: part.part,
            label: `${part.name}…`,
            detail: figureChoiceName(look[part.part]),
            run: () => this.open({ at: 'part', part }, (part.choices as readonly string[]).indexOf(look[part.part])),
          })),
        ]),
        { id: 'picture', label: look.kind === 'picture' ? 'Another Picture…' : 'Your Own Picture…', run: () => this.choosePicture() },
      ],
    };
  }

  private partView(look: AssistantLook, { part, name, choices }: FigurePart): View {
    if (look.kind === 'picture') return this.lookView({ ...this.state!.settings, look });
    return {
      title: name,
      lines: [],
      rows: choices.map((choice): Row => ({
        id: choice,
        label: figureChoiceName(choice),
        right: look[part] === choice ? '✓' : undefined,
        ...(part === 'color' ? { color: FIGURE_COLORS[choice as AssistantFigureLook['color']] } : {}),
        run: () => this.change({ look: { ...look, [part]: choice } }),
      })),
    };
  }

  private choosePicture(): void {
    const downloads = downloadsFolder();
    this.folder = existsSync(downloads) ? downloads : sessionFolderHere(this.tui);
    this.open({ at: 'picture' });
    this.picker.begin();
  }

  private takePicture([path, ...more]: readonly string[]): void {
    if (path === undefined || more.length > 0) {
      this.say(failedNotice('Choose one picture.'));
      return;
    }
    const back = this.backFromHere();
    this.work('Making it smaller', async () => {
      const picture = await smallPicture(path);
      await this.send(() => setAssistantPicture(this.call, picture));
      back();
      return 'This is how it looks now';
    });
  }

  /** How each of them would say the same thing stands below, where it isn't cut off. */
  private mannerView({ manner }: AssistantSettings): View {
    const selected = ASSISTANT_MANNERS[Math.min(ASSISTANT_MANNERS.length - 1, this.screen.selectedIndex)]!;
    return {
      title: 'How it talks',
      lines: [],
      rows: ASSISTANT_MANNERS.map((one): Row => ({ id: one, label: MANNER_WORDS[one].name, right: one === manner ? '✓' : undefined, run: () => this.change({ manner: one }) })),
      written: MANNER_EXAMPLES[selected],
    };
  }

  private channelView(channel: MessagingChannel, { channels }: Pick<AssistantSettings, 'channels'>): View {
    return channelView(channel, channels, (chosen) => (this.state?.chat ? this.change({ channels: chosen }) : this.choose({ channels: chosen })));
  }

  private machineView({ mainMachine }: AssistantSettings): View {
    return {
      title: ASSISTANT_WORDS.mainMachine,
      lines: [{ text: ASSISTANT_WORDS.aboutMainMachine }],
      rows: (this.group?.machines ?? []).map(({ id, name, isThis }): Row => ({
        id, label: isThis ? `${name} (this one)` : name, right: id === mainMachine ? '✓' : undefined, run: () => this.change({ mainMachine: id }),
      })),
    };
  }
}

const MANNER_EXAMPLES = Object.fromEntries(ASSISTANT_MANNERS.map((manner) => [manner, { text: `“${MANNER_WORDS[manner].example}”` }])) as
  Readonly<Record<AssistantSettings['manner'], { readonly text: string }>>;

const colorOf = (look: AssistantLook): { readonly color?: string } => (look.kind === 'figure' ? { color: FIGURE_COLORS[look.color] } : {});

/** Shows what sets it up or its list, or all of its settings. */
export function openAssistantScreen(tui: TuiSessionState, actions: TuiSessionActions, first: 'home' | 'customize' = 'home'): void {
  new AssistantScreen(tui, actions, first).begin();
}

/** Opens its chat, or what sets it up. */
export async function goToAssistant(tui: TuiSessionState, actions: TuiSessionActions): Promise<void> {
  const { assistant, client } = tui;
  if (!assistant.state && client.getState().assistantProject) {
    await loadAssistant((method, params) => client.call(method, params)).then((state) => assistant.put(state), (err: unknown) => {
      if (!isUnknownMethod(err)) assistant.fail(err);
    });
    if (tui.closed || tui.client !== client) return;
  }
  const { chatId, name } = assistant;
  if (chatId === undefined) openAssistantScreen(tui, actions);
  else if (assistant.isItsChat(tui)) {
    assistant.beginAtUnread(tui);
    actions.renderNow();
  } else await openChat(tui, actions, { id: chatId, title: name });
}

/** Lets it do nothing by itself, or go on with it. */
export async function pauseAssistant(tui: TuiSessionState, actions: Pick<TuiSessionActions, 'setTransientStatus' | 'renderNow'>): Promise<void> {
  const { assistant, client } = tui;
  if (!assistant.state) return;
  const isPaused = !assistant.state.settings.isPaused;
  try {
    assistant.put(await changeAssistant((method, params) => client.call(method, params), { isPaused }));
    if (!tui.closed) actions.setTransientStatus(isPaused ? `${assistant.name} is paused: it answers in its chat and does nothing by itself` : `${assistant.name} works by itself again`);
  } catch (err) {
    if (!tui.closed) actions.setTransientStatus(whyNotDone(isPaused ? 'It could not be paused' : 'It could not go on', err));
  }
}
