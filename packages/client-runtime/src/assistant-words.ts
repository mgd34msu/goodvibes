/** The assistant in words: what it does right now, what a message of it is about, and what stands on its list. */
import { firstChars, type AssistantAbout, type AssistantItem, type AssistantSource, type AssistantState, type MessageRecord, type SessionRecord } from '@goodvibes/contracts';
import { DATE_LANGUAGE } from '@goodvibes/contracts/date-language';

const DAY_MS = 86_400_000;

const dayStart = (at: number): number => new Date(at).setHours(0, 0, 0, 0);

/** How many days from today a moment is on this device's clock: 0 for today, 1 for tomorrow. */
const daysAway = (at: number, now: number): number => Math.round((dayStart(at) - dayStart(now)) / DAY_MS);

/** "9:14 AM" */
export const clockTime = (at: number): string => new Date(at).toLocaleTimeString(DATE_LANGUAGE, { hour: 'numeric', minute: '2-digit' });

/** Without the year nobody takes it for another one: that long there are no two such dates. */
const HALF_A_YEAR = 180;

const dateText = (at: number, now: number): string => new Date(at).toLocaleDateString(DATE_LANGUAGE, {
  month: 'short', day: 'numeric', ...(Math.abs(daysAway(at, now)) < HALF_A_YEAR ? {} : { year: 'numeric' }),
});

const nearDay = (at: number, now: number): string =>
  ({ '-1': 'yesterday', 0: 'today', 1: 'tomorrow' } as Readonly<Record<string, string>>)[daysAway(at, now)] ?? dateText(at, now);

/** Above the messages of a day: "Today", "Yesterday", "Monday, December 28". */
export function dayLine(at: number, now = Date.now()): string {
  const away = daysAway(at, now);
  if (away === 0) return 'Today';
  if (away === -1) return 'Yesterday';
  return new Date(at).toLocaleDateString(DATE_LANGUAGE, {
    weekday: 'long', month: 'long', day: 'numeric', ...(Math.abs(away) < HALF_A_YEAR ? {} : { year: 'numeric' }),
  });
}

export const isSameDay = (a: number, b: number): boolean => dayStart(a) === dayStart(b);

/** "at 2:30 PM", "tomorrow at 8:00 AM", "Jan 1 at 9:00 AM". */
export function momentText(at: number, now = Date.now()): string {
  const time = `at ${clockTime(at)}`;
  return daysAway(at, now) === 0 ? time : `${nearDay(at, now)} ${time}`;
}

const isDay = (due: string): boolean => /^\d{4}-\d\d-\d\d$/.test(due);

/** A day counts on this device's calendar, whatever its time zone is. */
export const dueAt = (due: string): number => Date.parse(isDay(due) ? `${due}T00:00:00` : due);

/** "today", "tomorrow", "Jan 1", and with a time "tomorrow at 9:30 AM". */
export function dueText(due: string, now = Date.now()): string {
  const at = dueAt(due);
  return isDay(due) ? nearDay(at, now) : `${nearDay(at, now)} at ${clockTime(at)}`;
}

/** `asks` while a card stands in its chat, or in that of an agent it has started, and `writes` while it answers. */
export type AssistantDoes = 'asks' | 'writes' | undefined;

export function assistantDoes(sessions: readonly SessionRecord[], chatId: string | undefined): AssistantDoes {
  if (chatId === undefined) return undefined;
  const isItsOwn = (session: SessionRecord): boolean => {
    const seen = new Set<string>();
    let one: SessionRecord | undefined = session;
    while (one && one.id !== chatId && !seen.has(one.id)) {
      seen.add(one.id);
      const parent: string | undefined = one.agent ? one.parentSessionId : undefined;
      one = parent === undefined ? undefined : sessions.find(({ id }) => id === parent);
    }
    return one?.id === chatId;
  };
  if (sessions.some((session) => session.status === 'waiting_approval' && isItsOwn(session))) return 'asks';
  return sessions.find(({ id }) => id === chatId)?.status === 'running' ? 'writes' : undefined;
}

/** What it does right now, and on which machine if that isn't this one, for the line below its name. */
export function assistantLine(state: AssistantState, chat: AssistantDoes, now = Date.now()): readonly string[] {
  const { doing, machine, nextLookAt, settings } = state;
  const [first, ...more] = doing;
  const does = chat === 'asks' ? 'Waits for you'
    : chat === 'writes' ? 'Writing…'
      : first ? `${first.title}${more.length > 0 ? ` and ${more.length} more` : ''}`
        : settings.isPaused ? 'Paused'
          // Today and in the night after it the time alone says when, and later the day is enough
          : nextLookAt !== undefined && nextLookAt > now
            ? `Next look ${isSameDay(nextLookAt, now) || nextLookAt - now < DAY_MS / 2 ? clockTime(nextLookAt) : nearDay(nextLookAt, now)}` : '';
  const on = machine && !machine.isThisOne ? `On ${machine.name}` : '';
  return [does, on].filter(Boolean);
}

/** The first words of a message in one line, without the marks of its formatting, as `AssistantState` gives them. */
export const plainWords = (text: string): string => firstChars(text, 400)
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/^\s*(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
  .replace(/`+/g, '')
  .replace(/(?<!\w)[*_~]{1,3}(?=\S)|(?<=\S)[*_~]{1,3}(?!\w)/g, '')
  .replace(/\s+/g, ' ')
  .trim();

/** What stands below its name above the chats. `needsUser` for what can't go on without the user. */
export function placeLine(state: AssistantState | undefined, does: AssistantDoes): { readonly text: string; readonly needsUser: boolean } {
  if (!state) return { text: '', needsUser: false };
  const { chat, needsYou, last } = state;
  // An agent that asks something can be at work on an entry that is counted already
  if (needsYou > 0 || does === 'asks') return { text: needsYou > 1 ? `${needsYou} things need you` : 'Something needs you', needsUser: true };
  const said = last && `${last.isFromUser ? 'You: ' : ''}${last.text}`;
  return { text: !chat ? 'Set it up' : does === 'writes' ? 'Writing…' : said ?? 'Say hello', needsUser: false };
}

const ABOUT: Readonly<Record<AssistantSource, { readonly one: string; readonly named: string; readonly open: string }>> = {
  mail: { one: 'a mail', named: 'the mail', open: 'Open Mail' },
  calendar: { one: 'an event', named: 'the event', open: 'Open Event' },
  date: { one: 'a date', named: 'the date', open: 'Open Date' },
  check: { one: 'checks', named: 'the checks of', open: 'Open Checks' },
  automation: { one: 'a run', named: 'the run of', open: 'Open Run' },
  agent: { one: 'an agent', named: 'the agent', open: 'Open Agent' },
  machine: { one: 'a machine', named: 'the machine', open: 'Open Machines' },
  chat: { one: 'your chat', named: '', open: 'Open Chat' },
  briefing: { one: 'your day', named: '', open: 'Open Calendar' },
};

/** Whether there is something to open. What was said in the chat stands there. */
export const canOpenAbout = ({ source, id }: AssistantAbout): boolean => source !== 'chat' && !(source === 'agent' && id === undefined);

/** Above a message it wrote by itself: "7:57 PM · Your hosting renews", beside the control that says it is a mail. */
export function aboutLine(about: AssistantAbout, at: number): string {
  const { source, title } = about;
  const { one, named } = ABOUT[source];
  const what = title && (canOpenAbout(about) ? title : `About ${named} “${title}”`);
  return [clockTime(at), source === 'chat' ? undefined : source === 'briefing' ? 'Daily briefing' : what ?? `About ${one}`].filter(Boolean).join(' · ');
}

export const openAboutLabel = ({ source }: AssistantAbout): string => ABOUT[source].open;

/** Said when the chat of an agent or a run can't be opened here: it was deleted, or it is on another machine of the user. */
export const chatNotHere = (source: AssistantSource, state: AssistantState | undefined): string =>
  `The chat of this ${source === 'agent' ? 'agent' : 'run'} is ${state?.machine ? 'not on this machine' : 'no longer there'}.`;

/** Whether an entry of its list can't go on without the user, who can do something about it now. */
export const needsYouNow = ({ state, away }: AssistantItem): boolean => state === 'needsYou' && !away;

/** What stands below a title of its list: what it waits for, its day, and when the assistant looks at it next. */
export function itemLine(item: AssistantItem, now = Date.now()): string {
  const { state, due, lookAt, machine, away } = item;
  const isOver = state === 'done' || state === 'dropped';
  const parts = [
    away ? `“${away.agent}” ${state === 'needsYou' ? 'waited for you' : 'was at work'} on ${away.machine}, which is off` : state === 'working' ? 'an agent is at work on it' : '',
    state === 'waiting' ? `waits for ${machine?.name ?? 'a machine'}` : '',
    isOver ? `${state === 'done' ? 'done' : 'let go'} ${nearDay(item.updatedAt, now)}` : '',
    due ? `${dueAt(due) < dayStart(now) && !isOver ? 'was due' : 'due'} ${dueText(due, now)}` : '',
    !isOver && state !== 'waiting' && lookAt !== undefined && lookAt > now ? `looks at it ${momentText(lookAt, now)}` : '',
  ].filter(Boolean);
  const text = parts.join(' · ');
  return text && text[0]!.toUpperCase() + text.slice(1);
}

/** The first of the messages that no screen has shown yet: the last `unread` ones it wrote. One that is still being written doesn't count. */
export function firstUnread(messages: readonly MessageRecord[], unread: number): string | undefined {
  if (unread <= 0) return undefined;
  const written = messages.filter(({ role, isSummary, deliveryState }) => role === 'assistant' && !isSummary && deliveryState !== 'streaming');
  return written[Math.max(0, written.length - unread)]?.id;
}
