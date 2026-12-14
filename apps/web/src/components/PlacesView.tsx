import { useEffect, useMemo, useRef, useState } from 'react';
import { Clock, Globe, KeyRound, MessageSquare, Plug, Power, Radio, Server, ShieldAlert, Smartphone, Trash2, Upload } from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { assessPairingOrigin, getDefaultPairingOrigin, savePairingOrigin } from '../lib/pairing-origin.ts';
import { sendTestPush, subscribeDevicePush, unsubscribeDevicePush } from '../lib/push-client.ts';
import { errMsg, isRpcNotFound } from '../lib/rpc-helpers.ts';
import { resolveTabDeepLink, type TabDeepLinkRequest } from '../lib/work-deeplink.ts';
import { InfraView } from './InfraView.tsx';
import { PhoneNodeView } from './PhoneNodeView.tsx';

export type PlacesTab = 'mcp' | 'secrets' | 'schedules' | 'channels' | 'remote' | 'phone' | 'power' | 'infra';

interface PowerStatusView {
  readonly active: boolean;
  readonly backend: string;
  readonly reason?: string | undefined;
  readonly powerSource?: 'ac' | 'battery' | 'ups' | 'unknown' | undefined;
  readonly blockedByBattery?: boolean | undefined;
  readonly leases?: ReadonlyArray<{
    readonly id: string;
    readonly reason: string;
    readonly source: string;
    readonly expiresAt: number;
  }> | undefined;
  readonly work?: {
    readonly held: boolean;
    readonly reasons?: readonly string[] | undefined;
  } | undefined;
  readonly keepAwake?: {
    readonly enabled: boolean;
    readonly held: boolean;
    readonly state: 'off' | 'held' | 'held-partial' | 'paused' | 'refused';
    readonly note: string | null;
  } | undefined;
}

export function PlacesView(props: {
  readonly client: GoodVibesClient | null;
  readonly state: ClientRuntimeState;
  readonly activeCwd?: string | undefined;
  readonly initialTab?: PlacesTab | TabDeepLinkRequest<PlacesTab> | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, state, activeCwd, initialTab, onNotify } = props;
  const { tab: requestedTab, seq: requestedSeq } = resolveTabDeepLink(initialTab);
  const [tab, setTab] = useState<PlacesTab>(requestedTab ?? 'mcp');
  const [disabledMod, setDisabledMod] = useState<string | null>(null);
  const [remoteReady, setRemoteReady] = useState(false);

  const [mcpServers, setMcpServers] = useState<Array<{ id: string; transport: string; toolCount: number; digest?: string }>>([]);
  const [mcpId, setMcpId] = useState('');
  const [mcpCmd, setMcpCmd] = useState('');
  const [mcpUrl, setMcpUrl] = useState('');

  const [secretKeys, setSecretKeys] = useState<Array<{ key: string; scope: string; updatedAt: number }>>([]);
  const [secKey, setSecKey] = useState('');
  const [secVal, setSecVal] = useState('');

  const [schedules, setSchedules] = useState<Array<{ id: string; name: string; cron: string; prompt: string; enabled: boolean }>>([]);
  const [schName, setSchName] = useState('');
  const [schCron, setSchCron] = useState('0 9 * * *');
  const [schPrompt, setSchPrompt] = useState('');

  const [channels, setChannels] = useState<Array<{ id: string; kind: string; label: string; target: string; enabled: boolean }>>([]);
  const [chKind, setChKind] = useState<'webhook' | 'slack' | 'discord' | 'telegram'>('webhook');
  const [chLabel, setChLabel] = useState('');
  const [chTarget, setChTarget] = useState('');

  const [pairingBaseOrigin, setPairingBaseOrigin] = useState<string>(getDefaultPairingOrigin);
  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [pairingQrSvg, setPairingQrSvg] = useState('');
  const [pairingUrl, setPairingUrl] = useState('');
  const [pairedDevices, setPairedDevices] = useState<Array<{ id: string; name: string; principalId: string; scopes: readonly string[]; revokedAt?: number }>>([]);
  const [pushDeviceId, setPushDeviceId] = useState('');
  const [pushEndpoint, setPushEndpoint] = useState('');
  const [powerStatus, setPowerStatus] = useState<PowerStatusView | null>(null);
  const [powerBusy, setPowerBusy] = useState(false);
  const loadGenRef = useRef(0);

  const pairingAssessment = useMemo(() => assessPairingOrigin(pairingBaseOrigin), [pairingBaseOrigin]);

  const loadTab = async (): Promise<void> => {
    if (!client) return;
    const targetTab = tab;
    const reqGen = ++loadGenRef.current;
    setDisabledMod(null);
    try {
      if (targetTab === 'mcp') {
        const res = await client.call<{ servers: typeof mcpServers }>('mcp.servers.list', {});
        if (reqGen !== loadGenRef.current) return;
        setMcpServers(res.servers ?? []);
      } else if (targetTab === 'secrets') {
        const res = await client.call<{ secrets: typeof secretKeys }>('secrets.list', {});
        if (reqGen !== loadGenRef.current) return;
        setSecretKeys(res.secrets ?? []);
      } else if (targetTab === 'schedules') {
        const res = await client.call<{ schedules: typeof schedules }>('schedules.list', {});
        if (reqGen !== loadGenRef.current) return;
        setSchedules(res.schedules ?? []);
      } else if (targetTab === 'channels') {
        const res = await client.call<{ profiles: typeof channels }>('channels.listProfiles', {});
        if (reqGen !== loadGenRef.current) return;
        setChannels(res.profiles ?? []);
      } else if (targetTab === 'power') {
        setPowerBusy(true);
        try {
          const res = await client.call<PowerStatusView>('power.status', {});
          if (reqGen !== loadGenRef.current) return;
          setPowerStatus(res);
        } finally {
          if (reqGen === loadGenRef.current) {
            setPowerBusy(false);
          }
        }
      } else if (targetTab === 'remote' || targetTab === 'phone') {
        setRemoteReady(false);
        const res = await client.call<{ devices: typeof pairedDevices }>('remote.listDevices', {});
        if (reqGen !== loadGenRef.current) return;
        setPairedDevices(res.devices ?? []);
        setRemoteReady(true);
      }
    } catch (err) {
      if (reqGen !== loadGenRef.current) return;
      const modMap: Partial<Record<PlacesTab, string>> = {
        schedules: 'mod-schedules',
        channels: 'mod-channels',
        remote: 'mod-remote-access',
        phone: 'mod-remote-access',
        power: 'mod-power',
      };
      if (isRpcNotFound(err) && modMap[targetTab]) setDisabledMod(modMap[targetTab]!);
      else onNotify(errMsg(err), 'error');
    }
  };

  useEffect(() => {
    if (requestedTab) setTab(requestedTab);
  }, [requestedTab, requestedSeq]);

  useEffect(() => {
    if (state.connection === 'connected') void loadTab();
    return () => {
      loadGenRef.current += 1;
      setPowerBusy(false);
    };
  }, [tab, state.connection, client]);

  const enableMod = async (modId: string): Promise<void> => {
    if (!client) return;
    try {
      await client.call('modules.setEnabled', { moduleId: modId, enabled: true });
      onNotify(`Enabled ${modId}`, 'success');
      await loadTab();
    } catch (err) {
      onNotify(errMsg(err), 'error');
    }
  };

  return (
    <div className="gv-dest-root">
      <div className="gv-dest-header">
        <div>
          <h2><Globe size={18} /> Places, Automation &amp; Infrastructure</h2>
          <div className="gv-muted">Out-of-process MCP servers, AES-256-GCM secrets, cron schedules, channels, remote pairing, and keep-awake.</div>
        </div>
        <div className="gv-row-wrap">
          {([
            ['mcp', 'MCP Plugins', Plug],
            ['secrets', 'Encrypted Secrets', KeyRound],
            ['schedules', 'Schedules', Clock],
            ['channels', 'Channels', MessageSquare],
            ['remote', 'Remote & Pairing', Radio],
            ['phone', 'Phone Node', Smartphone],
            ['power', 'Power Lock', Power],
            ['infra', 'Infra & Mesh', Server],
          ] as const).map(([id, label, Icon]) => (
            <button key={id} type="button" className={`gv-btn ${tab === id ? 'gv-btn-accent' : ''}`} onClick={() => setTab(id)}>
              <Icon size={13} /> {label}
            </button>
          ))}
        </div>
      </div>

      {disabledMod ? (
        <div className="gv-card">
          <strong>Module <code>{disabledMod}</code> is disabled.</strong>
          <button type="button" className="gv-btn gv-btn-accent" onClick={() => void enableMod(disabledMod)}>
            Enable {disabledMod}
          </button>
        </div>
      ) : (
        <>
          {tab === 'phone' && remoteReady && (
            <PhoneNodeView client={client} initialDevices={pairedDevices} onNotify={onNotify} />
          )}

          {tab === 'mcp' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Connect Out-of-Process MCP Server</strong>
                <input className="gv-input" placeholder="Server ID (e.g. filesystem)" value={mcpId} onChange={(e) => setMcpId(e.target.value)} />
                <input className="gv-input" placeholder="Stdio command (e.g. npx -y @modelcontextprotocol/server-memory)" value={mcpCmd} onChange={(e) => setMcpCmd(e.target.value)} />
                <input className="gv-input" placeholder="OR HTTP URL (https://...)" value={mcpUrl} onChange={(e) => setMcpUrl(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!mcpId.trim() || (!mcpCmd.trim() && !mcpUrl.trim())}
                  onClick={async () => {
                    if (!client) return;
                    try {
                      await client.call('mcp.servers.add', {
                        id: mcpId.trim(),
                        ...(mcpUrl.trim()
                          ? { transport: 'http', url: mcpUrl.trim() }
                          : { transport: 'stdio', command: mcpCmd.trim().split(/\s+/) }),
                      });
                      setMcpId('');
                      setMcpCmd('');
                      setMcpUrl('');
                      await loadTab();
                      onNotify('Connected MCP server & pinned tool digest', 'success');
                    } catch (err) {
                      onNotify(errMsg(err), 'error');
                    }
                  }}
                >
                  Connect MCP Server
                </button>
                <button
                  type="button"
                  className="gv-btn"
                  onClick={async () => {
                    if (!client) return;
                    try {
                      const res = await client.call<{ imported: string[]; warnings: string[] }>('mcp.servers.importProjectConfig', {
                        workspaceRoot: activeCwd || '.',
                      });
                      await loadTab();
                      onNotify(`Imported ${res.imported.length} server(s) from .mcp.json`, 'success');
                    } catch (err) {
                      onNotify(errMsg(err), 'error');
                    }
                  }}
                >
                  <Upload size={13} /> Import Workspace .mcp.json
                </button>
              </div>
              <div className="gv-card">
                <strong>Connected MCP Servers ({mcpServers.length})</strong>
                {mcpServers.map((s) => (
                  <div key={s.id} className="gv-row-between">
                    <div>
                      <strong>{s.id}</strong> ({s.transport}) · {s.toolCount} tools
                      {s.digest && <div className="gv-muted" style={{ fontSize: 11 }}>SHA-256: {s.digest.slice(0, 16)}…</div>}
                    </div>
                    <button
                      type="button"
                      className="gv-btn gv-btn-danger"
                      onClick={async () => {
                        if (!client) return;
                        try {
                          await client.call('mcp.servers.remove', { id: s.id });
                          await loadTab();
                        } catch (err) {
                          onNotify(errMsg(err), 'error');
                        }
                      }}
                    >
                      Disconnect
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'secrets' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Store Encrypted Secret (AES-256-GCM)</strong>
                <input className="gv-input" placeholder="Key (e.g. OPENAI_API_KEY, GITHUB_TOKEN)" value={secKey} onChange={(e) => setSecKey(e.target.value)} />
                <input className="gv-input" type="password" placeholder="Secret value (never displayed again)" value={secVal} onChange={(e) => setSecVal(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!secKey.trim() || !secVal.trim()}
                  onClick={async () => {
                    if (!client) return;
                    try {
                      await client.call('secrets.set', { key: secKey.trim(), value: secVal.trim() });
                      setSecKey('');
                      setSecVal('');
                      await loadTab();
                      onNotify('Encrypted and stored secret', 'success');
                    } catch (err) {
                      onNotify(errMsg(err), 'error');
                    }
                  }}
                >
                  Save Secret
                </button>
              </div>
              <div className="gv-card">
                <strong>Stored Keys ({secretKeys.length})</strong>
                {secretKeys.map((k) => (
                  <div key={k.key} className="gv-row-between">
                    <span><code>{k.key}</code> <span className="gv-pill">{k.scope}</span></span>
                    <button
                      type="button"
                      className="gv-icon-btn"
                      onClick={async () => {
                        if (!client) return;
                        try {
                          await client.call('secrets.delete', { key: k.key });
                          await loadTab();
                        } catch (err) {
                          onNotify(errMsg(err), 'error');
                        }
                      }}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'schedules' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Create Cron Schedule (UTC)</strong>
                <input className="gv-input" placeholder="Schedule name" value={schName} onChange={(e) => setSchName(e.target.value)} />
                <input className="gv-input gv-mono" placeholder="*/30 * * * *" value={schCron} onChange={(e) => setSchCron(e.target.value)} />
                <textarea className="gv-input" rows={2} placeholder="Prompt to run on schedule..." value={schPrompt} onChange={(e) => setSchPrompt(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!schName.trim() || !schPrompt.trim()}
                  onClick={async () => {
                    if (!client) return;
                    try {
                      await client.call('schedules.create', { name: schName.trim(), cron: schCron.trim(), prompt: schPrompt.trim() });
                      setSchName('');
                      setSchPrompt('');
                      await loadTab();
                      onNotify('Scheduled cron job', 'success');
                    } catch (err) {
                      onNotify(errMsg(err), 'error');
                    }
                  }}
                >
                  Create Schedule
                </button>
              </div>
              <div className="gv-card">
                <strong>Active Schedules ({schedules.length})</strong>
                {schedules.map((s) => (
                  <div key={s.id} className="gv-row-between">
                    <div>
                      <strong>{s.name}</strong> · <code>{s.cron}</code>
                      <div className="gv-muted" style={{ fontSize: 12 }}>{s.prompt}</div>
                    </div>
                    <input
                      type="checkbox"
                      checked={s.enabled}
                      onChange={async (e) => {
                        if (!client) return;
                        try {
                          await client.call('schedules.toggle', { id: s.id, enabled: e.target.checked });
                          await loadTab();
                        } catch (err) {
                          onNotify(errMsg(err), 'error');
                        }
                      }}
                    />
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'channels' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Add Messaging Channel</strong>
                <select className="gv-select" value={chKind} onChange={(e) => setChKind(e.target.value as typeof chKind)}>
                  <option value="webhook">Webhook</option>
                  <option value="slack">Slack</option>
                  <option value="discord">Discord</option>
                  <option value="telegram">Telegram</option>
                </select>
                <input className="gv-input" placeholder="Channel label" value={chLabel} onChange={(e) => setChLabel(e.target.value)} />
                <input className="gv-input" placeholder="https://..." value={chTarget} onChange={(e) => setChTarget(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!chLabel.trim() || !chTarget.trim()}
                  onClick={async () => {
                    if (!client) return;
                    try {
                      await client.call('channels.upsertProfile', { kind: chKind, label: chLabel.trim(), target: chTarget.trim() });
                      setChLabel('');
                      setChTarget('');
                      await loadTab();
                      onNotify('Saved channel profile', 'success');
                    } catch (err) {
                      onNotify(errMsg(err), 'error');
                    }
                  }}
                >
                  Save Channel
                </button>
              </div>
              <div className="gv-card">
                <strong>Configured Channels ({channels.length})</strong>
                {channels.map((c) => (
                  <div key={c.id} className="gv-row-between">
                    <div>
                      <strong>{c.label}</strong> ({c.kind})
                      <div className="gv-muted" style={{ fontSize: 11 }}>{c.target}</div>
                    </div>
                    <span className="gv-pill">{c.enabled ? 'enabled' : 'disabled'}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'remote' && remoteReady && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Remote Device Pairing</strong>
                <p className="gv-muted">Issue a short-lived, single-use pairing code to connect a remote mobile or companion client safely.</p>
                <label className="gv-muted" style={{ fontSize: 11 }}>
                  Reachable Daemon Origin (Tailscale HTTPS, Cloudflare Tunnel, or LAN URL)
                  <input
                    className="gv-input"
                    style={{ marginTop: 4 }}
                    aria-label="Remote pairing base origin URL"
                    placeholder="https://my-box.tailnet.ts.net"
                    value={pairingBaseOrigin}
                    onChange={(e) => setPairingBaseOrigin(e.target.value)}
                  />
                </label>
                {pairingAssessment.warning && (
                  <div className="gv-banner-warn" style={{ fontSize: 11 }}>
                    <ShieldAlert size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
                    {pairingAssessment.warning}
                  </div>
                )}
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={pairingAssessment.posture === 'invalid'}
                  onClick={async () => {
                    if (!client) return;
                    const assessment = assessPairingOrigin(pairingBaseOrigin);
                    if (assessment.posture === 'invalid') {
                      onNotify(assessment.warning ?? 'Enter a valid http:// or https:// pairing origin', 'error');
                      return;
                    }
                    const effectiveOrigin = savePairingOrigin(assessment.origin) ?? assessment.origin;
                    try {
                      try {
                        const qr = await client.call<{ code: string; url: string; svg: string }>('remote.pairingQr', {
                          baseUrl: effectiveOrigin,
                          ttlMs: 300_000,
                        });
                        setPairingCode(qr.code);
                        setPairingUrl(qr.url);
                        setPairingQrSvg(qr.svg);
                      } catch {
                        const res = await client.call<{ code: string }>('remote.createPairingCode', { ttlMs: 300_000 });
                        setPairingCode(res.code);
                        setPairingQrSvg('');
                        setPairingUrl('');
                      }
                      onNotify('Issued 5-minute single-use pairing code', 'success');
                    } catch (err) {
                      onNotify(errMsg(err), 'error');
                    }
                  }}
                >
                  Generate Pairing Code &amp; QR
                </button>
                {pairingCode && (
                  <div className="gv-dest-stack" style={{ alignItems: 'center' }}>
                    <pre className="gv-code" style={{ fontSize: 18, letterSpacing: '0.15em', textAlign: 'center', width: '100%' }}>{pairingCode}</pre>
                    {pairingQrSvg && (
                      <img
                        src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(pairingQrSvg)}`}
                        alt="Pairing QR Code"
                        style={{ width: 180, height: 180, borderRadius: 8, background: '#fff', padding: 6 }}
                      />
                    )}
                    {pairingUrl && <div className="gv-muted gv-mono" style={{ fontSize: 11, wordBreak: 'break-all' }}>{pairingUrl}</div>}
                  </div>
                )}

                <div className="gv-section-label">Register HTTPS / Browser Web Push</div>
                <input className="gv-input" placeholder="Device ID (from Paired Devices)" value={pushDeviceId} onChange={(e) => setPushDeviceId(e.target.value)} />
                <div className="gv-row-wrap">
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    disabled={!pushDeviceId.trim()}
                    onClick={async () => {
                      if (!client) return;
                      try {
                        const res = await subscribeDevicePush(client, pushDeviceId.trim());
                        onNotify(
                          res.rotated
                            ? 'Rotated VAPID key and subscribed this browser to Web Push'
                            : 'Subscribed this browser to encrypted VAPID Web Push',
                          'success',
                        );
                      } catch (err) {
                        onNotify(errMsg(err), 'error');
                      }
                    }}
                  >
                    Subscribe This Browser (VAPID)
                  </button>
                  <button
                    type="button"
                    className="gv-btn"
                    disabled={!pushDeviceId.trim()}
                    onClick={async () => {
                      if (!client) return;
                      try {
                        await sendTestPush(client, pushDeviceId.trim());
                        onNotify('Sent test Web Push notification', 'success');
                      } catch (err) {
                        onNotify(errMsg(err), 'error');
                      }
                    }}
                  >
                    Test Push
                  </button>
                  <button
                    type="button"
                    className="gv-btn gv-btn-danger"
                    onClick={async () => {
                      await unsubscribeDevicePush(client, pushDeviceId.trim() || undefined);
                      onNotify('Unsubscribed browser from Web Push', 'info');
                    }}
                  >
                    Unsubscribe
                  </button>
                </div>
                <input className="gv-input" placeholder="OR manual HTTPS endpoint (https://push.example.com/hook)" value={pushEndpoint} onChange={(e) => setPushEndpoint(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn"
                  disabled={!pushDeviceId.trim() || !pushEndpoint.trim()}
                  onClick={async () => {
                    if (!client) return;
                    try {
                      await client.call('remote.registerPush', { deviceId: pushDeviceId.trim(), endpoint: pushEndpoint.trim() });
                      setPushEndpoint('');
                      onNotify('Registered push notification endpoint', 'success');
                    } catch (err) { onNotify(errMsg(err), 'error'); }
                  }}
                >
                  Register Manual Endpoint
                </button>
              </div>

              <div className="gv-card">
                <strong>Paired Devices ({pairedDevices.length})</strong>
                {pairedDevices.length === 0 ? (
                  <div className="gv-muted" style={{ fontSize: 12 }}>No paired remote devices yet.</div>
                ) : (
                  pairedDevices.map((d) => (
                    <div key={d.id} className="gv-row-between" style={{ fontSize: 12 }}>
                      <div>
                        <strong>{d.name}</strong> <code>({d.id})</code>
                        <div className="gv-muted" style={{ fontSize: 11 }}>Scopes: {d.scopes.join(', ')}</div>
                      </div>
                      {d.revokedAt ? (
                        <span className="gv-pill">revoked</span>
                      ) : (
                        <button
                          type="button"
                          className="gv-btn gv-btn-danger"
                          onClick={async () => {
                            if (!client) return;
                            try {
                              await client.call('remote.revokeDevice', { deviceId: d.id });
                              await loadTab();
                              onNotify(`Revoked ${d.name}`, 'info');
                            } catch (err) { onNotify(errMsg(err), 'error'); }
                          }}
                        >
                          Revoke
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {tab === 'infra' && (
            <InfraView client={client} state={state} onNotify={onNotify} />
          )}

          {tab === 'power' && (() => {
            const activeLeases = powerStatus?.leases ?? [];
            const hasActiveLeases = activeLeases.length > 0;
            const keepAwakeState = powerStatus?.keepAwake?.state ?? (powerStatus?.active ? 'held' : 'off');
            const keepAwakeNote = powerStatus?.keepAwake?.note ?? null;
            const workHeld = powerStatus?.work?.held === true;
            const powerSource = powerStatus?.powerSource ?? 'unknown';
            const disconnected = !client || state.connection !== 'connected';
            return (
              <div className="gv-card" style={{ maxWidth: 560 }}>
                <strong>OS Keep-Awake Sleep Inhibitor</strong>
                <div className="gv-row-between">
                  <span>
                    Status: <strong>{powerStatus?.active ? 'Awake Lock Active' : 'Inactive'}</strong> ({powerStatus?.backend ?? 'none'})
                  </span>
                  <button
                    type="button"
                    className={`gv-btn ${hasActiveLeases ? 'gv-btn-danger' : 'gv-btn-accent'}`}
                    disabled={powerBusy || disconnected}
                    onClick={async () => {
                      if (!client || powerBusy || state.connection !== 'connected') return;
                      const opGen = ++loadGenRef.current;
                      setPowerBusy(true);
                      try {
                        const res = hasActiveLeases
                          ? await client.call<{ released: number; status: PowerStatusView }>('power.keepAwake.release', { all: true })
                          : await client.call<{ status: PowerStatusView }>('power.keepAwake.acquire', { reason: 'GoodVibes WebUI keep-awake', source: 'webui' });
                        if (opGen !== loadGenRef.current) return;
                        setPowerStatus(res.status);
                      } catch (err) {
                        if (opGen !== loadGenRef.current) return;
                        onNotify(errMsg(err), 'error');
                      } finally {
                        if (opGen === loadGenRef.current) {
                          setPowerBusy(false);
                        }
                      }
                    }}
                  >
                    {hasActiveLeases ? `Release Lease (${activeLeases.length})` : 'Keep Machine Awake'}
                  </button>
                </div>
                <div className="gv-row-wrap" style={{ fontSize: 12, gap: 8 }}>
                  <span className="gv-pill">keep-awake: {keepAwakeState}</span>
                  <span className="gv-pill">leases: {activeLeases.length}</span>
                  <span className="gv-pill">work lock: {workHeld ? 'held' : 'idle'}</span>
                  <span className="gv-pill">power: {powerSource}</span>
                  {powerStatus?.blockedByBattery && (
                    <span className="gv-pill">paused on battery</span>
                  )}
                </div>
                {keepAwakeNote && (
                  <div className="gv-banner-warn" style={{ fontSize: 12 }}>
                    <ShieldAlert size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
                    {keepAwakeNote}
                  </div>
                )}
              </div>
            );
          })()}
        </>
      )}
    </div>
  );
}
