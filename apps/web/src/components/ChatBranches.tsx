/** The branches of a chat: how each begins, going over to another one, and going on from an earlier message. */
import { useEffect, useState } from 'react';
import { GitBranch } from 'lucide-react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import { whyNotIdle, type BranchSummaryRecord, type MessageRecord, type SessionRecord } from '@goodvibes/contracts';
import { shownMessage } from '@goodvibes/contracts/message-files';
import { isUpToDate, useReadings } from '../lib/readings.ts';
import { useAct } from '../lib/use-act.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { Fold } from './Fold.tsx';
import { ListEnd } from './ListEnd.tsx';
import { LongText } from './LongText.tsx';
import { ReadingLine } from './ReadingLine.tsx';

type TreeMessage = Pick<MessageRecord, 'id' | 'role' | 'content' | 'isSummary' | 'createdAt'>;

interface TreeNode {
  readonly message: TreeMessage;
  readonly parentId?: string | undefined;
  readonly branchId?: string | undefined;
}

export interface ChatTree {
  readonly activeLeafId?: string | undefined;
  readonly nodes: readonly TreeNode[];
  readonly summaries: ReadonlyArray<Pick<BranchSummaryRecord, 'leafMessageId' | 'summary'>>;
}

interface Branch {
  /** The last message of the branch. */
  readonly end: TreeMessage;
  /** The first one that is on no other branch. */
  readonly begin: TreeMessage;
  readonly messages: number;
  readonly summary?: string | undefined;
}

const PREVIEW_CHARS = 200;
const EARLIER_AT_ONCE = 30;

const SMALL = { fontSize: 12 } as const;

const at = (time: number): string => new Date(time).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

export const whoWrote = (role: MessageRecord['role']): string => (role === 'user' ? 'You' : role === 'assistant' ? 'GoodVibes' : 'Note');

/** Another number once the messages may be others: a chat without branches names no last message. */
export const messagesAsOf = ({ status, updatedAt }: SessionRecord): number => (status === 'idle' ? updatedAt : 0);

/** The branches, the one that was used last first, and the messages of the one that is shown, oldest first. */
export function branchesOf({ activeLeafId, nodes, summaries }: ChatTree): { readonly branches: readonly Branch[]; readonly shown: readonly TreeMessage[] } {
  const byId = new Map(nodes.map(({ message }) => [message.id, { ...message, content: shownMessage(message) }]));
  const parentOf = new Map<string, string>();
  const children = new Map<string, number>();
  let before: string | undefined;
  for (const { message: { id }, parentId, branchId } of nodes) {
    // A chat from before there were branches is one row of messages that don't name the one before.
    const parent = parentId ?? (branchId ? undefined : before);
    if (parent !== undefined && byId.has(parent)) {
      parentOf.set(id, parent);
      children.set(parent, (children.get(parent) ?? 0) + 1);
    }
    if (!branchId) before = id;
  }
  const pathTo = (end: string): TreeMessage[] => {
    const path = new Map<string, TreeMessage>();
    for (let id: string | undefined = end; id !== undefined && !path.has(id); id = parentOf.get(id)) {
      const message = byId.get(id);
      if (!message) break;
      path.set(id, message);
    }
    return [...path.values()].reverse();
  };
  const branches = nodes.flatMap(({ message }): Branch[] => {
    if (children.has(message.id)) return [];
    const path = pathTo(message.id);
    const split = path.findLastIndex(({ id }) => (children.get(id) ?? 0) > 1);
    return [{
      end: message,
      begin: path[split + 1] ?? message,
      messages: path.length,
      summary: summaries.findLast(({ leafMessageId }) => leafMessageId === message.id)?.summary,
    }];
  }).sort((a, b) => b.end.createdAt - a.end.createdAt);
  return { branches, shown: activeLeafId ? pathTo(activeLeafId) : [...byId.values()] };
}

export function ChatBranches({ client, call, isConnected, session, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  readonly session: SessionRecord;
  readonly onNotify: Notify;
}) {
  const { id: sessionId, activeLeafId, status } = session;
  const [tree, setTree] = useState<ChatTree>();
  const [earlier, setEarlier] = useState(EARLIER_AT_ONCE);
  const { readings, read } = useReadings(client);
  const { act, isBusy } = useAct(client, onNotify, () => setTree(undefined));
  const load = (): void => void read('tree', 'session.tree', { sessionId, previewChars: PREVIEW_CHARS }, setTree);

  useEffect(() => {
    if (isConnected) load();
  }, [client, isConnected, sessionId, activeLeafId, messagesAsOf(session)]);

  const { branches, shown } = tree ? branchesOf(tree) : { branches: [], shown: [] };
  const isAtEnd = !tree?.activeLeafId || branches.some(({ end }) => end.id === tree.activeLeafId);
  const canSwitch = status === 'idle' && !isBusy && isConnected;
  const why = status === 'idle' ? undefined : whyNotIdle(session);

  const goTo = (message: TreeMessage, said: string): void => void act(async () => {
    await call('session.branch.switch', { sessionId, targetLeafId: message.id });
    await client?.loadSessionDetail(sessionId);
    return said;
  });
  const sumUp = (message: TreeMessage): void => void act(async () => {
    await call('session.branch.summarize', { sessionId, leafMessageId: message.id });
    load();
    return 'Summed up. It stands below the branch.';
  });

  const past = shown.slice(0, -1).reverse();
  return (
    <div className="gv-card gv-dest-stack" style={{ gap: 8 }} data-testid="chat-branches">
      <strong className="gv-row"><GitBranch size={13} /> Branches{branches.length > 1 ? ` (${branches.length})` : ''}</strong>
      <ReadingLine reading={readings['tree']} what="The branches" onLoad={load} />
      {isUpToDate(readings['tree']) && branches.length <= 1 && (
        <div className="gv-muted" style={SMALL}>
          This chat has one line. It gets a second one when you go on from an earlier message.
        </div>
      )}
      {!isAtEnd && (
        <div role="status" style={SMALL}>You are at an earlier message. What you send next begins a new branch there.</div>
      )}
      {branches.length > 1 && (
        <div className="gv-long-list" style={{ maxHeight: 320 }}>
          {branches.map(({ end, begin, messages, summary }) => (
            <div key={end.id} data-row={end.id} style={SMALL}>
              <div className="gv-row-between" style={{ flexWrap: 'wrap' }}>
                <div style={{ minWidth: 0, flex: '1 1 200px' }}>
                  <div>{whoWrote(begin.role)}: {begin.content || '(no text)'}</div>
                  <span className="gv-muted">{messages === 1 ? '1 message' : `${messages} messages`}, the last one {at(end.createdAt)}</span>
                </div>
                <span className="gv-row">
                  {end.id === tree?.activeLeafId
                    ? <span className="gv-pill gv-pill-accent">shown now</span>
                    : (
                      <button type="button" className="gv-btn" disabled={!canSwitch} title={why} onClick={() => goTo(end, 'The chat goes on with this branch.')}>
                        Go to it
                      </button>
                    )}
                  <button type="button" className="gv-btn" disabled={isBusy || !isConnected || status === 'closed'} onClick={() => sumUp(end)}>Sum it up</button>
                </span>
              </div>
              {summary && <div className="gv-muted" style={{ whiteSpace: 'pre-wrap' }}><LongText id={`branch ${end.id}`} text={summary} chars={300} /></div>}
            </div>
          ))}
        </div>
      )}
      {past.length > 0 && (
        <Fold name={`chat.earlier ${sessionId}`} title="Go on from an earlier message">
          <div className="gv-muted" style={{ ...SMALL, margin: '6px 0' }}>What came after it stays as a branch of its own.</div>
          <div className="gv-long-list" style={{ maxHeight: 320 }}>
            {past.slice(0, earlier).map((message) => (
              <div key={message.id} className="gv-row-between" data-row={message.id} style={SMALL}>
                <span style={{ minWidth: 0 }}>
                  <span className="gv-muted">{whoWrote(message.role)}, {at(message.createdAt)}:</span> {message.content || '(no text)'}
                </span>
                <button
                  type="button"
                  className="gv-btn"
                  disabled={!canSwitch}
                  title={why}
                  onClick={() => goTo(message, 'What you send next goes on from this message.')}
                >
                  Go on from here
                </button>
              </div>
            ))}
            <ListEnd shown={earlier} hasMore={past.length > earlier} onMore={() => setEarlier((now) => now + EARLIER_AT_ONCE)} />
          </div>
        </Fold>
      )}
    </div>
  );
}
