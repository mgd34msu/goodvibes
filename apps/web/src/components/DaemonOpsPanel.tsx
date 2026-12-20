import { useState } from 'react';
import { Power, RefreshCw, RotateCcw, Server, ShieldAlert, Zap } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useHostEpoch } from '../lib/use-host-epoch.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { StepUpVerificationModal } from './Overlays.tsx';

export interface DaemonOpsPanelProps {
  readonly client: GoodVibesClient | null;
  readonly connected: boolean;
  readonly focus?: 'all' | 'daemon' | 'power' | undefined;
  readonly onNotify?: ((msg: string, tone?: 'info' | 'success' | 'error') => void) | undefined;
}

interface DeadLetterRow {
  readonly id: number;
  readonly kind?: string | undefined;
  readonly status?: string | undefined;
  readonly attempts?: number | undefined;
  readonly lastError?: string | undefined;
}

function previewJson(val: unknown): string {
  try {
    return JSON.stringify(val, null, 2).slice(0, 4000);
  } catch {
    return String(val);
  }
}

export function DaemonOpsPanel(props: DaemonOpsPanelProps) {
  const { client, connected, focus = 'all', onNotify } = props;
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const [busy, setBusy] = useState(false);
  const [deadLetters, setDeadLetters] = useState<readonly DeadLetterRow[]>([]);
  const [requeueIdInput, setRequeueIdInput] = useState('');
  const [resultTitle, setResultTitle] = useState('');
  const [resultJson, setResultJson] = useState('');

  // Power policy controls
  const [policyMode, setPolicyMode] = useState<'off' | 'while-active' | 'always-while-remote-enabled' | 'manual'>('while-active');
  const [allowOnBattery, setAllowOnBattery] = useState(false);
  const [keepAwakeEnabled, setKeepAwakeEnabled] = useState(false);
  const [workSignal, setWorkSignal] = useState<'activeTurns' | 'activeRemoteSessions' | 'activeClusterWork' | 'activeSchedules'>('activeTurns');
  const [workAction, setWorkAction] = useState<'increment' | 'decrement' | 'set'>('increment');
  const [workCount, setWorkCount] = useState('1');

  const hostGuard = useHostEpoch(client, undefined, () => {
    setBusy(false);
    setDeadLetters([]);
    setRequeueIdInput('');
    setResultTitle('');
    setResultJson('');
  });

  const disabled = !client || !connected || busy;

  const runRpc = async (label: string, fn: () => Promise<unknown>, okMsg?: string): Promise<unknown> => {
    if (!client || !connected || busy) return undefined;
    const req = hostGuard.capture();
    setBusy(true);
    try {
      const res = await fn();
      if (!hostGuard.isCurrent(req)) return undefined;
      setResultTitle(label);
      setResultJson(previewJson(res));
      if (okMsg) onNotify?.(okMsg, 'success');
      return res;
    } catch (err) {
      if (hostGuard.isCurrent(req) && !isStepUpCancelledError(err)) {
        const msg = errMsg(err);
        setResultTitle(`${label} (error)`);
        setResultJson(msg);
        onNotify?.(msg, 'error');
      }
      return undefined;
    } finally {
      if (hostGuard.isCurrent(req)) setBusy(false);
    }
  };

  const showDaemon = focus === 'all' || focus === 'daemon';
  const showPower = focus === 'all' || focus === 'power';

  return (
    <div className="gv-dest-stack" data-testid="daemon-ops-panel">
      {showDaemon && (
        <div className="gv-card">
          <div className="gv-row" style={{ marginBottom: 6 }}>
            <Server size={14} />
            <strong>Daemon Lifecycle, Auto-Updater &amp; Outbox Dead Letters</strong>
          </div>
          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <button
              type="button"
              className="gv-btn"
              disabled={disabled}
              onClick={() => void runRpc('daemon.boot.status', () => client!.call('daemon.boot.status', {}))}
            >
              Boot Status
            </button>
            <button
              type="button"
              className="gv-btn"
              disabled={disabled}
              onClick={() => void runRpc('daemon.update.status', () => client!.call('daemon.update.status', {}))}
            >
              Update Status
            </button>
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={disabled}
              onClick={() => void runRpc(
                'daemon.update.check',
                () => callWithStepUp('daemon.update.check', {}),
                'Checked release feed for daemon updates',
              )}
            >
              <RefreshCw size={12} /> Check Updates
            </button>
            <button
              type="button"
              className="gv-btn"
              disabled={disabled}
              onClick={async () => {
                const req = hostGuard.capture();
                const res = await runRpc(
                  'daemon.outbox.deadLetters',
                  () => callWithStepUp<{ rows?: readonly DeadLetterRow[] }>('daemon.outbox.deadLetters', { limit: 50 }),
                ) as { rows?: readonly DeadLetterRow[] } | undefined;
                if (hostGuard.isCurrent(req) && res && Array.isArray(res.rows)) {
                  setDeadLetters(res.rows);
                }
              }}
            >
              <ShieldAlert size={12} /> List Dead Letters
            </button>
          </div>

          <div className="gv-row-wrap" style={{ gap: 6, marginTop: 8 }}>
            <input
              className="gv-input"
              type="number"
              min={1}
              style={{ width: 140 }}
              aria-label="Outbox dead-letter ID"
              placeholder="Outbox Row ID"
              value={requeueIdInput}
              onChange={(e) => setRequeueIdInput(e.target.value)}
            />
            <button
              type="button"
              className="gv-btn"
              disabled={disabled || !(Number.parseInt(requeueIdInput, 10) > 0)}
              onClick={() => {
                const rowId = Number.parseInt(requeueIdInput, 10);
                if (!Number.isFinite(rowId) || rowId <= 0) return;
                void runRpc(
                  'daemon.outbox.requeue',
                  () => callWithStepUp('daemon.outbox.requeue', { id: rowId }),
                  `Requeued outbox row #${rowId}`,
                );
              }}
            >
              <RotateCcw size={12} /> Requeue Row
            </button>
          </div>

          {deadLetters.length > 0 && (
            <div className="gv-dest-stack" style={{ gap: 4, marginTop: 8 }}>
              {deadLetters.map((row) => (
                <div key={row.id} className="gv-row-between" style={{ fontSize: 12 }}>
                  <span>
                    <code>#{row.id}</code> {row.kind ?? 'effect'} · {row.status ?? 'dead'}
                    {row.lastError ? ` — ${row.lastError.slice(0, 80)}` : ''}
                  </span>
                  <button
                    type="button"
                    className="gv-btn"
                    disabled={disabled}
                    onClick={() => void runRpc(
                      'daemon.outbox.requeue',
                      () => callWithStepUp('daemon.outbox.requeue', { id: row.id }),
                      `Requeued outbox row #${row.id}`,
                    )}
                  >
                    Requeue
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {showPower && (
        <div className="gv-card">
          <div className="gv-row" style={{ marginBottom: 6 }}>
            <Power size={14} />
            <strong>Power Policy, Keep-Awake Leases &amp; Sleep Diagnostics</strong>
          </div>
          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <button
              type="button"
              className="gv-btn"
              disabled={disabled}
              onClick={() => void runRpc('power.policy.get', () => client!.call('power.policy.get', {}))}
            >
              Get Power Policy
            </button>
            <button
              type="button"
              className="gv-btn"
              disabled={disabled}
              onClick={() => void runRpc('power.keepAwake.list', () => client!.call('power.keepAwake.list', {}))}
            >
              List Keep-Awake Leases
            </button>
            <button
              type="button"
              className="gv-btn"
              disabled={disabled}
              onClick={() => void runRpc('power.sleepHistory', () => client!.call('power.sleepHistory', { limit: 25 }))}
            >
              Sleep History
            </button>
          </div>

          <div className="gv-row-wrap" style={{ gap: 6, marginTop: 8 }}>
            <select
              aria-label="Power policy mode"
              className="gv-select"
              value={policyMode}
              onChange={(e) => setPolicyMode(e.target.value as typeof policyMode)}
            >
              <option value="off">off</option>
              <option value="while-active">while-active</option>
              <option value="always-while-remote-enabled">always-while-remote-enabled</option>
              <option value="manual">manual</option>
            </select>
            <label className="gv-row" style={{ gap: 4, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={allowOnBattery}
                onChange={(e) => setAllowOnBattery(e.target.checked)}
              />
              Allow on battery
            </label>
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={disabled}
              onClick={() => void runRpc(
                'power.policy.set',
                () => callWithStepUp('power.policy.set', {
                  mode: policyMode,
                  allowOnBattery,
                }),
                `Updated power policy (${policyMode})`,
              )}
            >
              Apply Policy
            </button>
          </div>

          <div className="gv-row-wrap" style={{ gap: 6, marginTop: 8 }}>
            <label className="gv-row" style={{ gap: 4, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={keepAwakeEnabled}
                onChange={(e) => setKeepAwakeEnabled(e.target.checked)}
              />
              Daemon Keep-Awake Switch
            </label>
            <button
              type="button"
              className="gv-btn"
              disabled={disabled}
              onClick={() => void runRpc(
                'power.keepAwake.set',
                () => callWithStepUp('power.keepAwake.set', { enabled: keepAwakeEnabled }),
                `Set keep-awake switch to ${keepAwakeEnabled ? 'on' : 'off'}`,
              )}
            >
              Set Keep-Awake
            </button>
          </div>

          <div className="gv-row-wrap" style={{ gap: 6, marginTop: 8 }}>
            <select
              aria-label="Power work signal"
              className="gv-select"
              value={workSignal}
              onChange={(e) => setWorkSignal(e.target.value as typeof workSignal)}
            >
              <option value="activeTurns">activeTurns</option>
              <option value="activeRemoteSessions">activeRemoteSessions</option>
              <option value="activeClusterWork">activeClusterWork</option>
              <option value="activeSchedules">activeSchedules</option>
            </select>
            <select
              aria-label="Work signal action"
              className="gv-select"
              value={workAction}
              onChange={(e) => setWorkAction(e.target.value as typeof workAction)}
            >
              <option value="increment">increment</option>
              <option value="decrement">decrement</option>
              <option value="set">set</option>
            </select>
            {workAction === 'set' && (
              <input
                className="gv-input"
                type="number"
                min={0}
                style={{ width: 80 }}
                aria-label="Work signal count"
                value={workCount}
                onChange={(e) => setWorkCount(e.target.value)}
              />
            )}
            <button
              type="button"
              className="gv-btn"
              disabled={disabled}
              onClick={() => void runRpc(
                'power.workSignal.set',
                () => callWithStepUp('power.workSignal.set', {
                  signal: workSignal,
                  action: workAction,
                  ...(workAction === 'set' ? { count: Math.max(0, Number.parseInt(workCount, 10) || 0) } : {}),
                  reason: 'WebUI operator control',
                }),
                `Updated work signal ${workSignal}`,
              )}
            >
              <Zap size={12} /> Set Work Signal
            </button>
          </div>
        </div>
      )}

      {resultJson && (
        <div className="gv-card">
          <div className="gv-row-between">
            <strong className="gv-mono" style={{ fontSize: 12 }}>{resultTitle}</strong>
            <button type="button" className="gv-btn" onClick={() => { setResultJson(''); setResultTitle(''); }}>
              Clear
            </button>
          </div>
          <pre className="gv-code" style={{ maxHeight: 220, overflow: 'auto', fontSize: 11 }}>{resultJson}</pre>
        </div>
      )}

      <StepUpVerificationModal
        open={pendingPrompt !== null}
        prompt={pendingPrompt}
        client={client}
        onCancel={handleCancel}
        onVerified={handleVerified}
      />
    </div>
  );
}
