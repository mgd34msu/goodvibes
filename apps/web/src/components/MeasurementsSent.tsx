/** Sending what GoodVibes measures to a program of the person's own, or saving it as a file. */
import { useState } from 'react';
import { Download, Send } from 'lucide-react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import {
  lastTryLine, MEASURED_TIMES, MEASUREMENT_WORDS as WORDS, measurementsFileName, saveSending, sendingAsTyped, sendNow, sentLine, type SendingStatus,
} from '@goodvibes/client-runtime/measurements';
import { usePlaceState } from '../lib/page-state.ts';
import { mayDoEverything, useRights } from '../lib/rights.ts';
import { savedAs } from '../lib/save-file.ts';
import { quietly } from '../lib/step-up-rpc.ts';
import { useAct } from '../lib/use-action.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { AS_TYPED, Field, KeyField, WARNING } from './FormField.tsx';
import { Switch } from './ProgramAccountForm.tsx';

export function MeasurementsSent({ client, call, isConnected, status, onStatus, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  readonly status: SendingStatus;
  readonly onStatus: (status: SendingStatus) => void;
  readonly onNotify: Notify;
}) {
  /** What is typed; as it is stored while that is missing. */
  const [address, setAddress] = useState<string>();
  const [name, setName] = useState<string>();
  /** What is typed as the key; null removes the stored one. */
  const [key, setKey] = useState<string | null>();
  const [hours, setHours] = usePlaceState<number>('typed.measurements.hours', MEASURED_TIMES[0][0]);
  const { act, isBusy } = useAct(client, onNotify);
  const isOff = isBusy || !isConnected;
  const isEverythingHere = mayDoEverything(useRights());
  const typed = { address, name, key };
  const { endpoint, newKey, isChanged } = sendingAsTyped(status, typed);

  const save = (said: string, isOn?: boolean): void => {
    void act(async () => {
      // Switched on for the address that is shown
      onStatus(await saveSending(call, isOn ? { ...typed, address: endpoint } : typed, isOn));
      setAddress((now) => (now === address ? undefined : now));
      setName((now) => (now === name ? undefined : now));
      setKey((now) => (now === key ? undefined : now));
      return said;
    });
  };

  return (
    <div className="gv-card gv-dest-stack" style={{ gap: 8 }}>
      <div className="gv-row-between">
        <strong>{WORDS.switch}</strong>
        {isEverythingHere ? (
          <Switch
            label={WORDS.switch}
            isOn={status.enabled}
            disabled={isOff || (!status.enabled && !endpoint)}
            onChange={(isOn) => save(isOn ? WORDS.isOn : WORDS.isNotSent, isOn)}
          />
        ) : <span className="gv-pill">{status.enabled ? 'on' : 'off'}</span>}
      </div>
      <span className="gv-muted" style={{ fontSize: 12 }}>{WORDS.about}</span>
      {isEverythingHere ? <><Field label="Address">
        <input
          {...AS_TYPED}
          className="gv-input gv-mono"
          type="url"
          placeholder={WORDS.example}
          value={address ?? status.endpoint}
          onChange={(event) => setAddress(event.target.value)}
        />
      </Field>
      <KeyField
        typed={key ?? ''}
        isRemoved={key === null}
        hasKey={Boolean(status.hasKey)}
        isRemovable={Boolean(status.hasKey) && !key}
        placeholder="Bearer …"
        help={WORDS.aboutKey}
        onChange={(text, isRemoved) => setKey(isRemoved ? null : text || undefined)}
      />
      <Field label={WORDS.name}>
        <input {...AS_TYPED} className="gv-input" value={name ?? status.serviceName} onChange={(event) => setName(event.target.value)} />
      </Field></> : status.endpoint && <div className="gv-mono" style={{ overflowWrap: 'anywhere' }}>{status.endpoint}</div>}
      {status.enabled && <div role="status" style={{ fontSize: 12 }}>{sentLine(status)}</div>}
      {status.lastError && <div role="alert" style={WARNING}>{lastTryLine(status.lastError)}</div>}
      {isEverythingHere && <div className="gv-row-wrap">
        <button
          type="button"
          className="gv-btn gv-btn-accent"
          disabled={isOff || !isChanged || (!endpoint && (status.enabled || Boolean(newKey)))}
          onClick={() => save('Saved.')}
        >
          Save
        </button>
        <button
          type="button"
          className="gv-btn"
          disabled={isOff || !status.enabled}
          onClick={() => void act(async () => {
            const { said, problem, status: now } = await sendNow(call);
            onStatus(now);
            if (problem !== undefined) throw new Error(problem);
            return said;
          })}
        >
          <Send size={12} /> Send now
        </button>
      </div>}
      <div className="gv-row-wrap">
        <select className="gv-select" aria-label="Time the file is about" value={hours} onChange={(event) => setHours(Number(event.target.value))}>
          {MEASURED_TIMES.map(([value, label]) => <option key={value} value={value}>The use of {label}</option>)}
        </select>
        <button
          type="button"
          className="gv-btn"
          disabled={isOff}
          onClick={() => void act(async () => {
            const content = await quietly(client!)('observe.exportOtlp', { windowHours: hours });
            const file = new Blob([JSON.stringify(content, null, 2)], { type: 'application/json' });
            return await savedAs(measurementsFileName(hours), file) ?? 'Saved as a file.';
          })}
        >
          <Download size={12} /> Save as a file
        </button>
      </div>
    </div>
  );
}
