/** What a day has for the briefing of the assistant, beside its list and what came in: calendar, dates, agents, failures, open questions. */
import { askedInShort, calendarDayIn, firstChars, momentIn, type SessionRecord } from '@goodvibes/contracts';
import { CLOCKS_AGREE_MS } from '@goodvibes/kernel';
import type { AssistantChat, OutsideSource } from '@goodvibes/mod-assistant';
import type { AssistantClock } from './assistant-clock.ts';
import { howItEnded, noteReadIn } from './assistant-work.ts';
import type { DaemonContext } from './daemon-context.ts';

/** As far as the briefing looks ahead for birthdays and the like. */
const DATES_DAYS = 7;
/** So that a day on which hundreds of chats fail doesn't fill the model. */
const LINES = 60;
const LINE_CHARS = 400;

type Daemon = Pick<DaemonContext, 'sink' | 'tools' | 'live' | 'exposure' | 'policy' | 'isUnattended'>;

interface Line {
  readonly text: string;
  /** The chat it comes from, when that is on this machine. */
  readonly writtenIn?: string;
  /** What another one has read whose words these are. */
  readonly readFrom?: readonly OutsideSource[];
}

const oneLine = (text: string): string => firstChars(text.replaceAll(/\s+/g, ' ').trim(), LINE_CHARS);

export async function dayForBriefing(
  { sink, tools, live, exposure, policy, isUnattended }: Daemon,
  chat: AssistantChat,
  { since, clock, zone, workspaceRoot, signal }: {
    /** When the work on the last briefing that came began. */
    readonly since: number;
    readonly clock: Pick<AssistantClock, 'now' | 'toOwn'>;
    readonly zone: string;
    readonly workspaceRoot: string;
    readonly signal: AbortSignal;
  },
): Promise<string> {
  /** Reads it as the assistant itself would, so that where it comes from is noted for its chat. */
  const read = async (tool: string, input: unknown): Promise<string | undefined> => {
    const found = tools.get(tool, chat.sessionId);
    if (!found || found.whyWithheld?.(chat.sessionId) !== undefined) return undefined;
    try {
      const answer = await found.execute(input, { sessionId: chat.sessionId, workspaceRoot, signal });
      return answer.ok ? answer.output : `(it could not be read: ${answer.error ?? answer.output})`;
    } catch (err) {
      return `(it could not be read: ${err instanceof Error ? err.message : String(err)})`;
    }
  };
  const now = clock.now();
  const { year, month, day } = calendarDayIn(zone, new Date(now));
  const [calendar, dates] = await Promise.all([
    read('calendar_range', { fromIso: new Date(now).toISOString(), toIso: new Date(momentIn(zone, Date.UTC(year, month - 1, day + 1, 12))).toISOString() }),
    read('occasions_upcoming', { withinDays: DATES_DAYS }),
  ]);

  // One from a time that is still to come was changed before the clock was set back, and would come again each day until then.
  const changed = sink.db.query<{ id: string }, [number, number]>('SELECT id FROM sessions WHERE updated_at BETWEEN ? AND ? ORDER BY updated_at DESC')
    .all(clock.toOwn(since), clock.toOwn(now) + CLOCKS_AGREE_MS)
    .flatMap(({ id }) => sink.getSession(id) ?? []);
  const nameOf = ({ title, projectId, assistant }: SessionRecord): string => {
    const project = sink.getProject(projectId);
    return assistant ? 'your chat with the user' : `"${title}"${project && !project.assistant ? ` in ${project.name}` : ''}`;
  };
  const endOf = (session: SessionRecord): ReturnType<typeof howItEnded> | undefined => {
    if (session.activeTurnId) return undefined;
    const reply = sink.lastMessage(session.id, ({ role }) => role !== 'system');
    return reply?.role === 'assistant' && reply.deliveryState !== 'streaming' ? howItEnded(sink, session.id, reply) : undefined;
  };
  const agents = changed.filter((session) => live.assistantWork?.isItsAgent(session));
  const elsewhere = sink.listAskedElsewhere();
  const cards = [
    ...[...sink.listApprovals(true), ...elsewhere.approvals].map((card) => ({ ...card, what: askedInShort(card) })),
    ...[...sink.listSecretPrompts(), ...elsewhere.secretPrompts].map((card) => ({ ...card, what: card.label })),
  ];
  const parts: ReadonlyArray<readonly [string, readonly Line[]]> = [
    ['What your agents have done since the last briefing', [
      ...agents.map((session) => ({ text: `${nameOf(session)}: ${endOf(session)?.how ?? 'It still works.'}`, writtenIn: session.id })),
      ...live.assistantAgents?.doneElsewhere(since) ?? [],
    ]],
    ['Chats of the user that could not finish since then', changed.flatMap((session) => {
      if (session.agent || session.assistant || isUnattended(session.id)) return [];
      const end = endOf(session);
      return end?.hasFailed ? [{ text: `${nameOf(session)}: ${end.how}`, writtenIn: session.id }] : [];
    })],
    ['Questions that stand on a card and wait for the user', cards.flatMap(({ sessionId, what, elsewhere: on }) => {
      if (on) return [{ text: `"${on.chat ?? 'One of your agents'}" on ${on.name} asks: ${what}` }];
      const session = sink.getSession(sessionId);
      return session ? [{ text: `${nameOf(session)} asks: ${what}`, writtenIn: session.id }] : [];
    })],
  ];
  return [
    ...(calendar === undefined ? [] : [`## In the calendar until noon tomorrow\n${calendar}`]),
    ...(dates === undefined ? [] : [`## Birthdays and other dates of the next ${DATES_DAYS} days\n${dates}`]),
    ...parts.filter(([, lines]) => lines.length > 0).map(([heading, lines]) => [
      `## ${heading}`,
      ...lines.slice(0, LINES).map(({ text, writtenIn, readFrom = [] }) => {
        if (writtenIn !== undefined && writtenIn !== chat.sessionId) noteReadIn({ exposure, policy }, writtenIn, chat.sessionId);
        for (const { surface, origin } of readFrom) exposure.record(chat.sessionId, surface, origin);
        return `- ${oneLine(text)}`;
      }),
      ...(lines.length > LINES ? [`(${lines.length - LINES} more)`] : []),
    ].join('\n')),
  ].join('\n\n') || '(nothing is known of it)';
}
