/** What only the chat of the assistant has: its face at its messages, what one is about that nobody asked for, and what has happened. */
import type { ReactNode } from 'react';
import { aboutLine, clockTime, openAboutLabel } from '@goodvibes/client-runtime';
import type { AssistantAbout, Happened, MessageRecord } from '@goodvibes/contracts';
import { useAssistant } from '../lib/assistant-here.ts';
import { AssistantFace } from './AssistantFace.tsx';
import { FromHere } from './OwnTurnRow.tsx';

/** At its messages, where other chats have the sign of GoodVibes. */
export function ChatFace() {
  const here = useAssistant();
  return <AssistantFace look={here?.state?.settings.look} picture={here?.picture} size={22} />;
}

/** In its chat while there is nothing in it yet. */
export function AssistantGreeting({ greeting }: { readonly greeting: string }) {
  const here = useAssistant();
  return (
    <div className="gv-assistant-greeting">
      <AssistantFace look={here?.state?.settings.look} picture={here?.picture} size={84} />
      <h2 className="gv-greeting-title">{greeting}</h2>
      <div className="gv-muted">Say what it should keep an eye on, or just begin to talk.</div>
    </div>
  );
}

/** Between two days, above the first message of the day. */
export const DayLine = ({ day }: { readonly day: string | undefined }) => (day ? <div className="gv-day-line">{day}</div> : null);

/** Nothing to open for what was said in the chat itself. */
const canOpen = ({ source, id }: AssistantAbout): boolean => source !== 'chat' && !(source === 'agent' && id === undefined);

function OpenAbout({ about }: { readonly about: AssistantAbout }) {
  const here = useAssistant();
  if (!here || !canOpen(about)) return null;
  return <button type="button" className="gv-about-open" onClick={() => here.openAbout(about)}>{openAboutLabel(about)}</button>;
}

/** Above a message it wrote by itself: when, what about, and the way there. */
export function AboutLine({ about, at }: { readonly about: AssistantAbout; readonly at: number }) {
  return (
    <div className="gv-about-line">
      <span>{[clockTime(at), about.source === 'chat' ? '' : aboutLine(about)].filter(Boolean).join(' · ')}</span>
      <OpenAbout about={about} />
    </div>
  );
}

/** Stands where a message of the user would, when the assistant was told what has happened. */
export function HappenedRow({ message, happened, index, totalCount, day, isSearchHit, branchActionBusy, trailingCard, onRegisterRef, onForkAt, onRequestRewind }: {
  readonly message: MessageRecord;
  readonly happened: Happened;
  readonly index: number;
  readonly totalCount: number;
  readonly day: string | undefined;
  readonly isSearchHit: boolean;
  readonly branchActionBusy: boolean;
  readonly trailingCard?: ReactNode | undefined;
  readonly onRegisterRef: (messageId: string, el: HTMLElement | null) => void;
  readonly onForkAt: (msg: MessageRecord) => void;
  readonly onRequestRewind: (msg: MessageRecord) => void;
}) {
  return (
    <div className="gv-message-wrap" data-message-index={index}>
      <DayLine day={day} />
      <article
        ref={(el) => onRegisterRef(message.id, el)}
        aria-posinset={index + 1}
        aria-setsize={totalCount}
        className={`gv-message gv-own-turn ${isSearchHit ? 'search-match' : ''}`}
      >
        <div className="gv-own-turn-line">
          <span className="gv-own-turn-text">{clockTime(message.createdAt)} · {happened.text}</span>
          <OpenAbout about={happened} />
          <FromHere message={message} isBusy={branchActionBusy} onForkAt={onForkAt} onRequestRewind={onRequestRewind} />
        </div>
      </article>
      {trailingCard}
    </div>
  );
}
