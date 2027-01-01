/** Says how it stands with what is read here: that it is on its way, why it isn't there, or that it waits for a press. */
import { NotReachedError, whyNotDone, whyNotLoaded } from '@goodvibes/client-runtime';
import { useIsServiceAway } from '../lib/lazy-part.ts';
import type { Reading } from '../lib/use-readings.ts';
import { WARNING } from './FormField.tsx';

const LINE = { fontSize: 12 } as const;

function waitingLine(waits: NonNullable<Reading['waits']>, what: string): string {
  const inSentence = `${what.charAt(0).toLowerCase()}${what.slice(1)}`;
  switch (waits) {
    case 'unread': return `Over this connection, ${inSentence} are only shown with your passkey.`;
    case 'more': return `Over this connection, the rest of ${inSentence} is only shown with your passkey.`;
    case 'search': return 'Over this connection, this search needs your passkey.';
    case 'changed': return `${what} have changed.`;
    case 'unsure': return `${what} may have changed.`;
    case 'closed': return `You closed the question for your passkey, so ${inSentence} were not loaded.`;
  }
}

function loadLabel({ isShown, waits }: Reading): string {
  if (waits === 'search') return 'Search';
  return isShown && waits !== 'more' ? 'Load them again' : 'Load them';
}

export function LoadStatusLine({ reading, what, onLoad }: {
  readonly reading: Reading | undefined;
  /** More than one of something, as a sentence begins with it. */
  readonly what: string;
  /** Loads it when the person presses, with the passkey where that is needed. */
  readonly onLoad?: (() => void) | undefined;
}) {
  const isAway = useIsServiceAway();
  if (reading === undefined || reading.awaits !== undefined) {
    return isAway && !reading?.isShown
      ? <div role="alert" style={WARNING}>{what} could not be loaded: {whyNotLoaded(new NotReachedError())}</div>
      : <div className={reading ? undefined : 'gv-muted'} role="status" style={LINE}>{reading?.awaits ?? 'Loading…'}</div>;
  }
  // No error: most pages offer to switch it on in the place of all this.
  if (reading.isOff) {
    return (
      <div className="gv-row-wrap gv-muted" style={LINE}>
        <span>{what} belong to a part of GoodVibes that is switched off.</span>
        {onLoad && <button type="button" className="gv-btn" onClick={() => onLoad()}>Try again</button>}
      </div>
    );
  }
  if (reading.problem !== undefined) {
    // The form for a missing sign-in names its fields in plain words, so the name the key is stored under says nothing here.
    const problem = reading.code === 'SIGN_IN_NEEDED' ? reading.problem.replace(/ \([A-Z][A-Z0-9_]+\)/, '') : reading.problem;
    return (
      <div className="gv-row-wrap" role="alert" style={WARNING}>
        <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{whyNotDone(`${what} could not be loaded`, problem)}</span>
        {onLoad && !reading.isRefused && <button type="button" className="gv-btn" onClick={() => onLoad()}>Try again</button>}
      </div>
    );
  }
  if (!reading.waits) return null;
  return (
    <div className="gv-row-wrap" role="status" style={LINE}>
      <span>{waitingLine(reading.waits, what)}</span>
      {onLoad && (
        <button type="button" className="gv-btn" onClick={() => onLoad()}>{loadLabel(reading)}</button>
      )}
    </div>
  );
}
