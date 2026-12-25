import { useEffect, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { HISTORY_AS_TEXT, isHistoryTokens, isSwitchOn, PROGRAM_SWITCHES } from '@goodvibes/contracts/programs';

/** What holds for the conversations with every outside program. */
export function ProgramSwitches(props: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly onSet: (key: string, value: boolean | number) => Promise<unknown>;
  readonly onError: (err: unknown) => void;
}) {
  const { client, isConnected, onSet, onError } = props;
  const [stored, setStored] = useState<Readonly<Record<string, unknown>>>({});

  useEffect(() => {
    if (!client || !isConnected) return;
    let isGone = false;
    for (const { key } of [...PROGRAM_SWITCHES, HISTORY_AS_TEXT]) {
      void client.call<{ value?: unknown }>('settings.get', { key }).then(({ value }) => {
        if (!isGone) setStored((known) => ({ ...known, [key]: value }));
      }).catch(() => {});
    }
    return () => { isGone = true; };
  }, [client, isConnected]);

  const { label, description, initial, least, most } = HISTORY_AS_TEXT;
  const kept = stored[HISTORY_AS_TEXT.key];
  const tokens = isHistoryTokens(kept) ? kept : initial;

  const change = (key: string, value: boolean | number): void => {
    const before = stored[key];
    setStored((known) => ({ ...known, [key]: value }));
    void onSet(key, value).catch((err: unknown) => {
      setStored((known) => ({ ...known, [key]: before }));
      onError(err);
    });
  };

  return (
    <div className="gv-card">
      <strong>Conversations with Outside Programs</strong>
      {PROGRAM_SWITCHES.map((option) => (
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
        </div>
      ))}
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
              if (next !== tokens) change(HISTORY_AS_TEXT.key, next);
            }}
          />
          tokens
        </label>
        <div className="gv-muted" style={{ fontSize: 12 }}>
          {description} From {least.toLocaleString('en-US')} to {most.toLocaleString('en-US')}; a model with less room gets less.
        </div>
      </div>
    </div>
  );
}
