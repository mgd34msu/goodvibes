/** What an agent can do with the agents it has started: see how far each one is, tell it something, and stop it. */
import { randomUUID } from 'node:crypto';
import { callIn, firstChars, lastChars, noSuchChat, type SessionRecord } from '@goodvibes/contracts';
import type { DelegateManageRequest } from '@goodvibes/tools-core';
import { bringIn, toldOfBroughtIn } from './agent-copies.ts';
import { lastReplyText } from './resume-message-text.ts';
import { howItEnded } from './assistant-work.ts';
import { withKeyedLock } from './auth-principals.ts';
import { TOLD } from './cluster-outgoing-jobs.ts';
import { readPlaces, type StartedFrom } from './cluster-job-origin.ts';
import type { DaemonContext } from './daemon-context.ts';

/** How deep an agent of an agent of an agent is looked for. */
const MAX_DEPTH = 16;

/** Of those that have ended, as many as a list names. */
const MAX_ENDED = 10;

const SHORT_CHARS = 300;
const LOOK_CHARS = 6_000;
const STEPS = 6;

type Daemon = Pick<
  DaemonContext,
  'clusterBridges' | 'engine' | 'exposure' | 'fleet' | 'intoReplies' | 'live' | 'narrowSessionCeiling' | 'pausedFleetSessions' | 'policy' | 'sessionMutationLocks' | 'sink'
>;

/** Whether a chat may look after this agent: it has started it, or one of those it has started has. A program that the user has connected is no chat. */
export function isAgentOf({ live, sink }: Pick<Daemon, 'live' | 'sink'>, startedBy: string, agent: SessionRecord): boolean {
  if (!sink.getSession(startedBy) && !agent.parentSessionId) return true;
  // The assistant's looks start agents for its chat with the user, too, and some work here for another machine.
  const isAssistants = live.assistant?.isChat(startedBy) === true;
  const isMine = (session: SessionRecord): boolean => session.parentSessionId === startedBy
    || (isAssistants && (live.assistantWork?.isItsAgent(session) === true || live.assistantHandoff?.workerFor(session.id) !== undefined));
  let at: SessionRecord | undefined = agent;
  for (let depth = 0; depth < MAX_DEPTH && at; depth += 1) {
    if (isMine(at)) return true;
    at = at.parentSessionId === undefined ? undefined : sink.getSession(at.parentSessionId);
  }
  return false;
}

function forHowLong(since: number, until: number): string {
  const seconds = Math.max(0, Math.round((until - since) / 1000));
  if (seconds < 120) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 120 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** Whether it goes on by itself with a message it was sent meanwhile. One that only waits for the machine the agent worked on is none of them. */
export const goesOnWithMessage = ({ clusterBridges, fleet, sink }: Pick<Daemon, 'clusterBridges' | 'fleet' | 'sink'>, id: string): boolean =>
  sink.listQueued(id).length > 0 && !clusterBridges?.chats.awaitedBy(id) && !fleet.isSessionTerminated(id);

function isAtWork(daemon: Daemon, { id, status, activeTurnId }: SessionRecord): boolean {
  return Boolean(activeTurnId) || (status !== 'idle' && status !== 'closed') || daemon.engine.isCutOffByPause(id)
    || daemon.clusterBridges?.worksElsewhere(id) === true || goesOnWithMessage(daemon, id);
}

/** What it and its own agents ask the user, on any machine. */
function askedOfUser({ sink }: Daemon, id: string): string[] {
  const its = new Set([id, ...sink.agentsOf(id)]);
  const elsewhere = sink.listAskedElsewhere();
  return [
    ...sink.listApprovals(true).filter(({ sessionId }) => its.has(sessionId)).map(({ summary }) => summary),
    ...sink.listSecretPrompts().filter(({ sessionId }) => its.has(sessionId)).map(({ label }) => label),
    ...elsewhere.approvals.filter(({ elsewhere: at }) => at?.agentId !== undefined && its.has(at.agentId)).map(({ summary }) => summary),
    ...elsewhere.secretPrompts.filter(({ elsewhere: at }) => at?.agentId !== undefined && its.has(at.agentId)).map(({ label }) => label),
  ];
}

/** Something that is so now, with since when if it still goes on. */
interface Lasting {
  readonly text: string;
  readonly since?: number | undefined;
}

/** How an agent stands at a moment. */
export interface AgentStand {
  readonly isAtWork: boolean;
  readonly state: Lasting;
  /** What it does right now, or has done last. */
  readonly step?: Lasting | undefined;
  /** The end of what it last wrote. */
  readonly said?: string | undefined;
}

function stateOf(daemon: Daemon, session: SessionRecord): Lasting {
  const { clusterBridges, pausedFleetSessions, sink } = daemon;
  const { id } = session;
  if (!isAtWork(daemon, session)) {
    const last = sink.lastMessage(id, ({ role }) => role !== 'system');
    const waits = clusterBridges?.chats.lineOf(id);
    return { text: `${last?.role === 'assistant' ? howItEnded(sink, id, last).how : 'It has not begun.'}${waits ? ` ${waits}.` : ''}` };
  }
  const asked = askedOfUser(daemon, id);
  if (asked.length > 0) return { text: `It waits for the user, who is asked on a card: ${asked.map((what) => firstChars(what, SHORT_CHARS)).join('; ')}` };
  if (pausedFleetSessions.has(id)) return { text: 'The user has paused it.' };
  const reply = sink.lastMessage(id, ({ role }) => role === 'assistant');
  const begun = (reply?.turnId === undefined ? undefined : sink.partsOfReply(id, reply.turnId)[0]) ?? reply;
  return begun ? { text: 'At work', since: begun.createdAt } : { text: 'It is about to begin.' };
}

/** `at` is the moment that this is known of. */
const stateText = ({ text, since }: Lasting, at: number): string => (since === undefined ? text : `${text} for ${forHowLong(since, at)}.`);
const stepText = ({ text, since }: Lasting, at: number): string => (since === undefined ? text : `${text} (now, for ${forHowLong(since, at)})`);

/** The steps of its newest reply, the newest at the end. */
function stepsOf({ sink }: Daemon, { id }: SessionRecord): Lasting[] {
  const reply = sink.lastMessage(id, ({ role }) => role === 'assistant');
  if (!reply) return [];
  const parts = reply.turnId === undefined ? [reply] : sink.partsOfReply(id, reply.turnId);
  return parts.flatMap((part) => (part.tools ?? []).map((call) => callIn(part, call))).map(({ label, status, startedAt }) => {
    const text = firstChars(label, SHORT_CHARS);
    return status === 'running' ? { text, since: startedAt } : { text: status === 'error' ? `${text} (failed)` : text };
  });
}

export function standOf(daemon: Daemon, session: SessionRecord): AgentStand {
  const isWorking = isAtWork(daemon, session);
  const step = isWorking ? stepsOf(daemon, session).at(-1) : undefined;
  const said = lastReplyText(daemon.sink, session.id).trim().replaceAll(/\s+/g, ' ');
  return {
    isAtWork: isWorking,
    state: stateOf(daemon, session),
    ...(step ? { step } : {}),
    ...(said ? { said: `${said.length > SHORT_CHARS ? '…' : ''}${lastChars(said, SHORT_CHARS)}` } : {}),
  };
}

/** What stands after the name of an agent in the list, and the lines below that. */
export const standText = ({ state, step, said }: AgentStand, at = Date.now()): string => [
  stateText(state, at), ...(step ? [`  Its newest step: ${stepText(step, at)}`] : []), ...(said ? [`  It last wrote: ${said}`] : []),
].join('\n');

/** An agent of the list. */
export interface AgentInHand {
  readonly id: string;
  /** It works on this machine for the one that has it under this id. */
  readonly isWorker?: boolean | undefined;
  readonly isAtWork: boolean;
  readonly updatedAt: number;
  readonly text: string;
  /** What it has read from outside. */
  readonly readFrom: StartedFrom['exposure'];
}

export interface AgentsInHand {
  /** All that are at work, and those that have ended last. */
  readonly agents: readonly AgentInHand[];
  /** So many have ended before those. */
  readonly more: number;
}

const newestFirst = (a: { readonly updatedAt: number }, b: { readonly updatedAt: number }): number => b.updatedAt - a.updatedAt;

/** The agents on this machine that a chat looks after. `on` names the machine, for one that asks from another one. */
export function agentsInHand(daemon: Daemon, startedBy: string, on?: string): AgentsInHand {
  const { live, sink } = daemon;
  const isAssistants = live.assistant?.isChat(startedBy) === true;
  const ids = new Set([...sink.agentsOf(startedBy), ...(isAssistants ? [...live.assistantWork?.agentsAtWork() ?? [], ...live.assistantHandoff?.workers() ?? []] : [])]);
  const sessions = [...ids].flatMap((id) => sink.getSession(id) ?? []).toSorted(newestFirst);
  const working = sessions.filter((session) => isAtWork(daemon, session));
  const ended = sessions.filter((session) => !working.includes(session));
  return {
    agents: [...working, ...ended.slice(0, MAX_ENDED)].map((session) => {
      const { title, parentSessionId, updatedAt } = session;
      const parent = parentSessionId === startedBy || parentSessionId === undefined ? undefined : sink.getSession(parentSessionId);
      const stand = standOf(daemon, session);
      // The assistant knows one that works here for another machine by the id it has there.
      const worksFor = isAssistants ? live.assistantHandoff?.workerFor(session.id) : undefined;
      const id = worksFor ?? session.id;
      const place = on === undefined ? undefined : daemon.clusterBridges?.chats.machineOf(session.id)?.name ?? on;
      return {
        id, isAtWork: stand.isAtWork, updatedAt, ...(worksFor === undefined ? {} : { isWorker: true }), readFrom: readPlaces(daemon.exposure.get(session.id)),
        text: `- ${id} "${title}"${place === undefined ? '' : ` on ${place}`}${parent?.agent ? `, started by "${parent.title}"` : ''}: ${standText(stand)}`,
      };
    }),
    more: Math.max(0, ended.length - MAX_ENDED),
  };
}

/** For this chat to read. `away` are those whose machine can't be reached and that were at work there last. */
export function listOfAgents(
  { exposure, live, policy, sink }: Pick<Daemon, 'exposure' | 'live' | 'policy' | 'sink'>,
  chatId: string,
  { agents, more }: AgentsInHand,
  away: readonly AgentInHand[] = [],
): string {
  const toCome = live.assistant?.isChat(chatId) ? live.assistantHandoff?.toCome() ?? [] : [];
  if (agents.length + away.length + toCome.length === 0) return 'You have started no agents.';
  const textOf = (some: readonly AgentInHand[]): string => some.toSorted(newestFirst).map(({ text }) => text).join('\n');
  const working = agents.filter((agent) => agent.isAtWork);
  const all = agents.filter((agent) => !agent.isAtWork).toSorted(newestFirst);
  const ended = all.slice(0, MAX_ENDED);
  const before = more + all.length - ended.length;
  if (sink.getSession(chatId)) {
    // What an agent has read counts as read by the one that reads its words.
    for (const { surface, origin } of [...working, ...away, ...ended].flatMap(({ readFrom }) => readFrom)) {
      exposure.record(chatId, surface, origin);
      policy.taintLedger.recordRead(chatId, surface, origin, '', { isPartial: true });
    }
  }
  return [
    working.length > 0 ? `At work:\n${textOf(working)}` : 'None of your agents is at work.',
    ...(away.length > 0 ? [`On computers that can't be reached now:\n${textOf(away)}`] : []),
    ...(toCome.length > 0 ? [`Still to begin:\n${toCome.map(({ item, title, stand }) => `- ${item} "${title}": ${stand}`).join('\n')}`] : []),
    ...(ended.length > 0 ? [`Ended:\n${textOf(ended)}`] : []),
    ...(before > 0 ? [`${before} more have ended before these.`] : []),
  ].join('\n\n');
}

function look(daemon: Daemon, agent: SessionRecord): string {
  const steps = stepsOf(daemon, agent);
  const said = lastReplyText(daemon.sink, agent.id).trim();
  const now = Date.now();
  return [
    `"${agent.title}": ${stateText(stateOf(daemon, agent), now)}`,
    ...(steps.length > 0 ? [`Its newest steps${steps.length > STEPS ? `, of ${steps.length}` : ''}:\n${steps.slice(-STEPS).map((step) => `- ${stepText(step, now)}`).join('\n')}`] : []),
    said ? `What it has written${said.length > LOOK_CHARS ? ', the end of it' : ''}:\n${lastChars(said, LOOK_CHARS)}` : 'It has written nothing so far.',
  ].join('\n\n');
}

async function tell(daemon: Daemon, startedBy: string, { id, title }: SessionRecord, message: string, messageId: string): Promise<string> {
  const { clusterBridges, engine, exposure, fleet, intoReplies, live, narrowSessionCeiling, pausedFleetSessions, policy, sessionMutationLocks, sink } = daemon;
  // What the one that writes has read goes along with what it writes.
  const passOn = (): void => {
    if (!sink.getSession(startedBy)) return;
    exposure.inherit(startedBy, id);
    policy.taintLedger.inherit(startedBy, id);
    narrowSessionCeiling(id, startedBy);
  };
  if (clusterBridges?.worksElsewhere(id)) {
    passOn();
    const { waitsFor } = await clusterBridges.tellElsewhere(id, message, messageId);
    return waitsFor === undefined ? `"${title}" gets this in the middle of its work.`
      : `"${title}" works on ${waitsFor}, which can't be reached right now. It reads this once it can be and the reply it is at has ended.`;
  }
  // Counted from before any wait: a Stop from here on also holds for this message.
  const stops = engine.stopCount(id);
  const assertNotStopped = (): void => {
    if (engine.stopCount(id) !== stops) throw new Error(`"${title}" was stopped before it got this.`);
  };
  // The assistant is told when one of its agents has ended.
  const whenDone = live.assistant?.isChat(startedBy) ? 'You are told when it is done.' : 'Get its answer with `delegate_wait`.';
  const said = await withKeyedLock(sessionMutationLocks, id, async () => {
    if (live.daemonStopped || sink.isClosed()) throw new Error('GoodVibes is stopping.');
    const agent = sink.getSession(id);
    if (!agent) throw noSuchChat();
    passOn();
    const isRunning = isAtWork(daemon, agent);
    const into = isRunning ? await intoReplies.put({ sessionId: id, content: message, messageId, assertNotStopped }) : 'not-possible';
    if (typeof into === 'object') return `"${title}" gets this in the middle of its work.`;
    if (live.daemonStopped || sink.isClosed()) throw new Error('GoodVibes is stopping.');
    assertNotStopped();
    fleet.clearSessionTerminated(id);
    const place = isRunning ? undefined : clusterBridges?.chats.placeOf(id);
    engine.sendMessage(id, message, { explicitOwnerTurn: false, messageId: `${TOLD}${messageId}` });
    if (pausedFleetSessions.has(id)) return `The user has paused "${title}". It reads this once they let it go on.`;
    if (isRunning) return `"${title}" reads this when the reply it is at has ended.`;
    return clusterBridges?.chats.awaitedBy(id)
      ?? [`"${title}" goes on with this.`, ...(place?.at === 'here' && place.note ? [place.note] : []), whenDone].join(' ');
  });
  if (typeof said === 'string') return said;
  const { name, called, isLinkOff } = said;
  if (isLinkOff) return `"${title}" goes on with this on ${name} when the link to the other machines is on. It is off now. ${whenDone}`;
  const why = await called;
  return [
    `"${title}" goes on with this on ${name} as soon as that machine can be reached.`,
    ...(called ? [why ?? `${name} was sent the signal that turns it on over the network. You are told if it doesn't come.`] : []),
    whenDone,
  ].join(' ');
}

async function stop({ clusterBridges, fleet, live }: Daemon, { id, title, agent }: SessionRecord): Promise<string> {
  // Whoever has stopped it needn't be told that it has ended.
  live.assistantWork?.heard(id);
  const isElsewhere = clusterBridges?.worksElsewhere(id) === true;
  // One that works here for another machine has a chat of its own here.
  const node = await fleet.interruptNodeAsync(agent ? `sub_${id}` : `session:${id}`);
  if (!node) return `"${title}" has ended already.`;
  return isElsewhere ? `"${title}" is being stopped.` : `"${title}" is stopped. What it has done so far stays.`;
}

/** It has ended, but can still go on by itself with what waits for its machine. */
function stopWaiting({ clusterBridges, engine, sink }: Daemon, { id, title }: SessionRecord): string {
  const name = clusterBridges?.chats.awaitedBy(id)?.name;
  const waiting = name === undefined ? [] : sink.listQueued(id);
  const told = waiting.filter((message) => message.id.startsWith(TOLD));
  for (const message of told) engine.deleteQueuedMessage(id, message.id);
  return [
    `"${title}" has ended already.`,
    ...(told.length > 0 ? [`What you told it doesn't go to ${name} any more.`] : []),
    ...(waiting.length > told.length ? [`What the user wrote to it still goes to ${name}.`] : []),
  ].join(' ');
}

/** Whether the agent has a message with this id already, wherever in its chat that has gone. */
export const hasBeenTold = ({ sink }: Pick<Daemon, 'sink'>, sessionId: string, messageId: string): boolean => sink.db.query(`
  SELECT 1 FROM messages WHERE session_id = ?1 AND substr(id, -length(?2)) = ?2
  UNION ALL SELECT 1 FROM queued_messages WHERE session_id = ?1 AND substr(id, -length(?2)) = ?2
`).get(sessionId, messageId) !== null;

/** This agent, when it is on this machine and the chat may look after it. */
export function agentInHand(daemon: Pick<Daemon, 'live' | 'sink'>, startedBy: string, id: string): SessionRecord | undefined {
  const agent = daemon.sink.getSession(id);
  return agent && (agent.agent || daemon.live.assistantHandoff?.workerFor(id) !== undefined) && isAgentOf(daemon, startedBy, agent) ? agent : undefined;
}

/** What the agent is to be told, which can't be nothing. */
export function wordsFor(message: string | undefined): string {
  if (!message?.trim()) throw new Error('`message` is missing: what is the agent to be told?');
  return message.trim();
}

export const noSuchAgent = (id: string | undefined, all: string): Error => new Error(`You have started no agent "${id ?? ''}". These are yours:\n${all}`);

/** `messageId` is that of what the agent is told, so that it gets it once. */
export async function manageAgents(daemon: Daemon, { parentSessionId, action, childSessionId, message, conflicts }: DelegateManageRequest, messageId: string = randomUUID()): Promise<string> {
  const all = (): string => listOfAgents(daemon, parentSessionId, agentsInHand(daemon, parentSessionId));
  if (action === 'list') return all();
  const agent = childSessionId === undefined ? undefined : agentInHand(daemon, parentSessionId, childSessionId);
  if (!agent) throw noSuchAgent(childSessionId, all());
  const passOn = (): void => {
    if (!daemon.sink.getSession(parentSessionId)) return;
    // What the agent has read counts as read by the one that reads its words.
    daemon.exposure.inherit(agent.id, parentSessionId);
    daemon.policy.taintLedger.inherit(agent.id, parentSessionId);
  };
  switch (action) {
    case 'look':
      passOn();
      return look(daemon, agent);
    case 'tell':
      return tell(daemon, parentSessionId, agent, wordsFor(message), messageId);
    case 'stop':
      return isAtWork(daemon, agent) ? stop(daemon, agent) : stopWaiting(daemon, agent);
    case 'bring':
      return toldOfBroughtIn(await bringIn(daemon, agent.id, conflicts));
  }
}
