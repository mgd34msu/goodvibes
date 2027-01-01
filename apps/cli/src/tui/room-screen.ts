/** Rooms as pages of the terminal app: one conversation that several agents are asked from, who is in it, and what was written there. */
import { loadsByItself, nameOfProgram, stateInList, whyNotDone, whyNotLoaded, type GoodVibesClient } from '@goodvibes/client-runtime';
import {
  ABOUT_ROOMS,
  addAgentTo,
  agentsIn,
  agentsWorkIn,
  createRoom,
  isInRoom,
  joinRoom,
  leaveRoom,
  loadRoom,
  loadRooms,
  programsToAdd,
  ROOM_NAME_CHARS,
  roomIsMade,
  takeAgentOut,
  withNewest,
  withOlder,
  writeInRoom,
  type RoomPage,
} from '@goodvibes/client-runtime/rooms';
import { DATE_LANGUAGE, firstChars, type RoomMessage, type RoomRecord } from '@goodvibes/contracts';
import { dayOrTime, oneLine } from './modals/mail.ts';
import { openChatOfAgent, type OpenChatActions } from './open-chat.ts';
import { copyText, headed, KeptRows } from './page-components.ts';
import { PagedRows, READ_AHEAD } from './paged-list.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import { getActiveSession, type TuiSessionActions, type TuiSessionState } from './tui-state.ts';

/** A room that was opened, with what was read of it. */
interface OpenRoom {
  /** As it was when it was opened. */
  readonly record: RoomRecord;
  page?: RoomPage | undefined;
  problem?: string | undefined;
  isReadingOlder?: boolean | undefined;
  olderProblem?: string | undefined;
  /** Counts the readings; the newest is shown. */
  turn: number;
}

type Page =
  | { readonly at: 'list' }
  | { readonly at: 'room' | 'who' | 'add'; readonly room: OpenRoom }
  | { readonly at: 'agent'; readonly room: OpenRoom; readonly id: string }
  /** `written` is the same object as long as the page is open: its lines are kept for it. */
  | { readonly at: 'message'; readonly message: RoomMessage; readonly written: { readonly text: string } };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = OpenChatActions & Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

/** More than fits into a row of the widest window. */
const ROW_CHARS = 200;
/** Rows of the first page above the rooms. */
const ABOVE = 1;

const inRow = (text: string): string => oneLine(firstChars(text, ROW_CHARS));
const asItIs = ({ record, page }: OpenRoom): RoomRecord => page?.room ?? record;
const writerOf = ({ senderKind, senderDisplayName }: RoomMessage): string => (senderKind === 'agent' ? senderDisplayName : 'You');

/** What is written for a room and not sent yet. It is still there when the person comes back from a chat. */
const drafts = new WeakMap<GoodVibesClient, Map<string, string>>();

function draftsOf(client: GoodVibesClient): Map<string, string> {
  const known = drafts.get(client) ?? new Map<string, string>();
  drafts.set(client, known);
  return known;
}

class RoomScreen extends PagesScreen<Page> {
  readonly name = 'Rooms';
  private readonly list: PagedRows<RoomRecord>;
  private readonly opened = new Map<string, OpenRoom>();
  private readonly drafts: Map<string, string>;
  private readonly kept = new KeptRows<RoomMessage>();

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'list' });
    this.drafts = draftsOf(tui.client);
    this.list = new PagedRows(({ limit, offset }) => loadRooms(this.call, { limit, offset }), () => this.showList());
  }

  begin(): void {
    this.show();
    void this.list.reload().then(() => {
      // The room something was written in last is the one that is mostly looked for.
      if (this.list.total > 0 && this.page.at === 'list' && !this.isTouched && !this.screen.editor) this.beginAt(ABOVE);
    });
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind !== undefined && kind !== 'rooms') return;
    void this.list.reload();
    const { room } = this;
    if (!room) return;
    void this.load(room);
    if (loadsByItself(room.olderProblem ?? '')) void this.loadOlder(room);
  }

  /** The room that is open, also below another page. */
  private get room(): OpenRoom | undefined {
    return this.screen.path.flatMap(({ page }) => ('room' in page ? [page.room] : [])).at(-1);
  }

  /** The list was read again: the room that is selected stays selected. */
  private showList(): boolean {
    const { path, selectedIndex } = this.screen;
    const at = path.length === 1 ? selectedIndex : path[0]!.selectedIndex;
    return this.follow((page) => page.at === 'list', at < ABOVE ? at : ABOVE + this.list.selectedIndex);
  }

  protected override selected(page: Page, index: number): void {
    if (page.at === 'list') this.list.select(index - ABOVE);
    if (page.at === 'room' && page.room.olderProblem === undefined && index >= this.roomView(page.room).rows.length - READ_AHEAD) void this.loadOlder(page.room);
  }

  /** What is written stays there until it is sent, so that the messages can be looked at meanwhile. */
  override escape(): void {
    const { page, screen: { editor } } = this;
    if (page.at !== 'room' || !editor) {
      super.escape();
      return;
    }
    this.keepDraft(page.room, editor.text);
    this.screen.editor = undefined;
    this.say(undefined);
  }

  private keepDraft({ record: { id } }: OpenRoom, text: string): void {
    if (text.trim()) this.drafts.set(id, text);
    else this.drafts.delete(id);
  }

  private async load(room: OpenRoom): Promise<void> {
    room.turn += 1;
    const { turn } = room;
    const put = (change: () => void): void => { if (turn === room.turn) this.keepingRows(change); };
    try {
      const now = await loadRoom(this.call, room.record.id);
      put(() => {
        room.page = withNewest(room.page, now);
        room.problem = undefined;
      });
    } catch (err) {
      put(() => { room.problem = whyNotLoaded(err); });
    }
  }

  private async loadOlder(room: OpenRoom): Promise<void> {
    const [oldest] = room.page?.messages ?? [];
    if (!oldest || !room.page?.hasOlder || room.isReadingOlder) return;
    this.keepingRows(() => {
      room.isReadingOlder = true;
      room.olderProblem = undefined;
    });
    let change: () => void;
    try {
      const older = await loadRoom(this.call, room.record.id, oldest);
      change = () => { room.page = room.page && withOlder(room.page, oldest, older); };
    } catch (err) {
      change = () => { room.olderProblem = whyNotLoaded(err); };
    }
    this.keepingRows(() => {
      room.isReadingOlder = false;
      change();
    });
  }

  private change(room: OpenRoom, doing: string, act: () => Promise<string>): void {
    // Who leaves or joins stays on the page, where the other of the two is now
    const back = this.page.at === 'who' ? undefined : this.backFromHere();
    this.work(doing, async () => {
      const said = await act();
      back?.();
      void this.load(room);
      return said;
    });
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'list': return this.listView();
      case 'room': return this.roomView(page.room);
      case 'who': return this.whoView(page.room);
      case 'add': return this.addView(page.room);
      case 'agent': return this.agentView(page.room, page.id);
      case 'message': return this.messageView(page.message, page.written);
    }
  }

  private listView(): View {
    const { rows, total, problem } = this.list;
    const { projects } = this.client.getState();
    return {
      title: '',
      lines: [
        ...(problem === undefined ? [] : [{ text: whyNotDone('The rooms could not be loaded', problem), isWarning: true }]),
        ...(rows ? (total === 0 ? [{ text: `There is no room yet. ${ABOUT_ROOMS}` }] : []) : problem === undefined ? [{ text: 'Loading…' }] : []),
      ],
      rowsToCome: total - (rows?.length ?? 0),
      rows: [
        { id: 'new', label: 'New room…', run: () => this.askName() },
        ...headed(total === 1 ? '1 room' : `${total.toLocaleString()} rooms`, (rows ?? []).map((room) => ({
          id: room.id,
          label: inRow(room.title),
          detail: projects.find(({ id }) => id === room.projectId)?.name,
          right: dayOrTime(room.updatedAt),
          run: () => this.openRoom(room),
        }))),
        ...(problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: () => void this.list.reload() }]),
      ],
    };
  }

  private worksIn(projectId: string | undefined): string | undefined {
    return agentsWorkIn(this.client.getState().projects, projectId);
  }

  private askName(): void {
    const { projectId } = getActiveSession(this.tui);
    this.edit({
      label: 'Name of the new room',
      help: this.worksIn(projectId),
      enter: 'add it',
      before: '',
      problemOf: (text) => (text.trim().length > ROOM_NAME_CHARS ? `A name has at most ${ROOM_NAME_CHARS} characters.` : text.trim() === '' ? 'It needs a name.' : undefined),
      save: (_, title) => this.create(title, projectId),
    });
  }

  private create(title: string, projectId: string): void {
    this.work('Adding the room', async () => {
      const record = await createRoom(this.call, title, projectId);
      void this.list.reload();
      // Another name can be typed there by now.
      if (!this.isOver() && this.page.at === 'list' && this.screen.editor?.text === title) this.openWho(this.openRoom(record));
      return roomIsMade(record);
    });
  }

  private openRoom(record: RoomRecord): OpenRoom {
    const room = this.opened.get(record.id) ?? { record, turn: 0 };
    this.opened.set(record.id, room);
    this.open({ at: 'room', room });
    void this.load(room);
    return room;
  }

  private roomView(room: OpenRoom): View {
    const { page, problem } = room;
    const now = asItIs(room);
    const draft = this.drafts.get(now.id);
    return {
      title: inRow(now.title),
      lines: [
        ...(problem === undefined ? [] : [{ text: whyNotDone('The messages of this room could not be loaded', problem), isWarning: true }]),
        ...(page ? (page.messages.length === 0 ? [{ text: 'Nothing was written here yet.' }] : []) : problem === undefined ? [{ text: 'Loading…' }] : []),
      ],
      rows: [
        { id: 'write', label: 'Write a message…', detail: draft && inRow(draft), run: () => this.writeIn(room) },
        {
          id: 'who',
          label: 'Who is in it…',
          detail: [...(isInRoom(now) ? ['you'] : []), ...agentsIn(now).map(({ displayName }) => `@${inRow(displayName)}`)].join(', ') || 'nobody',
          run: () => this.openWho(room),
        },
        ...(problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: () => void this.load(room) }]),
        ...headed('Messages, the newest first', this.messageRows(room)),
      ],
    };
  }

  private openWho(room: OpenRoom): void {
    this.open({ at: 'who', room });
  }

  private whoView(room: OpenRoom): View {
    const now = asItIs(room);
    const { id, projectId } = now;
    const agents = agentsIn(now);
    const where = this.worksIn(projectId);
    return {
      title: `Who is in "${inRow(now.title)}"`,
      lines: [...(agents.length === 0 ? [{ text: 'No agent is in it yet.' }] : []), ...(where === undefined ? [] : [{ text: where }])],
      rows: [
        ...agents.map((agent): Row => ({
          id: agent.id,
          label: `@${inRow(agent.displayName)}`,
          detail: agent.driverId && nameOfProgram(agent.driverId),
          run: () => this.open({ at: 'agent', room, id: agent.id }),
        })),
        ...(programsToAdd(now).length > 0 ? [{ id: 'add', label: 'Add an agent…', run: () => this.openAdd(room) }] : []),
        isInRoom(now)
          ? { id: 'leave', label: 'Leave the room', decides: true, run: () => this.change(room, 'Leaving the room', () => leaveRoom(this.call, id)) }
          : { id: 'join', label: 'Join the room', decides: true, run: () => this.change(room, 'Joining the room', () => joinRoom(this.call, id)) },
      ],
    };
  }

  private messageRows(room: OpenRoom): Row[] {
    const { messages = [], hasOlder = false } = room.page ?? {};
    const [oldest] = messages;
    return [
      ...this.kept.of(messages, new Date().toDateString(), (message) => ({
        id: message.id,
        label: inRow(writerOf(message)),
        detail: inRow(message.content),
        right: dayOrTime(message.createdAt),
        run: () => this.open({ at: 'message', message, written: { text: message.content } }),
      })).toReversed(),
      // Named by what it follows, so that the selection is on the first of the older ones when they are there.
      ...(hasOlder && oldest ? [{
        id: `older ${oldest.id}`,
        label: room.isReadingOlder ? 'Older ones are loading…' : room.olderProblem === undefined ? 'Show older ones' : 'Try to load the older ones again',
        detail: room.olderProblem,
        isMuted: room.isReadingOlder,
        run: () => void this.loadOlder(room),
      }] : []),
    ];
  }

  private writeIn(room: OpenRoom): void {
    const now = asItIs(room);
    const names = agentsIn(now).map(({ displayName }) => `@${displayName}`);
    this.write({
      label: 'Message',
      enter: 'send',
      help: names.length > 0
        ? `Write @ and the name of the one that should answer: ${names.join(', ')}.`
        : 'No agent is in this room yet to answer it.',
      before: '',
      problemOf: (text) => (text.trim() === '' ? 'Nothing is written yet.' : undefined),
      save: (_, text) => this.send(room, text),
    }, this.drafts.get(now.id));
  }

  private send(room: OpenRoom, text: string): void {
    // It isn't lost when it can't be sent and the screen was closed meanwhile.
    this.keepDraft(room, text);
    this.work('Sending', async () => {
      const done = await writeInRoom(this.call, asItIs(room), text);
      const { page, screen, drafts: all } = this;
      if (all.get(room.record.id) === text) all.delete(room.record.id);
      // What was typed since then stays.
      if (!this.isOver() && page.at === 'room' && page.room === room && screen.editor?.text === text) screen.editor = undefined;
      void this.load(room);
      return done;
    });
  }

  private openAdd(room: OpenRoom): void {
    this.open({ at: 'add', room });
    // What is known of the programs stands there already.
    void this.client.openDrivers().catch(() => {});
  }

  private addView(room: OpenRoom): View {
    const { drivers } = this.client.getState();
    return {
      title: 'Agent to add to this room',
      lines: [],
      rows: programsToAdd(asItIs(room)).map((driverId): Row => {
        const name = nameOfProgram(driverId);
        return {
          id: driverId, label: name, right: stateInList(drivers, driverId), decides: true,
          run: () => this.change(room, `Adding ${name}`, () => addAgentTo(this.call, room.record.id, driverId, name)),
        };
      }),
    };
  }

  private agentView(room: OpenRoom, id: string): View {
    const agent = agentsIn(asItIs(room)).find((one) => one.id === id);
    if (!agent) return { title: 'Agent', lines: [{ text: 'This agent is no longer in the room.' }], rows: [] };
    const { displayName, driverId } = agent;
    const chatId = room.page?.agentChats[id];
    const isHere = chatId !== undefined && chatId === this.tui.activeSessionId;
    return {
      title: `@${inRow(displayName)}`,
      lines: [...(driverId ? [{ text: nameOfProgram(driverId) }] : []), ...(isHere ? [{ text: 'Its chat is the one that is open.' }] : [])],
      rows: [
        ...(chatId === undefined || isHere ? [] : [{ id: 'open', label: 'Open its chat', run: () => this.openChat(chatId) }]),
        {
          id: 'out',
          label: 'Take it out of the room',
          decides: true,
          run: () => this.change(room, `Taking ${displayName} out`, () => takeAgentOut(this.call, room.record.id, agent)),
        },
      ],
    };
  }

  private openChat(sessionId: string): void {
    const { tui, actions } = this;
    actions.closeModal(null);
    void openChatOfAgent(tui, actions, sessionId, [...tui.openedFrom, tui.activeSessionId]);
  }

  private messageView(message: RoomMessage, written: { readonly text: string }): View {
    const { content, createdAt } = message;
    return {
      title: `${inRow(writerOf(message))}, ${new Date(createdAt).toLocaleString(DATE_LANGUAGE, { dateStyle: 'medium', timeStyle: 'short' })}`,
      lines: [],
      rows: [{ id: 'copy', label: 'Copy it', run: () => copyText(this.tui, content, 'the message', (notice) => this.say(notice)) }],
      written,
    };
  }
}

export function openRoomScreen(tui: TuiSessionState, actions: Actions): void {
  new RoomScreen(tui, actions).begin();
}
