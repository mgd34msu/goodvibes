import { copyableText, keepToolText, beadsOfBlock, type TurnTree } from './turn-tree.ts';
import { replaceInlineDataImages, transcriptTrees, type TuiSessionState } from './tui-state.ts';
import type { LaneEvent, PaintedWorkTreeBlock } from './work-tree.ts';

/**
 * What tool calls gave back is kept by the daemon and fetched when a row that shows it is drawn or
 * copied, the same way for a running turn and for a session opened again.
 */

type Bead = Extract<LaneEvent, { kind: 'bead' }>;

interface Call {
  readonly tree: TurnTree;
  readonly bead: Bead;
}

/** The most one request asks for. */
const MAX_CALLS = 64;
const MAX_LINES = 20_000;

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
  } catch { /* the rows say it could not be loaded */ }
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

/** Fetch what the rows just drawn are still missing, then draw again. */
export function loadWantedOutputs(s: TuiSessionState, renderNow: () => void): void {
  const calls = transcriptTrees(s).flatMap((tree) => [...tree.wanted.values()].map((bead) => ({ tree, bead })))
    .filter((call) => !isKept(call) && !s.loadingOutputs.has(call.bead.id));
  if (calls.length > 0) void loadOutputs(s, calls).then(renderNow);
}

/** Hand over the text copying a row gives, once all of it is here. */
export function withBlockText(s: TuiSessionState, block: PaintedWorkTreeBlock, use: (text: string) => void): void {
  const calls = block.kind === 'bead' ? beadsOfBlock(transcriptTrees(s), block) : [];
  if (calls.length === 0) use(block.rawContent);
  else if (calls.every(isKept)) use(copyableText(calls));
  else void loadOutputs(s, calls).then(() => use(copyableText(calls)));
}
