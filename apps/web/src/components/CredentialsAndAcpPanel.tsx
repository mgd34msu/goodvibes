import { useEffect, useState } from 'react';
import { Bot, KeyRound, Plus, RefreshCw, RotateCw, TestTube2, Trash2 } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { programKey } from '@goodvibes/contracts/programs';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useHostEpoch } from '../lib/use-host-epoch.ts';
import { useStableCallback } from '../lib/use-paged-list.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { ImportButton } from './ImportButton.tsx';
import { StepUpVerificationModal } from './Overlays.tsx';

export interface AcpAgentView {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly sourceUrl?: string | undefined;
  readonly source?: string | undefined;
  readonly enabled?: boolean | undefined;
}

export interface AcpPresetView {
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly binary: string;
  readonly args: readonly string[];
  readonly binaryPath?: string | null | undefined;
  readonly installed: boolean;
}

export interface CredentialSlotView {
  readonly providerId: string;
  readonly slotId: string;
  readonly label: string;
  readonly priority?: number | undefined;
  readonly enabled?: boolean | undefined;
  readonly health?: string | undefined;
  readonly hasSecret?: boolean | undefined;
  readonly failureCount?: number | undefined;
}

export interface CredentialsAndAcpPanelProps {
  readonly client: GoodVibesClient | null;
  readonly connected: boolean;
  readonly onNotify?: ((msg: string, tone?: 'info' | 'success' | 'error') => void) | undefined;
}

const BUILTIN_ACP_ADAPTER_HINTS = ['gemini-cli', 'aider', 'goose'] as const;

const DEFAULT_ACP_PRESETS: readonly AcpPresetView[] = [
  {
    id: 'claude-code-acp',
    displayName: 'Claude Code (ACP)',
    description: 'Anthropic Claude Code coding agent over ACP stdio',
    binary: 'claude-code-acp',
    args: [],
    binaryPath: null,
    installed: false,
  },
  {
    id: 'cursor-agent',
    displayName: 'Cursor Agent (ACP)',
    description: 'Cursor CLI coding agent running in ACP mode',
    binary: 'cursor-agent',
    args: ['acp'],
    binaryPath: null,
    installed: false,
  },
  {
    id: 'kiro-cli',
    displayName: 'Kiro CLI (ACP)',
    description: 'AWS Kiro CLI developer agent running in ACP mode',
    binary: 'kiro-cli',
    args: ['acp'],
    binaryPath: null,
    installed: false,
  },
  {
    id: 'pi-acp',
    displayName: 'Pi Agent (ACP)',
    description: 'Pi coding agent running over ACP stdio',
    binary: 'pi-acp',
    args: [],
    binaryPath: null,
    installed: false,
  },
];

function previewJson(val: unknown): string {
  try {
    return JSON.stringify(val, null, 2).slice(0, 4000);
  } catch {
    return String(val);
  }
}

function normalizeAcpAgents(res: unknown): AcpAgentView[] {
  if (!res || typeof res !== 'object') return [];
  const raw = (res as Record<string, unknown>)['agents'];
  if (!Array.isArray(raw)) return [];
  const out: AcpAgentView[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const id = typeof r['id'] === 'string' ? r['id'] : '';
    if (!id) continue;
    out.push({
      id,
      name: typeof r['name'] === 'string'
        ? r['name']
        : (typeof r['displayName'] === 'string' ? r['displayName'] : id),
      command: typeof r['command'] === 'string'
        ? r['command']
        : (typeof r['binary'] === 'string' ? r['binary'] : ''),
      ...(Array.isArray(r['args']) ? { args: r['args'].filter((a): a is string => typeof a === 'string') } : {}),
      ...(typeof r['sourceUrl'] === 'string' ? { sourceUrl: r['sourceUrl'] } : {}),
      ...(typeof r['source'] === 'string' ? { source: r['source'] } : {}),
      ...(typeof r['enabled'] === 'boolean' ? { enabled: r['enabled'] } : {}),
    });
  }
  return out;
}

function normalizeAcpPresets(res: unknown): AcpPresetView[] | null {
  if (!res || typeof res !== 'object') return null;
  const raw = (res as Record<string, unknown>)['presets'];
  if (!Array.isArray(raw)) return null;
  const out: AcpPresetView[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const id = typeof r['id'] === 'string' ? r['id'] : '';
    const binary = typeof r['binary'] === 'string' ? r['binary'] : '';
    if (!id || !binary) continue;
    out.push({
      id,
      displayName: typeof r['displayName'] === 'string' ? r['displayName'] : id,
      description: typeof r['description'] === 'string' ? r['description'] : '',
      binary,
      args: Array.isArray(r['args']) ? r['args'].filter((a): a is string => typeof a === 'string') : [],
      binaryPath: typeof r['binaryPath'] === 'string' ? r['binaryPath'] : null,
      installed: r['installed'] === true,
    });
  }
  return out;
}

function normalizeCredentialSlots(res: unknown): CredentialSlotView[] {
  if (!res || typeof res !== 'object') return [];
  const raw = (res as Record<string, unknown>)['slots'] ?? (res as Record<string, unknown>)['credentials'];
  if (!Array.isArray(raw)) return [];
  const out: CredentialSlotView[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const providerId = typeof r['providerId'] === 'string' ? r['providerId'] : '';
    const slotId = typeof r['slotId'] === 'string' ? r['slotId'] : '';
    if (!providerId || !slotId) continue;
    out.push({
      providerId,
      slotId,
      label: typeof r['label'] === 'string' ? r['label'] : slotId,
      ...(typeof r['priority'] === 'number' ? { priority: r['priority'] } : {}),
      ...(typeof r['enabled'] === 'boolean' ? { enabled: r['enabled'] } : {}),
      ...(typeof r['health'] === 'string' ? { health: r['health'] } : {}),
      ...(typeof r['hasSecret'] === 'boolean' ? { hasSecret: r['hasSecret'] } : {}),
      ...(typeof r['failureCount'] === 'number' ? { failureCount: r['failureCount'] } : {}),
    });
  }
  return out;
}

export function CredentialsAndAcpPanel(props: CredentialsAndAcpPanelProps) {
  const { client, connected, onNotify } = props;
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const [busy, setBusy] = useState(false);
  const [resultTitle, setResultTitle] = useState('');
  const [resultJson, setResultJson] = useState('');

  // Dynamic ACP Agent Registry state
  const [acpAgents, setAcpAgents] = useState<AcpAgentView[]>([]);
  const [acpPresets, setAcpPresets] = useState<readonly AcpPresetView[]>(DEFAULT_ACP_PRESETS);
  const [acpId, setAcpId] = useState('');
  const [acpName, setAcpName] = useState('');
  const [acpCommand, setAcpCommand] = useState('');
  const [acpArgs, setAcpArgs] = useState('');
  const [acpSourceUrl, setAcpSourceUrl] = useState('');

  // Credential Pool state
  const [poolProvider, setPoolProvider] = useState('openai');
  const [slots, setSlots] = useState<CredentialSlotView[]>([]);
  const [slotId, setSlotId] = useState('');
  const [slotLabel, setSlotLabel] = useState('');
  const [slotPriority, setSlotPriority] = useState('10');
  const [slotSecret, setSlotSecret] = useState('');

  const hostGuard = useHostEpoch(client, undefined, () => {
    setBusy(false);
    setResultTitle('');
    setResultJson('');
    setAcpAgents([]);
    setAcpPresets(DEFAULT_ACP_PRESETS);
    setSlots([]);
    setSlotSecret('');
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

  const showAgents = (res: unknown): void => {
    setAcpAgents(normalizeAcpAgents(res));
    const presets = normalizeAcpPresets(res);
    if (presets) setAcpPresets(presets);
  };

  const refreshAgents = async (): Promise<void> => {
    const req = hostGuard.capture();
    const res = await runRpc('acp.agents.list', () => client!.call('acp.agents.list', {}));
    if (res !== undefined && hostGuard.isCurrent(req)) showAgents(res);
  };

  // The agents are there when the panel opens.
  const loadAgents = useStableCallback((from: GoodVibesClient) => {
    const req = hostGuard.capture();
    from.call('acp.agents.list', {}).then(
      (res) => { if (hostGuard.isCurrent(req)) showAgents(res); },
      (err) => { if (hostGuard.isCurrent(req)) onNotify?.(errMsg(err), 'error'); },
    );
  });
  useEffect(() => {
    if (client && connected) loadAgents(client);
  }, [client, connected, loadAgents]);

  const refreshSlots = async (targetProvider = poolProvider): Promise<void> => {
    const req = hostGuard.capture();
    const prov = targetProvider.trim();
    const res = await runRpc('providers.credentials.list', () => callWithStepUp('providers.credentials.list', {
      ...(prov ? { providerId: prov } : {}),
    }));
    if (res !== undefined && hostGuard.isCurrent(req)) setSlots(normalizeCredentialSlots(res));
  };

  return (
    <div className="gv-dest-stack" data-testid="credentials-and-acp-panel">
      {/* Dynamic ACP Agent Registry */}
      <div className="gv-card">
        <div className="gv-row-between" style={{ marginBottom: 6 }}>
          <strong className="gv-row" style={{ gap: 6 }}>
            <Bot size={14} /> Dynamic ACP Agent Registry
          </strong>
          <button
            type="button"
            className="gv-btn"
            disabled={disabled}
            onClick={() => void refreshAgents()}
          >
            <RefreshCw size={12} /> Refresh
          </button>
        </div>

        <div className="gv-row-wrap" style={{ gap: 4, marginBottom: 8, fontSize: 11 }}>
          <span className="gv-muted">First-party adapters:</span>
          {BUILTIN_ACP_ADAPTER_HINTS.map((hint) => (
            <span key={hint} className="gv-pill gv-mono">{hint}</span>
          ))}
        </div>

        <div className="gv-dest-stack" style={{ gap: 6, marginBottom: 10 }} data-testid="builtin-acp-presets">
          <div className="gv-muted" style={{ fontSize: 11, fontWeight: 600 }}>Built-in ACP Presets</div>
          {acpPresets.map((preset) => {
            const isRegistered = acpAgents.some((a) => a.id === preset.id);
            return (
              <div key={preset.id} className="gv-row-between" style={{ fontSize: 12, gap: 6 }}>
                <div style={{ minWidth: 0 }}>
                  <strong>{preset.displayName}</strong>{' '}
                  <code className="gv-mono">({preset.id})</code>
                  <span
                    className={`gv-pill ${preset.installed ? '' : 'gv-pill-warn'}`}
                    style={{ marginLeft: 6 }}
                  >
                    {preset.installed ? 'installed' : 'missing'}
                  </span>
                  {isRegistered && (
                    <span className="gv-pill" style={{ marginLeft: 4 }}>registered</span>
                  )}
                  <div className="gv-muted" style={{ fontSize: 11 }}>
                    {preset.description}{' '}
                    <code className="gv-mono">
                      {[preset.binary, ...preset.args].join(' ')}
                    </code>
                  </div>
                </div>
                <button
                  type="button"
                  className="gv-btn"
                  data-acp-preset-register={preset.id}
                  disabled={disabled}
                  onClick={async () => {
                    const req = hostGuard.capture();
                    const res = await runRpc(
                      'acp.agents.install',
                      () => callWithStepUp('acp.agents.install', {
                        id: preset.id,
                        name: preset.displayName,
                        command: preset.binary,
                        args: [...preset.args],
                      }),
                      `Registered ACP preset "${preset.displayName}"`,
                    );
                    if (res !== undefined && hostGuard.isCurrent(req)) {
                      setAcpAgents((prev) => {
                        const next: AcpAgentView = {
                          id: preset.id,
                          name: preset.displayName,
                          command: preset.binary,
                          args: [...preset.args],
                          source: 'custom',
                        };
                        return [...prev.filter((a) => a.id !== preset.id), next];
                      });
                    }
                  }}
                >
                  <Plus size={12} /> {isRegistered ? 'Re-register Preset' : 'Register Preset'}
                </button>
              </div>
            );
          })}
        </div>

        {acpAgents.length > 0 && (
          <div className="gv-dest-stack" style={{ gap: 6, marginBottom: 8 }}>
            {acpAgents.map((agent) => (
              <div key={agent.id} className="gv-row-between" style={{ fontSize: 12, gap: 6 }}>
                <div style={{ minWidth: 0 }}>
                  <strong>{agent.name}</strong> <code className="gv-mono">({agent.id})</code>
                  {agent.source && <span className="gv-pill" style={{ marginLeft: 4 }}>{agent.source}</span>}
                  <div className="gv-muted gv-mono" style={{ fontSize: 11 }}>
                    {agent.command} {(agent.args ?? []).join(' ')}
                  </div>
                </div>
                <ImportButton className="gv-btn" program={programKey('acp', agent.id)} />
                {agent.source !== 'first-party' && (
                  <button
                    type="button"
                    className="gv-btn gv-btn-danger"
                    disabled={disabled}
                    onClick={async () => {
                      const removed = await runRpc(
                        'acp.agents.remove',
                        () => callWithStepUp('acp.agents.remove', { id: agent.id }),
                        `Removed ACP agent "${agent.id}"`,
                      );
                      if (removed !== undefined) {
                        setAcpAgents((prev) => prev.filter((a) => a.id !== agent.id));
                      }
                    }}
                  >
                    <Trash2 size={12} /> Remove
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        <div className="gv-row-wrap" style={{ gap: 6 }}>
          <input
            className="gv-input gv-mono"
            style={{ width: 130 }}
            aria-label="ACP agent ID"
            placeholder="Agent ID (e.g. goose)"
            value={acpId}
            onChange={(e) => setAcpId(e.target.value)}
          />
          <input
            className="gv-input"
            style={{ flex: 1 }}
            aria-label="ACP agent display name"
            placeholder="Display name"
            value={acpName}
            onChange={(e) => setAcpName(e.target.value)}
          />
          <input
            className="gv-input gv-mono"
            style={{ width: 130 }}
            aria-label="ACP agent command"
            placeholder="Command binary"
            value={acpCommand}
            onChange={(e) => setAcpCommand(e.target.value)}
          />
          <textarea
            className="gv-input gv-mono"
            style={{ width: 180 }}
            rows={2}
            aria-label="ACP agent arguments, one per line"
            placeholder="Arguments, one per line"
            value={acpArgs}
            onChange={(e) => setAcpArgs(e.target.value)}
          />
        </div>
        <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
          <input
            className="gv-input"
            style={{ flex: 1 }}
            placeholder="Optional registry manifest HTTPS URL"
            value={acpSourceUrl}
            onChange={(e) => setAcpSourceUrl(e.target.value)}
          />
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            disabled={disabled || (!acpSourceUrl.trim() && (!acpId.trim() || !acpCommand.trim()))}
            onClick={async () => {
              const req = hostGuard.capture();
              const trimmedId = acpId.trim();
              const trimmedRegistryUrl = acpSourceUrl.trim();
              const argsList = acpArgs.split(/\r?\n/).filter((line) => line !== '');
              const installPayload = trimmedRegistryUrl
                ? {
                    registryUrl: trimmedRegistryUrl,
                    ...(trimmedId ? { agentId: trimmedId } : {}),
                  }
                : {
                    id: trimmedId,
                    name: acpName.trim() || trimmedId,
                    command: acpCommand.trim(),
                    args: argsList,
                  };
              const res = await runRpc(
                'acp.agents.install',
                () => callWithStepUp('acp.agents.install', installPayload),
                trimmedRegistryUrl
                  ? `Installed ACP agent${trimmedId ? ` "${trimmedId}"` : 's'} from registry`
                  : `Installed ACP agent "${trimmedId}"`,
              );
              if (res !== undefined && hostGuard.isCurrent(req)) {
                setAcpId('');
                setAcpName('');
                setAcpCommand('');
                setAcpArgs('');
                setAcpSourceUrl('');
              }
            }}
          >
            <Plus size={12} /> Install ACP Agent
          </button>
        </div>
      </div>

      {/* Per-Provider Credential Rotation Pools */}
      <div className="gv-card">
        <div className="gv-row-between" style={{ marginBottom: 6 }}>
          <strong className="gv-row" style={{ gap: 6 }}>
            <KeyRound size={14} /> Provider Credential Rotation Pool
          </strong>
          <div className="gv-row" style={{ gap: 6 }}>
            <input
              className="gv-input gv-mono"
              style={{ width: 130 }}
              aria-label="Credential pool provider ID"
              placeholder="Provider ID"
              value={poolProvider}
              onChange={(e) => setPoolProvider(e.target.value)}
            />
            <button
              type="button"
              className="gv-btn"
              disabled={disabled || !poolProvider.trim()}
              onClick={async () => {
                const prov = poolProvider.trim();
                const req = hostGuard.capture();
                const res = await runRpc(
                  'providers.credentials.rotate',
                  () => callWithStepUp<{ readonly activeSlotId?: string | undefined }>('providers.credentials.rotate', {
                    providerId: prov,
                  }),
                ) as { readonly activeSlotId?: string | undefined } | undefined;
                if (res !== undefined && hostGuard.isCurrent(req)) {
                  const active = typeof res.activeSlotId === 'string' && res.activeSlotId ? res.activeSlotId : 'next';
                  onNotify?.(`Rotated ${prov} credential pool (active slot: ${active})`, 'success');
                }
              }}
            >
              <RotateCw size={12} /> Rotate Pool
            </button>
            <button
              type="button"
              className="gv-btn"
              disabled={disabled}
              onClick={() => void refreshSlots()}
            >
              <RefreshCw size={12} /> List Slots
            </button>
          </div>
        </div>

        {slots.length > 0 && (
          <div className="gv-dest-stack" style={{ gap: 6, marginBottom: 8 }}>
            {slots.map((slot) => (
              <div key={`${slot.providerId}:${slot.slotId}`} className="gv-row-between" style={{ fontSize: 12, gap: 6 }}>
                <div style={{ minWidth: 0 }}>
                  <strong>{slot.label}</strong> <code className="gv-mono">{slot.providerId}/{slot.slotId}</code>
                  <div className="gv-row-wrap" style={{ gap: 4, marginTop: 2 }}>
                    {slot.health && <span className="gv-pill">{slot.health}</span>}
                    {slot.priority !== undefined && <span className="gv-pill">p:{slot.priority}</span>}
                    {slot.failureCount !== undefined && slot.failureCount > 0 && (
                      <span className="gv-pill gv-pill-warn">fails:{slot.failureCount}</span>
                    )}
                  </div>
                </div>
                <div className="gv-row" style={{ gap: 4 }}>
                  <button
                    type="button"
                    className="gv-btn"
                    disabled={disabled}
                    onClick={() => void runRpc(
                      'providers.credentials.test',
                      () => callWithStepUp('providers.credentials.test', {
                        providerId: slot.providerId,
                        slotId: slot.slotId,
                      }),
                      `Tested credential slot ${slot.slotId}`,
                    )}
                  >
                    <TestTube2 size={12} /> Test
                  </button>
                  <button
                    type="button"
                    className="gv-btn"
                    disabled={disabled}
                    onClick={async () => {
                      const req = hostGuard.capture();
                      const res = await runRpc(
                        'providers.credentials.rotate',
                        () => callWithStepUp<{ readonly activeSlotId?: string | undefined }>('providers.credentials.rotate', {
                          providerId: slot.providerId,
                          slotId: slot.slotId,
                        }),
                      ) as { readonly activeSlotId?: string | undefined } | undefined;
                      if (res !== undefined && hostGuard.isCurrent(req)) {
                        const active = typeof res.activeSlotId === 'string' && res.activeSlotId ? res.activeSlotId : slot.slotId;
                        onNotify?.(`Active credential slot for ${slot.providerId}: ${active}`, 'success');
                      }
                    }}
                  >
                    <RotateCw size={12} /> Rotate
                  </button>
                  <button
                    type="button"
                    className="gv-btn gv-btn-danger"
                    disabled={disabled}
                    onClick={async () => {
                      const removed = await runRpc(
                        'providers.credentials.remove',
                        () => callWithStepUp('providers.credentials.remove', {
                          providerId: slot.providerId,
                          slotId: slot.slotId,
                        }),
                        `Removed credential slot ${slot.slotId}`,
                      );
                      if (removed !== undefined) {
                        setSlots((prev) => prev.filter((s) => !(s.providerId === slot.providerId && s.slotId === slot.slotId)));
                      }
                    }}
                  >
                    <Trash2 size={12} /> Remove
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="gv-row-wrap" style={{ gap: 6 }}>
          <input
            className="gv-input gv-mono"
            style={{ width: 120 }}
            aria-label="Credential slot ID"
            placeholder="Slot ID (e.g. backup-1)"
            value={slotId}
            onChange={(e) => setSlotId(e.target.value)}
          />
          <input
            className="gv-input"
            style={{ flex: 1 }}
            aria-label="Credential slot label"
            placeholder="Label"
            value={slotLabel}
            onChange={(e) => setSlotLabel(e.target.value)}
          />
          <input
            className="gv-input"
            type="number"
            style={{ width: 80 }}
            aria-label="Credential slot priority"
            placeholder="Priority"
            value={slotPriority}
            onChange={(e) => setSlotPriority(e.target.value)}
          />
        </div>
        <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
          <input
            className="gv-input"
            type="password"
            autoComplete="off"
            spellCheck={false}
            style={{ flex: 1 }}
            aria-label="Provider credential API key"
            placeholder="Enter API credential for vault pool slot..."
            value={slotSecret}
            onChange={(e) => setSlotSecret(e.target.value)}
          />
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            disabled={disabled || !poolProvider.trim() || !slotSecret}
            onClick={async () => {
              const req = hostGuard.capture();
              const secretToSend = slotSecret;
              setSlotSecret('');
              const parsedPriority = Number.parseInt(slotPriority, 10);
              const res = await runRpc(
                'providers.credentials.add',
                () => callWithStepUp('providers.credentials.add', {
                  providerId: poolProvider.trim(),
                  ...(slotId.trim() ? { slotId: slotId.trim() } : {}),
                  ...(slotLabel.trim() ? { label: slotLabel.trim() } : {}),
                  ...(Number.isFinite(parsedPriority) ? { priority: parsedPriority } : {}),
                  secret: secretToSend,
                }),
                `Added credential slot to ${poolProvider.trim()} pool`,
              );
              if (res !== undefined && hostGuard.isCurrent(req)) {
                setSlotId('');
                setSlotLabel('');
              }
            }}
          >
            <Plus size={12} /> Add Pool Slot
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
