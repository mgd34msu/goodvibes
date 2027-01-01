import type { AgentRunRecord } from '@goodvibes/contracts';
import { closedQuery } from './collapsed-row-search.ts';
import { replaceInlineDataImages } from './inline-images.ts';
import type { Bead } from './reply-events.ts';
import { copyableText, failToolText, keepToolText, beadsOfBlock, type TurnTree } from './turn-tree.ts';
import { transcriptTrees, type TuiSessionState } from './tui-state.ts';
import type { PaintedWorkTreeBlock } from './work-tree.ts';

/**
 * What tool calls gave back is kept by the daemon and fetched when a row that shows it is drawn or
 * copied, the same way for a running turn and for a session opened again.
 */

interface Call {
  readonly tree: TurnTree;
  readonly bead: Bead;
}

/** The most one request asks for. */
const MAX_CALLS = 64;
const MAX_LINES = 20_000;
/** A search goes through all outputs of the chat. So many are on their way for it at once, and the next ones after them. */
const CALLS_AT_ONCE = 4 * MAX_CALLS;

const isKept = ({ tree, bead }: Call): boolean => !bead.output || tree.bodies.has(bead.id);

async function fetchOutputs(s: TuiSessionState, calls: readonly Call[]): Promise<void> {
  const { sessionId, turnId } = calls[0]!.bead.output!;
  const texts = new Map<string, string>();
  try {
    const res = await s.client.call<{ readonly outputs?: ReadonlyArray<{ readonly callId: string; readonly text: string }> }>(
      'session.toolOutputs',
      { sessionId, turnId, callIds: calls.map((c) => c.bead.output!.callId) },
    );
    for (const o of res?.outputs ?? []) texts.set(o.callId, o.text);
  } catch (err) {
    for (const { tree, bead } of calls) failToolText(tree, bead, err instanceof Error ? err.message : String(err));
    return;
  }
  for (const { tree, bead } of calls) {
    const text = texts.get(bead.output!.callId);
    keepToolText(tree, bead, text === undefined ? undefined : replaceInlineDataImages(text, bead.arg ?? bead.tool));
  }
}

/** Fetch the outputs of these calls that are not here yet and not on their way. */
async function loadOutputs(s: TuiSessionState, calls: readonly Call[]): Promise<void> {
  const requests = new Map<string, { calls: Call[]; lines: number }>();
  const all: Array<Promise<void>> = [];
  const send = (batch: readonly Call[]): void => {
    const done = fetchOutputs(s, batch).finally(() => {
      for (const { bead } of batch) s.loadingOutputs.delete(bead.id);
    });
    for (const { bead } of batch) s.loadingOutputs.set(bead.id, done);
    all.push(done);
  };
  for (const call of calls) {
    if (isKept(call)) continue;
    const underWay = s.loadingOutputs.get(call.bead.id);
    if (underWay) {
      all.push(underWay);
      continue;
    }
    const { sessionId, turnId, info } = call.bead.output!;
    const turn = `${sessionId}\0${turnId}`;
    const batch = requests.get(turn) ?? { calls: [], lines: 0 };
    batch.calls.push(call);
    batch.lines += info.lines;
    requests.set(turn, batch);
    if (batch.calls.length >= MAX_CALLS || batch.lines >= MAX_LINES) {
      requests.delete(turn);
      send(batch.calls);
    }
  }
  for (const batch of requests.values()) send(batch.calls);
  await Promise.all(all);
}

/** Fetch the work of older agents that were opened. It is not sent with the session, which can have started many. */
async function loadAgents(s: TuiSessionState, agentIds: readonly string[]): Promise<void> {
  const sessionId = s.activeSessionId;
  for (const id of agentIds) s.loadingAgents.add(id);
  try {
    const res = await s.client.call<{ readonly agents?: readonly AgentRunRecord[] }>('session.agentRuns', { sessionId, agentIds });
    const runs = res?.agents ?? [];
    for (const run of runs) {
      const messages = run.messages ?? s.agentRuns.get(run.sessionId)?.messages;
      s.agentRuns.set(run.sessionId, messages ? { ...run, messages } : run);
    }
    // What one at work on another machine does from now on is told here once its chat there is loaded.
    await Promise.all(runs.map(async ({ sessionId: id, status, machine, messages }) => {
      if (machine && !machine.isAway && status === 'running' && (!messages || messages[0]?.sessionId === id)) await s.client.loadBeside(id).catch(() => {});
    }));
  } catch { /* the row still says what is known of it */ }
  for (const id of agentIds) {
    s.loadingAgents.delete(id);
    s.askedAgents.add(id);
  }
}

/** To be called when something has changed about the agents of the assistant: those that aren't here are asked for again. */
export function askAgainForAgents(s: TuiSessionState): void {
  const { sessions } = s.client.getState();
  for (const id of s.askedAgents) if (!sessions.some((session) => session.id === id && !session.machine)) s.askedAgents.delete(id);
}

/** The agents of the assistant that are at work on other machines and of which nothing is told here by itself, or that aren't known here yet. */
const untoldAgents = (tree: TurnTree): string[] => (tree.source?.look.startedBy === undefined ? []
  : [...tree.source.uses].flatMap(([id, work]) => (!work || work.isUntold ? [id] : [])));

function loadWantedAgents(s: TuiSessionState, renderNow: () => void): void {
  const isSearching = closedQuery(s) !== undefined;
  const wanted = new Set(transcriptTrees(s).flatMap((tree) => (
    isSearching ? [...tree.source?.missing.values() ?? []] : tree.isFar ? [] : [...tree.wantedAgents, ...untoldAgents(tree)])));
  // Opening one again asks again.
  if (!isSearching) for (const id of s.askedAgents) if (!wanted.has(id)) s.askedAgents.delete(id);
  const ids = [...wanted].filter((id) => !s.loadingAgents.has(id) && !s.askedAgents.has(id));
  for (let i = 0; i < ids.length; i += MAX_CALLS) void loadAgents(s, ids.slice(i, i + MAX_CALLS)).then(renderNow);
}

/** Fetch what the rows just drawn are still missing, or while searching what any row could show, then draw again. */
export function loadWantedOutputs(s: TuiSessionState, renderNow: () => void): void {
  loadWantedAgents(s, renderNow);
  const isSearching = closedQuery(s) !== undefined;
  const beadsOf = (tree: TurnTree): Iterable<Bead> =>
    (isSearching ? tree.events.filter((ev) => ev.kind === 'bead') : tree.isFar ? [] : tree.wanted.values());
  const calls = transcriptTrees(s).flatMap((tree) => [...beadsOf(tree)].map((bead) => ({ tree, bead })))
    .filter((call) => !isKept(call) && !call.tree.failed.has(call.bead.id) && !s.loadingOutputs.has(call.bead.id));
  const next = isSearching ? calls.slice(0, Math.max(0, CALLS_AT_ONCE - s.loadingOutputs.size)) : calls;
  if (next.length > 0) void loadOutputs(s, next).then(renderNow);
}

/** The text of a row that is still loading, for something the person asked for. One that never came stays when the app closes. */
export interface TextOnItsWay {
  /** Ends when the text is here, can't be loaded, or is no longer needed. */
  readonly ended: Promise<unknown>;
  readonly giveUp: () => void;
  /** What to say of one that never came. */
  readonly lost: string;
}

/**
 * Does something with the text copying a row gives, as soon as all of it is here. `text` fails when nothing of it could be
 * loaded. The app waits for it when it is closed, and `notDone` says what didn't happen when it never came.
 */
export function withBlockText(s: TuiSessionState, block: PaintedWorkTreeBlock, notDone: string, use: (text: Promise<string>) => Promise<unknown>): void {
  const calls = block.kind === 'bead' ? beadsOfBlock(transcriptTrees(s), block) : [];
  if (calls.every(isKept)) {
    void use(Promise.resolve(calls.length === 0 ? block.rawContent : copyableText(calls)));
    return;
  }
  const given = Promise.withResolvers<never>();
  const loaded = loadOutputs(s, calls).then(() => {
    const failed = calls.flatMap(({ tree, bead }) => tree.failed.get(bead.id) ?? []);
    if (failed[0] && failed.length === calls.length) throw new Error(failed[0].why);
    return copyableText(calls);
  });
  const text = Promise.race([loaded, given.promise]);
  const leave = (): void => { s.textsOnTheWay.delete(own); };
  const own: TextOnItsWay = {
    ended: Promise.race([text, use(text)]).then(leave, () => { if (!s.closed) leave(); }),
    giveUp: () => given.reject(new Error('The app is closing')),
    lost: `${notDone}: it had not been loaded yet`,
  };
  s.textsOnTheWay.add(own);
}
