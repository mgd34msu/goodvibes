/**
 * The chat of the assistant on all of the user's machines. The one it works on says what has changed in it, and the others
 * put that into theirs, row by row, and show it as it comes. When that machine can't be reached any more, one of them has
 * everything it needs to go on in the middle of a reply.
 */
import {
  ASSISTANT_CHAT_ID,
  ASSISTANT_ELSEWHERE,
  unrefTimer,
  type AssistantChange,
  type AssistantCopy,
  type AssistantMachines,
  type AttachmentRecord,
  type ChangeMark,
  type FollowedCopy,
  type MessagePart,
  type MessageRecord,
  type OneUseSecretPromptRecord,
  type SessionEvent,
} from '@goodvibes/contracts';
import {
  CHAT_SETTINGS, CHAT_STATE, copiedId, groupTimeOf, isCopiedRow, keyInCopiedId, moveOf, ONE_ROW, readRunTurn,
  type CommitEntry, type CopiedRow, type GroupTime, type TimeChange,
} from '@goodvibes/kernel';
import type { AssistantStore, LiveKind, LiveRows } from '@goodvibes/mod-assistant';
import { assistantFolder } from '@goodvibes/sandbox';
import { attachmentFilesDir } from './attachment-files.ts';
import type { DaemonContext } from './daemon-context.ts';
import { isCallAtWork } from './unprompted-turns.ts';

/** How often it goes to the other machines while a reply grows. A long one goes less often, so that it doesn't fill a slow line. */
const EVERY_MS = 300;
const LENGTH_PER_MS = 100;
const REPEATS_STATE_AFTER_MS = 2_000;
/** When so many messages come at once, an app that shows the chat reads it again. */
const MANY_MESSAGES = 50;

type Change = Parameters<LiveRows['write']>[0][number];
type Settings = NonNullable<Parameters<DaemonContext['engine']['setSessionOverrides']>[1]>;

/** The chat of the assistant while another machine is at work in it: that one does what follows from what happens in it. */
export const isOnlyShown = ({ assistantMachines }: { readonly assistantMachines: Pick<AssistantMachines, 'isChatHere'> }, sessionId: string | undefined): boolean => (
  sessionId === ASSISTANT_CHAT_ID && !assistantMachines.isChatHere());

const asEntry = (event: SessionEvent, at?: number): CommitEntry => ({ sessionId: ASSISTANT_CHAT_ID, event, ...(at !== undefined ? { at } : {}) });

/** What was added to a text at its end; undefined when it has become another one. */
const addedTo = (before = '', after = ''): string | undefined => (after.startsWith(before) ? after.slice(before.length) : undefined);

const isSame = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

const isOwnPart = ({ kind }: MessagePart): boolean => kind === 'agent' || kind === 'workflow';

/** `isCutOff`: its machine or GoodVibes there went off. One that is cut off without that was paused. */
function endOf({ id, turnId, sessionId, content, deliveryState, error, isSteered, isCutOff: isInTwo }: MessageRecord, isCutOff: boolean): SessionEvent | undefined {
  if (turnId === undefined) return undefined;
  const turn = { sessionId, turnId, assistantMessageId: id };
  switch (deliveryState) {
    case 'sent': return { type: 'turn.completed', ...turn, content };
    case 'cancelled': return {
      type: 'turn.cancelled', ...turn, partialContent: content, ...(isSteered ? { isSteered } : {}), ...(isCutOff ? { isCutOff } : isInTwo ? { isPaused: true } : {}),
    };
    case 'failed': return { type: 'turn.failed', ...turn, error: error ?? content };
    default: return undefined;
  }
}

/** What has come to a reply that is still being written, in pieces; undefined when it has to be shown anew as a whole. */
function growthOf(before: MessageRecord, after: MessageRecord): SessionEvent[] | undefined {
  const { sessionId, id: assistantMessageId, turnId, parts = [] } = after;
  const text = addedTo(before.content, after.content);
  const thinking = addedTo(before.thinking, after.thinking);
  if (turnId === undefined || text === undefined || thinking === undefined) return undefined;
  if (!isSame((before.parts ?? []).filter(isOwnPart), parts.filter(isOwnPart))) return undefined;
  const turn = { sessionId, turnId };
  const known = new Map((before.tools ?? []).map((tool) => [tool.callId, tool]));
  const tools = (after.tools ?? []).filter((tool) => !isSame(known.get(tool.callId), tool));
  const files = (after.attachments ?? []).filter(({ id }) => !before.attachments?.some((file) => file.id === id));
  const division = { parts, text: after.content.length, thinking: after.thinking?.length ?? 0 };
  return [
    ...tools.map((tool): SessionEvent => ({ type: 'turn.tool_call', ...turn, tool })),
    ...(files.length > 0 ? [{ type: 'turn.files', ...turn, attachments: files } satisfies SessionEvent] : []),
    ...(thinking ? [{ type: 'turn.thinking_delta', ...turn, assistantMessageId, delta: thinking, offset: before.thinking?.length ?? 0, division } satisfies SessionEvent] : []),
    ...(text ? [{ type: 'turn.delta', ...turn, assistantMessageId, delta: text, offset: before.content.length, division } satisfies SessionEvent] : []),
  ];
}

/** The hashes under which the files of these messages are kept beside the chat. */
export function filesOf(messages: readonly { readonly attachments?: readonly AttachmentRecord[] | undefined }[]): string[] {
  return [...new Set(messages.flatMap(({ attachments = [] }) => attachments.flatMap(({ storedAs }) => storedAs ?? [])))];
}

export class AssistantChatCopy implements FollowedCopy, LiveRows {
  private hearers = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private repeating: ReturnType<typeof setTimeout> | undefined;
  private lookedAt = 0;
  /** Those that the chat shows here, while they are given to another machine. */
  private shown: ReadonlySet<string> | undefined | null = null;
  /** What another machine does in the chat, as it said while this one was at work in it too. */
  private doneThere: Change | undefined;
  /** The program that writes a reply right now doesn't know all messages before it. */
  private isOutdated = false;
  private readonly endings: (() => void)[] = [];
  private readonly time: GroupTime;
  /** Called with the files that messages of another machine name. */
  onFiles: ((storedAs: readonly string[]) => void) | undefined;
  /** Called when a text to a chat channel has come here that is to be sent from here. */
  onTexts: (() => void) | undefined;

  constructor(
    private readonly daemon: Pick<DaemonContext, 'sink' | 'engine' | 'exposure' | 'dataDir' | 'assistantMachines' | 'activeDriverSessions' | 'idleDriverSessions'>,
    private readonly store: AssistantStore,
    /** Makes the chat, when another machine has set the assistant up. */
    private readonly openChat: () => void,
  ) {
    store.live = this;
    const { sink, engine, dataDir } = daemon;
    sink.transcript.isElsewhere = (sessionId) => isOnlyShown(daemon, sessionId);
    sink.copiedChat.setOwnFolders([
      { from: assistantFolder(dataDir), to: '{{folder of the assistant}}' },
      { from: attachmentFilesDir(dataDir, ASSISTANT_CHAT_ID), to: '{{attachments of the assistant}}' },
    ]);
    sink.copiedChat.follow('channelReply', { name: 'daemon_channel_replies', keys: ['message_id', 'channel_id'], isAfterMessages: true });
    // What a backup has brought here waits for the user of this machine.
    sink.copiedChat.follow('channelText', {
      name: 'daemon_channel_texts',
      keys: ['key'],
      only: 'ROW.key IS NOT NULL AND ROW.from_backup = 0',
      own: ['id', 'from_backup', 'earlier_noted', 'from_machine_at'],
      isAfterMessages: true,
    });
    // What asked for these passwords is gone with the last end of GoodVibes.
    for (const id of store.own('prompt')) if (!this.promptWith(id)) store.touch('prompt', id, { isGone: true });
    this.endings.push(
      sink.subscribe(({ event, sessionId }) => {
        if (sessionId !== ASSISTANT_CHAT_ID) return;
        if (event.type === 'secret_prompt.requested') this.promptChanged(event.prompt.id, false);
        else if (event.type === 'secret_prompt.resolved') this.promptChanged(event.promptId, true);
        const hasEnded = event.type === 'turn.completed' || event.type === 'turn.failed' || event.type === 'turn.cancelled';
        if (hasEnded && this.isOutdated) sink.whenAllTold(() => this.readAnew());
        this.lookSoon(hasEnded);
      }),
      engine.onOverridesChanged((sessionId) => { if (sessionId === ASSISTANT_CHAT_ID) this.lookSoon(); }),
    );
    this.time = groupTimeOf(sink.db);
    sink.copiedChat.goBy(() => this.time.toHere(this.time.now()));
    this.endings.push(this.time.hold('chat', (change) => this.moveTimes(change)));
  }

  /** In the chat stands what the clock of this computer says. The machines give it to each other by the time all of them have. */
  private moveTimes(change: TimeChange): void {
    const { store, daemon: { sink: { copiedChat } } } = this;
    // What was changed here before that is new for the others, and this isn't.
    this.look();
    copiedChat.moveTimes(change.to - change.from, change.by === 0 ? undefined : (
      (kind, id, at) => moveOf(change, store.originOf(kind, id) ?? store.origin, at - change.from)));
    copiedChat.forgetChanges();
    this.showAnew();
  }

  dispose(): void {
    for (const end of this.endings.splice(0)) end();
    clearTimeout(this.timer);
    clearTimeout(this.repeating);
    if (this.store.live === this) this.store.live = undefined;
  }

  // ---------------------------------------------------------------------------
  // For the other machines
  // ---------------------------------------------------------------------------

  changesSince(cursor: string | undefined, maxBytes: number): ReturnType<AssistantCopy['changesSince']> {
    this.look();
    this.shown = null;
    return this.store.changesSince(cursor, maxBytes);
  }

  take(changes: readonly AssistantChange[]): void {
    // What was changed here before that counts as such.
    this.look();
    this.store.take(changes);
    // Another machine at work in it does that itself.
    if (!this.daemon.assistantMachines.isSaidHere()) return;
    if (changes.some(({ kind }) => kind === 'queued')) this.daemon.engine.drainSessionQueue(ASSISTANT_CHAT_ID);
    if (changes.some(({ kind, value }) => kind === 'channelText' && value !== undefined)) this.onTexts?.();
  }

  place(): string {
    this.look();
    return this.store.placeNow();
  }

  /** The others get it at once with this, and not only when it is looked at next. */
  changedAfter(place: string): ChangeMark[] {
    this.look();
    return this.store.changedAfter(place);
  }

  has(changes: readonly ChangeMark[]): boolean {
    return this.store.has(changes);
  }

  onChange(listener: () => void): () => void {
    this.hearers += 1;
    const stop = this.store.onChange(listener);
    this.lookSoon();
    return () => {
      this.hearers -= 1;
      stop();
    };
  }

  /** Tells the other machines what has changed in the chat. `isLeft`: another machine has left it so. `isAnew`: also what it does now, which they may have otherwise. */
  look({ isLeft = false, isAnew = false }: { readonly isLeft?: boolean; readonly isAnew?: boolean } = {}): boolean {
    const { store, daemon: { sink, assistantMachines } } = this;
    this.lookedAt = performance.now();
    if (sink.isClosed()) return false;
    let hasChanged = false;
    store.together(() => {
      if (isAnew) sink.copiedChat.noteChange(CHAT_STATE, ONE_ROW);
      for (const { kind, id } of sink.copiedChat.takeChanges()) {
        // What it does right now, the machine says that is at work in it.
        if (kind === CHAT_STATE && !assistantMachines.isSaidHere()) continue;
        store.touch(kind as LiveKind, id, { isGone: !sink.copiedChat.isThere(kind, id), isLeft });
        hasChanged = true;
      }
    });
    return hasChanged;
  }

  private lookSoon(hasEnded = false): void {
    if (this.hearers === 0 || (this.timer !== undefined && !hasEnded)) return;
    clearTimeout(this.timer);
    // Another machine that had to take over now would write a whole reply once more.
    const every = hasEnded ? 0 : Math.max(EVERY_MS, this.daemon.sink.copiedChat.lengthInWriting() / LENGTH_PER_MS);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      // Something more may be stored after what was told of.
      if (this.look()) this.lookSoon();
    }, Math.max(0, this.lookedAt + every - performance.now()));
  }

  /**
   * Messages that stand before others which a program here already has in its conversation are unknown to it. So the next
   * reply begins one that reads the whole chat.
   */
  private readAnew(): void {
    const { sink, activeDriverSessions, idleDriverSessions } = this.daemon;
    this.isOutdated = sink.turnAtWork(ASSISTANT_CHAT_ID) !== undefined && this.daemon.assistantMachines.isChatHere();
    if (this.isOutdated) return;
    const entry = activeDriverSessions.get(ASSISTANT_CHAT_ID);
    if (entry) entry.seenThrough = undefined;
    void idleDriverSessions.closeOf(ASSISTANT_CHAT_ID).catch(() => {});
    for (const { program } of idleDriverSessions.conversations.programIds(ASSISTANT_CHAT_ID)) idleDriverSessions.conversations.delete(ASSISTANT_CHAT_ID, program);
  }

  private promptWith(id: string): OneUseSecretPromptRecord | undefined {
    return this.daemon.sink.listSecretPrompts().find((prompt) => prompt.id === id);
  }

  private promptChanged(id: string, isGone: boolean): void {
    // One of another machine is told of here by `write`.
    if (this.daemon.assistantMachines.isChatHere() && this.isOwn('prompt', id)) this.store.touch('prompt', id, { isGone });
  }

  private isOwn(kind: LiveKind, id: string): boolean {
    return [undefined, this.store.origin].includes(this.store.originOf(kind, id));
  }

  /** The machine a card or a request for a password in the chat waits on; undefined when it is none that is known. */
  askedOn(cardId: string): string | undefined {
    return this.store.originOf('card', copiedId(cardId)) ?? this.store.originOf('prompt', cardId);
  }

  /** The machine that writes this message, or has put the last change of it into the chat. */
  writtenOn(messageId: string): string | undefined {
    return this.store.originOf('message', copiedId(messageId));
  }

  /** Whether this was written on this machine, and has not only come from another one. */
  isFromHere(kind: 'message' | 'queued', id: string): boolean {
    return this.isOwn(kind, copiedId(id));
  }

  read(kind: LiveKind, id: string): unknown {
    const { sink, engine } = this.daemon;
    const ahead = this.time.ahead();
    if (kind === 'prompt') {
      const prompt = this.promptWith(id);
      return prompt && { ...prompt, ahead } satisfies OfClock<OneUseSecretPromptRecord>;
    }
    const found = sink.copiedChat.read(kind, id);
    if (!found) return undefined;
    if (kind === CHAT_SETTINGS) return { ...found, overrides: engine.getSessionOverrides(ASSISTANT_CHAT_ID) ?? null };
    if (kind === CHAT_STATE) return { ...found, turn: sink.turnAtWork(ASSISTANT_CHAT_ID) };
    const row: OfClock<CopiedRow> = { ...found, ahead };
    if (kind !== 'message') return row;
    if (this.shown === null) this.shown = sink.copiedChat.shownIds();
    const { delivery_state: state, turn_id: turnId } = row.row;
    return {
      ...row,
      ...(this.shown && !this.shown.has(keyInCopiedId(id)) ? { isAside: true } : {}),
      ...(state === 'cancelled' && typeof turnId === 'string' && sink.wasCutOff(ASSISTANT_CHAT_ID, turnId) ? { isCutOff: true } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // From the other machines
  // ---------------------------------------------------------------------------

  /** With its times by the clock of this machine. */
  private asHere(change: Change): Change {
    const { value } = change;
    if (isPrompt(value)) {
      const { ahead, ...prompt } = value;
      const by = this.time.ahead() - ahead;
      return { ...change, value: { ...prompt, createdAt: prompt.createdAt + by, expiresAt: prompt.expiresAt + by } satisfies OneUseSecretPromptRecord };
    }
    if (!isCopiedRow(value) || !('ahead' in value) || typeof value.ahead !== 'number') return change;
    const here = this.daemon.sink.copiedChat.withTimes(value, this.time.ahead() - value.ahead);
    // The machine that was to send this text may have done so since without being heard.
    return { ...change, value: change.kind === 'channelText' ? { ...here, row: { ...here.row, from_machine_at: Date.now() } } : here };
  }

  /**
   * A machine that comes back after another one has gone on with its reply still says that it writes it, until it hears of
   * that. The reply stays over here meanwhile, as nothing more comes of it.
   */
  private withoutOver(changes: readonly Change[]): Change[] {
    const { assistantMachines } = this.daemon;
    return changes.flatMap((change) => {
      const { kind, value } = change;
      if ((kind !== 'message' && kind !== CHAT_STATE) || !isCopiedRow(value)) return change;
      const { delivery_state: state, turn_id: turnId, active_turn_id: atWork } = value.row;
      if (kind === CHAT_STATE) return typeof atWork === 'string' && assistantMachines.isGoneOnWith(atWork) ? [] : change;
      if (state !== 'streaming' || typeof turnId !== 'string' || !assistantMachines.isGoneOnWith(turnId)) return change;
      return { ...change, value: { ...value, isCutOff: true, row: { ...value.row, delivery_state: 'cancelled' } } };
    });
  }

  /** In the step that stores which changes these are. */
  write(given: readonly Change[]): void {
    const all = this.withoutOver(given.map((change) => this.asHere(change)));
    const { sink, assistantMachines } = this.daemon;
    const { copiedChat } = sink;
    if (!sink.getSession(ASSISTANT_CHAT_ID)) {
      const isDeleted = all.some(({ kind, value }) => kind === CHAT_SETTINGS && value === undefined);
      if (isDeleted || all.every(({ value }) => value === undefined)) return;
      this.openChat();
    } else if (all.some(({ kind, value }) => kind === CHAT_SETTINGS && value === undefined)) {
      this.daemon.engine.deleteSession(ASSISTANT_CHAT_ID);
      copiedChat.forgetChanges();
      return;
    }

    // A chat that is new here is none of this machine's, and that is only known once it is there.
    const isHere = assistantMachines.isChatHere();
    const state = all.find(({ kind }) => kind === CHAT_STATE);
    if (state) this.doneThere = isHere ? state : undefined;
    const rows = all.filter(({ kind }) => kind !== 'prompt' && (kind !== CHAT_STATE || !isHere));
    const messages = rows.filter(({ kind }) => kind === 'message');
    const ids = messages.map(({ id }) => keyInCopiedId(id));
    const cutOff = new Set(messages.filter(({ value }) => hasMark(value, 'isCutOff')).map(({ id }) => keyInCopiedId(id)));
    const { known, lastAt } = copiedChat.whichOf(ids);
    const added = messages.filter(({ id, value }) => value !== undefined && !known.has(keyInCopiedId(id)) && !hasMark(value, 'isAside'));
    const before = new Map(ids.map((id) => [id, messages.length > MANY_MESSAGES ? undefined : sink.getMessage(id)]));
    const putIn = (): void => {
      // The messages in the order they were written in, and what it does now at the end.
      for (const { kind, id, value } of rows) if (kind !== 'message' && kind !== CHAT_STATE) copiedChat.write(kind, id, value);
      for (const { kind, id, value } of [...messages].sort((a, b) => writtenAt(a) - writtenAt(b))) copiedChat.write(kind, id, value);
      for (const { kind, id, value } of rows) if (kind === CHAT_STATE) copiedChat.write(kind, id, value);
      copiedChat.forgetChanges();
    };
    const cards = new Set(rows.filter(({ kind, value }) => kind === 'card' && value !== undefined).map(({ id }) => keyInCopiedId(id)));
    const cardsBefore = new Set([...cards].filter((id) => sink.getApproval(id) !== undefined));
    const queuedBefore = new Map(sink.listQueued(ASSISTANT_CHAT_ID).map((item) => [item.id, item]));
    const lastBefore = sink.lastMessage(ASSISTANT_CHAT_ID)?.id;
    putIn();

    if (!isHere) this.keepWork(all);
    // One of the very same time can stand before the last one too.
    const isBetween = added.some((message) => writtenAt(message) <= lastAt);
    /** The chat goes on on another branch. */
    const isElsewhere = lastBefore !== undefined && sink.lastMessage(ASSISTANT_CHAT_ID, ({ id }) => id === lastBefore) === undefined;
    const isReadAgain = isBetween || isElsewhere || messages.length > MANY_MESSAGES
      || messages.some(({ value }, at) => value === undefined && known.has(ids[at]!));
    const written = isReadAgain ? [] : ids.flatMap((id) => sink.getMessage(id) ?? []).sort((a, b) => a.createdAt - b.createdAt);
    const together = new Set(ids);
    const told = [
      ...written.flatMap((message) => this.eventsOf(before.get(message.id), message, { isHere, isCutOff: cutOff.has(message.id), together })),
      ...this.eventsOfQueue(rows, queuedBefore),
      ...[...cards].flatMap((id) => {
        const approval = sink.getApproval(id);
        if (!approval) return [];
        return asEntry({ type: approval.status === 'pending' && !cardsBefore.has(id) ? 'approval.requested' : 'approval.resolved', approval });
      }),
      ...rows.flatMap(({ kind, id, value }) => {
        const note = kind === 'note' && value !== undefined ? sink.listNotes(ASSISTANT_CHAT_ID).find((known) => known.id === keyInCopiedId(id)) : undefined;
        return note ? asEntry({ type: 'session.noted', note }) : [];
      }),
      ...this.eventsOfPrompts(all),
    ];
    const session = sink.getSession(ASSISTANT_CHAT_ID);
    if (session && (isReadAgain || rows.some(({ kind }) => kind === CHAT_SETTINGS || kind === CHAT_STATE))) {
      told.push(asEntry({ type: 'session.updated', session, ...(isReadAgain ? { branchSwitched: true as const } : {}) }));
    }
    // An event changes the rows once more, as if this happened here now.
    if (told.length > 0) sink.commit(told, [], putIn);

    for (const { kind, value } of rows) if (kind === CHAT_SETTINGS) this.takeSettings(value);
    if (rows.some(({ kind }) => kind === 'source')) this.daemon.exposure.readAgain(ASSISTANT_CHAT_ID);
    const files = filesOf(ids.flatMap((id) => sink.getMessage(id) ?? []));
    if (files.length > 0) this.onFiles?.(files);
    // A model may have read of a reply or a call that it is still at work on another machine.
    const hasEnded = ids.some((id, at) => isAtWork(before.get(id)) && writtenAt(messages[at]!) < lastAt && !isAtWork(sink.getMessage(id)));
    if (isBetween || hasEnded || messages.length > MANY_MESSAGES) this.readAnew();
    if (!isHere) {
      const changed = new Set(sink.transcript.placeLate(Date.now()));
      if (changed.size > 0) sink.commit([...changed].flatMap((id) => sink.getMessage(id) ?? []).map((message) => asEntry({ type: 'message.upserted', message })));
      return;
    }
    if (all.some(({ kind }) => kind === CHAT_STATE)) this.repeatStateSoon();
    this.weaveIn(added.map(({ id }) => keyInCopiedId(id)));
  }

  /** Another machine alone is at work in the chat from now on. It may have said before what it does. */
  isElsewhere(): void {
    const { doneThere } = this;
    this.doneThere = undefined;
    // This one has said since what it did itself.
    if (!doneThere || this.isOwn(CHAT_STATE, ONE_ROW)) return;
    this.look();
    this.daemon.sink.db.transaction(() => this.write([doneThere]))();
  }

  /**
   * The others are told what it does here, not what another machine believes. That one may still be at work itself and say
   * the same of itself, until its reply has ended.
   */
  private repeatStateSoon(): void {
    this.repeating ??= setTimeout(() => {
      this.repeating = undefined;
      const { sink, assistantMachines } = this.daemon;
      if (sink.isClosed() || !assistantMachines.isSaidHere()) return;
      sink.copiedChat.noteChange(CHAT_STATE, ONE_ROW);
      this.look();
    }, REPEATS_STATE_AFTER_MS);
    unrefTimer(this.repeating);
  }

  /** When both machines had the assistant, its chat goes on with what either has written. */
  private weaveIn(ids: readonly string[]): void {
    const { sink } = this.daemon;
    if (ids.length === 0 || !sink.getSession(ASSISTANT_CHAT_ID)?.activeLeafId) return;
    sink.copiedChat.weaveIn(ids);
    this.showAnew();
  }

  /** What both have written stands in it once: these messages leave it on all machines. */
  takeOut(ids: readonly string[]): void {
    this.daemon.sink.db.transaction(() => {
      this.daemon.sink.copiedChat.takeOut(ids);
      this.showAnew();
    })();
    this.readAnew();
  }

  /** The apps read the chat again. */
  private showAnew(): void {
    const { sink } = this.daemon;
    const session = sink.getSession(ASSISTANT_CHAT_ID);
    if (session) sink.commit([asEntry({ type: 'session.updated', session, branchSwitched: true })]);
    this.lookSoon();
  }

  /** The machine it works on may go off at any time. What it is at now is kept, for the one that goes on with it. */
  private keepWork(changes: readonly Change[]): void {
    const state = changes.find(({ kind }) => kind === CHAT_STATE)?.value;
    if (state === undefined) return;
    const turn = readRunTurn((state as { readonly turn?: unknown }).turn);
    this.daemon.sink.setSetting(ASSISTANT_ELSEWHERE, turn ? { turn } : {});
  }

  private takeSettings(value: unknown): void {
    const { sink, engine } = this.daemon;
    if (!isCopiedRow(value)) return;
    const { overrides } = value as CopiedRow & { readonly overrides?: Settings | null };
    const wanted = overrides ?? undefined;
    if (!isSame(wanted, engine.getSessionOverrides(ASSISTANT_CHAT_ID))) {
      engine.setSessionOverrides(ASSISTANT_CHAT_ID, wanted);
      sink.copiedChat.forgetChanges();
    }
    const session = sink.getSession(ASSISTANT_CHAT_ID);
    const project = session && sink.getProject(session.projectId);
    if (project && project.name !== session.title) engine.upsertProject({ id: project.id, path: project.path, assistant: true, name: session.title });
  }

  /** `together` are the messages that came with this one. */
  private eventsOf(
    before: MessageRecord | undefined,
    message: MessageRecord,
    { isHere, isCutOff, together }: { readonly isHere: boolean; readonly isCutOff: boolean; readonly together: ReadonlySet<string> },
  ): CommitEntry[] {
    const { sink } = this.daemon;
    const { id, sessionId, role, turnId, parentId, deliveryState, driverId, createdAt } = message;
    const whole = asEntry({ type: 'message.upserted', message });
    // A reply of another machine isn't one that is being written here.
    if (isHere || role !== 'assistant' || turnId === undefined) return [whole];
    const wasWritten = before?.deliveryState === 'streaming';
    // Nothing had been said yet when the user wrote into the reply.
    const moved = before !== undefined && parentId !== undefined && parentId !== before.parentId
      ? [asEntry({ type: 'message.moved', sessionId, messageId: id, parentId, at: createdAt })] : [];
    if (before && wasWritten && deliveryState === 'streaming') return [...moved, ...(growthOf(before, message)?.map((event) => asEntry(event)) ?? [whole])];
    // It goes on below what the user has written into it: the same reply, in one more message.
    const parts = sink.partsOfReply(sessionId, turnId).map((part) => part.id);
    const at = parts.indexOf(id);
    const isBelow = at > 0 && together.has(parts[at - 1]!);
    const end = (before === undefined || wasWritten) && at === parts.length - 1 ? endOf(message, isCutOff) : undefined;
    const isBegun = !isBelow && (before === undefined || deliveryState === 'streaming');
    const userMessageId = !isBegun ? undefined : sink.db.query<{ id: string }, [string, string]>(
      "SELECT id FROM messages WHERE session_id = ? AND turn_id = ? AND role = 'user' ORDER BY created_at LIMIT 1",
    ).get(sessionId, turnId)?.id ?? message.parentId;
    const begin: SessionEvent | undefined = userMessageId === undefined || driverId === undefined
      ? undefined : { type: 'turn.started', sessionId, turnId, userMessageId, assistantMessageId: id, driverId };
    // A short one may have ended before it was told here
    return [...moved, ...(begin ? [asEntry(begin, createdAt)] : []), whole, ...(end ? [asEntry(end)] : [])];
  }

  private eventsOfQueue(rows: readonly Change[], before: ReadonlyMap<string, { readonly position: number }>): CommitEntry[] {
    const { sink } = this.daemon;
    const changed = new Set(rows.filter(({ kind }) => kind === 'queued').map(({ id }) => keyInCopiedId(id)));
    if (changed.size === 0) return [];
    const sessionId = ASSISTANT_CHAT_ID;
    const queued = sink.listQueued(sessionId);
    const gone = [...changed].filter((id) => before.has(id) && !queued.some((item) => item.id === id));
    return [
      ...gone.map((itemId) => {
        const turnId = sink.getMessage(itemId)?.turnId;
        return asEntry(turnId === undefined ? { type: 'queue.deleted', sessionId, itemId } : { type: 'queue.dequeued', sessionId, itemId, turnId });
      }),
      // The first place moves the others back, so the last goes first.
      ...queued.toReversed().filter(({ id }) => changed.has(id)).map((item) => asEntry(before.get(item.id)?.position === item.position
        ? { type: 'queue.edited', sessionId, itemId: item.id, content: item.content, attachments: [...item.attachments ?? []] }
        : { type: 'queue.enqueued', item })),
    ];
  }

  private eventsOfPrompts(changes: readonly Change[]): CommitEntry[] {
    return changes.flatMap(({ kind, id, value }) => {
      if (kind !== 'prompt' || (value !== undefined) === (this.promptWith(id) !== undefined)) return [];
      return asEntry(value === undefined ? promptEnded(id) : { type: 'secret_prompt.requested', prompt: value as OneUseSecretPromptRecord });
    });
  }

  /** Nothing waits any more for the passwords that these machines have asked for. */
  endPrompts(isIts: (origin: string | undefined) => boolean): void {
    const { sink } = this.daemon;
    const open = sink.listSecretPrompts().filter(({ id, sessionId }) => sessionId === ASSISTANT_CHAT_ID && isIts(this.store.originOf('prompt', id)));
    if (open.length > 0) sink.commit(open.map(({ id }) => asEntry(promptEnded(id))));
    for (const { id } of open) this.store.touch('prompt', id, { isGone: true, isLeft: true });
  }
}

const promptEnded = (promptId: string): SessionEvent => ({
  type: 'secret_prompt.resolved', sessionId: ASSISTANT_CHAT_ID, promptId, status: 'cancelled', resolvedAt: Date.now(),
});

/** `ahead`: by how much the clock of the machine it comes from was ahead of the time that all of them go by. */
type OfClock<T> = T & { readonly ahead: number };

const isPrompt = (value: unknown): value is OfClock<OneUseSecretPromptRecord> => (
  value !== null && typeof value === 'object' && 'expiresAt' in value && 'ahead' in value);

/** `isAside`: the chat doesn't show it, as it is on another branch. `isCutOff`: the reply ended because its machine did. */
const hasMark = (value: unknown, mark: 'isAside' | 'isCutOff'): boolean => (
  value !== null && typeof value === 'object' && (value as Readonly<Record<string, unknown>>)[mark] === true);
const isAtWork = (message: MessageRecord | undefined): boolean => (
  message !== undefined && (message.deliveryState === 'streaming' || message.tools?.some((call) => isCallAtWork(message, call)) === true));
const writtenAt = ({ value }: Change): number => (isCopiedRow(value) ? Number(value.row['created_at']) : 0);
