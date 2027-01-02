/** Whether the computer GoodVibes runs on goes to sleep: how it stands, what keeps it awake, and setting that. */
import { useEffect, useState } from 'react';
import { Moon, Plus } from 'lucide-react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import { WithFullRights } from '../lib/rights.ts';
import { useSwitchings } from '../lib/use-changes.ts';
import { isRead, isUpToDate, useReadings } from '../lib/use-readings.ts';
import { useAct } from '../lib/use-action.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { Collapsible } from './Collapsible.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { Switch } from './ProgramAccountForm.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';

const MODES = [
  ['while-active', 'While there is work, or when you say so'],
  ['always-while-remote-enabled', 'Also as long as remote access is on'],
  ['manual', 'Only when you say so'],
  ['off', 'Never'],
] as const;

type Mode = (typeof MODES)[number][0];

const WORK = [
  ['activeTurns', 'Replies'],
  ['activeRemoteSessions', 'Devices connected from elsewhere'],
  ['activeClusterWork', 'Work for your other computers'],
  ['activeSchedules', 'Scheduled runs'],
] as const;

type Work = (typeof WORK)[number][0];

interface PowerStatus {
  /** Only while the mode goes by it. */
  readonly isRemoteAccessOn?: boolean | undefined;
  /** What was changed last could not be stored. */
  readonly isUnsaved?: boolean | undefined;
  readonly platform: string;
  readonly powerSource: 'ac' | 'battery' | 'ups' | 'unknown';
  readonly policy: { readonly mode: Mode; readonly allowOnBattery: boolean };
  readonly workSignals: Readonly<Record<Work, number>>;
  readonly leases: ReadonlyArray<{ readonly id: string; readonly reason: string; readonly expiresAt: number }>;
  readonly work: { readonly held: boolean; readonly reasons: readonly string[] };
  readonly keepAwake: { readonly state: 'off' | 'held' | 'held-partial' | 'paused' | 'refused'; readonly note: string | null };
}

interface SleepEdge {
  readonly kind: 'before-sleep' | 'wake';
  readonly timestamp: number;
  readonly jumpMs?: number | undefined;
}

const POWER = { ac: 'on mains power', battery: 'on battery', ups: 'on a backup battery', unknown: undefined } as const;

const SMALL = { fontSize: 12 } as const;

const at = (time: number): string => new Date(time).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

const isHeld = ({ keepAwake }: PowerStatus): boolean => keepAwake.state === 'held' || keepAwake.state === 'held-partial';

function stateLine(status: PowerStatus): string {
  const { work, powerSource } = status;
  const isAwake = work.held || isHeld(status);
  const source = POWER[powerSource];
  return `${isAwake ? 'It is kept awake' : 'It may go to sleep'}${source ? `, ${source}` : ''}.`;
}

export function PowerControls({ client, call, isConnected, changes, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  /** Counts up when the computer is kept awake or no longer, by whatever, and when it slept. */
  readonly changes: number | undefined;
  readonly onNotify: Notify;
}) {
  const [status, setStatus] = useState<PowerStatus>();
  const [isAlways, setAlways] = useState<boolean>();
  const [edges, setEdges] = useState<readonly SleepEdge[]>([]);
  const [isEndingAll, setEndingAll] = useState(false);
  const { readings, read } = useReadings(client);
  const { tellError } = useClientCalls(client, onNotify);
  const { act, isBusy } = useAct(client, onNotify, () => {
    setStatus(undefined);
    setAlways(undefined);
    setEdges([]);
    setEndingAll(false);
  });
  const isOff = isBusy || !isConnected;

  const readAll = (): void => {
    void read('power', 'power.status', {}, setStatus);
    void read<{ readonly value: unknown }>('always', 'settings.get', { key: 'power.keepAwake' }, ({ value }) => setAlways(value === true));
    void read<{ readonly events: readonly SleepEdge[] }>('edges', 'power.sleepHistory', {}, ({ events }) => {
      setEdges([...events].sort((a, b) => b.timestamp - a.timestamp));
    });
  };
  const switchings = useSwitchings();
  useEffect(() => {
    if (isConnected) readAll();
  }, [client, isConnected, switchings, changes]);

  /** `isToStayAwake`: it is meant to be awake after that, and when it isn't, the reason is said instead. */
  const change = (method: string, params: Record<string, unknown>, said: string, isToStayAwake = false): void => {
    void act(async () => {
      const answer = await call(method, params) as PowerStatus | { readonly status: PowerStatus };
      const now = 'status' in answer ? answer.status : answer;
      const { state, note } = now.keepAwake;
      if (!note || (!now.isUnsaved && !(isToStayAwake && !isHeld(now)))) return said;
      // It waits for mains power, as it was told to
      return { said: note, isPartly: now.isUnsaved === true || state !== 'paused' };
    }).finally(readAll);
  };

  if (readings['power']?.isOff) {
    return (
      <ModuleOffNotice client={client} call={call} moduleId="mod-power" onOn={readAll} onError={tellError}>
        Keeping this computer awake is switched off.
      </ModuleOffNotice>
    );
  }
  const reasons = status?.work.reasons ?? [];
  return (
    <div className="gv-card gv-dest-stack" style={{ gap: 10 }} data-testid="power-controls">
      <strong className="gv-row"><Moon size={14} /> Keeping this computer awake</strong>
      <LoadStatusLine reading={readings['power']} what="How it stands with sleep" onLoad={readAll} />
      {status && (
        <>
          <div role="status">{stateLine(status)}</div>
          {status.keepAwake.note && <div className="gv-banner-warn" style={SMALL}>{status.keepAwake.note}</div>}
          {status.isRemoteAccessOn !== undefined && (
            <div className="gv-muted" style={SMALL}>
              {status.isRemoteAccessOn ? 'Remote access is on.' : 'Remote access is off now, so only work and what you set here keep it awake.'}
            </div>
          )}
          {reasons.map((reason, index) => <div key={index} className="gv-muted" style={SMALL}>{reason}</div>)}
          {status.leases.map(({ id, reason, expiresAt }) => (
            <div key={id} className="gv-row-between" style={SMALL}>
              <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{reason}, until {at(expiresAt)}</span>
              <WithFullRights><button
                type="button"
                className="gv-btn"
                disabled={isOff}
                aria-label={`End: ${reason}`}
                onClick={() => change('power.keepAwake.release', { leaseId: id }, 'Ended.')}
              >
                End it
              </button></WithFullRights>
            </div>
          ))}
          <WithFullRights><div className="gv-row-wrap">
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={isOff}
              onClick={() => change('power.keepAwake.acquire', { reason: 'Kept awake from the app', source: 'webui' }, 'This computer is kept awake for a while.', true)}
            >
              <Plus size={12} /> Keep it awake for a while
            </button>
            {status.leases.length > 1 && (
              <button type="button" className="gv-btn gv-btn-danger" disabled={isOff} onClick={() => setEndingAll(true)}>End all {status.leases.length}</button>
            )}
          </div></WithFullRights>
          <div className="gv-row-between">
            <span>Keep it awake until I switch this off</span>
            <WithFullRights instead={isAlways !== undefined && <span className="gv-pill">{isAlways ? 'on' : 'off'}</span>}><Switch
              label="Keep it awake until I switch this off"
              isOn={isAlways === true}
              disabled={isOff || !isRead(readings['always'])}
              onChange={(isOn) => change('power.keepAwake.set', { enabled: isOn }, isOn ? 'This computer stays awake until you switch this off.' : 'Switched off.', isOn)}
            /></WithFullRights>
          </div>
          <label className="gv-row-between" style={{ flexWrap: 'wrap' }}>
            <span>When GoodVibes keeps it awake</span>
            <WithFullRights instead={<span>{MODES.find(([mode]) => mode === status.policy.mode)?.[1]}</span>}><select
              className="gv-select"
              value={status.policy.mode}
              disabled={isOff}
              onChange={(event) => change('power.policy.set', { mode: event.target.value }, 'Saved when this computer is kept awake.')}
            >
              {MODES.map(([mode, label]) => <option key={mode} value={mode}>{label}</option>)}
            </select></WithFullRights>
          </label>
          <div className="gv-row-between">
            <span>Also on battery</span>
            <WithFullRights instead={<span className="gv-pill">{status.policy.allowOnBattery ? 'on' : 'off'}</span>}><Switch
              label="Keep it awake on battery too"
              isOn={status.policy.allowOnBattery}
              disabled={isOff}
              onChange={(isOn) => change('power.policy.set', { allowOnBattery: isOn }, isOn ? 'It is kept awake on battery too.' : 'On battery it may go to sleep.')}
            /></WithFullRights>
          </div>
          <WorkCount counts={status.workSignals} isBusy={isOff} onCount={(signal, action) => change(
            'power.workSignal.set',
            { signal, action, ...(action === 'increment' ? { reason: 'Added by hand in the app' } : {}) },
            action === 'increment' ? 'Counted one more.' : 'Counted one less.',
          )} />
        </>
      )}
      <strong>When it slept</strong>
      <LoadStatusLine reading={readings['edges']} what="The times it slept" onLoad={readAll} />
      {isUpToDate(readings['edges']) && edges.length === 0 && <span className="gv-muted" style={SMALL}>Not since GoodVibes was started.</span>}
      {edges.length > 0 && (
        <div className="gv-long-list" style={{ maxHeight: 220, gap: 3, ...SMALL }}>
          {edges.map(({ kind, timestamp, jumpMs }) => (
            <div key={`${kind} ${timestamp}`} data-row={`${kind} ${timestamp}`}>
              {at(timestamp)}: {kind === 'wake' ? 'woke up' : 'went to sleep'}
              {jumpMs ? `, after ${Math.max(1, Math.round(jumpMs / 60_000))} min` : ''}
            </div>
          ))}
        </div>
      )}
      <ConfirmDialog
        open={isEndingAll}
        title={`End all ${status?.leases.length ?? 0}?`}
        message="This also ends what a command or a scheduled run set to keep this computer awake. It may go to sleep then."
        confirmLabel="End all"
        danger
        onCancel={() => setEndingAll(false)}
        onConfirm={() => {
          setEndingAll(false);
          change('power.keepAwake.release', { all: true }, 'Ended all.');
        }}
      />
    </div>
  );
}

/** Work that GoodVibes counts by itself, and counting by hand when that is wrong or something else is to count. */
function WorkCount({ counts, isBusy, onCount }: {
  readonly counts: Readonly<Record<Work, number>>;
  readonly isBusy: boolean;
  readonly onCount: (signal: Work, action: 'increment' | 'decrement') => void;
}) {
  return (
    <Collapsible name="power.work" title="What counts as work now">
      <div className="gv-dest-stack" style={{ gap: 6, marginTop: 6, ...SMALL }}>
        {WORK.map(([signal, label]) => (
          <div key={signal} className="gv-row-between">
            <span>{label}: {counts[signal]}</span>
            <WithFullRights><span className="gv-row">
              <button type="button" className="gv-btn" disabled={isBusy || counts[signal] === 0} aria-label={`${label}: one less`} onClick={() => onCount(signal, 'decrement')}>-</button>
              <button type="button" className="gv-btn" disabled={isBusy} aria-label={`${label}: one more`} onClick={() => onCount(signal, 'increment')}>+</button>
            </span></WithFullRights>
          </div>
        ))}
      </div>
    </Collapsible>
  );
}
