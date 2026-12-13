import { Mic, MicOff } from 'lucide-react';
import type { WakeRuntimeState } from '../lib/voice/wake-runtime.ts';

export function WakeChip(props: {
  readonly state: WakeRuntimeState;
  readonly phrase: string;
  readonly onToggle: () => void;
}) {
  const { state, phrase, onToggle } = props;
  const active = state === 'armed' || state === 'capturing' || state === 'transcribing';
  return (
    <button
      type="button"
      className={`gv-pill gv-wake-chip ${active ? 'active' : ''}`}
      style={{ cursor: 'pointer' }}
      title={`Wake word ("${phrase}"): ${state}`}
      onClick={onToggle}
    >
      {active ? <Mic size={11} /> : <MicOff size={11} />}
      <span>
        {state === 'capturing'
          ? 'Listening…'
          : state === 'transcribing'
            ? 'Transcribing…'
            : state === 'armed'
              ? `Wake: ${phrase}`
              : 'Wake: Off'}
      </span>
    </button>
  );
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
        <span className={`gv-wake-dot ${state === 'armed' || state === 'capturing' ? 'pulsing' : ''}`} />
        <strong>
          {state === 'capturing'
            ? 'Wake word triggered — speak your prompt'
            : state === 'transcribing'
              ? 'Transcribing voice command…'
              : state === 'armed'
                ? `Hands-free wake active — say "${phrase}"`
                : state === 'blocked-other-tab'
                  ? 'Wake word owned by another GoodVibes tab'
                  : (detail || `Wake word: ${state}`)}
        </strong>
      </span>
      <button type="button" className="gv-btn" onClick={onDisable}>
        Turn Off
      </button>
    </div>
  );
}
