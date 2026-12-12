import { useEffect, useState } from 'react';
import { Clock, Globe, KeyRound, MessageSquare, Plug, Power, Radio, Server, Smartphone, Trash2, Upload } from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { errMsg, isRpcNotFound } from '../lib/rpc-helpers.ts';
import { InfraView } from './InfraView.tsx';
import { PhoneNodeView } from './PhoneNodeView.tsx';

export type PlacesTab = 'mcp' | 'secrets' | 'schedules' | 'channels' | 'remote' | 'phone' | 'power' | 'infra';

export function PlacesView(props: {
  readonly client: GoodVibesClient | null;
  readonly state: ClientRuntimeState;
  readonly activeCwd?: string | undefined;
  readonly initialTab?: PlacesTab | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, state, activeCwd, initialTab, onNotify } = props;
  const [tab, setTab] = useState<PlacesTab>(initialTab ?? 'mcp');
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

  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [pairingQrSvg, setPairingQrSvg] = useState('');
  const [pairingUrl, setPairingUrl] = useState('');
  const [pairedDevices, setPairedDevices] = useState<Array<{ id: string; name: string; principalId: string; scopes: readonly string[]; revokedAt?: number }>>([]);
  const [pushDeviceId, setPushDeviceId] = useState('');
  const [pushEndpoint, setPushEndpoint] = useState('');
  const [powerStatus, setPowerStatus] = useState<{ active: boolean; backend: string; reason?: string } | null>(null);

  const loadTab = async (): Promise<void> => {
    if (!client) return;
    setDisabledMod(null);
    try {
      if (tab === 'mcp') {
        const res = await client.call<{ servers: typeof mcpServers }>('mcp.servers.list', {});
        setMcpServers(res.servers ?? []);
      } else if (tab === 'secrets') {
        const res = await client.call<{ secrets: typeof secretKeys }>('secrets.list', {});
        setSecretKeys(res.secrets ?? []);
      } else if (tab === 'schedules') {
        const res = await client.call<{ schedules: typeof schedules }>('schedules.list', {});
        setSchedules(res.schedules ?? []);
      } else if (tab === 'channels') {
        const res = await client.call<{ profiles: typeof channels }>('channels.listProfiles', {});
        setChannels(res.profiles ?? []);
      } else if (tab === 'power') {
        const res = await client.call<{ active: boolean; backend: string; reason?: string }>('power.status', {});
        setPowerStatus(res);
      } else if (tab === 'remote' || tab === 'phone') {
        setRemoteReady(false);
        const res = await client.call<{ devices: typeof pairedDevices }>('remote.listDevices', {});
        setPairedDevices(res.devices ?? []);
        setRemoteReady(true);
      }
    } catch (err) {
      const modMap: Partial<Record<PlacesTab, string>> = {
        schedules: 'mod-schedules',
        channels: 'mod-channels',
        remote: 'mod-remote-access',
        phone: 'mod-remote-access',
        power: 'mod-power',
      };
      if (isRpcNotFound(err) && modMap[tab]) setDisabledMod(modMap[tab]!);
      else onNotify(errMsg(err), 'error');
    }
  };

  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    if (state.connection === 'connected') void loadTab();
  }, [tab, state.connection]);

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
            <PhoneNodeView client={client} onNotify={onNotify} />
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

          {tab === 'remote' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Remote Device Pairing</strong>
                <p className="gv-muted">Issue a short-lived, single-use pairing code to connect a remote mobile or companion client safely.</p>
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  onClick={async () => {
                    if (!client) return;
                    try {
                      const baseOrigin = window.location.origin.startsWith('http') ? window.location.origin : 'http://127.0.0.1:4878';
                      try {
                        const qr = await client.call<{ code: string; url: string; svg: string }>('remote.pairingQr', {
                          baseUrl: baseOrigin,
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
                      if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
                        onNotify('Browser Web Push is not supported in this context', 'error');
                        return;
                      }
                      try {
                        const perm = await Notification.requestPermission();
                        if (perm !== 'granted') {
                          onNotify('Notification permission was not granted', 'error');
                          return;
                        }
                        let reg = await navigator.serviceWorker.getRegistration();
                        if (!reg) {
                          reg = await navigator.serviceWorker.register('/sw.js');
                        }
                        if (!reg?.pushManager) {
                          onNotify('Service Worker registration is unavailable for Web Push', 'error');
                          return;
                        }
                        const { publicKeyBase64Url } = await client.call<{ publicKeyBase64Url: string }>('remote.vapidKey', {});
                        const b64 = publicKeyBase64Url.replace(/-/g, '+').replace(/_/g, '/');
                        const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
                        const bin = atob(padded);
                        const keyBytes = new Uint8Array(bin.length);
                        for (let i = 0; i < bin.length; i += 1) keyBytes[i] = bin.charCodeAt(i);
                        const existingSub = await reg.pushManager.getSubscription();
                        if (existingSub) {
                          const existingKey = existingSub.options.applicationServerKey;
                          const existingBytes = existingKey ? new Uint8Array(existingKey) : null;
                          const sameKey = Boolean(
                            existingBytes
                            && existingBytes.length === keyBytes.length
                            && existingBytes.every((v, idx) => v === keyBytes[idx]),
                          );
                          if (!sameKey) {
                            await existingSub.unsubscribe().catch(() => {});
                          }
                        }
                        const sub = await reg.pushManager.subscribe({
                          userVisibleOnly: true,
                          applicationServerKey: keyBytes,
                        });
                        const subJson = sub.toJSON();
                        const p256dh = subJson.keys?.p256dh;
                        const auth = subJson.keys?.auth;
                        await client.call('remote.registerPush', {
                          deviceId: pushDeviceId.trim(),
                          endpoint: sub.endpoint,
                          ...(p256dh && auth ? { p256dh, auth } : {}),
                        });
                        onNotify('Subscribed this browser to encrypted VAPID Web Push', 'success');
                      } catch (err) {
                        onNotify(errMsg(err), 'error');
                      }
                    }}
                  >
                    Subscribe This Browser (VAPID)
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

          {tab === 'power' && (
            <div className="gv-card" style={{ maxWidth: 520 }}>
              <strong>OS Keep-Awake Sleep Inhibitor</strong>
              <div className="gv-row-between">
                <span>Status: <strong>{powerStatus?.active ? 'Awake Lock Active' : 'Inactive'}</strong> ({powerStatus?.backend ?? 'none'})</span>
                <button
                  type="button"
                  className={`gv-btn ${powerStatus?.active ? 'gv-btn-danger' : 'gv-btn-accent'}`}
                  onClick={async () => {
                    if (!client) return;
                    try {
                      const res = powerStatus?.active
                        ? await client.call<{ active: boolean; backend: string }>('power.release', {})
                        : await client.call<{ active: boolean; backend: string }>('power.acquire', { reason: 'GoodVibes WebUI keep-awake' });
                      setPowerStatus(res);
                    } catch (err) {
                      onNotify(errMsg(err), 'error');
                    }
                  }}
                >
                  {powerStatus?.active ? 'Release Lock' : 'Keep Machine Awake'}
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
