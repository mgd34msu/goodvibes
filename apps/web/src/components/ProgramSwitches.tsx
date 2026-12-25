import { useEffect, useState, type ReactNode } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { HISTORY_AS_TEXT, isHistoryTokens, isSwitchOn, type ProgramSwitch } from '@goodvibes/contracts/programs';

interface StoredSettings {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly onSet: (key: string, value: boolean | number) => Promise<unknown>;
  readonly onError: (err: unknown) => void;
}

const HISTORY_SIZE = [HISTORY_AS_TEXT];

/** What the service has stored for these settings, and changing one of them. */
function useStored(settings: readonly { readonly key: string }[], { client, isConnected, onSet, onError }: StoredSettings) {
  const [stored, setStored] = useState<Readonly<Record<string, unknown>>>({});

  useEffect(() => {
    if (!client || !isConnected) return;
    let isGone = false;
    for (const { key } of settings) {
      void client.call<{ value?: unknown }>('settings.get', { key }).then(({ value }) => {
        if (!isGone) setStored((known) => ({ ...known, [key]: value }));
      }).catch(() => {});
    }
    return () => { isGone = true; };
  }, [client, isConnected, settings]);

  const change = (key: string, value: boolean | number): void => {
    const before = stored[key];
    setStored((known) => ({ ...known, [key]: value }));
    void onSet(key, value).catch((err: unknown) => {
      setStored((known) => ({ ...known, [key]: before }));
      onError(err);
    });
  };
  return { stored, change };
}

/** Switches the service keeps, such as those that hold for every outside program. */
export function ProgramSwitches(props: StoredSettings & {
  readonly title: string;
  readonly switches: readonly ProgramSwitch[];
  readonly children?: ReactNode;
}) {
  const { title, switches, client, isConnected, children } = props;
  const { stored, change } = useStored(switches, props);
  return (
    <div className="gv-card">
      <strong>{title}</strong>
      {switches.map((option) => (
        <div key={option.key}>
          <label className="gv-check-label">
            <input
              type="checkbox"
              checked={isSwitchOn(option, stored[option.key])}
              disabled={!client || !isConnected}
              onChange={(e) => change(option.key, e.target.checked)}
            />
            {option.label}
          </label>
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
  const { stored, change } = useStored(HISTORY_SIZE, props);
  const { key, label, description, initial, least, most } = HISTORY_AS_TEXT;
  const kept = stored[key];
  const tokens = isHistoryTokens(kept) ? kept : initial;
  return (
    <div>
      <label className="gv-row" style={{ flexWrap: 'wrap' }}>
        {label}
        <input
          // Its text is the user's until it is a number that counts.
          key={tokens}
          className="gv-input"
          style={{ width: 110 }}
          type="number"
          min={least}
          max={most}
          step={1}
          defaultValue={tokens}
          disabled={!client || !isConnected}
          onBlur={(e) => {
            const next = Math.round(Math.min(most, Math.max(least, Number(e.target.value) || initial)));
            e.target.value = String(next);
            if (next !== tokens) change(key, next);
          }}
        />
        tokens
      </label>
      <div className="gv-muted" style={{ fontSize: 12 }}>
        {description} From {least.toLocaleString('en-US')} to {most.toLocaleString('en-US')}; a model with less room gets less.
      </div>
    </div>
  );
}
