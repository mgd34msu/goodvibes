/** The assistant as this window knows it: what it is called, what it does, and which of its messages were seen here. */
import {
  assistantLine, FIGURE_COLORS, firstUnread, isUnknownMethod, loadAssistant, markAssistantRead, placeLine, whyNotLoaded, type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import type { AssistantSettings, AssistantState, MessageRecord } from '@goodvibes/contracts';
import { ASSISTANT_NAME } from '@goodvibes/contracts/assistant-calls';
import type { ListedAssistant } from './modals.ts';
import type { BlockStart } from './transcript-rows.ts';
import type { TuiSessionState } from './tui-state.ts';

const callOf = ({ client }: TuiSessionState): ProgramRpcCall => (method, params, options) => client.call(method, params, options);

const isWritten = ({ role, isSummary, deliveryState }: MessageRecord): boolean => role === 'assistant' && !isSummary && deliveryState !== 'streaming';

export type ChosenAtFirst = Pick<AssistantSettings, 'name' | 'look' | 'briefingTime' | 'looksAt' | 'channels'>;

export class AssistantHere {
  state: AssistantState | undefined;
  /** Its part of GoodVibes is switched off. */
  isOff = false;
  /** Why it isn't known. */
  problem: string | undefined;
  /** What was chosen for it before it is started. */
  setup: ChosenAtFirst | undefined;
  private turn = 0;
  /** The name of its project, which is there from when it was set up, also while it is switched off. */
  private nameThere: string | undefined;
  /** The newest message of its chat when the person pressed a key last. What came after that may stand on a screen nobody looks at. */
  private knownTo: string | undefined;
  /** What the service was told last that the person has seen. */
  private seenTo: string | undefined;

  get name(): string {
    return this.state?.settings.name ?? this.nameThere ?? ASSISTANT_NAME;
  }

  get chatId(): string | undefined {
    return this.state?.chat?.sessionId;
  }

  /** Who answers in a channel without a project. Until it is set up that is the project used last. */
  get inChannels(): string | undefined {
    return this.state?.chat && `${this.name}, your assistant`;
  }

  /** The color of its figure. One that is a picture has none. */
  get color(): string | undefined {
    const look = this.state?.settings.look;
    return look?.kind === 'figure' ? FIGURE_COLORS[look.color] : undefined;
  }

  /** Whether there is one on this connection, and what is said is about the computer here. */
  static isHere({ client, deps }: TuiSessionState): boolean {
    return client.getState().rights === undefined && deps.sshActive !== true;
  }

  isItsChat({ activeSessionId }: Pick<TuiSessionState, 'activeSessionId'>): boolean {
    return this.chatId !== undefined && activeSessionId === this.chatId;
  }

  /** To be called at the start, whenever something about it has changed, and when the service is back. Before it is set up there is nothing to read. */
  read(tui: TuiSessionState, renderNow: () => void): void {
    this.turn += 1;
    const { turn } = this;
    this.nameThere = AssistantHere.isHere(tui) ? tui.client.getState().assistantProject?.name : undefined;
    if (this.nameThere === undefined) return;
    void loadAssistant(callOf(tui)).then((state) => {
      if (turn !== this.turn) return;
      this.follow(tui, state);
      renderNow();
    }, (err: unknown) => {
      if (turn !== this.turn) return;
      this.fail(err);
      renderNow();
    });
  }

  /** It could not be loaded. */
  fail(err: unknown): void {
    this.isOff = isUnknownMethod(err);
    this.problem = this.isOff ? undefined : whyNotLoaded(err);
    if (this.isOff) this.state = undefined;
  }

  /** What an answer of the service says it is now. */
  put(state: AssistantState): void {
    this.turn += 1;
    this.state = state;
    this.isOff = false;
    this.problem = undefined;
  }

  /** For when the window goes to another machine. */
  clear(): void {
    this.turn += 1;
    Object.assign(this, { state: undefined, nameThere: undefined, isOff: false, problem: undefined, setup: undefined, knownTo: undefined, seenTo: undefined });
  }

  /** What it has written by itself while nobody was here begins at the top of the screen, however much there is of it. */
  private follow(tui: TuiSessionState, state: AssistantState): void {
    const before = this.state?.unread ?? 0;
    const wasThere = this.state !== undefined;
    this.put(state);
    if (!wasThere || state.unread <= before || tui.decoder.hasFocus === true || !this.isItsChat(tui) || tui.compositor.getScrollOffset() > 0) return;
    const messages = this.messages(tui);
    const first = firstUnread(messages, state.unread);
    if (first !== undefined && messages.find(({ id }) => id === first)?.unasked) this.goTo(tui, first);
  }

  private messages({ client }: TuiSessionState): readonly MessageRecord[] {
    return (this.chatId !== undefined && client.getState().messagesBySession[this.chatId]) || [];
  }

  private goTo({ compositor }: TuiSessionState, messageId: string): void {
    compositor.goTo({ block: messageId, group: undefined, groupsBefore: 0, chars: 0, text: '', isBlank: true }, 1);
  }

  /** Its chat was opened: goes to the first message no screen has shown, or to the end, where writing goes on. */
  beginAtUnread(tui: TuiSessionState): void {
    if (!this.isItsChat(tui)) return;
    const first = firstUnread(this.messages(tui), this.state?.unread ?? 0);
    if (first === undefined) tui.compositor.scrollToBottom();
    else this.goTo(tui, first);
  }

  /** The person has pressed a key or clicked, so what is there now is seen as soon as it stands on the screen. */
  personActs(tui: TuiSessionState): void {
    if (this.state?.chat) this.knownTo = this.messages(tui).at(-1)?.id ?? this.state.last?.messageId;
  }

  /** After a frame was drawn: what stands on it counts as read, once somebody is at this window. */
  noteShown(tui: TuiSessionState, blocks: () => readonly BlockStart[]): void {
    const { state } = this;
    if (!state?.unread || !this.isItsChat(tui) || tui.modal || tui.activeWorkspaceModal) return;
    const messages = this.messages(tui);
    const known = tui.decoder.hasFocus === true ? messages.length : 1 + messages.findIndex(({ id }) => id === this.knownTo);
    const { to } = tui.compositor.itemsAround(0);
    const begun = new Set(blocks().flatMap(({ id, item }) => (item < to ? [id] : [])));
    const seen = messages.findLastIndex((message, at) => at < known && isWritten(message) && begun.has(message.id));
    const upTo = messages[seen]?.id;
    if (upTo === undefined || upTo === this.seenTo || seen < messages.findIndex(({ id }) => id === firstUnread(messages, state.unread))) return;
    this.seenTo = upTo;
    markAssistantRead(callOf(tui), upTo).then((now) => this.put(now), () => { this.seenTo = undefined; });
  }

  /** How it stands in the list of chats. `isSetUp` is false as long as it has no chat. */
  listed(tui: TuiSessionState): ListedAssistant {
    const { state, name, color, isOff, problem } = this;
    const { sessions, assistantProject } = tui.client.getState();
    const session = sessions.find(({ id }) => id === this.chatId);
    const isAnswering = session?.status === 'running' || session?.status === 'waiting_approval';
    const { text, needsUser } = placeLine(state, isAnswering);
    const does = state?.chat ? assistantLine(state, isAnswering) : '';
    const isWorking = isAnswering || (state?.doing.length ?? 0) > 0;
    return {
      name,
      color,
      text: state ? text : !assistantProject ? 'Set it up' : isOff ? 'Switched off' : problem === undefined ? '' : 'It could not be loaded',
      needsUser,
      unread: state?.unread ?? 0,
      does,
      // The beginning of what it works on still says something, that of a time doesn't
      doesShort: isWorking ? does : state?.settings.isPaused ? 'Paused' : '',
      isSetUp: state?.chat !== undefined,
      isOpen: this.isItsChat(tui),
      problem,
    };
  }
}
