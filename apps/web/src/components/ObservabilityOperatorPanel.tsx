import { useState } from 'react';
import { Activity, BarChart3, Download, RefreshCw, Send, Sliders } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useHostEpoch } from '../lib/use-host-epoch.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { StepUpVerificationModal } from './Overlays.tsx';

export interface ObservabilityOperatorPanelProps {
  readonly client: GoodVibesClient | null;
  readonly connected: boolean;
  readonly onNotify?: ((msg: string, tone?: 'info' | 'success' | 'error') => void) | undefined;
}

function previewJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2).slice(0, 4000);
  } catch {
    return String(value);
  }
}

export function ObservabilityOperatorPanel(props: ObservabilityOperatorPanelProps) {
  const { client, connected, onNotify } = props;
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const [busy, setBusy] = useState(false);
  const [resultTitle, setResultTitle] = useState('');
  const [resultJson, setResultJson] = useState('');

  // OTLP configuration
  const [otlpEnabled, setOtlpEnabled] = useState(false);
  const [otlpEndpoint, setOtlpEndpoint] = useState('http://127.0.0.1:4318');
  const [otlpServiceName, setOtlpServiceName] = useState('goodvibes-daemon');

  // Record usage form
  const [usageSessionId, setUsageSessionId] = useState('');
  const [usageDriverId, setUsageDriverId] = useState('native');
  const [usageModel, setUsageModel] = useState('claude-sonnet-4-5');
  const [usageInputTokens, setUsageInputTokens] = useState('1000');
  const [usageOutputTokens, setUsageOutputTokens] = useState('250');

  // Judgment volume config
  const [volumeEnabled, setVolumeEnabled] = useState(true);
  const [volumeWindowHours, setVolumeWindowHours] = useState('24');

  const hostGuard = useHostEpoch(client, undefined, () => {
    setBusy(false);
    setResultTitle('');
    setResultJson('');
  });

  const disabled = !client || !connected || busy;

  const runRpc = async (label: string, fn: () => Promise<unknown>, okMsg?: string): Promise<void> => {
    if (!client || !connected || busy) return;
    const req = hostGuard.capture();
    setBusy(true);
    try {
      const res = await fn();
      if (!hostGuard.isCurrent(req)) return;
      setResultTitle(label);
      setResultJson(previewJson(res));
      if (okMsg) onNotify?.(okMsg, 'success');
    } catch (err) {
      if (hostGuard.isCurrent(req) && !isStepUpCancelledError(err)) {
        const msg = errMsg(err);
        setResultTitle(`${label} (error)`);
        setResultJson(msg);
        onNotify?.(msg, 'error');
      }
    } finally {
      if (hostGuard.isCurrent(req)) setBusy(false);
    }
  };

  return (
    <div className="gv-dest-stack" data-testid="observability-operator-panel">
      <div className="gv-card">
        <div className="gv-row-between" style={{ marginBottom: 6 }}>
          <span className="gv-row"><Activity size={14} /> <strong>OpenTelemetry (OTLP) &amp; Spans</strong></span>
        </div>
        <div className="gv-row-wrap" style={{ gap: 6 }}>
          <button
            type="button"
            className="gv-btn"
            disabled={disabled}
            onClick={() => void runRpc('observe.spans.list', () => client!.call('observe.spans.list', { limit: 50 }))}
          >
            <RefreshCw size={12} /> List Spans
          </button>
          <button
            type="button"
            className="gv-btn"
            disabled={disabled}
            onClick={() => void runRpc('observe.otlp.status', () => client!.call('observe.otlp.status', {}))}
          >
            OTLP Status
          </button>
          <button
            type="button"
            className="gv-btn"
            disabled={disabled}
            onClick={() => void runRpc(
              'observe.otlp.flush',
              () => callWithStepUp('observe.otlp.flush', {}),
              'Flushed queued OTLP spans and metrics',
            )}
          >
            <Send size={12} /> Flush OTLP
          </button>
          <button
            type="button"
            className="gv-btn"
            disabled={disabled}
            onClick={() => void runRpc('observe.exportOtlp', () => client!.call('observe.exportOtlp', { windowHours: 24 }))}
          >
            <Download size={12} /> Export OTLP JSON
          </button>
        </div>

        <div className="gv-row-wrap" style={{ gap: 6, marginTop: 8 }}>
          <label className="gv-row" style={{ gap: 4, fontSize: 12 }}>
            <input type="checkbox" checked={otlpEnabled} onChange={(e) => setOtlpEnabled(e.target.checked)} />
            Enable OTLP
          </label>
          <input
            className="gv-input"
            style={{ flex: 1 }}
            aria-label="OTLP endpoint URL"
            placeholder="http://127.0.0.1:4318"
            value={otlpEndpoint}
            onChange={(e) => setOtlpEndpoint(e.target.value)}
          />
          <input
            className="gv-input"
            style={{ width: 150 }}
            aria-label="OTLP service name"
            placeholder="Service name"
            value={otlpServiceName}
            onChange={(e) => setOtlpServiceName(e.target.value)}
          />
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            disabled={disabled}
            onClick={() => void runRpc(
              'observe.otlp.configure',
              () => callWithStepUp('observe.otlp.configure', {
                enabled: otlpEnabled,
                endpoint: otlpEndpoint.trim(),
                serviceName: otlpServiceName.trim() || 'goodvibes-daemon',
              }),
              'Saved OTLP export settings',
            )}
          >
            <Sliders size={12} /> Save OTLP
          </button>
        </div>
      </div>

      <div className="gv-card">
        <div className="gv-row" style={{ marginBottom: 6 }}>
          <BarChart3 size={14} />
          <strong>Decision Calibration, Drift &amp; Judgment Telemetry</strong>
        </div>
        <div className="gv-row-wrap" style={{ gap: 6 }}>
          <button
            type="button"
            className="gv-btn"
            disabled={disabled}
            onClick={() => void runRpc('decision.calibration', () => callWithStepUp('decision.calibration', {}))}
          >
            Decision Calibration
          </button>
          <button
            type="button"
            className="gv-btn"
            disabled={disabled}
            onClick={() => void runRpc('decision.drift', () => client!.call('decision.drift', { limit: 100 }))}
          >
            Decision Drift
          </button>
          <button
            type="button"
            className="gv-btn"
            disabled={disabled}
            onClick={() => void runRpc('observe.judgment.accuracy', () => client!.call('observe.judgment.accuracy', { windowHours: 168 }))}
          >
            Judgment Accuracy
          </button>
          <button
            type="button"
            className="gv-btn"
            disabled={disabled}
            onClick={() => void runRpc('observe.judgment.drift', () => client!.call('observe.judgment.drift', { windowHours: 168 }))}
          >
            Judgment Drift
          </button>
          <button
            type="button"
            className="gv-btn"
            disabled={disabled}
            onClick={() => void runRpc('observe.judgment.volume', () => client!.call('observe.judgment.volume', {}))}
          >
            Judgment Volume
          </button>
        </div>

        <div className="gv-row-wrap" style={{ gap: 6, marginTop: 8 }}>
          <label className="gv-row" style={{ gap: 4, fontSize: 12 }}>
            <input type="checkbox" checked={volumeEnabled} onChange={(e) => setVolumeEnabled(e.target.checked)} />
            Volume Monitor
          </label>
          <input
            className="gv-input"
            type="number"
            min={1}
            max={720}
            style={{ width: 110 }}
            aria-label="Volume window hours"
            value={volumeWindowHours}
            onChange={(e) => setVolumeWindowHours(e.target.value)}
          />
          <button
            type="button"
            className="gv-btn"
            disabled={disabled}
            onClick={() => {
              const hours = Math.max(1, Number.parseInt(volumeWindowHours, 10) || 24);
              void runRpc(
                'observe.judgment.volume.configure',
                () => callWithStepUp('observe.judgment.volume.configure', {
                  enabled: volumeEnabled,
                  windowMs: hours * 3_600_000,
                }),
                'Updated judgment volume monitor configuration',
              );
            }}
          >
            Configure Volume Monitor
          </button>
        </div>
      </div>

      <div className="gv-card">
        <strong>Record Manual Usage Sample</strong>
        <div className="gv-row-wrap" style={{ gap: 6 }}>
          <input
            className="gv-input"
            style={{ flex: 1 }}
            placeholder="Session ID"
            value={usageSessionId}
            onChange={(e) => setUsageSessionId(e.target.value)}
          />
          <input
            className="gv-input"
            style={{ width: 100 }}
            placeholder="Driver ID"
            value={usageDriverId}
            onChange={(e) => setUsageDriverId(e.target.value)}
          />
          <input
            className="gv-input"
            style={{ flex: 1 }}
            placeholder="Model"
            value={usageModel}
            onChange={(e) => setUsageModel(e.target.value)}
          />
          <input
            className="gv-input"
            type="number"
            min={0}
            style={{ width: 90 }}
            aria-label="Input tokens"
            value={usageInputTokens}
            onChange={(e) => setUsageInputTokens(e.target.value)}
          />
          <input
            className="gv-input"
            type="number"
            min={0}
            style={{ width: 90 }}
            aria-label="Output tokens"
            value={usageOutputTokens}
            onChange={(e) => setUsageOutputTokens(e.target.value)}
          />
          <button
            type="button"
            className="gv-btn"
            disabled={disabled || !usageSessionId.trim() || !usageModel.trim()}
            onClick={() => void runRpc(
              'observe.recordUsage',
              () => callWithStepUp('observe.recordUsage', {
                sessionId: usageSessionId.trim(),
                driverId: usageDriverId.trim() || 'native',
                model: usageModel.trim(),
                inputTokens: Math.max(0, Number.parseInt(usageInputTokens, 10) || 0),
                outputTokens: Math.max(0, Number.parseInt(usageOutputTokens, 10) || 0),
              }),
              'Recorded token usage sample',
            )}
          >
            Record Usage
          </button>
        </div>
      </div>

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
