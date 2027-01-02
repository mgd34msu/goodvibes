/**
 * The assistant: its chat, its list and what it does between the user's messages. Everything it still has to do is
 * stored before it is begun, so nothing depends on this process or on the chat being whole.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  ASSISTANT_NAME,
  AssistantItemSchema,
  AssistantSettingsSchema,
  BRIEFING_TIME,
  calendarDayIn,
  clockText,
  FIRST_LOOK,
  isOpenItem,
  LOOKS_AT_EVERYTHING,
  momentIn,
  momentOfText,
  unrefTimer,
  type AssistantAbout,
  type AssistantChange,
  type AssistantItem,
  type AssistantItemState,
  type AssistantMachines,
  type AssistantPicture,
  type AssistantSettings,
  type AssistantState,
  type Happened,
  type MessageRecord,
  type SaveItem,
  type StartAssistant,
  type StateOfLook,
} from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { FailedLooks, type Piece } from './failed-checks.ts';
import {
  cantRead, MISSED_BRIEFING, momentHasCome, plannedNotDone, plannedPrompt, WITHOUT_DAY, WITHOUT_LIST, withoutThings, type Planned,
} from './check-prompts.ts';
import { notAmong, OutsideNotes, type OutsideSource, type OutsideText } from './external-text.ts';
import type { AssistantStore, Kept } from './store.ts';
import { briefingPrompt, chatInstructions, happenedText, hasMoment, lookInstructions, lookPrompt, shortened, toldAgainText } from './prompts.ts';
import { isLookedAt, outsideOf, sortThing, type NewThing, type Thing } from './inbox-items.ts';
import { ToldOnce, type Occasion, type Told as ToldOf } from './notification-dedup.ts';

const MINUTE_MS = 60_000;
/** Without the decision model everything new is looked at together this often, and a look that got no answer is made again after it. */
const TOGETHER_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * TOGETHER_MS;
/** The chats of its looks are kept this long. */
const LOOKS_KEPT_MS = 7 * DAY_MS;
const FORGETS_EVERY_MS = 60 * MINUTE_MS;
/** So much of what it last wrote goes along with a look. */
const LAST_WRITTEN = 5;
/** So many new things a look can still tell apart. The others have one right after it. */
const THINGS_AT_ONCE = 200;
/** About so many new things the decision model is asked at the same time, as by everything else that has many questions for it. */
const SORTED_AT_ONCE = 8;
/** What has to be looked at waits so long for the answers about what came in with it, so that one look takes them all. */
const SORTED_WITH_IT_MS = 1_000;

export interface AssistantChat {
  readonly sessionId: string;
  readonly projectId: string;
}

/** A message it writes by itself. `lookId` is the chat it was written in. */
export interface UnaskedMessage {
  readonly id: string;
  readonly text: string;
  readonly about: AssistantAbout;
  readonly isUrgent: boolean;
  readonly lookId: string;
}

/** One that is still to be put into the chat. */
interface ToSay extends UnaskedMessage {
  readonly told?: ToldOf | undefined;
}

/**
 * How it stands with a look. One that `waits` goes on when the user has answered a card, and `gone` is one that isn't here.
 * `failed` can be because of what it was about. That has nothing to do with one that is `unanswered`: the model could not
 * be reached or takes nothing now, or GoodVibes ended.
 */
export type LookState = 'works' | 'waits' | 'done' | 'failed' | 'unanswered' | 'gone';

/** What the assistant needs of the service around it. */
export interface AssistantHost {
  readonly machines: AssistantMachines;
  /** The folder it works in. */
  readonly folder: string;
  readonly timeZone: () => string;
  readonly judgmentPort: () => JudgmentPort | undefined;
  /** Makes the chat with its project, or gives the one that is there. */
  openChat(name: string): AssistantChat;
  rename(chat: AssistantChat, name: string): void;
  isThere(sessionId: string): boolean;
  hasMessage(messageId: string): boolean;
  /** Whether a reply is being written there. One that only waits for the user, or for others that work for it, isn't. */
  isWriting(chat: AssistantChat): boolean;
  /** Puts a message of the assistant into its chat, where a reply that is going on goes on below it. */
  write(chat: AssistantChat, message: UnaskedMessage): void;
  /**
   * Tells the assistant what has happened. It answers in its chat, and also takes it into a reply that is going on there, as
   * while that waits for the user. Gives whether it has it: a reply that is just ending takes nothing in any more.
   */
  tell(chat: AssistantChat, message: { readonly id: string; readonly content: string; readonly happened: Happened }): Promise<boolean>;
  /** Tells the user outside the apps of a message that stands in the chat now. */
  sayOutside(chat: AssistantChat, message: UnaskedMessage, settings: AssistantSettings): void;
  /** These messages tell the same, as two machines had the assistant. What of them waits to be sent outside goes out once. */
  sayOnce(chat: AssistantChat, messageIds: readonly string[]): void;
  /** Takes these messages out of the chat, as each has another one there that tells the same. */
  takeBack(chat: AssistantChat, messageIds: readonly string[]): void;
  /** Begins the work that waited for a machine which is on now. */
  beginWaiting(): void;
  /** What an agent is called and which machine it was at work on, when that is off now. */
  agentAway(agentSessionId: string): AssistantItem['away'];
  /** Whether there is a chat of this agent on any of the machines. */
  hasAgent(agentSessionId: string): boolean;
  /** Begins a look in a chat of its own, with this id. `outside` is what its prompt has from outside. */
  look(chat: AssistantChat, look: {
    readonly id: string;
    readonly title: string;
    readonly prompt: string;
    readonly outside: readonly OutsideText[];
  }): Promise<void>;
  /** What a chat counts as having read from outside. */
  readIn(sessionId: string): readonly OutsideSource[];
  /** It has read these too. */
  noteRead(sessionId: string, texts: readonly OutsideText[]): void;
  stateOf(lookId: string): LookState;
  /** Stops a look that another machine makes now. */
  stop(lookId: string): void;
  /** The looks whose chats stand on this machine, and in which nothing has happened since then. */
  leftSince(chat: AssistantChat, at: number): readonly string[];
  /** Takes a look away, unless the user has written in it or an agent of it is still there. */
  forget(lookId: string): void;
  /** Shows the user in the chat why the briefing did not come. */
  note(chat: AssistantChat, id: string, text: string): void;
  lastWritten(chat: AssistantChat, count: number): readonly { readonly at: number; readonly text: string }[];
  lastShown(chat: AssistantChat): AssistantState['last'];
  timeOf(messageId: string): number | undefined;
  /** When its model last answered the user, or something that has happened. */
  answeredAt(chat: AssistantChat): number;
  unreadSince(chat: AssistantChat, at: number): number;
  atWork(chat: AssistantChat): AssistantState['doing'];
  /** What the calendar, the dates, the agents, failures and open questions have for a briefing. `since` is when the work on the last one that came began. */
  day(chat: AssistantChat, since: number, signal: AbortSignal): Promise<string>;
  /** Stores something that nobody gives once more: now, or as soon as the disk has room again. */
  storeWhenPossible(store: () => void): void;
  /** Tells the open screens that something in `assistant.state` or in the list is different now. */
  changed(): void;
}

interface Look {
  /** The machine it is made on. */
  readonly on: string;
  readonly things: readonly string[];
  /** The entries whose time it was, which it was begun for as well. */
  readonly items: readonly string[];
  readonly beganAt: number;
  readonly isBriefing?: boolean | undefined;
  /** The day whose briefing it writes. */
  readonly day?: string | undefined;
  /** What this briefing does without. */
  readonly without?: Without | undefined;
  /** What was planned for its time, which is all it is about. */
  readonly planned?: string | undefined;
  readonly occasions?: readonly Occasion[] | undefined;
  /** Its chat is there. */
  readonly hasBegun?: boolean | undefined;
  readonly hasSpoken?: boolean | undefined;
  readonly endedAt?: number | undefined;
  /** What was planned came to nothing. */
  readonly hasFailed?: boolean | undefined;
}

interface ToTell {
  readonly what: string;
  readonly happened: Happened;
}

/** The message that tells of these. */
interface Told {
  readonly messageId: string;
  readonly ids: readonly string[];
}

/** What a briefing leaves out right after it has failed: at first what came in, as one of these things can be the reason, and then the day too. */
interface Without {
  readonly things: readonly string[];
  readonly day?: boolean | undefined;
}

interface Briefing {
  /** None came, as its time had passed when it was chosen. */
  readonly isLeftOut?: boolean | undefined;
  /** When it is tried again, after it failed. */
  readonly againAt?: number | undefined;
  readonly without?: Without | undefined;
}

interface Moment {
  readonly at: number;
}

/** The user has asked for a briefing. It comes at that time. */
interface Wish extends Moment {
  readonly without?: Without | undefined;
  /** The same on all machines. */
  readonly name: string;
}

/** Something that a look came to no answer about, and not because of what it is. Until then it isn't looked at again. */
interface Again extends Moment {
  /** How long that was from the last time on. */
  readonly wait: number;
}

type PutOff = Piece | { readonly kind: 'briefing' | 'planned'; readonly id: string };

/** The moment of an entry that a look was made for, as it stands there. */
interface Brought {
  readonly due: string;
  /** That look failed. */
  readonly hasFailed?: boolean | undefined;
}

/** Something the model can't read, which the next briefing tells the user of. */
interface CantRead {
  readonly about: AssistantAbout;
  readonly text: string;
}

interface KeptPicture extends AssistantPicture {
  readonly id: string;
}

const LOOKED_AT_ELSEWHERE = 'You look at this on another computer now. Do nothing more about it here.';

/** What each kind of row holds, by its name. */
const SETTINGS = 'settings';
const PICTURE = 'picture';
const CHAT = 'chat';
const ITEM = 'item';
const READ = 'read';
const THING = 'thing';
const LOOK = 'look';
const PLANNED = 'planned';
const SAY = 'say';
const TELL = 'tell';
const BRIEFING = 'briefing';
const BROUGHT = 'brought';
const CANT_READ = 'cantRead';
const AGAIN = 'again';
const LAST = 'last';
/** Of each of the kinds there is only one of. */
const ONE = 'one';

export const NOT_SET_UP = 'The assistant is not set up yet.';

const FIRST_SETTINGS: AssistantSettings = {
  name: ASSISTANT_NAME,
  look: FIRST_LOOK,
  manner: 'plain',
  character: '',
  instructions: '',
  voice: null,
  isPaused: false,
  briefingTime: BRIEFING_TIME,
  looksAt: LOOKS_AT_EVERYTHING,
  channels: [],
};

const dayText = (year: number, month: number, day: number): string => new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);

const WHAT_IT_GETS: ReadonlyArray<readonly [keyof AssistantSettings['looksAt'], string]> = [
  ['mail', 'new mails'],
  ['calendar', 'what changes in the calendar'],
  ['dates', 'dates such as birthdays'],
  ['checks', 'failed checks of the user\'s repositories'],
  ['automation', 'what schedules, triggers and watchers have done'],
];

/** Those the user is needed for, then those at work, then by their day. */
const ORDER: Readonly<Record<AssistantItemState, number>> = { needsYou: 0, working: 1, waiting: 2, open: 3, done: 4, dropped: 4 };
const NEVER = Number.MAX_SAFE_INTEGER;

export class Assistant {
  private readonly stop = new AbortController();
  private minute: ReturnType<typeof setTimeout> | undefined;
  private hasBegun = false;
  private isWorking = false;
  private forgotAt = 0;
  private isAsked = false;
  /** What the decision model is asked about just now. */
  private readonly asking = new Map<string, Promise<void>>();
  /** What it is asked about next, the newest first, until something else comes in. */
  private unasked: Kept<Thing>[] | undefined;
  /** What it is told of the list. */
  private titles: string[] | undefined;
  /** What is known to need a look goes into one, though others are still being sorted. */
  private mayLook = false;
  private lookSoon: ReturnType<typeof setTimeout> | undefined;
  private readonly failed: FailedLooks;
  private readonly outside: OutsideNotes;
  private readonly told: ToldOnce;
  /** Those who wait here for the end of something planned. */
  private readonly awaited = new Map<string, { readonly resolve: () => void; readonly reject: (err: Error) => void }>();
  /** The looks that go on here. */
  private followed: readonly string[] = [];
  private readonly endings: (() => void)[] = [];

  constructor(
    readonly store: AssistantStore,
    private readonly host: AssistantHost,
    private readonly now: () => number = Date.now,
  ) {
    this.failed = new FailedLooks(store, () => this.now());
    this.outside = new OutsideNotes(store);
    this.told = new ToldOnce(store, (messageId) => host.hasMessage(messageId));
    store.onTaken = (taken) => {
      this.unasked = undefined;
      this.titles = undefined;
      this.told.taken(taken);
      host.changed();
      this.goOn();
    };
  }

  /** Begins to work by itself, once the service can. */
  begin(): void {
    if (this.hasBegun || this.stop.signal.aborted) return;
    this.hasBegun = true;
    this.told.begin();
    this.followed = this.looksHere();
    this.endings.push(this.host.machines.onMove(() => {
      this.host.changed();
      this.goOn();
    }));
    // A timer stands still while the computer is asleep, so the clock is looked at each minute.
    const next = (): void => {
      this.minute = setTimeout(() => {
        next();
        this.goOn();
      }, MINUTE_MS - this.now() % MINUTE_MS);
      unrefTimer(this.minute);
    };
    next();
    this.goOn();
  }

  dispose(): void {
    this.stop.abort();
    clearTimeout(this.minute);
    clearTimeout(this.lookSoon);
    for (const end of this.endings.splice(0)) end();
    // It goes on, and nobody here follows it any more.
    for (const { resolve } of this.awaited.values()) resolve();
    this.awaited.clear();
  }

  // ---------------------------------------------------------------------------
  // What the screens ask for
  // ---------------------------------------------------------------------------

  /** As they count on this machine. */
  get settings(): AssistantSettings {
    return { ...this.sharedSettings, ...this.host.machines.chosenHere() };
  }

  private get sharedSettings(): AssistantSettings {
    const kept = { ...FIRST_SETTINGS, ...this.store.get<Partial<AssistantSettings>>(SETTINGS, ONE) };
    const whole = AssistantSettingsSchema.safeParse(kept);
    if (whole.success) return whole.data;
    // One that another version has written differently is as at the beginning, the others stay.
    const strange = new Set(whole.error.issues.map(({ path }) => String(path[0])));
    return AssistantSettingsSchema.parse({ ...Object.fromEntries(Object.entries(kept).filter(([name]) => !strange.has(name))), ...pick(FIRST_SETTINGS, strange) });
  }

  /** The settings that count for all machines, as another one gets them. */
  settingsForOthers(): AssistantChange | undefined {
    return this.store.changeOf(SETTINGS, ONE);
  }

  get chat(): AssistantChat | undefined {
    const chat = this.store.get<AssistantChat>(CHAT, ONE);
    return chat && this.host.isThere(chat.sessionId) ? chat : undefined;
  }

  state(): AssistantState {
    const { chat, settings } = this;
    const open = this.openItems();
    const last = chat && this.host.lastShown(chat);
    const nextLookAt = chat && !settings.isPaused ? this.nextLookAt(open) : undefined;
    const machine = this.host.machines.where();
    return {
      ...(chat ? { chat } : {}),
      settings,
      unread: chat ? this.host.unreadSince(chat, this.lastAt(READ, ONE)) : 0,
      ...(last ? { last } : {}),
      doing: chat ? this.host.atWork(chat) : [],
      open: open.length,
      needsYou: this.asTheyStand(open.filter(({ state }) => state === 'needsYou')).filter(({ away }) => !away).length,
      ...(nextLookAt !== undefined ? { nextLookAt } : {}),
      ...(machine ? { machine } : {}),
    };
  }

  /** Takes note of what is chosen for this machine alone, and gives what of it all of them get. */
  forAll(chosen: StartAssistant): StartAssistant {
    if (chosen.isForAll) return chosen;
    const wanted = this.host.machines.keepChosen(chosen);
    if (wanted !== chosen) this.host.changed();
    return { ...wanted, isForAll: true };
  }

  /** Makes the chat, or takes it up again, with these settings. */
  start(chosen: StartAssistant): AssistantState {
    const wanted = this.forAll(chosen);
    const wasThere = this.chat !== undefined;
    const settings = this.changed(wanted);
    const chat = this.host.openChat(settings.name);
    this.store.together(() => {
      this.store.put(CHAT, ONE, chat);
      if (wasThere) return;
      this.store.put(LAST, 'setUp', { at: this.now() } satisfies Moment);
      // The first briefing comes at its next time, not at once because that of today has passed.
      this.beginBriefings(settings);
    });
    return this.change(wanted);
  }

  change(chosen: StartAssistant): AssistantState {
    const wanted = this.forAll(chosen);
    const before = this.settings;
    const settings = this.changed(wanted);
    /** That of today is being written, or as soon as there is nothing in its way. */
    const isBriefingDue = (this.nextBriefing(before)?.at ?? NEVER) <= this.now();
    this.store.together(() => {
      this.store.put(SETTINGS, ONE, settings);
      if (settings.look.kind === 'figure') this.store.drop(PICTURE, ONE);
      if (before.briefingTime === null) this.beginBriefings(settings);
      else if (settings.briefingTime !== before.briefingTime && !isBriefingDue) this.beginWithNewTime(settings);
    });
    const { chat } = this;
    if (chat && settings.name !== before.name) this.host.rename(chat, settings.name);
    this.host.changed();
    this.goOn();
    return this.state();
  }

  /** The settings with these changes. */
  private changed(wanted: StartAssistant): AssistantSettings {
    const settings = AssistantSettingsSchema.parse({ ...this.sharedSettings, ...(wanted.mainMachine === undefined ? {} : { isMainChosen: true }), ...wanted });
    if (wanted.look?.kind === 'picture' && this.store.get<KeptPicture>(PICTURE, ONE)?.id !== wanted.look.picture) {
      throw new Error('This picture is not there any more. Choose it again.');
    }
    return settings;
  }

  picture(): AssistantPicture | null {
    const kept = this.settings.look.kind === 'picture' ? this.store.get<KeptPicture>(PICTURE, ONE) : undefined;
    return kept ? { type: kept.type, base64: kept.base64 } : null;
  }

  setPicture({ type, base64 }: AssistantPicture): AssistantState {
    const id = randomUUID();
    this.store.together(() => {
      this.store.put(PICTURE, ONE, { id, type, base64 } satisfies KeptPicture);
      this.store.put(SETTINGS, ONE, { ...this.sharedSettings, look: { kind: 'picture', picture: id } } satisfies AssistantSettings);
    });
    this.host.changed();
    return this.state();
  }

  markRead(upTo: string): AssistantState {
    const at = this.host.timeOf(upTo);
    if (at !== undefined && at > this.lastAt(READ, ONE)) {
      this.store.put(READ, ONE, { messageId: upTo, at }, at);
      this.host.changed();
    }
    return this.state();
  }

  isUnread(messageId: string): boolean {
    return (this.host.timeOf(messageId) ?? 0) > this.lastAt(READ, ONE);
  }

  briefNow(): AssistantState {
    if (!this.chat) throw new Error(NOT_SET_UP);
    const now = this.now();
    this.store.put(LAST, 'briefingAsked', { at: now, name: `asked:${now}` } satisfies Wish);
    this.goOn();
    return this.state();
  }

  items(isOver: boolean, limit: number, offset: number): { readonly items: AssistantItem[]; readonly total: number } {
    const all = isOver ? this.itemsThat((item) => !isOpenItem(item)).sort((a, b) => b.updatedAt - a.updatedAt) : this.openItems();
    return { items: this.asTheyStand(all.slice(offset, offset + limit)), total: all.length };
  }

  /** With what is known of the agents that work on them, for whoever reads them. */
  private asTheyStand(items: readonly AssistantItem[]): AssistantItem[] {
    return items.map((item) => {
      const { agentSessionId, ...rest } = item;
      if (agentSessionId === undefined) return item;
      const away = item.state === 'working' || item.state === 'needsYou' ? this.host.agentAway(agentSessionId) : undefined;
      if (away) return { ...item, away };
      return this.host.hasAgent(agentSessionId) ? item : rest;
    });
  }

  /** An entry as the user has left it: what is missing in `wanted` it has no longer. */
  saveItem({ id, title, note, due, lookAt, project }: SaveItem): AssistantItem {
    const { note: _note, due: _due, lookAt: _lookAt, project: _project, ...rest } = id === undefined ? this.newItem() : this.itemWith(id);
    return this.keep({
      ...rest,
      title,
      ...(note ? { note } : {}),
      ...(due ? { due } : {}),
      ...(lookAt !== undefined ? { lookAt } : {}),
      ...(project ? { project } : {}),
    });
  }

  /** An entry as the assistant's own model changes it: what is missing stays, and null takes it away. `sessionId` is where it does that. */
  keepAsAssistant(sessionId: string, { id, title, note, due, lookAt, project, state, about }: {
    readonly id?: string | undefined;
    readonly title?: string | undefined;
    readonly note?: string | null | undefined;
    readonly due?: string | null | undefined;
    readonly lookAt?: string | null | undefined;
    readonly project?: string | null | undefined;
    readonly state?: AssistantItemState | undefined;
    readonly about?: number | undefined;
  }): AssistantItem {
    const zone = this.host.timeZone();
    const look = this.store.get<Look>(LOOK, sessionId);
    const before = id === undefined ? undefined : this.itemWith(id);
    if (!before && title === undefined) throw new Error('A new entry needs a `title`. To change one, give its `id`.');
    const at = lookAt ? momentOfText(lookAt, zone) : undefined;
    if (at !== undefined && !(at > this.now())) {
      throw new Error(Number.isNaN(at) ? `"${lookAt}" is no time. Write it like \`2027-01-01 09:00\`.` : `${lookAt} has passed. It is ${clockText(this.now(), zone)}. Give a \`lookAt\` that is still to come.`);
    }
    const thing = look && about !== undefined ? this.aboutOf(sessionId, look, about) : undefined;
    const { note: oldNote, due: oldDue, lookAt: oldLookAt, project: oldProject, machine, ...rest } = before ?? this.newItem();
    const newNote = note === undefined ? oldNote : note;
    const newDue = due === undefined ? oldDue : due === null ? null : dueOf(due, zone);
    const newLookAt = lookAt === undefined ? oldLookAt : at;
    const newProject = project === undefined ? oldProject : project;
    return this.keep({
      ...rest,
      ...(title !== undefined ? { title } : {}),
      ...(state !== undefined ? { state } : {}),
      // It waits for that machine until it has another state.
      ...(machine && (state ?? rest.state) === 'waiting' ? { machine } : {}),
      ...(thing ? { about: thing } : before || look ? {} : { about: { source: 'chat' as const } }),
      ...(newNote ? { note: newNote } : {}),
      ...(newDue ? { due: newDue } : {}),
      ...(newLookAt !== undefined ? { lookAt: newLookAt } : {}),
      ...(newProject ? { project: newProject } : {}),
    }, title === undefined && !note ? undefined : () => this.noteWrittenIn(sessionId, rest.id, about));
  }

  /**
   * An entry was written in this chat. What the look has read from outside is behind it, or with `about` what that thing has
   * and what the look has found beside the things. What the assistant's own chat has read, every look counts as read anyway.
   */
  noteWrittenIn(sessionId: string, itemId: string, about?: number): void {
    const look = this.store.get<Look>(LOOK, sessionId);
    const { chat } = this;
    if (!look || !chat) return;
    const sourcesOf = (key: string | undefined): OutsideSource[] => {
      const thing = key === undefined ? undefined : this.store.get<Thing>(THING, key);
      return thing ? outsideOf(thing) : [];
    };
    const found = notAmong(this.host.readIn(sessionId), this.host.readIn(chat.sessionId));
    const key = about === undefined ? undefined : look.things[about - 1];
    this.outside.add(itemId, key === undefined ? found : [...sourcesOf(key), ...notAmong(found, look.things.flatMap(sourcesOf))]);
  }

  /** These entries were read in this chat. */
  noteRead(sessionId: string, items: readonly AssistantItem[]): void {
    this.host.noteRead(sessionId, this.outside.in(items));
  }

  setItemState(id: string, state: AssistantItemState): AssistantItem {
    const { machine: _machine, ...item } = this.itemWith(id);
    return this.keep({ ...item, state });
  }

  itemWith(id: string): AssistantItem {
    const kept = AssistantItemSchema.safeParse(this.store.get(ITEM, id));
    if (!kept.success) throw new Error('This entry is not on the list any more.');
    return kept.data;
  }

  newItem(): AssistantItem {
    const now = this.now();
    return { id: randomUUID(), title: '', state: 'open', createdAt: now, updatedAt: now };
  }

  /** `also` is stored with it, or nothing is. */
  keep(item: AssistantItem, also?: () => void): AssistantItem {
    const kept = AssistantItemSchema.parse({ ...item, updatedAt: this.now() });
    const { id, due } = kept;
    const before = this.store.get<AssistantItem>(ITEM, id);
    this.titles = undefined;
    this.store.together(() => {
      this.store.put(ITEM, id, kept);
      // Whoever puts it there with a moment that has passed, or opens it again after that, knows of it.
      if (due !== undefined && momentOfDue(due, this.host.timeZone()) <= kept.updatedAt && !(before && before.due === due && isOpenItem(before))) {
        this.store.put(BROUGHT, id, { due } satisfies Brought);
      }
      also?.();
    });
    this.host.changed();
    this.goOn();
    return kept;
  }

  openItems(): AssistantItem[] {
    const zone = this.host.timeZone();
    const time = ({ due, lookAt }: AssistantItem): number => Math.min(due === undefined ? NEVER : dueAt(due, zone), lookAt ?? NEVER);
    return this.itemsThat(isOpenItem).sort((a, b) => ORDER[a.state] - ORDER[b.state] || time(a) - time(b) || b.updatedAt - a.updatedAt);
  }

  private itemsThat(isWanted: (item: AssistantItem) => boolean): AssistantItem[] {
    return this.store.list<AssistantItem>(ITEM).flatMap(({ value }) => {
      const item = isWanted(value) ? AssistantItemSchema.safeParse(value) : undefined;
      return item?.success ? [item.data] : [];
    });
  }

  // ---------------------------------------------------------------------------
  // What comes in
  // ---------------------------------------------------------------------------

  /** Something new in the mail, the calendar, the dates, the checks or the schedules. */
  arrived(things: readonly NewThing[]): void {
    const now = this.now();
    const came = things.map((thing) => ({ ...thing, at: thing.at ?? now }));
    this.host.storeWhenPossible(() => this.keepNew(came));
  }

  private keepNew(things: readonly (NewThing & { readonly at: number })[]): void {
    if (things.length === 0 || !this.chat) return;
    const { looksAt } = this.settings;
    // What came before the user has set it up is over for them. The clocks of others can go a bit wrong.
    const from = this.lastAt(LAST, 'setUp') - TOGETHER_MS;
    const wanted = things.filter(({ source, key, at }) => at >= from && isLookedAt(source, looksAt) && !this.store.knows(THING, keyOf(source, key)));
    if (wanted.length === 0) return;
    this.store.together(() => {
      for (const { key, text, ...thing } of wanted) {
        this.store.put(THING, keyOf(thing.source, key), { ...thing, text: shortened(text), state: 'new' } satisfies Thing);
      }
    });
    this.unasked = undefined;
    this.goOn();
  }

  /**
   * Does what was planned for now in a look of its own, beside everything else and also while it is paused, on the machine it
   * works on. Settles when that is over, and fails when it came to nothing.
   */
  doPlanned(id: string, planned: Planned): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.awaited.set(id, { resolve, reject });
    this.store.put(PLANNED, id, planned);
    this.goOn();
    return promise;
  }

  /** The user has stopped it. */
  leavePlanned(id: string): void {
    this.store.drop(PLANNED, id);
    this.goOn();
  }

  private tellAwaited(): void {
    for (const [id, { resolve, reject }] of this.awaited) {
      if (this.store.get<Planned>(PLANNED, id)) continue;
      this.awaited.delete(id);
      if (this.looks().some(({ value }) => value.planned === id && value.hasFailed)) reject(new Error(`${this.settings.name} could not do it. Its chat under Work says why.`));
      else resolve();
    }
  }

  /** The assistant is told of this in its chat, and answers. `id` is the same for the same thing, so it is told once. */
  happened(id: string, what: string, happened: Happened): void {
    this.host.storeWhenPossible(() => {
      if (this.store.knows(TELL, id)) return;
      this.store.put(TELL, id, { what, happened } satisfies ToTell);
      this.goOn();
    });
  }

  /** The user has asked for a reply again with the message `askedWith`. What had come into the first one is told once more, as nothing of that stands before the new one. */
  tellAgain(askedWith: string, messages: readonly Pick<MessageRecord, 'id' | 'content' | 'happened'>[]): void {
    for (const { id, content, happened } of messages) {
      if (happened) this.happened(`again:${askedWith}:${id}`, toldAgainText(content), { ...happened, isToldBefore: true });
    }
  }

  /** Whether the assistant was told of this, or will be. */
  knowsOf(id: string): boolean {
    return this.store.knows(TELL, id);
  }

  /** The assistant has heard of this in another way, or it is settled before it was told. */
  needsNoTelling(id: string): void {
    this.store.together(() => {
      if (!this.store.knows(TELL, id)) this.store.put(TELL, id, null);
      this.store.drop(TELL, id);
    });
  }

  /** An agent of the assistant works, has ended, or can't go on without the user. That shows in the entry of the list it works on. */
  noteAgent(agentSessionId: string, state: 'working' | 'needsYou' | 'open'): void {
    const before = this.itemsThat((item) => item.agentSessionId === agentSessionId && isOpenItem(item) && item.state !== state);
    if (before.length === 0) return;
    this.store.together(() => {
      for (const item of before) this.store.put(ITEM, item.id, { ...item, state, updatedAt: this.now() });
    });
    this.host.changed();
  }

  /** Whether this is the chat of a look. */
  isLook(sessionId: string): boolean {
    return this.store.get<Look>(LOOK, sessionId) !== undefined;
  }

  /** Whether it is the chat of a look or was one: the assistant forgets a look after a while, and its chat stays when the user has written in it. */
  wasLook(sessionId: string): boolean {
    return this.store.knows(LOOK, sessionId);
  }

  /** The chats of the looks on this machine that aren't over. */
  looksHere(): string[] {
    return this.looks().flatMap(({ id, value }) => (value.endedAt === undefined && value.on === this.store.origin ? [id] : []));
  }

  /** Whether it looks at something right now. One that waits for an answer doesn't count. */
  isLooking(): boolean {
    return this.looksHere().some((id) => this.host.stateOf(id) === 'works');
  }

  /** How it stands with a look on this machine, for another one. */
  stateOfLook(id: string): StateOfLook {
    if (!this.looksHere().includes(id)) return 'gone';
    // One that has ended is settled here in a moment, and the others hear of that.
    return this.host.stateOf(id) === 'waits' ? 'waits' : 'works';
  }

  /**
   * To be awaited before a step of a reply or a look: this machine may have been asleep, and another one be at it now.
   * Undefined when there is nothing to wait for. Fails when that is so for a look.
   */
  beforeStep(sessionId: string): Promise<void> | undefined {
    const { machines } = this.host;
    if (machines.isSure() || !(this.isChat(sessionId) || this.wasLook(sessionId))) return undefined;
    return machines.untilSure(this.stop.signal).then(() => {
      if (this.wasLook(sessionId) && !this.isLook(sessionId)) throw new Error(LOOKED_AT_ELSEWHERE);
    });
  }

  isChat(sessionId: string): boolean {
    return this.store.get<AssistantChat>(CHAT, ONE)?.sessionId === sessionId;
  }

  instructionsFor(sessionId: string): string | undefined {
    const { settings, host: { machines, folder } } = this;
    const lost = machines.cutOffFrom()?.name;
    if (this.isLook(sessionId)) return lookInstructions(settings, lost);
    if (!this.isChat(sessionId)) return undefined;
    return chatInstructions(settings, WHAT_IT_GETS.flatMap(([key, what]) => (settings.looksAt[key] ? [what] : [])), folder, lost);
  }

  // ---------------------------------------------------------------------------
  // What a look can do
  // ---------------------------------------------------------------------------

  /** Writes to the user from a look. `about` counts from 1, as the things stand in what the look was told. */
  say(lookId: string, { text, about, items, isUrgent }: {
    readonly text: string;
    readonly about?: number | undefined;
    readonly items: readonly string[];
    readonly isUrgent: boolean;
  }): void {
    const look = this.store.get<Look>(LOOK, lookId);
    if (!look && this.wasLook(lookId)) throw new Error(LOOKED_AT_ELSEWHERE);
    if (!look) throw new Error('This tool is for the chats in which you look at something by yourself. Write what you have to say as your reply.');
    // The same call can be made again after a restart.
    const id = `say_${shortHash(`${lookId}\0${text}`)}`;
    if (this.store.knows(SAY, id)) return;
    const now = this.now();
    const named = new Set(items);
    this.store.together(() => {
      const told = look.occasions && this.told.note({
        messageId: id, lookId, at: now, isUrgent, occasions: look.occasions, named: new Set([...named, about === undefined ? undefined : look.things[about - 1]]),
      });
      this.store.put(SAY, id, { id, text, about: this.aboutOf(lookId, look, about), isUrgent, lookId, ...(told ? { told } : {}) } satisfies ToSay);
      this.store.put(LOOK, lookId, { ...look, hasSpoken: true } satisfies Look);
      for (const item of this.itemsThat((each) => named.has(each.id))) this.store.put(ITEM, item.id, { ...item, toldAt: now, updatedAt: now });
    });
    this.host.changed();
    this.goOn();
  }

  private aboutOf(lookId: string, look: Look, about: number | undefined): AssistantAbout {
    if (look.isBriefing) return { source: 'briefing' };
    if (look.planned !== undefined) return { source: 'automation', id: lookId, title: this.store.get<Planned>(PLANNED, look.planned)?.title };
    const key = look.things[(about ?? 1) - 1];
    const thing = key === undefined ? undefined : this.store.get<Thing>(THING, key);
    if (thing) return aboutThing(thing);
    const item = this.itemsThat(({ id }) => id === look.items[0])[0];
    return item?.about ?? { source: 'chat', ...(item ? { title: item.title } : {}) };
  }

  // ---------------------------------------------------------------------------
  // Its own work
  // ---------------------------------------------------------------------------

  /** Looks what there is to do, and once more when that was asked for meanwhile. */
  goOn(): void {
    if (!this.hasBegun || this.stop.signal.aborted) return;
    this.isAsked = true;
    if (this.isWorking) return;
    this.isWorking = true;
    void this.work().finally(() => {
      this.isWorking = false;
      if (this.isAsked) this.goOn();
    });
  }

  private async work(): Promise<void> {
    while (this.isAsked && !this.stop.signal.aborted) {
      this.isAsked = false;
      try {
        await this.step();
      } catch (err) {
        if (this.stop.signal.aborted) return;
        // Everything it had to do is still stored. It is looked at again in a minute.
        console.error(`[goodvibes-daemon] The assistant could not go on: ${err instanceof Error ? err.message : String(err)}`);
      }
      this.tellAwaited();
    }
  }

  private async step(): Promise<void> {
    const { chat, host: { machines } } = this;
    // Another machine may be at all of this since this one fell asleep.
    if (!chat || !machines.isSure()) return;
    this.stopLost();
    if (machines.isSaidHere()) {
      this.sayAll(chat);
      await this.tellAll(chat);
      if (this.stop.signal.aborted) return;
    }
    // Another machine may have settled a look of this one, or have begun it anew, and what is due here can be done there.
    if (!machines.isUpToDate()) return;
    this.leaveOneOfEach();
    const isLooking = this.settleLooks(chat);
    this.forgetChats(chat);
    if (!machines.isHere()) return;
    this.told.goByClock((id, was, now) => {
      const item = this.store.get<AssistantItem>(ITEM, id);
      if (item?.lookAt === was) this.store.put(ITEM, id, { ...item, lookAt: now });
    });
    this.host.beginWaiting();
    this.forgetLooks();
    // What has just come in is asked about at once, whatever else there is to do.
    if (!this.settings.isPaused) this.sort();
    await this.beginPlanned(chat);
    if (this.stop.signal.aborted) return;
    const { isPaused, briefingTime } = this.settings;
    // No briefing will name it.
    if (briefingTime === null) this.sayWhatItCantRead(chat.sessionId);
    if (isLooking) return;
    // The user has asked for it, so it also comes while the assistant is paused.
    const wish = this.store.get<Wish>(LAST, 'briefingAsked');
    const now = this.now();
    if (wish !== undefined && wish.at <= now) return this.brief(chat, undefined, wish.without, wish.name);
    if (isPaused) return;
    const next = this.nextBriefing();
    if (next && next.at <= now) return this.brief(chat, next.day, next.without, `briefing:${next.day}`);
    const upNext = this.upNext(chat, now);
    // What comes in close together is looked at together, and an entry of the list has its own time.
    if (this.sorting && !this.mayLook && upNext.due.length === 0) return;
    if (upNext.due.length + upNext.things.length > 0) await this.look(chat, upNext);
  }

  /** What the next look is about: what is new and what is due, and otherwise some of what a look has failed at before. */
  private upNext(chat: AssistantChat, now: number): {
    readonly things: readonly Kept<Thing>[];
    readonly due: readonly AssistantItem[];
    readonly withoutList?: boolean;
    readonly missedBriefing?: boolean;
  } {
    const allDue = this.dueItems(now);
    const all = this.things().filter(({ id, value }) => (value.state === 'look' || value.state === 'unsorted') && this.againAt(asThing(id)) <= now);
    const due = allDue.filter(({ id }) => !this.failed.has(asItem(id)));
    const things = all.filter(({ id }) => !this.failed.has(asThing(id)));
    const wanted = things.filter(({ value }) => value.state === 'look');
    // Those the decision model has not sorted go along with whatever is looked at.
    const unsorted = wanted.length > 0 || due.length > 0 || now >= this.togetherAt() ? things.filter(({ value }) => value.state === 'unsorted') : [];
    if (due.length + wanted.length + unsorted.length > 0) return { things: [...wanted, ...unsorted], due };
    if (due.length === allDue.length && things.length === all.length) return { things: [], due: [] };
    this.failed.answeredAt(this.host.answeredAt(chat));
    const { pieces, missedBriefing } = this.failed.next([...all.map(({ id }) => asThing(id)), ...allDue.map(({ id }) => asItem(id))]);
    const isIn = new Set(pieces.map(({ kind, id }) => `${kind}:${id}`));
    return {
      things: all.filter(({ id }) => isIn.has(`thing:${id}`)),
      due: allDue.filter(({ id }) => isIn.has(`item:${id}`)),
      withoutList: pieces.length === 1,
      missedBriefing,
    };
  }

  /** What it could not be told of yet is told together, so that it answers once. */
  private async tellAll(chat: AssistantChat): Promise<void> {
    const settle = ({ ids }: Told): void => this.store.together(() => {
      for (const id of ids) this.store.drop(TELL, id);
      this.store.drop(LAST, 'told');
    });
    // GoodVibes ended before this one was settled.
    const before = this.store.get<Told>(LAST, 'told');
    if (before && this.host.hasMessage(before.messageId)) settle(before);
    const all = this.store.list<ToTell>(TELL);
    const [first] = all;
    if (!first) return;
    const told: Told = { messageId: randomUUID(), ids: all.map(({ id }) => id) };
    this.store.put(LAST, 'told', told);
    const happened = all.map(({ value }) => value.happened);
    const isTold = await this.host.tell(chat, {
      id: told.messageId,
      content: happenedText(all.map(({ value }) => value.what).join('\n\n')),
      happened: all.length === 1 ? first.value.happened : {
        source: happened.every(({ source }) => source === happened[0]?.source) ? first.value.happened.source : 'agent',
        text: happened.map(({ text }) => text).join(' · '),
        ...(happened.some(({ needsUser }) => needsUser) ? { needsUser: true } : {}),
        ...(happened.every(({ isToldBefore }) => isToldBefore) ? { isToldBefore: true } : {}),
      },
    });
    if (isTold && !this.stop.signal.aborted) settle(told);
  }

  /** What is urgent is said at once. The rest doesn't come into the middle of what the user is reading. */
  private sayAll(chat: AssistantChat): void {
    for (const { id, value } of this.store.list<ToSay>(SAY)) {
      if (!this.host.hasMessage(id) && !(value.told && this.told.isToldBesides(value.told))) {
        if (!value.isUrgent && this.host.isWriting(chat)) continue;
        this.host.write(chat, value);
        this.host.sayOutside(chat, value, this.settings);
      }
      this.store.drop(SAY, id);
      this.host.changed();
    }
  }

  /** Two machines that each had the assistant can have told the user of the same. Before something that waits is sent outside, this is looked at too. */
  leaveOneOfEach(): void {
    const { chat, host: { machines } } = this;
    if (!chat || !machines.isSaidHere() || !machines.isUpToDate()) return;
    for (const messageIds of this.told.same()) this.host.sayOnce(chat, messageIds);
    const twice = this.told.twice();
    if (twice.length > 0) this.host.takeBack(chat, twice);
    this.told.compared();
    if (twice.length > 0) this.host.changed();
  }

  /** The user has written to the assistant after these messages of its own. */
  hasAnswered(messageIds: readonly string[]): void {
    if (messageIds.length > 0) this.store.together(() => this.told.answered(messageIds));
  }

  private async beginPlanned(chat: AssistantChat): Promise<void> {
    const planned = this.store.list<Planned>(PLANNED);
    if (planned.length === 0) return;
    const inHand = new Set(this.looks().flatMap(({ value }) => (value.endedAt === undefined ? [value.planned] : [])));
    for (const { id: which, value } of planned) {
      if (inHand.has(which) || this.againAt({ kind: 'planned', id: which }) > this.now() || this.stop.signal.aborted || !this.host.machines.isHere()) continue;
      const id = randomUUID();
      const look: Look = {
        on: this.store.origin, things: [], items: [], beganAt: this.now(), planned: which, occasions: this.told.beginWith([{ name: `planned:${which}` }]),
      };
      this.store.put(LOOK, id, look);
      await this.beginLook(chat, id, look, { title: value.title, prompt: plannedPrompt(value, clockText(this.now(), this.host.timeZone())), outside: [] });
    }
  }

  /** A look that another machine makes now ends here. That one had lost sight of this one. */
  private stopLost(): void {
    const looks = this.looksHere();
    for (const id of this.followed) if (!looks.includes(id) && this.store.get<Look>(LOOK, id) === undefined) this.host.stop(id);
    this.followed = looks;
  }

  /**
   * Takes note of the looks that have ended. Whether one is still at work that the next one waits for. How a look has ended
   * is noted where it was made, and one of another machine is only lost when that one can't be reached any more.
   */
  private settleLooks(chat: AssistantChat): boolean {
    const { machines } = this.host;
    let isLooking = false;
    for (const { id, value } of this.looks()) {
      if (value.endedAt !== undefined) continue;
      const { planned } = value;
      if (value.on !== this.store.origin) {
        const there = machines.stateOfLook(value.on, id);
        if (there === 'works') isLooking ||= planned === undefined;
        else if (there === 'gone' && machines.isHere()) this.settle(chat, id, value, 'gone');
        continue;
      }
      const state = this.host.stateOf(id);
      if (planned !== undefined && !this.store.get<Planned>(PLANNED, planned)) {
        if (state === 'works' || state === 'waits') this.host.stop(id);
        this.settle(chat, id, value, 'done');
      } else if (state === 'works') isLooking ||= planned === undefined;
      // The user has deleted its chat.
      else if (state === 'gone' && value.hasBegun) this.settle(chat, id, value, 'done');
      else if (state !== 'waits') this.settle(chat, id, value, state);
    }
    return isLooking;
  }

  private settle(chat: AssistantChat, id: string, look: Look, end: Exclude<LookState, 'works' | 'waits'>): void {
    let isBriefingOver = false;
    const { planned } = look;
    const hasOneTask = look.isBriefing || planned !== undefined;
    this.store.together(() => {
      // What was the one thing to write is written. After another failure all of it is looked at once more, and that look is told what this one has written.
      const isDone = end === 'done' || (hasOneTask && look.hasSpoken === true);
      const hasFailed = planned !== undefined && !isDone && end !== 'gone';
      if (isDone) this.settleDone(id, look);
      else if (look.isBriefing) isBriefingOver = !this.settleBriefing(look, end);
      else if (planned === undefined) this.settleFailed(look, end);
      if (end === 'gone') this.store.drop(LOOK, id);
      else this.store.put(LOOK, id, { ...look, endedAt: this.now(), ...(hasFailed ? { hasFailed } : {}) } satisfies Look);
      if (planned === undefined) return;
      if (end === 'gone' && !isDone) {
        this.putOff({ kind: 'planned', id: planned }, end);
        return;
      }
      if (hasFailed) this.tellNotDone(id, planned, end);
      this.store.drop(PLANNED, planned);
      this.store.drop(AGAIN, `planned:${planned}`);
    });
    if (isBriefingOver) {
      this.host.note(chat, `briefing_${look.day ?? id}`, [
        'The briefing could not be written.', ...(look.day === undefined ? [] : [this.nextTry(look.day)]), 'Open "Briefing" under Work to see why.',
      ].join(' '));
    }
    this.host.changed();
  }

  private nextTry(day: string): string {
    const next = this.nextBriefing();
    if (next?.day !== day) return 'The next one comes tomorrow.';
    const hours = Math.max(1, Math.round((next.at - this.now()) / TOGETHER_MS));
    return `It is tried again in ${hours === 1 ? 'an hour' : `${hours} hours`}.`;
  }

  /** Until when this isn't looked at again. */
  private againAt({ kind, id }: PutOff): number {
    return this.store.get<Again>(AGAIN, `${kind}:${id}`)?.at ?? 0;
  }

  /**
   * A look at this came to no answer, for a reason that has nothing to do with it. Gives when it is looked at again: each
   * time that happens it takes twice as long, up to a day. When the machine that was at it is lost, another one goes on at
   * once the first time.
   */
  private putOff({ kind, id }: PutOff, end: Exclude<LookState, 'works' | 'waits' | 'done'>): number {
    const before = this.store.get<Again>(AGAIN, `${kind}:${id}`);
    const least = end !== 'gone' ? TOGETHER_MS : before ? MINUTE_MS : 0;
    const wait = Math.min(DAY_MS, Math.max(least, (before?.wait ?? 0) * 2));
    const at = this.now() + wait;
    this.store.put(AGAIN, `${kind}:${id}`, { at, wait } satisfies Again);
    return at;
  }

  private tellNotDone(id: string, which: string, end: LookState): void {
    const planned = this.store.get<Planned>(PLANNED, which);
    if (!planned) return;
    this.arrived([{
      source: 'automation', key: id, id, title: planned.title, text: plannedNotDone(end === 'unanswered' ? planned.prompt : undefined),
    }]);
  }

  private settleDone(id: string, look: Look): void {
    for (const piece of piecesOf(look)) {
      this.failed.drop(piece);
      this.store.drop(AGAIN, `${piece.kind}:${piece.id}`);
    }
    for (const key of look.things) this.store.drop(THING, key);
    if (look.isBriefing) {
      this.store.drop(AGAIN, `briefing:${look.day ?? ONE}`);
      // The next one tells what has been since. What this one had to do without is still to be told.
      if (look.hasSpoken && !look.without?.day) {
        this.store.put(LAST, 'briefed', { at: look.beganAt } satisfies Moment);
        // When the user switches the briefing off later, these aren't brought up once more.
        const { year, month, day } = calendarDayIn(this.host.timeZone(), new Date(look.beganAt));
        const today = dayText(year, month, day);
        for (const { id: item, due } of this.openItems()) {
          if (due !== undefined && !hasMoment(due) && due <= today) this.store.put(BROUGHT, item, { due } satisfies Brought);
        }
      }
      const left = (look.without?.things ?? []).filter((key) => this.store.get<Thing>(THING, key) !== undefined);
      for (const key of left) this.setThing(key, 'look');
      this.failed.leftOut(left.map(asThing));
      this.sayWhatItCantRead(id);
    }
    this.failed.answered();
  }

  /** A briefing that has failed. Whether the user needn't be told, as it goes on: something in it may have been the reason, and then it comes at once without that. */
  private settleBriefing({ day, things, items, occasions = [], without }: Look, end: 'failed' | 'unanswered' | 'gone'): boolean {
    const now = this.now();
    const less: Without | undefined = without?.day ? undefined : { things: without?.things ?? things, day: without !== undefined || things.length === 0 };
    const next = end === 'gone' ? without : end === 'failed' ? less : undefined;
    const goesOn = end === 'gone' || next !== undefined;
    if (end === 'failed') this.failed.failed([]);
    else if (end === 'unanswered') this.failed.noAnswer();
    for (const key of things) this.setThing(key, end === 'gone' ? 'look' : 'unsorted');
    if (!goesOn) this.store.put(LAST, 'together', { at: now } satisfies Moment);
    const againAt = end === 'failed' && next ? now : this.putOff({ kind: 'briefing', id: day ?? ONE }, end);
    this.lookAgain(items, occasions, againAt);
    const name = occasions.find(({ of }) => of === undefined)?.name;
    if (day !== undefined) this.store.put(BRIEFING, day, { againAt, ...(next ? { without: next } : {}) } satisfies Briefing);
    else if (goesOn && name !== undefined) this.store.put(LAST, 'briefingAsked', { at: againAt, ...(next ? { without: next } : {}), name } satisfies Wish);
    return goesOn;
  }

  private settleFailed(look: Look, end: 'failed' | 'unanswered' | 'gone'): void {
    const now = this.now();
    const { occasions = [] } = look;
    for (const key of look.things) this.setThing(key, end === 'unanswered' ? 'unsorted' : 'look');
    if (end === 'failed') {
      this.lookAgain(look.items, occasions, now);
      const givenUp = this.failed.failed(piecesOf(look));
      if (givenUp) this.giveUp(givenUp);
      return;
    }
    for (const key of look.things) this.putOff(asThing(key), end);
    for (const id of look.items) this.lookAgain([id], occasions, this.putOff(asItem(id), end));
    if (end === 'gone') return;
    this.failed.noAnswer();
    this.store.put(LAST, 'together', { at: now } satisfies Moment);
  }

  private lookAgain(ids: readonly string[], occasions: readonly Occasion[], at: number): void {
    const items = new Set(ids);
    for (const item of this.itemsThat((each) => items.has(each.id) && isOpenItem(each))) {
      const { id, due } = item;
      this.store.put(ITEM, id, { ...item, lookAt: at });
      this.told.isLater(id, occasions, at);
      if (due !== undefined && this.store.get<Brought>(BROUGHT, id)?.due === due) this.store.put(BROUGHT, id, { due, hasFailed: true } satisfies Brought);
    }
  }

  /** The model can't get through this, so it isn't looked at any more. The next briefing says so. */
  private giveUp({ kind, id }: Piece): void {
    if (kind === 'thing') {
      const thing = this.store.get<Thing>(THING, id);
      if (!thing) return;
      this.store.put(CANT_READ, `thing:${id}`, { about: aboutThing(thing), text: cantRead(thing.source) } satisfies CantRead);
      this.store.drop(THING, id);
      return;
    }
    const item = this.store.get<AssistantItem>(ITEM, id);
    if (!item) return;
    const { lookAt: _lookAt, ...rest } = item;
    this.store.put(CANT_READ, `item:${id}`, { about: item.about ?? { source: 'chat' }, text: cantRead('chat', item.title) } satisfies CantRead);
    this.store.put(ITEM, id, rest);
  }

  private sayWhatItCantRead(lookId: string): void {
    const all = this.store.list<CantRead>(CANT_READ);
    if (all.length === 0) return;
    this.store.together(() => {
      for (const { id, value } of all) {
        const messageId = randomUUID();
        this.store.put(SAY, messageId, { id: messageId, ...value, isUrgent: false, lookId } satisfies UnaskedMessage);
        this.store.drop(CANT_READ, id);
      }
    });
    this.goOn();
  }

  // ---------------------------------------------------------------------------
  // Sorting what is new
  // ---------------------------------------------------------------------------

  private get sorting(): boolean {
    return this.asking.size > 0;
  }

  /** Has the decision model sort what is new, the newest first, beside everything else. */
  private sort(): void {
    const port = this.host.judgmentPort();
    if (!port) {
      for (const { id, value } of this.things()) if (value.state === 'new' && !this.asking.has(id)) this.setThing(id, 'unsorted');
      return;
    }
    while (this.asking.size < SORTED_AT_ONCE) {
      const thing = this.nextNew();
      if (!thing) return;
      this.asking.set(thing.id, this.sortOne(port, thing));
    }
  }

  private nextNew(): Kept<Thing> | undefined {
    this.unasked ??= this.things().filter(({ id, value }) => value.state === 'new' && !this.asking.has(id)).sort((a, b) => b.value.at - a.value.at);
    for (let thing = this.unasked.shift(); thing; thing = this.unasked.shift()) {
      // It can have gone into a briefing meanwhile.
      if (this.store.get<Thing>(THING, thing.id)?.state === 'new') return thing;
    }
    this.unasked = undefined;
    return undefined;
  }

  private async sortOne(port: JudgmentPort, { id, value }: Kept<Thing>): Promise<void> {
    this.titles ??= this.openItems().slice(0, 50).map(({ title }) => title);
    const fate = await sortThing(port, value, { now: clockText(this.now(), this.host.timeZone()), list: this.titles }, this.stop.signal);
    this.asking.delete(id);
    if (this.stop.signal.aborted) return;
    if (this.store.get<Thing>(THING, id)?.state === 'new') {
      if (fate === 'nothing') this.store.drop(THING, id);
      else this.setThing(id, fate);
    }
    if (fate === 'unsorted') {
      // Without the decision model none of the others is asked about either.
      for (const { id: other, value: { state } } of this.things()) if (state === 'new' && !this.asking.has(other)) this.setThing(other, fate);
    } else {
      if (fate === 'look') this.lookWithOthers();
      if (!this.settings.isPaused) this.sort();
    }
    if (!this.sorting) this.goOn();
  }

  /** What came in at the same time is just being sorted. It goes into the same look, unless that takes long. */
  private lookWithOthers(): void {
    if (this.lookSoon || this.mayLook) return;
    const look = (): void => {
      if (!this.lookSoon) return;
      clearTimeout(this.lookSoon);
      this.lookSoon = undefined;
      this.mayLook = true;
      this.goOn();
    };
    this.lookSoon = setTimeout(look, SORTED_WITH_IT_MS);
    unrefTimer(this.lookSoon);
    void Promise.all(this.asking.values()).then(look);
  }

  private setThing(key: string, state: Thing['state']): void {
    const thing = this.store.get<Thing>(THING, key);
    if (thing) this.store.put(THING, key, { ...thing, state } satisfies Thing);
  }

  /** Without a briefing, what was kept for one is looked at with what the decision model hasn't sorted. */
  private things(): Kept<Thing>[] {
    const all = this.store.list<Thing>(THING);
    if (!all.some(({ value }) => value.state === 'briefing') || this.settings.briefingTime !== null) return all;
    return all.map(({ id, value }) => ({ id, value: value.state === 'briefing' ? { ...value, state: 'unsorted' } : value }));
  }

  private looks(): Kept<Look>[] {
    return this.store.list<Look>(LOOK);
  }

  /** When an entry is brought up by its `due`, until it was. With a briefing, one with only a day is in that of the day. */
  private momentOf({ id, due }: AssistantItem): number | undefined {
    if (due === undefined || (!hasMoment(due) && this.settings.briefingTime !== null)) return undefined;
    return this.store.get<Brought>(BROUGHT, id)?.due === due ? undefined : momentOfDue(due, this.host.timeZone());
  }

  private dueItems(now: number): AssistantItem[] {
    return this.openItems().filter((item) => (item.lookAt ?? NEVER) <= now || (this.momentOf(item) ?? NEVER) <= now);
  }

  private async brief(chat: AssistantChat, day: string | undefined, without: Without | undefined, name: string): Promise<void> {
    const beganAt = this.now();
    const text = [
      without?.day ? WITHOUT_DAY : await this.host.day(chat, this.lastAt(LAST, 'briefed') || beganAt - DAY_MS, this.stop.signal),
      ...(without && without.things.length > 0 ? [withoutThings(without.things.length)] : []),
    ].join('\n\n');
    await this.look(chat, {
      things: without ? [] : this.things().filter(({ id, value }) => value.state !== 'inLook' && !this.failed.has(asThing(id))),
      due: without?.day ? [] : this.dueItems(beganAt).filter(({ id }) => !this.failed.has(asItem(id))),
      withoutList: without?.day,
      briefing: { name, day, text, without, beganAt },
    });
  }

  private async look(chat: AssistantChat, { things: all, due, withoutList = false, missedBriefing = false, briefing }: {
    readonly things: readonly Kept<Thing>[];
    readonly due: readonly AssistantItem[];
    readonly withoutList?: boolean | undefined;
    readonly missedBriefing?: boolean | undefined;
    readonly briefing?: {
      readonly name: string; readonly day: string | undefined; readonly text: string; readonly without: Without | undefined; readonly beganAt: number;
    } | undefined;
  }): Promise<void> {
    this.mayLook = false;
    const projects = await this.host.machines.projects();
    // The assistant may have gone to another machine meanwhile, and that one begins it.
    if (this.stop.signal.aborted || !this.host.machines.isHere()) return;
    const things = all.slice(0, THINGS_AT_ONCE);
    const later = all.slice(THINGS_AT_ONCE);
    const id = randomUUID();
    const now = this.now();
    const about = {
      now, zone: this.host.timeZone(), projects, things, due: this.asTheyStand(due),
      open: withoutList ? [] : this.asTheyStand(this.openItems()),
      lastWritten: withoutList ? [] : this.host.lastWritten(chat, LAST_WRITTEN),
    };
    const isTime = due.filter((item) => (this.momentOf(item) ?? NEVER) <= now || this.store.get<Brought>(BROUGHT, item.id)?.hasFailed);
    const prompt = briefing ? briefingPrompt(about, briefing.text) : [
      lookPrompt(about, this.settings.briefingTime !== null),
      ...(withoutList ? [WITHOUT_LIST] : []),
      ...(missedBriefing ? [MISSED_BRIEFING] : []),
      ...(isTime.length > 0 ? [momentHasCome(isTime)] : []),
    ].join('\n\n');
    const look: Look = {
      on: this.store.origin,
      things: things.map((thing) => thing.id),
      items: due.map((item) => item.id),
      occasions: this.told.beginWith([
        ...(briefing ? [{ name: briefing.name }] : []), ...things.map(({ id: of }) => ({ name: `thing:${of}`, of })), ...due.map((item) => this.told.timeOf(item, now)),
      ]),
      // The clock can have been set back meanwhile.
      beganAt: Math.min(briefing?.beganAt ?? now, now),
      ...(briefing ? {
        isBriefing: true, ...(briefing.day !== undefined ? { day: briefing.day } : {}), ...(briefing.without ? { without: briefing.without } : {}),
      } : {}),
    };
    this.store.together(() => {
      this.store.put(LOOK, id, look);
      for (const thing of things) this.setThing(thing.id, 'inLook');
      // Each time is looked at once, whatever the look makes of it.
      for (const { lookAt, ...item } of due) {
        this.store.put(ITEM, item.id, lookAt !== undefined && lookAt > now ? { ...item, lookAt } : item);
      }
      for (const { id: item, due: moment } of isTime) if (moment !== undefined) this.store.put(BROUGHT, item, { due: moment } satisfies Brought);
      if (later.length === 0 && things.some(({ value }) => value.state === 'unsorted')) this.store.put(LAST, 'together', { at: now } satisfies Moment);
      if (!briefing) return;
      // What had no room in it is looked at with what comes next.
      for (const thing of later) this.setThing(thing.id, 'unsorted');
      this.store.drop(LAST, 'briefingAsked');
      if (briefing.day !== undefined) this.store.put(BRIEFING, briefing.day, {} satisfies Briefing);
    });
    const names = [...things.map(({ value }) => value.title), ...due.map(({ title }) => title)];
    await this.beginLook(chat, id, look, {
      prompt, title: briefing ? 'Briefing' : names.length === 1 ? names[0]! : `${names.length} new things`,
      outside: [
        ...things.flatMap(({ value }) => outsideOf(value).map((source) => ({ ...source, text: `${value.title}\n${value.text}` }))),
        ...this.outside.in([...new Map([...due, ...about.open].map((item) => [item.id, item])).values()]),
      ],
    });
  }

  private async beginLook(chat: AssistantChat, id: string, look: Look, told: Omit<Parameters<AssistantHost['look']>[1], 'id'>): Promise<void> {
    try {
      await this.host.look(chat, { id, ...told });
    } catch (err) {
      if (this.stop.signal.aborted) return;
      this.settle(chat, id, look, 'unanswered');
      throw err;
    }
    const begun = this.store.get<Look>(LOOK, id);
    if (begun && !this.stop.signal.aborted) this.store.put(LOOK, id, { ...begun, hasBegun: true } satisfies Look);
    this.host.changed();
  }

  /**
   * What a look has written to the user stands in the chat, and its own chat isn't needed for long. Each machine takes away
   * those it has made, also while the assistant works on another one and when that one has dropped them already.
   */
  private forgetChats(chat: AssistantChat): void {
    const now = this.now();
    // Also when the clock was put back.
    if (Math.abs(now - this.forgotAt) < FORGETS_EVERY_MS) return;
    this.forgotAt = now;
    const before = now - LOOKS_KEPT_MS;
    for (const id of this.host.leftSince(chat, before)) {
      const look = this.store.get<Look>(LOOK, id);
      if (!look || (look.endedAt !== undefined && look.endedAt < before)) this.host.forget(id);
    }
  }

  private forgetLooks(): void {
    const before = this.now() - LOOKS_KEPT_MS;
    for (const { id, value } of this.looks()) if (value.endedAt !== undefined && value.endedAt < before) this.store.drop(LOOK, id);
    // What it was about may be gone without a look.
    for (const { id, value } of this.store.list<Again>(AGAIN)) if (value.at < before) this.store.drop(AGAIN, id);
  }

  private lastAt(kind: string, id: string): number {
    return this.store.get<Moment>(kind, id)?.at ?? 0;
  }

  private togetherAt(): number {
    return this.lastAt(LAST, 'together') + TOGETHER_MS;
  }

  /** The next briefing, in the past when it is due, and the day it is for. */
  private nextBriefing({ briefingTime } = this.settings): { readonly at: number; readonly day: string; readonly without?: Without | undefined } | undefined {
    if (briefingTime === null) return undefined;
    const today = this.briefingOn(0, briefingTime);
    const given = this.store.get<Briefing>(BRIEFING, today.day);
    if (!given) return today;
    const tomorrow = this.briefingOn(1, briefingTime);
    return given.againAt !== undefined && given.againAt < tomorrow.at ? { at: given.againAt, day: today.day, without: given.without } : tomorrow;
  }

  /** That of today, or so many days later, by the time chosen for it. */
  private briefingOn(daysLater: number, briefingTime: string): { readonly at: number; readonly day: string } {
    const zone = this.host.timeZone();
    const [hour = 0, minute = 0] = briefingTime.split(':').map(Number);
    const { year, month, day } = calendarDayIn(zone, new Date(this.now()));
    return { at: momentIn(zone, Date.UTC(year, month - 1, day + daysLater, hour, minute)), day: dayText(year, month, day + daysLater) };
  }

  /** The first one tells what has been since the day before now, whenever it comes. */
  private beginBriefings(settings: AssistantSettings): void {
    if (settings.briefingTime === null) return;
    this.beginWithNewTime(settings);
    this.store.put(LAST, 'briefed', { at: Math.max(this.lastAt(LAST, 'briefed'), this.now() - DAY_MS) } satisfies Moment);
  }

  /** The briefing of today is left out when its new time has passed already, until one is chosen that is still to come. */
  private beginWithNewTime({ briefingTime }: AssistantSettings): void {
    if (briefingTime === null) return;
    const now = this.now();
    const { at, day } = this.briefingOn(0, briefingTime);
    const given = this.store.get<Briefing>(BRIEFING, day);
    // It has come, or is tried again later.
    if (given && !given.isLeftOut && (given.againAt ?? NEVER) > now) return;
    if (at > now) this.store.drop(BRIEFING, day);
    else this.store.put(BRIEFING, day, { isLeftOut: true } satisfies Briefing);
  }

  private nextLookAt(open: readonly AssistantItem[]): number | undefined {
    const now = this.now();
    const waiting = this.things().filter(({ value }) => value.state === 'look' || value.state === 'unsorted');
    const things = waiting.filter(({ id }) => this.againAt(asThing(id)) <= now);
    const again = [...things.map(({ id }) => asThing(id)), ...open.filter(({ lookAt }) => (lookAt ?? NEVER) <= now).map(({ id }) => asItem(id))]
      .filter((piece) => this.failed.has(piece));
    const times = [
      this.nextBriefing()?.at,
      ...open.filter(({ id, lookAt }) => (lookAt ?? 0) > now || !this.failed.has(asItem(id))).flatMap((item) => [item.lookAt, this.momentOf(item)]),
      ...waiting.map(({ id }) => this.againAt(asThing(id))).filter((at) => at > now),
      things.some(({ id, value }) => value.state === 'unsorted' && !this.failed.has(asThing(id))) ? this.togetherAt() : undefined,
      this.failed.nextAt(again),
    ].filter((at) => at !== undefined);
    return times.length > 0 ? Math.min(...times) : undefined;
  }
}

const pick = (settings: AssistantSettings, names: ReadonlySet<string>): Partial<AssistantSettings> =>
  Object.fromEntries(Object.entries(settings).filter(([name]) => names.has(name)));
const asThing = (id: string): Piece => ({ kind: 'thing', id });
const asItem = (id: string): Piece => ({ kind: 'item', id });
const piecesOf = ({ things, items }: Look): Piece[] => [...things.map(asThing), ...items.map(asItem)];
const aboutThing = ({ source, id, title }: Thing): AssistantAbout => ({ source, ...(id ? { id } : {}), title });
const keyOf = (source: string, key: string): string => `${source}:${key}`;
const shortHash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 32);

/** A day as it is written, or a moment on the user's clock as every machine reads it. */
function dueOf(written: string, zone: string): string {
  const text = written.trim();
  const at = momentOfText(text, zone);
  if (Number.isNaN(at)) throw new Error(`"${written}" is no day. Write it like \`2027-01-01\`, or with a time like \`2027-01-01 09:30\`.`);
  return /^\d{4}-\d\d-\d\d$/.test(text) ? text : new Date(at).toISOString();
}

/** The moment of a `due`, or a time on its day. */
function dueFrom(due: string, zone: string, hour: number, minute = 0): number {
  if (hasMoment(due)) return Date.parse(due);
  const [year = 0, month = 1, day = 1] = due.split('-').map(Number);
  return momentIn(zone, Date.UTC(year, month - 1, day, hour, minute));
}

/** The moment a `due` is over: the end of its day, or the moment itself. */
export const dueAt = (due: string, zone: string): number => dueFrom(due, zone, 24);

/** The moment a `due` has come: the time at which a briefing comes when no other is chosen, or the moment itself. */
function momentOfDue(due: string, zone: string): number {
  const [hour = 0, minute = 0] = BRIEFING_TIME.split(':').map(Number);
  return dueFrom(due, zone, hour, minute);
}
