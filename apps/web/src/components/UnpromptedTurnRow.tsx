import type { ReactNode } from 'react';
import { ChevronDown, ChevronRight, GitBranch, RotateCcw } from 'lucide-react';
import type { MessageRecord, OwnTurnReason } from '@goodvibes/contracts';
import { shownMessage } from '@goodvibes/contracts/message-files';
import { ownTurnDetail, ownTurnResult } from '@goodvibes/contracts/unprompted-turn';
import { usePlaceState } from '../lib/page-state.ts';

const DOTS = { finished: 'done', failed: 'error', cancelled: '', update: 'running', unknown: '' } as const;

/** Stands where a turn of the program would that could not be kept. */
export function MissingTurnRow({ text }: { readonly text: string }) {
  return (
    <div className="gv-message-wrap">
      <div className="gv-message gv-own-turn">
        <span className="gv-own-turn-head">
          <span className="gv-dot error" />
          <span className="gv-own-turn-text">{text}</span>
        </span>
      </div>
    </div>
  );
}

/** What can be done from a place in the chat where nobody wrote. */
export function FromHere({ message, isBusy, onForkAt, onRequestRewind }: {
  readonly message: MessageRecord;
  readonly isBusy: boolean;
  /** Not for a chat on another computer, where the new one would be too. */
  readonly onForkAt: ((msg: MessageRecord) => void) | undefined;
  readonly onRequestRewind: (msg: MessageRecord) => void;
}) {
  return (
    <div className="gv-msg-actions">
      {onForkAt && (
        <button type="button" className="gv-icon-btn" title="New chat from here" disabled={isBusy} onClick={() => onForkAt(message)}>
          <GitBranch size={13} />
        </button>
      )}
      <button type="button" className="gv-icon-btn" title="Go back to this message" onClick={() => onRequestRewind(message)}>
        <RotateCcw size={13} />
      </button>
    </div>
  );
}

/** Stands where a message of the user would, when the program went on by itself. */
export function UnpromptedTurnRow(props: {
  readonly message: MessageRecord;
  readonly ownTurn: OwnTurnReason;
  readonly index: number;
  readonly totalCount: number;
  /** The first of a day in the chat of the assistant. */
  readonly day?: string | undefined;
  readonly isFolded: boolean;
  readonly isSearchHit: boolean;
  readonly branchActionBusy: boolean;
  readonly trailingCard?: ReactNode | undefined;
  readonly onRegisterRef: (messageId: string, el: HTMLElement | null) => void;
  /** Goes to the row of the helper that this call started, when that row is loaded. */
  readonly helperRow: (callId: string) => (() => void) | undefined;
  readonly onForkAt: ((msg: MessageRecord) => void) | undefined;
  readonly onRequestRewind: (msg: MessageRecord) => void;
}) {
  const { message, ownTurn, index, totalCount, isFolded, isSearchHit, branchActionBusy, trailingCard } = props;
  const { onRegisterRef, helperRow, onForkAt, onRequestRewind } = props;
  const [isOpen, setIsOpen] = usePlaceState(`ownTurn ${message.id}`, false);
  const detail = ownTurnDetail(ownTurn);
  const helpers = ownTurn.causes.flatMap(({ kind, callId, name = 'helper' }) => {
    const onShow = kind === 'helper' && callId !== undefined ? helperRow(callId) : undefined;
    return onShow ? [{ callId, name, onShow }] : [];
  });
  const line = (
    <>
      <span className={`gv-dot ${DOTS[ownTurnResult(ownTurn.causes)]}`} />
      <span className="gv-own-turn-text">{shownMessage(message)}</span>
    </>
  );
  return (
    <div className={`gv-message-wrap ${isFolded ? 'gv-folded' : ''}`} data-message-index={index}>
      {props.day && <div className="gv-day-line">{props.day}</div>}
      <article
        ref={(el) => onRegisterRef(message.id, el)}
        aria-posinset={index + 1}
        aria-setsize={totalCount}
        className={`gv-message gv-own-turn ${isSearchHit ? 'search-match' : ''}`}
      >
        <div className="gv-own-turn-line">
          {detail === undefined ? <span className="gv-own-turn-head">{line}</span> : (
            <button type="button" className="gv-own-turn-head" aria-expanded={isOpen} onClick={() => setIsOpen((v) => !v)}>
              {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              {line}
            </button>
          )}
          {helpers.map(({ callId, name, onShow }) => (
            <button key={callId} type="button" className="gv-btn" onClick={onShow}>
              {helpers.length === 1 ? 'Show helper' : `Show ${name}`}
            </button>
          ))}
          <FromHere message={message} isBusy={branchActionBusy} onForkAt={onForkAt} onRequestRewind={onRequestRewind} />
        </div>
        {isOpen && detail !== undefined && <pre className="gv-code">{detail}</pre>}
      </article>
      {trailingCard}
    </div>
  );
}
