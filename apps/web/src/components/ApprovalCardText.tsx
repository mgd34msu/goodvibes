import { lazy, Suspense } from 'react';
import { approvalChangeRest, approvalChangeTitle, approvalDetailLabel, approvalSummary } from '@goodvibes/client-runtime';
import { beforeQuestions, type ApprovalRecord } from '@goodvibes/contracts';
import { ApprovalNetwork } from './ApprovalNetwork.tsx';
import { DeletedPaths } from './DeletedPaths.tsx';

const ChangedLines = lazy(() => import('./ChangedLines.tsx').then((m) => ({ default: m.ChangedLines })));

const SMALL = { fontSize: 12 } as const;
/** Ten lines. The answers below them stay in sight. */
const CHANGE_PX = 240;

/** What an approval card says above its answers. */
export function ApprovalCardText({ approval, onSetUpDecisionModel }: {
  readonly approval: ApprovalRecord;
  readonly onSetUpDecisionModel?: (() => void) | undefined;
}) {
  const { id, questions, deletes, change, detail, detailKind, folder, reason, needsDecisionModel, covers } = approval;
  const summary = !questions || beforeQuestions(approval) ? approvalSummary(approval) : '';
  return (
    <>
      {summary && <div>{summary}</div>}
      <DeletedPaths id={id} deletes={deletes} />
      {change && (
        <>
          <div className="gv-muted" style={SMALL}>{approvalChangeTitle(approval)}</div>
          <Suspense fallback={null}>
            <ChangedLines text={change.text} maxHeight={CHANGE_PX} rest={approvalChangeRest(change)} />
          </Suspense>
        </>
      )}
      {detail && detailKind && <div className="gv-muted" style={SMALL}>{approvalDetailLabel(detailKind)}</div>}
      {detail && <pre className="gv-code">{detail}</pre>}
      {folder && <div className="gv-muted" style={SMALL}>Folder: {folder}</div>}
      {reason && (
        <div className="gv-row-wrap">
          <span className="gv-muted" style={{ ...SMALL, flex: '1 1 260px' }}>Reason: {reason}</span>
          {needsDecisionModel && onSetUpDecisionModel && (
            <button type="button" className="gv-btn" onClick={onSetUpDecisionModel}>Set Up a Decision Model</button>
          )}
        </div>
      )}
      <ApprovalNetwork approval={approval} />
      {covers && <div className="gv-muted" style={{ ...SMALL, marginTop: 4 }}>Longer answers cover: {covers}</div>}
    </>
  );
}
