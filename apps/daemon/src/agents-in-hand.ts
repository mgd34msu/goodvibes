/** What an agent can do with the agents it has started: see how far each one is, tell it something, and stop it. */
import { randomUUID } from 'node:crypto';
import { callIn, firstChars, lastChars, noSuchChat, type SessionRecord } from '@goodvibes/contracts';
import type { DelegateManageRequest } from '@goodvibes/tools-core';
import { lastReplyText } from './after-restart.ts';
import { howItEnded } from './assistant-work.ts';
import { withKeyedLock } from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';

/** How deep an agent of an agent of an agent is looked for. */
const MAX_DEPTH = 16;

/** Of those that have ended, as many as a list names. */
const MAX_ENDED = 10;

const SHORT_CHARS = 300;
const LOOK_CHARS = 6_000;
const STEPS = 6;

/** Begins the ids of the messages that an agent has written to another one that was not at work. */
const TOLD = 'told_';

type Daemon = Pick<
  DaemonContext,
  'clusterBridges' | 'engine' | 'exposure' | 'fleet' | 'intoReplies' | 'live' | 'narrowSessionCeiling' | 'pausedFleetSessions' | 'policy' | 'sessionMutationLocks' | 'sink'
>;

/** Whether a chat may look after this agent: it has started it, or one of those it has started has. A program that the user has connected is no chat. */
export function isAgentOf({ live, sink }: Pick<Daemon, 'live' | 'sink'>, startedBy: string, agent: SessionRecord): boolean {
  if (!sink.getSession(startedBy) && !agent.parentSessionId) return true;
  // The assistant's looks start agents for its chat with the user, too.
  const isAssistants = live.assistant?.isChat(startedBy) === true;
  let at: SessionRecord | undefined = agent;
  for (let depth = 0; depth < MAX_DEPTH && at?.parentSessionId; depth += 1) {
    if (at.parentSessionId === startedBy || (isAssistants && live.assistantWork?.isItsAgent(at))) return true;
    at = sink.getSession(at.parentSessionId);
  }
  return false;
}

function forHowLong(since: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - since) / 1000));
  if (seconds < 120) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 120 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** One whose next message only waits for the machine it worked on is not at work. */
function isAtWork({ clusterBridges, engine, sink }: Daemon, { id, status, activeTurnId }: SessionRecord): boolean {
  return Boolean(activeTurnId) || (status !== 'idle' && status !== 'closed') || engine.isCutOffByPause(id) || clusterBridges?.worksElsewhere(id) === true
    || (sink.listQueued(id).length > 0 && !clusterBridges?.chats.awaitedBy(id));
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

function stateOf(daemon: Daemon, session: SessionRecord): string {
  const { clusterBridges, pausedFleetSessions, sink } = daemon;
  const { id } = session;
  if (!isAtWork(daemon, session)) {
    const last = sink.lastMessage(id, ({ role }) => role !== 'system');
    const waits = clusterBridges?.chats.lineOf(id);
    return `${last?.role === 'assistant' ? howItEnded(sink, id, last).how : 'It has not begun.'}${waits ? ` ${waits}.` : ''}`;
  }
  const asked = askedOfUser(daemon, id);
  if (asked.length > 0) return `It waits for the user, who is asked on a card: ${asked.map((what) => firstChars(what, SHORT_CHARS)).join('; ')}`;
  if (pausedFleetSessions.has(id)) return 'The user has paused it.';
  const reply = sink.lastMessage(id, ({ role }) => role === 'assistant');
  const begun = (reply?.turnId === undefined ? undefined : sink.partsOfReply(id, reply.turnId)[0]) ?? reply;
  return begun ? `At work for ${forHowLong(begun.createdAt)}.` : 'It is about to begin.';
}

/** The steps of its newest reply, the newest at the end. */
function stepsOf({ sink }: Daemon, { id }: SessionRecord): string[] {
  const reply = sink.lastMessage(id, ({ role }) => role === 'assistant');
  if (!reply) return [];
  const parts = reply.turnId === undefined ? [reply] : sink.partsOfReply(id, reply.turnId);
  return parts.flatMap((part) => (part.tools ?? []).map((call) => callIn(part, call))).map(({ label, status, startedAt }) => (
    status === 'running' ? `${label} (now, for ${forHowLong(startedAt)})` : status === 'error' ? `${label} (failed)` : label
  ));
}

const lineOf = (daemon: Daemon, session: SessionRecord, startedBy: string): string => {
  const parent = session.parentSessionId === startedBy || session.parentSessionId === undefined ? undefined : daemon.sink.getSession(session.parentSessionId);
  const isOver = !isAtWork(daemon, session);
  const now = isOver ? undefined : stepsOf(daemon, session).at(-1);
  const said = lastReplyText(daemon.sink, session.id).trim().replaceAll(/\s+/g, ' ');
  return [
    `- ${session.id} "${session.title}"${parent?.agent ? `, started by "${parent.title}"` : ''}: ${stateOf(daemon, session)}`,
    ...(now ? [`  Its newest step: ${firstChars(now, SHORT_CHARS)}`] : []),
    ...(said ? [`  It last wrote: ${said.length > SHORT_CHARS ? '…' : ''}${lastChars(said, SHORT_CHARS)}`] : []),
  ].join('\n');
};

function list(daemon: Daemon, startedBy: string): string {
  const { live, sink } = daemon;
  const ids = new Set([...sink.agentsOf(startedBy), ...(live.assistant?.isChat(startedBy) ? live.assistantWork?.agentsAtWork() ?? [] : [])]);
  const agents = [...ids].flatMap((id) => sink.getSession(id) ?? []).toSorted((a, b) => b.updatedAt - a.updatedAt);
  const working = agents.filter((agent) => isAtWork(daemon, agent));
  const ended = agents.filter((agent) => !working.includes(agent));
  if (agents.length === 0) return 'You have started no agents.';
  return [
    working.length > 0 ? `At work:\n${working.map((agent) => lineOf(daemon, agent, startedBy)).join('\n')}` : 'None of your agents is at work.',
    ...(ended.length > 0 ? [`Ended:\n${ended.slice(0, MAX_ENDED).map((agent) => lineOf(daemon, agent, startedBy)).join('\n')}`] : []),
    ...(ended.length > MAX_ENDED ? [`${ended.length - MAX_ENDED} more have ended before these.`] : []),
  ].join('\n\n');
}

function look(daemon: Daemon, agent: SessionRecord): string {
  const steps = stepsOf(daemon, agent);
  const said = lastReplyText(daemon.sink, agent.id).trim();
  return [
    `"${agent.title}": ${stateOf(daemon, agent)}`,
    ...(steps.length > 0 ? [`Its newest steps${steps.length > STEPS ? `, of ${steps.length}` : ''}:\n${steps.slice(-STEPS).map((step) => `- ${firstChars(step, SHORT_CHARS)}`).join('\n')}`] : []),
    said ? `What it has written${said.length > LOOK_CHARS ? ', the end of it' : ''}:\n${lastChars(said, LOOK_CHARS)}` : 'It has written nothing so far.',
  ].join('\n\n');
}

async function tell(daemon: Daemon, startedBy: string, { id, title }: SessionRecord, message: string): Promise<string> {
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
    const { waitsFor } = await clusterBridges.tellElsewhere(id, message);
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
    const into = isRunning ? await intoReplies.put({ sessionId: id, content: message, messageId: randomUUID(), assertNotStopped }) : 'not-possible';
    if (typeof into === 'object') return `"${title}" gets this in the middle of its work.`;
    if (live.daemonStopped || sink.isClosed()) throw new Error('GoodVibes is stopping.');
    assertNotStopped();
    fleet.clearSessionTerminated(id);
    const place = isRunning ? undefined : clusterBridges?.chats.placeOf(id);
    engine.sendMessage(id, message, { explicitOwnerTurn: false, messageId: `${TOLD}${randomUUID()}` });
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

async function stop({ clusterBridges, fleet, live }: Daemon, { id, title }: SessionRecord): Promise<string> {
  // Whoever has stopped it needn't be told that it has ended.
  live.assistantWork?.heard(id);
  const isElsewhere = clusterBridges?.worksElsewhere(id) === true;
  const node = await fleet.interruptNodeAsync(`sub_${id}`);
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

export async function manageAgents(daemon: Daemon, { parentSessionId, action, childSessionId, message }: DelegateManageRequest): Promise<string> {
  if (action === 'list') return list(daemon, parentSessionId);
  const agent = childSessionId === undefined ? undefined : daemon.sink.getSession(childSessionId);
  if (!agent?.agent || !isAgentOf(daemon, parentSessionId, agent)) {
    throw new Error(`You have started no agent "${childSessionId ?? ''}". These are yours:\n${list(daemon, parentSessionId)}`);
  }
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
      if (!message?.trim()) throw new Error('`message` is missing: what is the agent to be told?');
      return tell(daemon, parentSessionId, agent, message.trim());
    case 'stop':
      return isAtWork(daemon, agent) ? stop(daemon, agent) : stopWaiting(daemon, agent);
  }
}
