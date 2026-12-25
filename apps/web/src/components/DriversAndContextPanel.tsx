import { Suspense, lazy, useState } from 'react';
import { Cpu, KeyRound, Sliders } from 'lucide-react';
import type { GoodVibesClient, ProgramAccountRef } from '@goodvibes/client-runtime';
import { DRIVER_IDS, type DriverId } from '@goodvibes/contracts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useHostEpoch } from '../lib/use-host-epoch.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { StepUpVerificationModal } from './Overlays.tsx';
import { ProgramAccountCard } from './ProgramSignIn.tsx';

const CredentialsAndAcpPanel = lazy(() =>
  import('./CredentialsAndAcpPanel.tsx').then((m) => ({ default: m.CredentialsAndAcpPanel })),
);

export interface DriversAndContextPanelProps {
  readonly client: GoodVibesClient | null;
  readonly connected: boolean;
  readonly onNotify?: ((msg: string, tone?: 'info' | 'success' | 'error') => void) | undefined;
}

const SELECTABLE_DRIVERS = DRIVER_IDS;

function previewJson(val: unknown): string {
  try {
    return JSON.stringify(val, null, 2).slice(0, 4000);
  } catch {
    return String(val);
  }
}

export function DriversAndContextPanel(props: DriversAndContextPanelProps) {
  const { client, connected, onNotify } = props;
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const [busy, setBusy] = useState(false);
  const [driverId, setDriverId] = useState<DriverId>('claude-code');
  const [profileId, setProfileId] = useState('');
  const [shownAccount, setShownAccount] = useState<ProgramAccountRef>();
  const [ctxModel, setCtxModel] = useState('');
  const [ctxTokens, setCtxTokens] = useState('');
  const [resultTitle, setResultTitle] = useState('');
  const [resultJson, setResultJson] = useState('');

  const hostGuard = useHostEpoch(client, undefined, () => {
    setBusy(false);
    setShownAccount(undefined);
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

  return (
    <div className="gv-dest-stack" data-testid="drivers-and-context-panel">
      <div className="gv-card">
        <div className="gv-row" style={{ marginBottom: 6 }}>
          <KeyRound size={14} />
          <strong>Models and Account of a Profile</strong>
        </div>
        <div className="gv-row-wrap" style={{ gap: 6 }}>
          <select
            aria-label="Target harness driver"
            className="gv-select"
            value={driverId}
            onChange={(e) => setDriverId(e.target.value as DriverId)}
          >
            {SELECTABLE_DRIVERS.map((id) => (
              <option key={id} value={id}>{id}</option>
            ))}
          </select>
          <input
            className="gv-input"
            style={{ flex: 1 }}
            placeholder="Profile ID (optional)"
            value={profileId}
            onChange={(e) => setProfileId(e.target.value)}
          />
        </div>

        <div className="gv-row-wrap" style={{ gap: 6, marginTop: 8 }}>
          <button
            type="button"
            className="gv-btn"
            disabled={disabled}
            onClick={() => void runRpc('drivers.models', () => client!.call('drivers.models', {
              driverId,
              ...(profileId.trim() ? { profileId: profileId.trim() } : {}),
              forceRefresh: true,
            }))}
          >
            <Cpu size={12} /> Probe Driver Models
          </button>
          <button
            type="button"
            className="gv-btn"
            disabled={disabled}
            onClick={() => setShownAccount({ driverId, ...(profileId.trim() ? { profileId: profileId.trim() } : {}) })}
          >
            <KeyRound size={12} /> Show Account
          </button>
        </div>
      </div>
      {client && shownAccount && (
        <ProgramAccountCard
          key={`${shownAccount.driverId} ${shownAccount.profileId ?? ''}`}
          client={client}
          account={shownAccount}
          onNotify={(msg, tone) => onNotify?.(msg, tone)}
          showsAbsent
        />
      )}

      <div className="gv-card">
        <div className="gv-row" style={{ marginBottom: 6 }}>
          <Sliders size={14} />
          <strong>Provider Context Window Overrides</strong>
        </div>
        <div className="gv-row-wrap" style={{ gap: 6 }}>
          <input
            className="gv-input"
            style={{ flex: 1 }}
            placeholder="Model ID (e.g. claude-sonnet-4-5)"
            value={ctxModel}
            onChange={(e) => setCtxModel(e.target.value)}
          />
          <input
            className="gv-input"
            type="number"
            min={1024}
            style={{ width: 130 }}
            placeholder="Tokens (blank = clear)"
            value={ctxTokens}
            onChange={(e) => setCtxTokens(e.target.value)}
          />
          <button
            type="button"
            className="gv-btn"
            disabled={disabled}
            onClick={() => void runRpc('providers.contextWindows', () => client!.call('providers.contextWindows', {
              ...(ctxModel.trim() ? { model: ctxModel.trim() } : {}),
            }))}
          >
            Inspect Windows
          </button>
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            disabled={disabled || !ctxModel.trim()}
            onClick={() => {
              const parsed = ctxTokens.trim() ? Number.parseInt(ctxTokens.trim(), 10) : null;
              const tokensVal = parsed !== null && Number.isFinite(parsed) && parsed > 0 ? parsed : null;
              void runRpc(
                'providers.contextWindows.setOverride',
                () => callWithStepUp('providers.contextWindows.setOverride', {
                  model: ctxModel.trim(),
                  tokens: tokensVal,
                }),
                tokensVal === null ? `Cleared context window override for ${ctxModel.trim()}` : `Set context window override to ${tokensVal}`,
              );
            }}
          >
            Save Override
          </button>
        </div>
      </div>

      <Suspense fallback={<div className="gv-card gv-muted">Loading ACP Registry &amp; Credential Pools…</div>}>
        <CredentialsAndAcpPanel client={client} connected={connected} onNotify={onNotify} />
      </Suspense>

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
