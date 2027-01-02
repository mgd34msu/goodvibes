/** What the user makes of the assistant: how it looks and talks, what it looks at, and which channel gets what. For both apps. */
import type { AssistantChannel, AssistantLook, AssistantLooksAt, AssistantSettings, AssistantState } from '@goodvibes/contracts';
import { ASSISTANT_COLORS, ASSISTANT_EXTRAS, ASSISTANT_EYES, ASSISTANT_SHAPES } from '@goodvibes/contracts/assistant-calls';
import { loadCalendars, type Calendars } from './calendar.ts';
import type { GoodVibesClient } from './client.ts';
import { loadMailAccounts, type MailAccounts } from './mail-accounts.ts';
import { speechServiceName } from './speech-services.ts';

export type AssistantFigureLook = Extract<AssistantLook, { readonly kind: 'figure' }>;

/** The colors of the figure, which stand out on light and dark pages alike. */
export const FIGURE_COLORS: Readonly<Record<AssistantFigureLook['color'], string>> = {
  blue: '#5b92f0',
  teal: '#2fb3a9',
  green: '#52b56b',
  yellow: '#eebd3b',
  orange: '#ef7f43',
  pink: '#ec7fae',
  purple: '#9a7ce8',
};

/** The parts of the figure, in the order they are chosen in. */
export const FIGURE_PARTS = [
  { part: 'shape', name: 'Shape', choices: ASSISTANT_SHAPES },
  { part: 'color', name: 'Color', choices: ASSISTANT_COLORS },
  { part: 'eyes', name: 'Eyes', choices: ASSISTANT_EYES },
  { part: 'extra', name: 'Extra', choices: ASSISTANT_EXTRAS },
] as const;

const EYES_WORDS: Readonly<Partial<Record<string, string>>> = { dots: 'Small', wide: 'Wide open', stars: 'Stars' };

/** What a choice is called: "Sunglasses", "Wide open". */
export const figureChoiceName = (choice: string): string => EYES_WORDS[choice] ?? choice.charAt(0).toUpperCase() + choice.slice(1);

const oneOf = <T>(all: readonly T[], but?: T): T => {
  const others = all.filter((one) => one !== but);
  return others[Math.floor(Math.random() * others.length)]!;
};

/** Another figure at random, in another color and shape than the one before. */
export const anotherFigure = (now?: AssistantLook): AssistantFigureLook => {
  const before = now?.kind === 'figure' ? now : undefined;
  return {
    kind: 'figure',
    shape: oneOf(ASSISTANT_SHAPES, before?.shape),
    color: oneOf(ASSISTANT_COLORS, before?.color),
    eyes: oneOf(ASSISTANT_EYES),
    extra: oneOf(ASSISTANT_EXTRAS),
  };
};

/** The ways to talk, each with how it would say the same thing. */
export const MANNER_WORDS: Readonly<Record<AssistantSettings['manner'], { readonly name: string; readonly example: string }>> = {
  plain: { name: 'Plain', example: 'Your hosting renews on January 1, for $120.' },
  warm: { name: 'Warm', example: 'Good morning! One thing for you to keep in mind: your hosting renews on January 1, for $120.' },
  brief: { name: 'Brief', example: 'Hosting renews Jan 1, $120.' },
  playful: { name: 'Playful', example: 'Your website has a wish for the new year: $120, on January 1.' },
  frank: { name: 'Frank', example: 'Your hosting renews on January 1, for $120. That page has had no visitors for months, so I would cancel it.' },
};

export const ASSISTANT_WORDS = {
  whatItIs: 'One lasting chat with an agent that also works between your messages: it keeps an eye on your mail, your calendar and your checks, and writes to you when something matters.',
  isOff: 'The assistant is switched off. Its chat, its list and its settings are kept.',
  character: 'What it is like, in your own words',
  characterExample: 'Such as: You have worked in ship repair for thirty years. You tell me what you think, also when I won’t like it.',
  instructions: 'How it works',
  instructionsExample: 'Such as: Tell me of mails from my landlord at once. Put bills into the calendar without asking. Money comes first in the briefing.',
  aboutInstructions: 'What it tells you of, what it does without being asked, and what it shows first.',
  briefing: 'Daily briefing',
  aboutBriefing: 'Your day and what came in',
  briefNow: 'Brief Me Now',
  works: 'Works by itself',
  aboutWorks: 'When off, it only answers.',
  mainMachine: 'Main machine',
  aboutMainMachine: 'It works there whenever that machine is on. When it is off, another machine of the group goes on in the same chat.',
  inCalls: 'Model in calls',
  aboutInCalls: 'What answers when you speak with it. What you type is still answered by the model of its chat.',
  asInCalls: 'As in all calls',
  memory: 'Memory',
  aboutMemory: 'What GoodVibes remembers of you, for the assistant and all other chats. You can read, change and delete it.',
} as const;

/** Which voice it speaks with. A service may name one by letters and numbers, so its name stands only in the list of them. */
export const assistantVoiceLine = (voice: AssistantSettings['voice']): string => (
  `It reads its messages aloud and speaks in calls with ${voice ? `a voice of ${speechServiceName(voice.service)}` : 'the voice of all other chats'}.`
);

/** What an empty chat with it offers to begin with, and what that puts into the message box. */
export const ASSISTANT_SUGGESTIONS = [
  ['Keep an eye on something', 'Keep an eye on '],
  ['What is coming up?', 'What is coming up this week?'],
  ['What can you do?', 'What can you do for me, and what do you need for that?'],
] as const;

/** What a channel gets of what it writes by itself. The first is for one that isn't in its settings. */
export const CHANNEL_GETS = [
  ['nothing', 'Nothing by itself'],
  ['urgent', 'Only what is urgent'],
  ['everything', 'Everything'],
] as const;
export type ChannelGets = (typeof CHANNEL_GETS)[number][0];

export const channelGets = (channels: readonly AssistantChannel[], id: string): ChannelGets => channels.find((one) => one.id === id)?.gets ?? 'nothing';

export const withChannel = (channels: readonly AssistantChannel[], id: string, gets: ChannelGets): AssistantChannel[] => [
  ...channels.filter((one) => one.id !== id),
  ...(gets === 'nothing' ? [] : [{ id, gets }]),
];

export type LooksAtPart = keyof AssistantLooksAt;

interface WatchedBranch {
  readonly retiredAt?: number | undefined;
}

/** What there is for the assistant to look at. What could not be read is missing. */
export interface AssistantSources {
  /** The modules that are switched off. */
  readonly off: ReadonlySet<string>;
  readonly mail?: MailAccounts | undefined;
  readonly calendars?: Calendars | undefined;
  readonly dates?: number | undefined;
  readonly watched?: number | undefined;
}

type Caller = Pick<GoodVibesClient, 'call'>;

/** Reads what there is to look at. A part that is switched off or can't be read is left out. */
export async function loadAssistantSources(client: Caller): Promise<AssistantSources> {
  const { modules } = await client.call<{ readonly modules: ReadonlyArray<{ readonly id: string; readonly enabled: boolean }> }>('modules.list', {});
  const off = new Set(modules.filter(({ enabled }) => !enabled).map(({ id }) => id));
  const readFrom = async <T>(moduleId: string, read: () => Promise<T>): Promise<T | undefined> => (off.has(moduleId) ? undefined : read().catch(() => undefined));
  const [mail, calendars, dates, watched] = await Promise.all([
    readFrom('mod-email', () => loadMailAccounts(client)),
    readFrom('mod-calendar', () => loadCalendars(client)),
    readFrom('mod-occasions', () => client.call<{ readonly occasions?: readonly unknown[] }>('occasions.list', {})),
    readFrom('mod-ci-watch', () => client.call<{ readonly targets?: readonly WatchedBranch[] }>('ci.watch.list', {})),
  ]);
  return {
    off,
    mail,
    calendars,
    dates: dates && (dates.occasions?.length ?? 0),
    watched: watched && (watched.targets ?? []).filter(({ retiredAt }) => retiredAt === undefined).length,
  };
}

const mailboxesOf = ({ accounts, configuredSender }: MailAccounts): readonly string[] =>
  [...(configuredSender?.address ? [configuredSender.address] : []), ...accounts.map(({ emailAddress, label }) => emailAddress || label)];

const counted = (n: number, one: string, more: string): string => `${n} ${n === 1 ? one : more}`;

/** The calendars whose events are taken over. As long as it wasn't read which ones an account has, its main one is. */
const calendarsSwitchedOn = ({ accounts, withoutAccount, feeds }: Calendars): number =>
  [...accounts, ...withoutAccount].reduce((sum, { calendars }) => sum + (calendars.length === 0 ? 1 : calendars.filter(({ isOn }) => isOn).length), feeds.length);

function aboutCalendars(calendars: Calendars | undefined): Pick<LookedAt, 'text' | 'connect'> {
  if (!calendars) return { text: 'What is coming up, and what changes' };
  const switchedOn = calendarsSwitchedOn(calendars);
  if (switchedOn > 0) return { text: counted(switchedOn, 'connected calendar', 'connected calendars') };
  return calendars.accounts.length + calendars.withoutAccount.length > 0
    ? { text: 'None of your connected calendars is switched on' }
    : { text: 'Only the one here', connect: 'Connect a Calendar' };
}

/** One thing it can look at, as both apps offer it. */
export interface LookedAt {
  readonly part: LooksAtPart;
  readonly name: string;
  /** What there is of it, or what is missing. */
  readonly text: string;
  /** The module to switch on for it, when that is off. */
  readonly offModule?: string | undefined;
  /** Nothing of it is connected yet, and this is what the control for that says. */
  readonly connect?: string | undefined;
}

/** What it can look at, with what there is of it. Before that is known, only the names. */
export function lookedAtParts(sources: AssistantSources | undefined): readonly LookedAt[] {
  const row = (part: LooksAtPart, name: string, moduleId: string, whenOff: string, known: { readonly text: string; readonly connect?: string | undefined }): LookedAt => (
    sources?.off.has(moduleId) ? { part, name, text: whenOff, offModule: moduleId } : { part, name, ...known }
  );
  const mailboxes = sources?.mail && mailboxesOf(sources.mail);
  return [
    row('mail', 'Mail', 'mod-email', 'Mail is switched off.', mailboxes?.length === 0
      ? { text: 'None connected yet', connect: 'Connect a Mailbox' }
      : { text: mailboxes ? (mailboxes.length < 3 ? mailboxes.join(', ') : counted(mailboxes.length, 'mailbox', 'mailboxes')) : 'New mails' }),
    row('calendar', 'Calendar', 'mod-calendar', 'The calendar is switched off.', aboutCalendars(sources?.calendars)),
    row('dates', 'Dates', 'mod-occasions', 'Dates are switched off.', {
      text: sources?.dates ? `${counted(sources.dates, 'birthday, holiday or other date', 'birthdays, holidays and other dates')}` : 'Birthdays, holidays and other dates',
    }),
    row('checks', 'Checks of your code', 'mod-ci-watch', 'Checks are switched off.', sources?.watched === 0
      ? { text: 'None watched yet', connect: 'Watch Checks' }
      : { text: sources?.watched ? counted(sources.watched, 'watched branch', 'watched branches') : 'Whether they fail or pass again' }),
    { part: 'automation', name: 'Schedules and agents', text: 'What has run by itself' },
  ];
}

/** What was changed, with what it is now, as it stands before the service has answered. */
export const withSettings = (state: AssistantState, changed: Partial<AssistantSettings>): AssistantState => ({ ...state, settings: { ...state.settings, ...changed } });
