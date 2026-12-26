/** Sending what GoodVibes measures to a program of the person's own, or saving it as a file. */
import { useState } from 'react';
import { Download, Send } from 'lucide-react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import { isAtServerOf, keyIsForLine } from '@goodvibes/contracts/server-address';
import { quietly } from '../lib/step-up-rpc.ts';
import { useAct } from '../lib/use-act.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { AS_TYPED, Field, KeyField, WARNING } from './FormField.tsx';
import { Switch } from './ProgramAccountForm.tsx';

export interface SendingStatus {
  readonly enabled: boolean;
  readonly endpoint: string;
  readonly serviceName: string;
  readonly queuedItems: number;
  readonly exportedTotal: number;
  readonly failedTotal: number;
  readonly droppedTotal: number;
  readonly lastExportAt?: number | undefined;
  readonly lastError?: string | undefined;
  /** The address that the stored key is for. Missing without one. */
  readonly headerIsFor?: string | undefined;
}

const SPANS_OF_TIME = [[24, 'the last day'], [168, 'the last 7 days'], [720, 'the last 30 days']] as const;

function countsLine({ queuedItems, exportedTotal, failedTotal, droppedTotal, lastExportAt }: SendingStatus): string {
  return [
    `${exportedTotal} sent since the start`,
    `${queuedItems} waiting`,
    ...(failedTotal > 0 ? [`${failedTotal} failed`] : []),
    ...(droppedTotal > 0 ? [`${droppedTotal} left out because too many were waiting`] : []),
    ...(lastExportAt ? [`the last one at ${new Date(lastExportAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`] : []),
  ].join(', ');
}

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
  const [hours, setHours] = useState<number>(SPANS_OF_TIME[0][0]);
  const { act, isBusy } = useAct(client, onNotify);
  const isOff = isBusy || !isConnected;
  const endpoint = (address ?? status.endpoint).trim();
  const newKey = key === null ? null : key?.trim() || undefined;
  const isChanged = address !== undefined || name !== undefined || newKey !== undefined;
  const hasKey = isAtServerOf(endpoint, status.headerIsFor);
  const keyHelp = status.headerIsFor && endpoint && !hasKey && newKey === undefined
    ? keyIsForLine(status.headerIsFor)
    : 'Only if the program asks for one. It is sent as the Authorization header.';

  const save = (isOn: boolean, said: string): void => {
    void act(async () => {
      const serviceName = (name ?? status.serviceName).trim();
      const saved = await call('observe.otlp.configure', {
        enabled: isOn, endpoint, ...(serviceName ? { serviceName } : {}), ...(newKey === undefined ? {} : { authorization: newKey }),
      }) as { readonly status: SendingStatus };
      onStatus(saved.status);
      setAddress((now) => (now === address ? undefined : now));
      setName((now) => (now === name ? undefined : now));
      setKey((now) => (now === key ? undefined : now));
      return said;
    });
  };

  return (
    <div className="gv-card gv-dest-stack" style={{ gap: 8 }}>
      <div className="gv-row-between">
        <strong>Send the measurements to a program of yours</strong>
        <Switch
          label="Send the measurements to a program of yours"
          isOn={status.enabled}
          disabled={isOff || (!status.enabled && !endpoint)}
          onChange={(isOn) => save(isOn, isOn ? 'They are sent from now on.' : 'Nothing is sent any more.')}
        />
      </div>
      <span className="gv-muted" style={{ fontSize: 12 }}>
        How long replies and tools took and how many tokens they used, for a program that takes OpenTelemetry (OTLP over HTTP).
      </span>
      <Field label="Address">
        <input
          {...AS_TYPED}
          className="gv-input gv-mono"
          type="url"
          placeholder="http://127.0.0.1:4318"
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
        onChange={(typed, isRemoved) => setKey(isRemoved ? null : typed || undefined)}
      />
      <Field label="Name it is sent under">
        <input {...AS_TYPED} className="gv-input" value={name ?? status.serviceName} onChange={(event) => setName(event.target.value)} />
      </Field>
      {status.enabled && <div role="status" style={{ fontSize: 12 }}>{countsLine(status)}.</div>}
      {status.lastError && <div role="alert" style={WARNING}>The last try failed: {status.lastError}</div>}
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
            const { exported, failed, status: now } = await call('observe.otlp.flush', {}) as { readonly exported: number; readonly failed: number; readonly status: SendingStatus };
            onStatus(now);
            if (failed > 0) throw new Error(`${failed} could not be sent${now.lastError ? `: ${now.lastError}` : '.'}`);
            return exported > 0 ? `Sent ${exported}.` : 'Nothing was waiting.';
          })}
        >
          <Send size={12} /> Send now
        </button>
      </div>
      <div className="gv-row-wrap">
        <select className="gv-select" aria-label="Time the file is about" value={hours} onChange={(event) => setHours(Number(event.target.value))}>
          {SPANS_OF_TIME.map(([value, label]) => <option key={value} value={value}>The use of {label}</option>)}
        </select>
        <button
          type="button"
          className="gv-btn"
          disabled={isOff}
          onClick={() => void act(async () => {
            saveAsFile(`goodvibes-use-${hours}h.json`, await quietly(client!)('observe.exportOtlp', { windowHours: hours }));
            return 'Saved as a file.';
          })}
        >
          <Download size={12} /> Save as a file
        </button>
      </div>
    </div>
  );
}
