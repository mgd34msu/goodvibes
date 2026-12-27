/** Sending what GoodVibes measures to a program of the person's own, or saving it as a file. */
import { useState } from 'react';
import { Download, Send } from 'lucide-react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import {
  lastTryLine, MEASURED_TIMES, MEASUREMENT_WORDS as WORDS, measurementsFileName, saveSending, sendingAsTyped, sendNow, sentLine, type SendingStatus,
} from '@goodvibes/client-runtime/measurements';
import { usePlaceState } from '../lib/page-place.ts';
import { quietly } from '../lib/step-up-rpc.ts';
import { useAct } from '../lib/use-act.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { AS_TYPED, Field, KeyField, WARNING } from './FormField.tsx';
import { Switch } from './ProgramAccountForm.tsx';

function saveAsFile(name: string, content: unknown): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(content, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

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
  const typed = { address, name, key };
  const { endpoint, newKey, hasKey, keyHelp, isChanged } = sendingAsTyped(status, typed);

  const save = (isOn: boolean, said: string): void => {
    void act(async () => {
      onStatus(await saveSending(call, status, typed, isOn));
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
        <Switch
          label={WORDS.switch}
          isOn={status.enabled}
          disabled={isOff || (!status.enabled && !endpoint)}
          onChange={(isOn) => save(isOn, isOn ? WORDS.isOn : WORDS.isNotSent)}
        />
      </div>
      <span className="gv-muted" style={{ fontSize: 12 }}>{WORDS.about}</span>
      <Field label="Address">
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
        hasKey={hasKey}
        isRemovable={status.headerIsFor !== undefined && !key}
        placeholder="Bearer …"
        help={keyHelp}
        onChange={(text, isRemoved) => setKey(isRemoved ? null : text || undefined)}
      />
      <Field label={WORDS.name}>
        <input {...AS_TYPED} className="gv-input" value={name ?? status.serviceName} onChange={(event) => setName(event.target.value)} />
      </Field>
      {status.enabled && <div role="status" style={{ fontSize: 12 }}>{sentLine(status)}</div>}
      {status.lastError && <div role="alert" style={WARNING}>{lastTryLine(status.lastError)}</div>}
      <div className="gv-row-wrap">
        <button
          type="button"
          className="gv-btn gv-btn-accent"
          disabled={isOff || !isChanged || (!endpoint && (status.enabled || Boolean(newKey)))}
          onClick={() => save(status.enabled, 'Saved.')}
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
      </div>
      <div className="gv-row-wrap">
        <select className="gv-select" aria-label="Time the file is about" value={hours} onChange={(event) => setHours(Number(event.target.value))}>
          {MEASURED_TIMES.map(([value, label]) => <option key={value} value={value}>The use of {label}</option>)}
        </select>
        <button
          type="button"
          className="gv-btn"
          disabled={isOff}
          onClick={() => void act(async () => {
            saveAsFile(measurementsFileName(hours), await quietly(client!)('observe.exportOtlp', { windowHours: hours }));
            return 'Saved as a file.';
          })}
        >
          <Download size={12} /> Save as a file
        </button>
      </div>
    </div>
  );
}
