/**
 * The assistant: one lasting chat with an agent that also works between the user's messages. It keeps a list of what it
 * has an eye on, writes by itself when something matters, and hands longer work to agents. It works on one of the user's
 * machines at a time, and the others hold a copy, so that one of them goes on when that machine is off.
 */
import { z } from 'zod';
import {
  ASSISTANT_COLORS,
  ASSISTANT_EXTRAS,
  ASSISTANT_EYES,
  ASSISTANT_MANNERS,
  ASSISTANT_SHAPES,
  MAX_ASSISTANT_NAME,
} from './assistant-calls.ts';
import { PartTimesSchema } from './field-level-merge.ts';
import { AnsweringModelsSchema, type AnsweringModels } from './voice-settings.ts';

export * from './assistant-calls.ts';

/** Where something comes from that the assistant looks at. */
export const ASSISTANT_SOURCES = [
  'mail',
  'calendar',
  /** A birthday, a holiday or another date that comes every year. */
  'date',
  /** The checks of a commit or a pull request. */
  'check',
  /** What a schedule, a trigger, a watcher or a workflow has done. */
  'automation',
  /** An agent the assistant has started. */
  'agent',
  /** One of the user's machines is on again, or can't be reached. */
  'machine',
  /** The user said it in the chat. */
  'chat',
  /** The daily briefing. */
  'briefing',
] as const;
export const AssistantSourceSchema = z.enum(ASSISTANT_SOURCES);
export type AssistantSource = z.infer<typeof AssistantSourceSchema>;

/** Points at the mail, the event, the chat and so on, for the control that opens it. */
export const AssistantAboutSchema = z.object({
  source: AssistantSourceSchema,
  /** Its id there: of a mail, an event, a date, a watch, or the chat of an agent or a run. */
  id: z.string().min(1).optional(),
  /** What it is called there, such as the subject of a mail. */
  title: z.string().optional(),
});
export type AssistantAbout = z.infer<typeof AssistantAboutSchema>;

export const ASSISTANT_ITEM_STATES = [
  /** It is kept in mind until its day or its next look. */
  'open',
  /** An agent is at work on it. */
  'working',
  /** It goes on when a machine is on again. */
  'waiting',
  /** It can't go on without the user. */
  'needsYou',
  'done',
  /** The user or the assistant has let it go. */
  'dropped',
] as const;
export const AssistantItemStateSchema = z.enum(ASSISTANT_ITEM_STATES);
export type AssistantItemState = z.infer<typeof AssistantItemStateSchema>;

/** A day such as `2027-01-01`, or a moment such as `2027-01-01T09:30:00-06:00`. */
export const DueSchema = z.union([z.string().date(), z.string().datetime({ offset: true })]);

/** One thing on the assistant's list. */
export const AssistantItemSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  note: z.string().optional(),
  state: AssistantItemStateSchema,
  /** The day or the moment it is about. */
  due: DueSchema.optional(),
  /** When the assistant looks at it next by itself. */
  lookAt: z.number().int().optional(),
  about: AssistantAboutSchema.optional(),
  /** The project it belongs to, as `projects.everywhere` names it. */
  project: z.string().min(1).optional(),
  /** While it waits for a machine. */
  machine: z.object({ nodeId: z.string().min(1), name: z.string().min(1) }).optional(),
  /** The chat of the agent that works on it, or did last. */
  agentSessionId: z.string().min(1).optional(),
  /** Its agent and the machine that one was at work on, while that is off. It is found out anew each time the entry is given out. */
  away: z.object({ agent: z.string(), machine: z.string() }).optional(),
  /** When the user was last told of it. */
  toldAt: z.number().int().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type AssistantItem = z.infer<typeof AssistantItemSchema>;

/** What the assistant looks through by itself. */
export const AssistantLooksAtSchema = z.object({
  mail: z.boolean(),
  calendar: z.boolean(),
  dates: z.boolean(),
  checks: z.boolean(),
  automation: z.boolean(),
});
export type AssistantLooksAt = z.infer<typeof AssistantLooksAtSchema>;

/** What it looks like wherever it is shown: a figure put together from parts, or a picture. */
export const AssistantLookSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('figure'),
    shape: z.enum(ASSISTANT_SHAPES),
    color: z.enum(ASSISTANT_COLORS),
    eyes: z.enum(ASSISTANT_EYES),
    extra: z.enum(ASSISTANT_EXTRAS),
  }),
  /** `picture` is another one for each picture, so that an app knows when to load it anew. */
  z.object({ kind: z.literal('picture'), picture: z.string().min(1) }),
]);
export type AssistantLook = z.infer<typeof AssistantLookSchema>;

/** A square picture. The app that sends it makes it small first. */
export const AssistantPictureSchema = z.object({
  type: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  base64: z.string().min(1).max(2_000_000),
});
export type AssistantPicture = z.infer<typeof AssistantPictureSchema>;

/** Far more than anybody writes there. */
const MAX_OWN_WORDS = 100_000;

export const AssistantVoiceSchema = z.object({
  /** A speech service as `voice.providers` names it. */
  service: z.string().min(1),
  /** The voice as that service names it. */
  voice: z.string().min(1),
  /** 1 is the voice's own speed. */
  speed: z.number().min(0.5).max(2).optional(),
});
export type AssistantVoice = z.infer<typeof AssistantVoiceSchema>;

/** A channel it also writes to when it writes by itself. */
export const AssistantChannelSchema = z.object({
  id: z.string().min(1),
  /** Everything it writes by itself, or only what can't go on without the user or can't wait. */
  gets: z.enum(['everything', 'urgent']),
});
export type AssistantChannel = z.infer<typeof AssistantChannelSchema>;

export const AssistantSettingsSchema = z.object({
  name: z.string().trim().min(1).max(MAX_ASSISTANT_NAME),
  look: AssistantLookSchema,
  manner: z.enum(ASSISTANT_MANNERS),
  /** The user's own words on how it is and talks. They count more than `manner`. */
  character: z.string().max(MAX_OWN_WORDS),
  /** The user's own words on how it works: what it tells them of, what it does without being asked, what it asks first. */
  instructions: z.string().max(MAX_OWN_WORDS),
  /** Null: it speaks with the voice of all other chats. */
  voice: AssistantVoiceSchema.nullable(),
  /** The models that answer when the user calls it. Without one it is the model for calls with every chat. */
  answering: AnsweringModelsSchema.nullable().optional(),
  /** Paused, it answers in its chat and does nothing by itself. */
  isPaused: z.boolean(),
  /** `HH:MM` in the user's time zone; null for no briefing. */
  briefingTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).nullable(),
  looksAt: AssistantLooksAtSchema,
  channels: z.array(AssistantChannelSchema),
  /** The machine it works on whenever that one is on. Missing without a group. */
  mainMachine: z.string().min(1).optional(),
  /** The user has chosen that machine. Until they do, it is the one they set the assistant up on. */
  isMainChosen: z.boolean().optional(),
});
export type AssistantSettings = z.infer<typeof AssistantSettingsSchema>;

/** What `assistant.state` answers. */
export const AssistantStateSchema = z.object({
  /** Missing until the user has set it up. */
  chat: z.object({ sessionId: z.string().min(1), projectId: z.string().min(1) }).optional(),
  settings: AssistantSettingsSchema,
  /** Messages it wrote that no screen has shown the user yet. */
  unread: z.number().int().nonnegative(),
  last: z.object({ messageId: z.string().min(1), text: z.string(), at: z.number().int(), isFromUser: z.boolean() }).optional(),
  /** What it does right now besides its chat. */
  doing: z.array(z.object({ sessionId: z.string().min(1), title: z.string() })),
  /** How much of its list isn't over, and how much of that needs the user. */
  open: z.number().int().nonnegative(),
  needsYou: z.number().int().nonnegative(),
  /** When it looks again or the next briefing comes, whichever is first. */
  nextLookAt: z.number().int().optional(),
  /** The machine it works on now, where there are several. */
  machine: z.object({ nodeId: z.string().min(1), name: z.string().min(1), isThisOne: z.boolean(), isMain: z.boolean() }).optional(),
});
export type AssistantState = z.infer<typeof AssistantStateSchema>;

/** What `assistant.start` and `assistant.change` take. What is missing stays as it is. */
export const StartAssistantSchema = AssistantSettingsSchema.partial().extend({
  /** The machine it was chosen on has kept what counts for that one alone. */
  isForAll: z.boolean().optional(),
});
export type StartAssistant = z.infer<typeof StartAssistantSchema>;

/** What `assistant.saveItem` takes. With an `id` it changes that one, as the user has left it: what is missing, such as its day, it has no longer. */
export const SaveItemSchema = AssistantItemSchema
  .pick({ title: true, note: true, due: true, lookAt: true, project: true })
  .extend({ id: z.string().min(1).optional() });
export type SaveItem = z.infer<typeof SaveItemSchema>;

/** On a message that no person wrote: it tells the assistant, or the agent of any chat, what has happened, and the apps show it as one line. */
export const HappenedSchema = AssistantAboutSchema.extend({
  text: z.string().min(1),
  /** Something can't go on without the user. */
  needsUser: z.boolean().optional(),
  /** It only has the reply before it go on: whoever asked for that one has asked for the reply to this message too. */
  goesOn: z.boolean().optional(),
  /** The assistant was told of it in a reply that is asked for again. What it said to that then has been to the channels chosen for news. */
  isToldBefore: z.boolean().optional(),
});
export type Happened = z.infer<typeof HappenedSchema>;

/** For a message with which GoodVibes itself has a reply go on. The user reads only this line of it. */
export const goingOn = (text: string): Happened => ({ source: 'chat', text, goesOn: true });

/** A project of the user on any of their machines, also on one that is off. */
export const KnownProjectSchema = z.object({
  /** The same for one repository on several machines. */
  key: z.string().min(1),
  /** The keys it had before the machines knew of each other that it is the same. `findProject` takes them too. */
  formerKeys: z.array(z.string().min(1)).optional(),
  name: z.string().min(1),
  machines: z.array(z.object({
    nodeId: z.string().min(1),
    name: z.string().min(1),
    isThisOne: z.boolean(),
    isOn: z.boolean(),
    projectId: z.string().min(1),
    /** The user took it off the list there. It can still be named. */
    unlisted: z.literal(true).optional(),
    /** When that machine was last heard of, for one that is off. */
    lastOnAt: z.number().int().optional(),
  })).min(1),
});
export type KnownProject = z.infer<typeof KnownProjectSchema>;

/** The project with this key, such as the one an entry of the assistant's list belongs to. */
export const findProject = (projects: readonly KnownProject[], key: string): KnownProject | undefined =>
  projects.find((project) => project.key === key) ?? projects.find(({ formerKeys }) => formerKeys?.includes(key));

/**
 * The project that a model names, by its name or its key. Never one that only sounds like it: the work would be done in
 * the wrong place, and with the names in the error the model finds the right one.
 */
export function projectCalled(projects: readonly KnownProject[], called: string): KnownProject {
  const byKey = findProject(projects, called);
  if (byKey) return byKey;
  const plain = (name: string): string => name.toLowerCase().replaceAll(/[\s_-]+/g, '');
  const calledSo = (among: readonly KnownProject[]): readonly KnownProject[] => {
    const exact = among.filter(({ name }) => name === called);
    return exact.length > 0 ? exact : among.filter(({ name }) => plain(name) === plain(called));
  };
  const listed = projects.filter(({ machines }) => machines.some(({ unlisted }) => !unlisted));
  const onList = calledSo(listed);
  const found = onList.length > 0 ? onList : calledSo(projects);
  const [first, ...others] = found;
  if (first && others.length === 0) return first;
  if (first) {
    const all = found.map(({ key, machines }) => `${key} (on ${machines.map(({ name }) => name).join(', ')})`).join(', ');
    throw new Error(`There are ${found.length} projects that are called "${called}". Name the one you mean by its ID: ${all}.`);
  }
  const names = listed.map(({ name }) => `"${name}"`).join(', ');
  throw new Error(`The user has no project called "${called}" on any of their machines. ${names ? `They have ${names}.` : 'They have none yet.'}`);
}

/** How it went to turn on a machine over the network. */
export const WakeAnswerSchema = z.discriminatedUnion('is', [
  z.object({ is: z.literal('on') }),
  /** The signal went out, and the machine hasn't come yet. */
  z.object({ is: z.literal('called') }),
  /** Nobody near it is on, or it has never told how it is reached. `why` is a full sentence for the user. */
  z.object({ is: z.literal('unreachable'), why: z.string().min(1) }),
]);
export type WakeAnswer = z.infer<typeof WakeAnswerSchema>;

/**
 * One row of what the assistant is made of: its chat, its list, its settings, what it has seen, its open cards and its
 * files. The row with the higher `rev` counts, and of two with the same `rev` the one with the higher `origin`.
 */
export const AssistantChangeSchema = z.object({
  kind: z.string().min(1),
  id: z.string().min(1),
  rev: z.number().int().nonnegative(),
  origin: z.string().min(1),
  /** Missing when it was deleted. */
  value: z.unknown().optional(),
  /** When each part of it was changed, where the last change of each counts by itself. */
  parts: PartTimesSchema.optional(),
});
export type AssistantChange = z.infer<typeof AssistantChangeSchema>;

/** What the assistant gives to the part that carries it to the other machines, and takes from it. */
export interface AssistantCopy {
  /** The changes after `cursor` in the order they were made, about `maxBytes` of them. `cursor` undefined: from the beginning. */
  changesSince(cursor: string | undefined, maxBytes: number): {
    readonly changes: readonly AssistantChange[];
    readonly cursor: string;
    readonly isAll: boolean;
  };
  /** Puts in what another machine has. The same change twice, or an older one, does nothing. */
  take(changes: readonly AssistantChange[]): void;
  /** Tells that there is something new for `changesSince`. Gives the way to stop. */
  onChange(listener: () => void): () => void;
}

/** Which change of a row this is, without the row. */
export const ChangeMarkSchema = AssistantChangeSchema.pick({ kind: true, id: true, rev: true });
export type ChangeMark = z.infer<typeof ChangeMarkSchema>;

/** One that also says what a call has changed, so that another machine knows when it has all of that. */
export interface FollowedCopy extends AssistantCopy {
  /** Where its changes stand now. */
  place(): string;
  changedAfter(place: string): ChangeMark[];
  /** Whether these changes are here, or later ones of the same rows. */
  has(changes: readonly ChangeMark[]): boolean;
}

/** What the assistant tells the part that knows the machines, for as long as its module is on. */
export interface AssistantPart {
  readonly copy: FollowedCopy;
  /** The files in its folder and those of its chat, which go beside the rest, so that a large one holds up no message. */
  readonly files: AssistantCopy;
  /** Settles once `files` has all that has changed on this disk. */
  filesLookedThrough(): Promise<void>;
  /** Its chat, once the user has set it up on any machine. It has the same id on all of them, so that two of them become one. */
  chat(): string | undefined;
  /** The machine it works on whenever that one is on. */
  mainMachine(): string | undefined;
  /** Whether the user has chosen that one, so that it works there also when it can't answer there. */
  isMainChosen(): boolean;
  /** Its settings as `copy` gives them to another machine. */
  settings(): AssistantChange | undefined;
  /** Whether it could answer on this machine: with the outside program of its chat, or the provider of its model. */
  canAnswer(): Promise<boolean>;
  /** What this machine is called in the changes of `copy`. */
  readonly origin: string;
  /** Whether a reply of it is being written on this machine, or it looks at something. */
  isAtWork(): boolean;
  /** Whether something goes on in its chat on this machine: a reply, an open card, a purchase, or the browser that the user has. */
  isChatAtWork(): boolean;
  /** Called at once when that has ended, before the next reply begins. Gives the way to stop. */
  onRest(listener: () => void): () => void;
  /**
   * To be called right before its chat goes to another machine: the copy says what it was at last. Settles once it says
   * too which of its texts to chat channels have arrived.
   */
  leave(): Promise<void>;
  /** Another machine that was at work in the chat too can't be reached any more: what it was at ends here. */
  endWorkOf(origin: string): void;
  /**
   * Another machine, `on`, has gone on with these replies, has done these messages again, or has asked these cards anew, as
   * this one couldn't be reached. What this one is still at of that ends: it takes no further step and waits for no answer.
   * `isOwn` says of which of them this machine has taken over itself.
   */
  leaveTaken(ids: ReadonlySet<string>, on: string, isOwn: (id: string) => boolean): void;
  /** The work that was handed off in these replies and waits for a machine, by its entries of the list. */
  waitingFrom(ids: readonly string[]): readonly string[];
  /** Stops what is still at work in its chat here, or with a `turnId` only that reply. Gives whether there was something. */
  stop(turnId?: string): Promise<boolean>;
  /** Where a card or a request for a password in its chat waits for its answer; undefined when it is none that is known. */
  askedOn(cardId: string): string | undefined;
  /** How it stands with a look on this machine, for another one. */
  stateOfLook(lookId: string): StateOfLook;
  /** Another clock counts than before, as a machine whose clock is right has come on or gone off. */
  noteClock(): void;
}

/** A look that `waits` goes on when the user has answered a card. One that is `gone` isn't known where it was begun, or that machine can't be reached. */
export type StateOfLook = 'works' | 'waits' | 'gone';

/** What the user has chosen for the assistant on one machine alone, because only that one has it. */
export interface ChosenHere {
  readonly voice?: AssistantVoice;
  readonly answering?: AnsweringModels;
}

/** Work that was handed off in a reply of the assistant's chat. */
export interface HandedOff {
  /** Where that was, by its origin. */
  readonly on: string;
  /** That reply and what it answers, then the reply it goes on with and what that one answers, and so on. */
  readonly replies: readonly string[];
  /** Its entry of the list, once it has one. */
  readonly entry?: string | undefined;
}

/** What the assistant asks the part that knows the machines. Without a group it is always here. */
export interface AssistantMachines {
  /**
   * Whether this machine has the assistant now: it begins its looks, its briefing and what is planned, and keeps its list and
   * its settings, which the others show and pass on. It can become false at any moment, also while a reply or a look goes on
   * here. Those go on to their end, so whoever asks what goes on in the chat asks `isChatHere`. While GoodVibes starts it is
   * false until it is clear which machine has it, and so it is while `isSure` is false.
   */
  isHere(): boolean;
  /**
   * False from the moment this machine wakes up, or meets one again that it had lost sight of, until that one has said
   * whether it has taken over the assistant meanwhile, and what it has done is here too. Nothing begins by then: no look, no
   * message by itself, no turn and no further step of a reply.
   */
  isSure(): boolean;
  /** Settles when `isSure` is true, at once when it is. */
  untilSure(signal?: AbortSignal): Promise<void>;
  /**
   * Whether its chat is at work on this machine: what is written in it is answered here, and what happens in it is told by
   * this machine. That is where the assistant is, except right after it has gone from one machine to another. What goes on in
   * the chat by then, a reply, an open card, a purchase or the browser that the user has, goes on to its end where it is, and
   * only the next reply begins where the assistant is now.
   */
  isChatHere(): boolean;
  /** A reply of its chat has come to its end here. `ids` are the messages and the replies it went on with. */
  finished(ids: Iterable<string>): void;
  /** Whether a machine has gone on with this reply in another one. Where it was begun, that may not be known yet. */
  isGoneOnWith(turnId: string): boolean;
  /** Whether another machine has gone on with the reply this was handed off in, and didn't know of it. So it is handed off again there. */
  isHandedOffAgain(work: HandedOff): boolean;
  /** The machine its chat is at work on, this one when it is here; undefined when none of those that can be reached is. */
  chatIsOn(): string | undefined;
  /**
   * Whether this machine is the one that speaks for the chat: it says there what the assistant has to say by itself, and tells
   * the others what goes on in it. Two can be at work in it after they were apart, and then only one of them does that.
   */
  isSaidHere(): boolean;
  /** Whether this machine does this call for the assistant. For what is said in the chat, and for the answer to a card in it, that needn't be the one that has the assistant. */
  isDoneHere(method: string, params: unknown): boolean;
  /** Whether this machine has all that the others have done for the assistant, as far as it can reach them. */
  isUpToDate(): boolean;
  /** How it stands with a look that another machine has begun. That machine is asked, and this says what it answered last. */
  stateOfLook(origin: string, lookId: string): StateOfLook;
  /** The machine with this name in the changes of the assistant. It `isLost` once it can't be reached any more, and what it was at goes on elsewhere then. */
  machineOf(origin: string): { readonly name: string; readonly isLost: boolean } | undefined;
  /** The machine it works on now, as `AssistantState` shows it. */
  where(): AssistantState['machine'];
  /** The time zone of its main machine, when that is another one: the user's, as long as their profile names none. */
  mainZone(): string | undefined;
  /** What counts on this machine alone, such as a voice of the speech server that runs on it. */
  chosenHere(): ChosenHere;
  /** Takes note of such a choice that is made on this machine now, and gives what counts for all of them. */
  keepChosen(wanted: StartAssistant): StartAssistant;
  /** The machine the assistant works on, as soon as that is clear; undefined when it is this one. */
  whenClear(signal: AbortSignal | undefined): Promise<string | undefined>;
  /** Called when `isHere`, `isSure`, `isChatHere` or `isUpToDate` has changed, or another machine has fallen silent or answers again. Gives the way to stop. */
  onMove(listener: () => void): () => void;
  /**
   * The machine this one has taken the assistant over from although that one didn't hand it over, or was stopped in the
   * middle of something. Nobody knows what it did last: before a mail goes out or something is bought for an entry it may have been
   * at, the sent mails and the orders say it.
   */
  cutOffFrom(): { readonly nodeId: string; readonly name: string; readonly lastOnAt?: number | undefined } | undefined;
  /**
   * A machine that can't be reached and may be at what the assistant has begun here at `since` too: the one this has taken
   * it over from, or one that knew of it before the two lost sight of each other.
   */
  mayBeAtItToo(since: number): { readonly nodeId: string; readonly name: string } | undefined;
  /**
   * This machine has gone on with these replies, has done these messages again, or has asked these cards anew, as the one that
   * was at them couldn't be reached. That one is told as soon as it can be, so that only one of the two goes on.
   */
  tookOver(ids: readonly string[]): void;
  /** Stops what is at work in its chat on the other machines, or with a `turnId` only that reply. Gives whether there was something. */
  stopOthers(turnId?: string): Promise<boolean>;
  /** Has the machine that is to do it (`isDoneHere`) do a call that was made here. Does it here when that has become this one meanwhile. */
  passOn(method: string, params: unknown, signal: AbortSignal | undefined): Promise<unknown>;
  projects(): Promise<readonly KnownProject[]>;
  wake(nodeId: string, signal: AbortSignal | undefined): Promise<WakeAnswer>;
  /** Settles when this machine knows all that those linked with it know by now. */
  hearOthers(): Promise<void>;
  /** Called when a machine of the group is on again. Gives the way to stop. */
  onMachineBack(listener: (machine: { readonly nodeId: string; readonly name: string }) => void): () => void;
}
