/** The wake word this browser listens for. It is kept in the browser, so every connection has it. */
import { useState } from 'react';
import { onAndroid } from '../lib/voice/recognition.ts';
import {
  getStoredWakePhrase,
  isWakeEnabledInStorage,
  setWakeSettingsInStorage,
} from '../lib/voice/wake-settings.ts';

export function WakeWord({ service, onNotify }: {
  /** The speech service that is ready to write down. Only on Android it does it for the message after the wake word, see `isBetterRecorded`. */
  readonly service?: string | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const [isOn, setIsOn] = useState<boolean>(isWakeEnabledInStorage);
  const [phrase, setPhrase] = useState<string>(getStoredWakePhrase);
  return (
    <div className="gv-card">
      <strong>Wake Word</strong>
      <div className="gv-muted" style={{ fontSize: 12 }}>
        Say the wake word and then your message, without touching the page. This browser listens for it with its own speech recognition while GoodVibes is open, in one tab at a time. {service && onAndroid() ? `${service} writes` : 'The browser also writes'} down what you say after it.
      </div>
      <label className="gv-check-label">
        <input
          type="checkbox"
          checked={isOn}
          onChange={(e) => {
            const next = e.target.checked;
            setIsOn(next);
            setWakeSettingsInStorage(next, phrase);
          }}
        />
        Listen for the wake word in this browser
      </label>
      <div className="gv-row">
        <input
          className="gv-input"
          style={{ flex: 1 }}
          placeholder="hey goodvibes"
          aria-label="Wake word"
          value={phrase}
          onChange={(e) => setPhrase(e.target.value)}
        />
        <button
          type="button"
          className="gv-btn"
          onClick={() => {
            setWakeSettingsInStorage(isOn, phrase);
            onNotify(`The wake word is "${phrase.trim() || 'hey goodvibes'}" now`, 'success');
          }}
        >
          Save Wake Word
        </button>
      </div>
    </div>
  );
}
