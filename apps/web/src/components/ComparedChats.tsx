import { memo, useMemo } from 'react';
import { RefreshCw } from 'lucide-react';
import { computeLineDiff, whyNotDone } from '@goodvibes/client-runtime';
import type { MessageRecord } from '@goodvibes/contracts';
import { shownMessage } from '@goodvibes/contracts/message-files';
import type { ClientStore } from '../lib/client-store.ts';
import { useWholeChat } from '../lib/whole-chat.ts';
import { DiffRows } from './DiffRows.tsx';

const SPEAKERS = { user: 'You', assistant: 'Agent', system: 'System' };
const ROW_KINDS = { same: ['', '  '], add: ['add', '+ '], del: ['del', '- '] } as const;

const textOf = (messages: readonly MessageRecord[]): string => messages.map((m) => `${SPEAKERS[m.role]}: ${shownMessage(m)}`).join('\n\n');

/** The open chat and one of its branches, line by line and whole. What is written in either of them meanwhile comes in too. */
export const ComparedChats = memo(function ComparedChats({ store, chatId, otherId }: {
  readonly store: ClientStore;
  readonly chatId: string;
  readonly otherId: string;
}) {
  const left = useWholeChat(store, chatId, true);
  const right = useWholeChat(store, otherId);
  const compared = useMemo(
    () => (left.messages && right.messages ? computeLineDiff(textOf(left.messages), textOf(right.messages)) : undefined),
    [left.messages, right.messages],
  );
  const problem = left.problem ?? right.problem;

  return (
    <>
      {problem !== undefined ? (
        <div className="gv-banner-warn gv-row-between" role="alert">
          <span>{whyNotDone(left.problem === undefined ? 'The other chat could not be loaded' : 'This chat could not be loaded whole', problem)}</span>
          <button type="button" className="gv-btn" onClick={() => { left.loadAgain(); right.loadAgain(); }}>
            <RefreshCw size={12} /> Retry
          </button>
        </div>
      ) : !compared && <div className="gv-muted" style={{ padding: 12 }}>Loading both chats…</div>}
      {compared && (
        <>
          <div className="gv-row" style={{ fontSize: 12 }}>
            {compared.additions + compared.deletions === 0 ? <span className="gv-muted">Both chats say the same.</span> : (
              <>
                <span className="gv-text-success">+{compared.additions} lines</span>
                <span className="gv-text-danger">-{compared.deletions} lines</span>
              </>
            )}
          </div>
          <div className="gv-branch-diff-scroll" style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <DiffRows
              key={otherId}
              count={compared.rows.length}
              maxHeight="none"
              startAt={compared.rows.findIndex(({ kind }) => kind !== 'same')}
              row={(at) => {
                const { kind, text } = compared.rows[at]!;
                const [color, sign] = ROW_KINDS[kind];
                return <div key={at} className={`gv-diff-line ${color}`}>{sign}{text || ' '}</div>;
              }}
            />
          </div>
        </>
      )}
    </>
  );
});
