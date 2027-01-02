import { Ear, Mic } from 'lucide-react';
import type { WakeRuntimeState } from '../lib/voice/wake-runtime.ts';

export function WakeChip(props: {
  readonly state: WakeRuntimeState;
  readonly phrase: string;
  readonly onToggle: () => void;
}) {
  const { state, phrase, onToggle } = props;
  const label = state === 'off' ? `Listen for "${phrase}", after which you speak your message` : 'Stop listening for the wake word';
  // Only while the microphone is on does it say so with words. Otherwise it is a button like those beside it.
  if (state !== 'armed' && state !== 'capturing' && state !== 'transcribing' && state !== 'waiting') {
    return <button type="button" className="gv-icon-btn" title={label} aria-label={label} onClick={onToggle}><Ear size={15} /></button>;
  }
  return (
    <button type="button" className="gv-pill gv-wake-chip active" style={{ cursor: 'pointer' }} title={label} onClick={onToggle}>
      <Mic size={11} />
      <span>
        {state === 'capturing'
          ? 'Listening…'
          : state === 'transcribing'
            ? 'Writing it down…'
            : state === 'armed' ? `Say "${phrase}"` : 'Wake word waits'}
      </span>
    </button>
  );
}

function bannerText(state: WakeRuntimeState, phrase: string, detail: string | undefined): string {
  switch (state) {
    case 'capturing': return 'Speak your message now';
    case 'transcribing': return 'Writing down what you said…';
    case 'armed': return `Say "${phrase}" and then your message`;
    case 'blocked-other-tab': return 'GoodVibes already listens for the wake word in another tab';
    default: return detail || 'The wake word doesn\'t work at the moment';
  }
}

export function WakeBanner(props: {
  readonly state: WakeRuntimeState;
  readonly detail?: string | undefined;
  readonly phrase: string;
  readonly onDisable: () => void;
}) {
  const { state, detail, phrase, onDisable } = props;
  if (state === 'off') return null;

  return (
    <div className="gv-wake-banner" role="status" aria-live="polite">
      <span className="gv-row">
        <span className={`gv-dot ${state === 'armed' || state === 'capturing' ? 'running' : ''}`} style={{ flex: 'none' }} />
        <strong>{bannerText(state, phrase, detail)}</strong>
      </span>
      <button type="button" className="gv-btn" style={{ whiteSpace: 'nowrap' }} onClick={onDisable}>
        Turn Off
      </button>
    </div>
  );
}
