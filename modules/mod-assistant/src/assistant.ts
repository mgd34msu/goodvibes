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
  type AssistantItem,
  type AssistantItemState,
  type AssistantMachines,
  type AssistantPicture,
  type AssistantSettings,
  type AssistantState,
  type Happened,
  type SaveItem,
  type StartAssistant,
} from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import type { AssistantStore, Kept } from './store.ts';
import { briefingPrompt, chatInstructions, happenedText, lookInstructions, lookPrompt, shortened } from './texts.ts';
import { isLookedAt, sortThing, type NewThing, type Thing } from './things.ts';

const MINUTE_MS = 60_000;
/** Without the decision model everything new is looked at together this often, and a look that failed is made again after it. */
const TOGETHER_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * TOGETHER_MS;
/** The chats of its looks are kept this long. */
const LOOKS_KEPT_MS = 7 * DAY_MS;
/** So much of what it last wrote goes along with a look. */
const LAST_WRITTEN = 5;
/** So many new things a look can still tell apart. The others have one right after it. */
const THINGS_AT_ONCE = 200;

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

/** How it stands with a look. One that `waits` goes on when the user has answered a card, and `gone` is one that isn't here. */
export type LookState = 'works' | 'waits' | 'done' | 'failed' | 'gone';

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
  /** Whether a reply is being written in its chat. */
  isBusy(chat: AssistantChat): boolean;
  /** Puts a message of the assistant into its chat, while it isn't busy. */
  write(chat: AssistantChat, message: UnaskedMessage): void;
  /** Tells the assistant what has happened. It answers in its chat. */
  tell(chat: AssistantChat, message: { readonly id: string; readonly content: string; readonly happened: Happened }): void;
  /** Tells the user outside the apps of a message that stands in the chat now. */
  sayOutside(chat: AssistantChat, message: UnaskedMessage, settings: AssistantSettings): void;
  /** Begins the work that waited for a machine which is on now. */
  beginWaiting(): void;
  /** Begins a look in a chat of its own, with this id. */
  look(chat: AssistantChat, look: { readonly id: string; readonly title: string; readonly prompt: string; readonly things: readonly Thing[] }): Promise<void>;
  stateOf(lookId: string): LookState;
  /** Stops a look that another machine makes now. */
  stop(lookId: string): void;
  /** Takes a look away, unless the user has written in it or an agent of it is still there. */
  forget(lookId: string): void;
  /** Shows the user in the chat why the briefing did not come. */
  note(chat: AssistantChat, id: string, text: string): void;
  lastWritten(chat: AssistantChat, count: number): readonly { readonly at: number; readonly text: string }[];
  lastShown(chat: AssistantChat): AssistantState['last'];
  timeOf(messageId: string): number | undefined;
  unreadSince(chat: AssistantChat, at: number): number;
  atWork(chat: AssistantChat): AssistantState['doing'];
  /** What the calendar, the dates, the agents, failures and open questions have for a briefing. `since` is when the last one was written. */
  day(chat: AssistantChat, since: number, signal: AbortSignal): Promise<string>;
  /** Tells the open screens that something in `assistant.state` or in the list is different now. */
  changed(): void;
}

interface Look {
  /** The machine it is made on. */
  readonly on: string;
  readonly things: readonly string[];
  /** The entries whose time it was, which it was begun for as well. */
  readonly items: readonly string[];
  readonly isBriefing?: boolean | undefined;
  /** The day whose briefing it writes. */
  readonly day?: string | undefined;
  /** Its chat is there. */
  readonly hasBegun?: boolean | undefined;
  readonly hasSpoken?: boolean | undefined;
  readonly endedAt?: number | undefined;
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

interface Briefing {
  /** When it is tried again, after it failed. */
  readonly againAt?: number | undefined;
}

interface Moment {
  readonly at: number;
}

/** So many new things go into the next look, after one with more of them has failed. */
interface Room {
  readonly count: number;
}

interface KeptPicture extends AssistantPicture {
  readonly id: string;
}

/** What each kind of row holds, by its name. */
const SETTINGS = 'settings';
const PICTURE = 'picture';
const CHAT = 'chat';
const ITEM = 'item';
const READ = 'read';
const THING = 'thing';
const LOOK = 'look';
const SAY = 'say';
const TELL = 'tell';
const BRIEFING = 'briefing';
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
  private working: Promise<void> | undefined;
  private isAsked = false;
  private sorting: Promise<void> | undefined;
  private readonly endings: (() => void)[] = [];

  constructor(
    readonly store: AssistantStore,
    private readonly host: AssistantHost,
    private readonly now: () => number = Date.now,
  ) {
    store.onTaken = () => {
      host.changed();
      this.goOn();
    };
  }

  /** Begins to work by itself, once the service can. */
  begin(): void {
    if (this.hasBegun || this.stop.signal.aborted) return;
    this.hasBegun = true;
    this.endings.push(this.host.machines.onMove((isHere) => {
      if (!isHere) for (const id of this.looksHere()) this.host.stop(id);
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
    for (const end of this.endings.splice(0)) end();
  }

  // ---------------------------------------------------------------------------
  // What the screens ask for
  // ---------------------------------------------------------------------------

  get settings(): AssistantSettings {
    const kept = { ...FIRST_SETTINGS, ...this.store.get<Partial<AssistantSettings>>(SETTINGS, ONE) };
    const whole = AssistantSettingsSchema.safeParse(kept);
    if (whole.success) return whole.data;
    // One that another version has written differently is as at the beginning, the others stay.
    const strange = new Set(whole.error.issues.map(({ path }) => String(path[0])));
    return AssistantSettingsSchema.parse({ ...Object.fromEntries(Object.entries(kept).filter(([name]) => !strange.has(name))), ...pick(FIRST_SETTINGS, strange) });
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
      needsYou: open.filter(({ state }) => state === 'needsYou').length,
      ...(nextLookAt !== undefined ? { nextLookAt } : {}),
      ...(machine ? { machine } : {}),
    };
  }

  /** Makes the chat, or takes it up again, with these settings. */
  start(wanted: StartAssistant): AssistantState {
    const wasThere = this.chat !== undefined;
    const settings = this.changed(wanted);
    const chat = this.host.openChat(settings.name);
    this.store.together(() => {
      this.store.put(CHAT, ONE, chat);
      if (wasThere) return;
      this.store.put(LAST, 'setUp', { at: this.now() } satisfies Moment);
      // The first briefing comes at its next time, not at once because that of today has passed.
      this.passBriefing(settings);
    });
    return this.change(wanted);
  }

  change(wanted: StartAssistant): AssistantState {
    const before = this.settings;
    const settings = this.changed(wanted);
    this.store.together(() => {
      this.store.put(SETTINGS, ONE, settings);
      if (settings.look.kind === 'figure') this.store.drop(PICTURE, ONE);
      if (before.briefingTime === null) this.passBriefing(settings);
    });
    const { chat } = this;
    if (chat && settings.name !== before.name) this.host.rename(chat, settings.name);
    this.host.changed();
    this.goOn();
    return this.state();
  }

  /** The settings with these changes. */
  private changed(wanted: StartAssistant): AssistantSettings {
    const settings = AssistantSettingsSchema.parse({ ...this.settings, ...wanted });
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
      this.store.put(SETTINGS, ONE, { ...this.settings, look: { kind: 'picture', picture: id } } satisfies AssistantSettings);
    });
    this.host.changed();
    return this.state();
  }

  markRead(upTo: string): AssistantState {
    const at = this.host.timeOf(upTo);
    if (at !== undefined && at > this.lastAt(READ, ONE)) {
      this.store.put(READ, ONE, { messageId: upTo, at });
      this.host.changed();
    }
    return this.state();
  }

  isUnread(messageId: string): boolean {
    return (this.host.timeOf(messageId) ?? 0) > this.lastAt(READ, ONE);
  }

  briefNow(): AssistantState {
    if (!this.chat) throw new Error(NOT_SET_UP);
    this.store.put(LAST, 'briefingAsked', { at: this.now() } satisfies Moment);
    this.goOn();
    return this.state();
  }

  items(isOver: boolean, limit: number, offset: number): { readonly items: AssistantItem[]; readonly total: number } {
    const all = isOver ? this.itemsThat((item) => !isOpenItem(item)).sort((a, b) => b.updatedAt - a.updatedAt) : this.openItems();
    return { items: all.slice(offset, offset + limit), total: all.length };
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
    const thing = look && about !== undefined ? this.aboutOf(look, about) : undefined;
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
    });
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
    this.store.together(() => {
      this.store.put(ITEM, kept.id, kept);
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
    this.goOn();
  }

  /** The assistant is told of this in its chat, and answers. `id` is the same for the same thing, so it is told once. */
  happened(id: string, what: string, happened: Happened): void {
    if (this.store.knows(TELL, id)) return;
    this.store.put(TELL, id, { what, happened } satisfies ToTell);
    this.goOn();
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
    if (!this.host.machines.isHere()) throw new Error('You work on another computer now, and look at this there. Do nothing more about it here.');
    const look = this.store.get<Look>(LOOK, lookId);
    if (!look) throw new Error('This tool is for the chats in which you look at something by yourself. Write what you have to say as your reply.');
    // The same call can be made again after a restart.
    const id = `say_${shortHash(`${lookId}\0${text}`)}`;
    if (this.store.knows(SAY, id)) return;
    const now = this.now();
    const told = new Set(items);
    this.store.together(() => {
      this.store.put(SAY, id, { id, text, about: this.aboutOf(look, about), isUrgent, lookId } satisfies UnaskedMessage);
      this.store.put(LOOK, lookId, { ...look, hasSpoken: true } satisfies Look);
      for (const item of this.itemsThat((each) => told.has(each.id))) this.store.put(ITEM, item.id, { ...item, toldAt: now, updatedAt: now });
    });
    this.host.changed();
    this.goOn();
  }

  private aboutOf(look: Look, about: number | undefined): AssistantAbout {
    if (look.isBriefing) return { source: 'briefing' };
    const key = look.things[(about ?? 1) - 1];
    const thing = key === undefined ? undefined : this.store.get<Thing>(THING, key);
    if (thing) return { source: thing.source, ...(thing.id ? { id: thing.id } : {}), title: thing.title };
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
    this.working ??= this.work().finally(() => {
      this.working = undefined;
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
    }
  }

  private async step(): Promise<void> {
    const { chat } = this;
    if (!chat || !this.host.machines.isHere()) return;
    this.sayAll(chat);
    this.tellAll(chat);
    this.host.beginWaiting();
    const isLooking = this.settleLooks(chat);
    this.forgetLooks();
    const { isPaused } = this.settings;
    if (!isPaused) this.sort();
    if (isLooking) return;
    // The user has asked for it, so it also comes while the assistant is paused.
    if (this.store.get(LAST, 'briefingAsked') !== undefined) return this.brief(chat, undefined);
    if (isPaused) return;
    const now = this.now();
    const next = this.nextBriefing();
    if (next && next.at <= now) return this.brief(chat, next.day);
    // What comes in close together is looked at together.
    if (this.sorting) return;
    const due = this.dueItems(now);
    const things = this.things();
    const wanted = things.filter(({ value }) => value.state === 'look');
    // Those the decision model has not sorted go along with whatever is looked at.
    const unsorted = wanted.length > 0 || due.length > 0 || now >= this.togetherAt() ? things.filter(({ value }) => value.state === 'unsorted') : [];
    if (due.length + wanted.length + unsorted.length > 0) await this.look(chat, { things: [...wanted, ...unsorted], due });
  }

  /** What has happened while a reply was being written is told together, so that it answers once. */
  private tellAll(chat: AssistantChat): void {
    const settle = ({ ids }: Told): void => this.store.together(() => {
      for (const id of ids) this.store.drop(TELL, id);
      this.store.drop(LAST, 'told');
    });
    // GoodVibes ended before this one was settled.
    const before = this.store.get<Told>(LAST, 'told');
    if (before && this.host.hasMessage(before.messageId)) settle(before);
    const all = this.store.list<ToTell>(TELL);
    const [first] = all;
    if (!first || this.host.isBusy(chat)) return;
    const told: Told = { messageId: randomUUID(), ids: all.map(({ id }) => id) };
    this.store.put(LAST, 'told', told);
    const happened = all.map(({ value }) => value.happened);
    this.host.tell(chat, {
      id: told.messageId,
      content: happenedText(all.map(({ value }) => value.what).join('\n\n')),
      happened: all.length === 1 ? first.value.happened : {
        source: happened.every(({ source }) => source === happened[0]?.source) ? first.value.happened.source : 'agent',
        text: happened.map(({ text }) => text).join(' · '),
        ...(happened.some(({ needsUser }) => needsUser) ? { needsUser: true } : {}),
      },
    });
    settle(told);
  }

  private sayAll(chat: AssistantChat): void {
    for (const { id, value } of this.store.list<UnaskedMessage>(SAY)) {
      if (!this.host.hasMessage(id)) {
        if (this.host.isBusy(chat)) return;
        this.host.write(chat, value);
        this.host.sayOutside(chat, value, this.settings);
      }
      this.store.drop(SAY, id);
      this.host.changed();
    }
  }

  /** Takes note of the looks that have ended. Whether one is still at work. */
  private settleLooks(chat: AssistantChat): boolean {
    let isLooking = false;
    for (const { id, value } of this.looks()) {
      if (value.endedAt !== undefined) continue;
      const state = value.on === this.store.origin ? this.host.stateOf(id) : 'gone';
      if (state === 'works') isLooking = true;
      // The user has deleted its chat.
      else if (state === 'gone' && value.hasBegun && value.on === this.store.origin) this.settle(chat, id, value, 'done');
      else if (state !== 'waits') this.settle(chat, id, value, state);
    }
    return isLooking;
  }

  private settle(chat: AssistantChat, id: string, look: Look, end: Exclude<LookState, 'works' | 'waits'>): void {
    const now = this.now();
    // After a failure all of it is looked at once more, and that look is told what this one has written.
    const isDone = end === 'done' || (look.isBriefing === true && look.hasSpoken === true);
    const againAt = end === 'gone' ? now : now + TOGETHER_MS;
    this.store.together(() => {
      for (const key of look.things) {
        if (isDone) this.store.drop(THING, key);
        else this.setThing(key, end === 'gone' ? 'look' : 'unsorted');
      }
      if (isDone) {
        this.store.drop(LAST, 'room');
      } else {
        if (end === 'failed') {
          this.store.put(LAST, 'together', { at: now } satisfies Moment);
          // It may have been too much for the model.
          if (look.things.length > 1) this.store.put(LAST, 'room', { count: Math.ceil(look.things.length / 2) } satisfies Room);
        }
        const items = new Set(look.items);
        for (const item of this.itemsThat((each) => items.has(each.id) && isOpenItem(each))) this.store.put(ITEM, item.id, { ...item, lookAt: againAt });
        if (look.day !== undefined) this.store.put(BRIEFING, look.day, { againAt } satisfies Briefing);
        else if (look.isBriefing && end === 'gone') this.store.put(LAST, 'briefingAsked', { at: now } satisfies Moment);
      }
      if (end === 'gone') this.store.drop(LOOK, id);
      else this.store.put(LOOK, id, { ...look, endedAt: now } satisfies Look);
    });
    if (end === 'failed' && !isDone && look.isBriefing) {
      this.host.note(chat, `briefing_${look.day ?? id}`, [
        'The briefing could not be written.', ...(look.day === undefined ? [] : ['It is tried again in an hour.']), 'Open "Briefing" under Work to see why.',
      ].join(' '));
    }
    this.host.changed();
  }

  /** Has the decision model sort what is new, one after the other, beside everything else. */
  private sort(): void {
    if (this.sorting) return;
    const nextNew = (): Kept<Thing> | undefined => this.things().find(({ value }) => value.state === 'new');
    const first = nextNew();
    if (!first) return;
    const sortAll = async (): Promise<void> => {
      for (let thing: Kept<Thing> | undefined = first; thing; thing = nextNew()) {
        const fate = await sortThing(this.host.judgmentPort(), thing.value, {
          now: clockText(this.now(), this.host.timeZone()),
          list: this.openItems().slice(0, 50).map(({ title }) => title),
        }, this.stop.signal);
        if (this.stop.signal.aborted) return;
        if (fate === 'unsorted') {
          // Without it, none of the others is asked about either.
          for (const { id, value } of this.things()) if (value.state === 'new') this.setThing(id, fate);
          return;
        }
        // It can have gone into a briefing meanwhile.
        if (this.store.get<Thing>(THING, thing.id)?.state !== 'new') continue;
        if (fate === 'nothing') this.store.drop(THING, thing.id);
        else this.setThing(thing.id, fate);
      }
    };
    this.sorting = sortAll().catch(() => {}).finally(() => {
      this.sorting = undefined;
      this.goOn();
    });
  }

  private setThing(key: string, state: Thing['state']): void {
    const thing = this.store.get<Thing>(THING, key);
    if (thing) this.store.put(THING, key, { ...thing, state } satisfies Thing);
  }

  private things(): Kept<Thing>[] {
    return this.store.list<Thing>(THING);
  }

  private looks(): Kept<Look>[] {
    return this.store.list<Look>(LOOK);
  }

  private dueItems(now: number): AssistantItem[] {
    return this.openItems().filter(({ lookAt }) => lookAt !== undefined && lookAt <= now);
  }

  private async brief(chat: AssistantChat, day: string | undefined): Promise<void> {
    const now = this.now();
    const text = await this.host.day(chat, this.lastAt(LAST, 'briefed') || now - DAY_MS, this.stop.signal);
    await this.look(chat, {
      things: this.things().filter(({ value }) => value.state !== 'inLook'), due: this.dueItems(now), briefing: { day, text },
    });
  }

  private async look(chat: AssistantChat, { things: all, due, briefing }: {
    readonly things: readonly Kept<Thing>[];
    readonly due: readonly AssistantItem[];
    readonly briefing?: { readonly day: string | undefined; readonly text: string } | undefined;
  }): Promise<void> {
    const projects = await this.host.machines.projects();
    if (this.stop.signal.aborted) return;
    const most = this.store.get<Room>(LAST, 'room')?.count ?? THINGS_AT_ONCE;
    const things = all.slice(0, most);
    const later = all.slice(most);
    const id = randomUUID();
    const now = this.now();
    const about = {
      now, zone: this.host.timeZone(), projects, things, due, open: this.openItems(), lastWritten: this.host.lastWritten(chat, LAST_WRITTEN),
    };
    const prompt = briefing ? briefingPrompt(about, briefing.text) : lookPrompt(about);
    const look: Look = {
      on: this.store.origin,
      things: things.map((thing) => thing.id),
      items: due.map((item) => item.id),
      ...(briefing ? { isBriefing: true, ...(briefing.day !== undefined ? { day: briefing.day } : {}) } : {}),
    };
    this.store.together(() => {
      this.store.put(LOOK, id, look);
      for (const thing of things) this.setThing(thing.id, 'inLook');
      // Each time is looked at once, whatever the look makes of it.
      for (const { lookAt: _looked, ...item } of due) this.store.put(ITEM, item.id, item);
      if (later.length === 0 && things.some(({ value }) => value.state === 'unsorted')) this.store.put(LAST, 'together', { at: now } satisfies Moment);
      if (!briefing) return;
      // What had no room in it is looked at with what comes next.
      for (const thing of later) this.setThing(thing.id, 'unsorted');
      this.store.drop(LAST, 'briefingAsked');
      this.store.put(LAST, 'briefed', { at: now } satisfies Moment);
      if (briefing.day !== undefined) this.store.put(BRIEFING, briefing.day, {} satisfies Briefing);
    });
    const names = [...things.map(({ value }) => value.title), ...due.map(({ title }) => title)];
    try {
      await this.host.look(chat, {
        id, prompt, things: things.map(({ value }) => value), title: briefing ? 'Briefing' : names.length === 1 ? names[0]! : `${names.length} new things`,
      });
    } catch (err) {
      if (this.stop.signal.aborted) return;
      this.settle(chat, id, look, 'failed');
      throw err;
    }
    const begun = this.store.get<Look>(LOOK, id);
    if (begun && !this.stop.signal.aborted) this.store.put(LOOK, id, { ...begun, hasBegun: true } satisfies Look);
    this.host.changed();
  }

  /** What a look has written to the user stands in the chat, and its own chat isn't needed for long. */
  private forgetLooks(): void {
    const before = this.now() - LOOKS_KEPT_MS;
    for (const { id, value } of this.looks()) {
      if (value.endedAt === undefined || value.endedAt >= before) continue;
      if (value.on === this.store.origin) this.host.forget(id);
      this.store.drop(LOOK, id);
    }
  }

  private lastAt(kind: string, id: string): number {
    return this.store.get<Moment>(kind, id)?.at ?? 0;
  }

  private togetherAt(): number {
    return this.lastAt(LAST, 'together') + TOGETHER_MS;
  }

  /** The next briefing, in the past when it is due, and the day it is for. */
  private nextBriefing({ briefingTime } = this.settings): { readonly at: number; readonly day: string } | undefined {
    if (briefingTime === null) return undefined;
    const zone = this.host.timeZone();
    const [hour = 0, minute = 0] = briefingTime.split(':').map(Number);
    const { year, month, day } = calendarDayIn(zone, new Date(this.now()));
    const today = dayText(year, month, day);
    const given = this.store.get<Briefing>(BRIEFING, today);
    if (!given) return { at: momentIn(zone, Date.UTC(year, month - 1, day, hour, minute)), day: today };
    const tomorrow = momentIn(zone, Date.UTC(year, month - 1, day + 1, hour, minute));
    return given.againAt !== undefined && given.againAt < tomorrow ? { at: given.againAt, day: today } : { at: tomorrow, day: dayText(year, month, day + 1) };
  }

  /** Lets the briefing of today go when its time has passed. */
  private passBriefing(settings: AssistantSettings): void {
    const next = this.nextBriefing(settings);
    if (next && next.at <= this.now()) this.store.put(BRIEFING, next.day, {} satisfies Briefing);
  }

  private nextLookAt(open: readonly AssistantItem[]): number | undefined {
    const times = [
      this.nextBriefing()?.at,
      ...open.map(({ lookAt }) => lookAt),
      this.things().some(({ value }) => value.state === 'unsorted') ? this.togetherAt() : undefined,
    ].filter((at) => at !== undefined);
    return times.length > 0 ? Math.min(...times) : undefined;
  }
}

const pick = (settings: AssistantSettings, names: ReadonlySet<string>): Partial<AssistantSettings> =>
  Object.fromEntries(Object.entries(settings).filter(([name]) => names.has(name)));
const keyOf = (source: string, key: string): string => `${source}:${key}`;
const shortHash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 32);

/** A day as it is written, or a moment on the user's clock as every machine reads it. */
function dueOf(written: string, zone: string): string {
  const text = written.trim();
  const at = momentOfText(text, zone);
  if (Number.isNaN(at)) throw new Error(`"${written}" is no day. Write it like \`2027-01-01\`, or with a time like \`2027-01-01 09:30\`.`);
  return /^\d{4}-\d\d-\d\d$/.test(text) ? text : new Date(at).toISOString();
}

/** The moment a `due` is over: the end of its day, or the moment itself. */
export function dueAt(due: string, zone: string): number {
  if (due.length > 10) return Date.parse(due);
  const [year = 0, month = 1, day = 1] = due.split('-').map(Number);
  return momentIn(zone, Date.UTC(year, month - 1, day + 1));
}
