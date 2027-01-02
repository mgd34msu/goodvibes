import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { HISTORY_AS_TEXT, isHistoryTokens, isSwitchOn, switchedTo, type ProgramSwitch } from '@goodvibes/contracts/programs';
import { useReadings, type Reading } from '../lib/use-readings.ts';
import { mayDoEverything, useRights } from '../lib/rights.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { LoadStatusLine } from './LoadStatusLine.tsx';

interface StoredSettings {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly onSet: (key: string, value: boolean | number | string) => Promise<unknown>;
  readonly onError: (err: unknown) => void;
}

const HISTORY_SIZE = [HISTORY_AS_TEXT];

/** What the service has stored for these settings, and changing one of them. */
function useStored(settings: readonly { readonly key: string }[], { client, isConnected, onSet, onError }: StoredSettings) {
  const { readings, read: readPart } = useReadings(client);
  const [stored, setStored] = useState<Readonly<Record<string, unknown>>>({});
  /** By the name of the setting, the newest question or change: only what comes of that one is shown. */
  const newest = useRef(new Map<string, object>());

  const read = (key: string): void => {
    const question = {};
    newest.current.set(key, question);
    void readPart<{ value?: unknown }>(key, 'settings.get', { key }, ({ value }) => {
      if (newest.current.get(key) === question) setStored((known) => ({ ...known, [key]: value }));
    });
  };

  useOnChange([client], () => setStored({}));
  useEffect(() => {
    const known = newest.current;
    if (client && isConnected) for (const { key } of settings) read(key);
    return () => known.clear();
  }, [client, isConnected, settings]);

  const change = (key: string, value: boolean | number | string): void => {
    const before = stored[key];
    const mine = {};
    newest.current.set(key, mine);
    setStored((known) => ({ ...known, [key]: value }));
    void onSet(key, value).catch((err: unknown) => {
      onError(err);
      if (newest.current.get(key) !== mine) return;
      setStored((known) => ({ ...known, [key]: before }));
      read(key);
    });
  };
  const problem: Reading | undefined = settings.map(({ key }) => readings[key]).find((reading) => reading?.problem !== undefined);
  return { stored, change, problem };
}

/** Switches the service keeps, such as those that hold for every outside program. A device without full rights only reads how they stand. */
export function ProgramSwitches(props: StoredSettings & {
  readonly title: string;
  readonly switches: readonly ProgramSwitch[];
  readonly children?: ReactNode;
}) {
  const { title, switches, client, isConnected, children } = props;
  const { stored, change, problem } = useStored(switches, props);
  const isEverythingHere = mayDoEverything(useRights());
  return (
    <div className="gv-card">
      <strong>{title}</strong>
      {problem && <LoadStatusLine reading={problem} what="What is switched on here" />}
      {switches.map((option) => (
        <div key={option.key}>
          {isEverythingHere ? (
            <label className="gv-check-label">
              <input
                type="checkbox"
                checked={isSwitchOn(option, stored[option.key])}
                disabled={!client || !isConnected}
                onChange={(e) => change(option.key, switchedTo(option, e.target.checked))}
              />
              {option.label}
            </label>
          ) : (
            <div>{option.label} {option.key in stored && <span className="gv-pill">{isSwitchOn(option, stored[option.key]) ? 'on' : 'off'}</span>}</div>
          )}
          <div className="gv-muted" style={{ fontSize: 12 }}>{option.description}</div>
          {option.whenOff && !isSwitchOn(option, stored[option.key]) && (
            <div role="status"><span className="gv-pill gv-pill-warn">{option.whenOff}</span></div>
          )}
        </div>
      ))}
      {children}
    </div>
  );
}

export function HistorySize(props: StoredSettings) {
  const { client, isConnected } = props;
  const { stored, change, problem } = useStored(HISTORY_SIZE, props);
  const { key, label, description, initial, least, most } = HISTORY_AS_TEXT;
  const kept = stored[key];
  const tokens = isHistoryTokens(kept) ? kept : initial;
  /** What the user is typing, until the field is left and the number is on its way. */
  const [typed, setTyped] = useState<{ readonly text: string; readonly isDone: boolean }>();
  const isEverythingHere = mayDoEverything(useRights());

  useEffect(() => {
    if (!typed?.isDone || !client || !isConnected) return;
    const next = Math.round(Math.min(most, Math.max(least, Number(typed.text) || initial)));
    setTyped(undefined);
    // Also what looks the same, as long as nobody knows what is stored
    if (next !== kept) change(key, next);
  }, [typed, client, isConnected]);

  return (
    <div>
      {!isEverythingHere ? <div>{label}: {tokens.toLocaleString('en-US')} tokens</div> : <label className="gv-row" style={{ flexWrap: 'wrap' }}>
        {label}
        <input
          className="gv-input"
          style={{ width: 110 }}
          type="number"
          min={least}
          max={most}
          step={1}
          value={typed?.text ?? tokens}
          disabled={!client}
          onChange={(e) => setTyped({ text: e.target.value, isDone: false })}
          onFocus={() => setTyped((now) => now && { ...now, isDone: false })}
          onBlur={() => setTyped((now) => now && { ...now, isDone: true })}
        />
        tokens
      </label>}
      {problem && <LoadStatusLine reading={problem} what="The number that is stored" />}
      <div className="gv-muted" style={{ fontSize: 12 }}>
        {description} From {least.toLocaleString('en-US')} to {most.toLocaleString('en-US')}; a model with less room gets less.
      </div>
    </div>
  );
}
