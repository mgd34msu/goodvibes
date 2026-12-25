import { useEffect, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { isSwitchOn, type ProgramSwitch } from '@goodvibes/contracts/programs';

/** What can be turned on and off for the outside programs. */
export function ProgramSwitches(props: {
  readonly title: string;
  readonly switches: readonly ProgramSwitch[];
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly onSet: (key: string, value: boolean) => Promise<unknown>;
  readonly onError: (err: unknown) => void;
}) {
  const { title, switches, client, isConnected, onSet, onError } = props;
  const [stored, setStored] = useState<Readonly<Record<string, unknown>>>({});

  useEffect(() => {
    if (!client || !isConnected) return;
    let isGone = false;
    for (const { key } of switches) {
      void client.call<{ value?: unknown }>('settings.get', { key }).then(({ value }) => {
        if (!isGone) setStored((known) => ({ ...known, [key]: value }));
      }).catch(() => {});
    }
    return () => { isGone = true; };
  }, [client, isConnected, switches]);

  const change = (key: string, value: boolean): void => {
    const before = stored[key];
    setStored((known) => ({ ...known, [key]: value }));
    void onSet(key, value).catch((err: unknown) => {
      setStored((known) => ({ ...known, [key]: before }));
      onError(err);
    });
  };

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
        </div>
      ))}
    </div>
  );
}
