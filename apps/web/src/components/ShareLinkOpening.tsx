/** Opens the link that the page was opened with. Asks for its passcode, and goes on trying while GoodVibes can't be reached. */
import { useEffect, useRef, useState } from 'react';
import type { ShareLinkToOpen } from '../lib/share-link-state.ts';
import { openShareLink, type ShareRedeemSuccess } from '../lib/share-redeem.ts';
import { SecretInput } from './SecretInput.tsx';
import { ShareLinkPending } from './ShareLinkPending.tsx';

export function ShareLinkOpening({ link, onOpened, onRefused, onCancel }: {
  readonly link: ShareLinkToOpen;
  readonly onOpened: (opened: ShareRedeemSuccess) => void;
  readonly onRefused: (why: string) => void;
  readonly onCancel: () => void;
}) {
  const [question, setQuestion] = useState<string>();
  const [passcode, setPasscode] = useState('');
  /** What the link is tried with, until there is an answer. */
  const [tried, setTried] = useState<{ readonly passcode?: string | undefined } | undefined>({});
  const [why, setWhy] = useState<string>();
  const told = useRef({ onOpened, onRefused });
  told.current = { onOpened, onRefused };
  useEffect(() => {
    if (!tried) return undefined;
    const over = new AbortController();
    setWhy(undefined);
    void openShareLink(link, tried.passcode, over.signal, setWhy).then((answer) => {
      if (!answer) return;
      if (answer.ok) {
        told.current.onOpened(answer);
      } else if (answer.needsPasscode) {
        setQuestion(answer.message);
        setTried(undefined);
      } else {
        told.current.onRefused(answer.message);
      }
    });
    return () => over.abort();
  }, [link, tried]);

  const isOpening = tried !== undefined;
  if (question === undefined) return <ShareLinkPending why={why} onCancel={onCancel} />;
  const isOff = isOpening || !passcode.trim();
  return (
    <>
      <div className="gv-banner" role="dialog" aria-label="Passcode of the shared chat" style={{ padding: '8px 12px' }}>
        <form
          className="gv-row-wrap"
          onSubmit={(event) => {
            event.preventDefault();
            if (!isOff) setTried({ passcode });
          }}
        >
          <span style={{ fontSize: 12 }}>{question}</span>
          <SecretInput className="gv-input" aria-label="Share link passcode" placeholder="Enter passcode" value={passcode} disabled={isOpening} onText={setPasscode} />
          <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff}>{isOpening ? 'Opening…' : 'Open Chat'}</button>
          <button type="button" className="gv-btn" onClick={onCancel}>Cancel</button>
        </form>
      </div>
      {isOpening && <ShareLinkPending why={why} />}
    </>
  );
}
