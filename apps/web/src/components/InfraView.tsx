import { useEffect, useRef, useState } from 'react';
import {
  Cloud,
  Globe,
  KeyRound,
  Link2,
  Mic,
  Network,
  Server,
  Terminal,
  Trash2,
} from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { PERMISSION_MODES, type PermissionMode } from '@goodvibes/contracts';
import { errMsg, isRpcNotFound } from '../lib/rpc-helpers.ts';

export type InfraSubTab =
  | 'browser'
  | 'voice'
  | 'tailscale'
  | 'cloudflare'
  | 'ssh'
  | 'peers'
  | 'cluster'
  | 'onepassword';

const INFRA_MOD: Record<InfraSubTab, string> = {
  browser: 'mod-browser',
  voice: 'mod-voice',
  tailscale: 'mod-tailscale',
  cloudflare: 'mod-cloudflare',
  ssh: 'mod-ssh',
  peers: 'mod-peer-links',
  cluster: 'mod-cluster',
  onepassword: 'secrets-1password',
};

export function InfraView(props: {
  readonly client: GoodVibesClient | null;
  readonly state: ClientRuntimeState;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, state, onNotify } = props;
  const [tab, setTab] = useState<InfraSubTab>('browser');
  const [disabledMod, setDisabledMod] = useState<string | null>(null);

  // Browser
  const [browserUrl, setBrowserUrl] = useState('');
  const [pages, setPages] = useState<Array<{ pageId: string; url: string; title: string; textExcerpt: string }>>([]);

  // Voice
  const [voiceProviders, setVoiceProviders] = useState<Array<{ id: string; supportsStt: boolean; supportsTts: boolean; available: boolean }>>([]);
  const [ttsText, setTtsText] = useState('');
  const [ttsProvider, setTtsProvider] = useState('');
  const [ttsVoice, setTtsVoice] = useState('alloy');

  // Tailscale
  const [tsStatus, setTsStatus] = useState<{
    backendState?: string;
    self?: { online?: boolean; dnsName?: string; tailscaleIps?: string[] };
  } | null>(null);
  const [tsPeers, setTsPeers] = useState<Array<{ hostName?: string; dnsName?: string; online?: boolean }>>([]);
  const [tsPort, setTsPort] = useState('4878');

  // Cloudflare
  const [cfAccountId, setCfAccountId] = useState('');
  const [cfTunnels, setCfTunnels] = useState<Array<{ id: string; name: string; status: string }>>([]);
  const [cfTunnelName, setCfTunnelName] = useState('');

  // SSH
  const [sshHosts, setSshHosts] = useState<Array<{ id: string; label: string; host: string; port: number; username: string }>>([]);
  const [sshLabel, setSshLabel] = useState('');
  const [sshHost, setSshHost] = useState('');
  const [sshUser, setSshUser] = useState('');
  const [sshCmdHostId, setSshCmdHostId] = useState('');
  const [sshCmd, setSshCmd] = useState('');
  const [sshOut, setSshOut] = useState('');

  // Peer Links
  const [peers, setPeers] = useState<Array<{ id: string; label: string; url: string; modeCeiling: string; enabled: boolean }>>([]);
  const [peerLabel, setPeerLabel] = useState('');
  const [peerUrl, setPeerUrl] = useState('');
  const [peerOrigin, setPeerOrigin] = useState('');
  const [peerCeiling, setPeerCeiling] = useState<PermissionMode>('ask');
  const [issuedPeerToken, setIssuedPeerToken] = useState('');

  // Cluster
  const [nodes, setNodes] = useState<Array<{ id: string; label: string; endpoint: string; loadScore: number; draining: boolean; online: boolean }>>([]);
  const [nodeLabel, setNodeLabel] = useState('');
  const [nodeEndpoint, setNodeEndpoint] = useState('');
  const [nodeCaps, setNodeCaps] = useState('gpu,linux');

  // 1Password
  const [opVault, setOpVault] = useState('');
  const [opItems, setOpItems] = useState<Array<{ id: string; title: string; category?: string }>>([]);
  const [opRef, setOpRef] = useState('');
  const [opRefStatus, setOpRefStatus] = useState('');
  const loadGenRef = useRef(0);
  const activeAudioRef = useRef<HTMLAudioElement | null>(null);
  const mountedRef = useRef(true);

  const stopActiveAudio = (): void => {
    if (activeAudioRef.current) {
      try {
        activeAudioRef.current.pause();
        activeAudioRef.current.src = '';
      } catch {
        // ignore audio cleanup failures
      }
      activeAudioRef.current = null;
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopActiveAudio();
    };
  }, []);

  const loadTab = async (): Promise<void> => {
    if (!client) return;
    const targetTab = tab;
    const reqGen = ++loadGenRef.current;
    setDisabledMod(null);
    try {
      if (targetTab === 'browser') {
        const res = await client.call<{ pages: typeof pages }>('browser.list', {});
        if (reqGen !== loadGenRef.current) return;
        setPages(res.pages ?? []);
      } else if (targetTab === 'voice') {
        const res = await client.call<{ providers: typeof voiceProviders }>('voice.providers', {});
        if (reqGen !== loadGenRef.current) return;
        setVoiceProviders(res.providers ?? []);
      } else if (targetTab === 'tailscale') {
        const st = await client.call<NonNullable<typeof tsStatus>>('tailscale.status', {});
        if (reqGen !== loadGenRef.current) return;
        setTsStatus(st);
        const pr = await client.call<{ peers: typeof tsPeers }>('tailscale.peers', {}).catch(() => ({ peers: [] }));
        if (reqGen !== loadGenRef.current) return;
        setTsPeers(pr.peers ?? []);
      } else if (targetTab === 'cloudflare') {
        const mods = await client.call<{ modules: Array<{ id: string; enabled: boolean }> }>('modules.list', {});
        if (reqGen !== loadGenRef.current) return;
        if (!mods.modules.find((m) => m.id === 'mod-cloudflare')?.enabled) setDisabledMod('mod-cloudflare');
      } else if (targetTab === 'ssh') {
        const res = await client.call<{ hosts: typeof sshHosts }>('ssh.hosts.list', {});
        if (reqGen !== loadGenRef.current) return;
        setSshHosts(res.hosts ?? []);
        if (!sshCmdHostId && res.hosts?.[0]) setSshCmdHostId(res.hosts[0].id);
      } else if (targetTab === 'peers') {
        const res = await client.call<{ links: typeof peers }>('peers.listLinks', {});
        if (reqGen !== loadGenRef.current) return;
        setPeers(res.links ?? []);
      } else if (targetTab === 'cluster') {
        const res = await client.call<{ nodes: typeof nodes }>('cluster.listNodes', {});
        if (reqGen !== loadGenRef.current) return;
        setNodes(res.nodes ?? []);
      } else if (targetTab === 'onepassword') {
        const mods = await client.call<{ modules: Array<{ id: string; enabled: boolean }> }>('modules.list', {});
        if (reqGen !== loadGenRef.current) return;
        if (!mods.modules.find((m) => m.id === 'secrets-1password')?.enabled) setDisabledMod('secrets-1password');
      }
    } catch (err) {
      if (reqGen !== loadGenRef.current) return;
      if (isRpcNotFound(err)) setDisabledMod(INFRA_MOD[targetTab]);
      else onNotify(errMsg(err), 'error');
    }
  };

  useEffect(() => {
    if (state.connection === 'connected') void loadTab();
    return () => {
      loadGenRef.current += 1;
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
    <div className="gv-dest-stack">
      <div className="gv-row-wrap">
        {([
          ['browser', 'Browser', Globe],
          ['voice', 'Voice', Mic],
          ['tailscale', 'Tailscale', Network],
          ['cloudflare', 'Cloudflare', Cloud],
          ['ssh', 'SSH Hosts', Terminal],
          ['peers', 'Peer Links', Link2],
          ['cluster', 'Cluster', Server],
          ['onepassword', '1Password', KeyRound],
        ] as const).map(([id, label, Icon]) => (
          <button key={id} type="button" className={`gv-btn ${tab === id ? 'gv-btn-accent' : ''}`} onClick={() => setTab(id)}>
            <Icon size={13} /> {label}
          </button>
        ))}
      </div>

      {disabledMod ? (
        <div className="gv-card">
          <strong>Module <code>{disabledMod}</code> is disabled.</strong>
          <p className="gv-muted">Enable it live to activate its UI, RPCs, and agent tools.</p>
          <button type="button" className="gv-btn gv-btn-accent" onClick={() => void enableMod(disabledMod)}>
            Enable {disabledMod}
          </button>
        </div>
      ) : (
        <>
          {tab === 'browser' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>SSRF-Safe Browser Session</strong>
                <div className="gv-row">
                  <input className="gv-input" style={{ flex: 1 }} placeholder="https://example.com" value={browserUrl} onChange={(e) => setBrowserUrl(e.target.value)} />
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    disabled={!browserUrl.trim()}
                    onClick={async () => {
                      if (!client) return;
                      try {
                        await client.call('browser.open', { url: browserUrl.trim() });
                        setBrowserUrl('');
                        await loadTab();
                        onNotify('Opened browser page', 'success');
                      } catch (err) { onNotify(errMsg(err), 'error'); }
                    }}
                  >
                    Open
                  </button>
                </div>
              </div>
              <div className="gv-card">
                <strong>Open Pages ({pages.length})</strong>
                {pages.map((p) => (
                  <div key={p.pageId} className="gv-card">
                    <div className="gv-row-between">
                      <strong>{p.title}</strong>
                      <button type="button" className="gv-icon-btn" onClick={() => void client?.call('browser.close', { pageId: p.pageId }).then(loadTab).catch((e) => onNotify(errMsg(e), 'error'))}>
                        <Trash2 size={13} />
                      </button>
                    </div>
                    <div className="gv-muted" style={{ fontSize: 11 }}>{p.url}</div>
                    <div style={{ fontSize: 12 }}>{p.textExcerpt.slice(0, 220)}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'voice' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Voice Runtimes (STT / TTS)</strong>
                {voiceProviders.map((v) => (
                  <div key={v.id} className="gv-row-between">
                    <span><strong>{v.id}</strong> ({v.supportsStt ? 'STT' : ''}{v.supportsStt && v.supportsTts ? '/' : ''}{v.supportsTts ? 'TTS' : ''})</span>
                    <span className={`gv-pill ${v.available ? 'gv-pill-ok' : ''}`}>{v.available ? 'ready' : 'unconfigured'}</span>
                  </div>
                ))}
              </div>
              <div className="gv-card">
                <strong>Test Speech Synthesis (TTS)</strong>
                <div className="gv-row">
                  <select className="gv-select" value={ttsProvider} onChange={(e) => setTtsProvider(e.target.value)}>
                    <option value="">Auto provider</option>
                    {voiceProviders.filter((v) => v.supportsTts).map((v) => (
                      <option key={v.id} value={v.id}>{v.id}</option>
                    ))}
                  </select>
                  <input className="gv-input" style={{ width: 130 }} placeholder="Voice (alloy)" value={ttsVoice} onChange={(e) => setTtsVoice(e.target.value)} />
                </div>
                <input className="gv-input" placeholder="Text to synthesize..." value={ttsText} onChange={(e) => setTtsText(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!ttsText.trim()}
                  onClick={async () => {
                    if (!client) return;
                    try {
                      const res = await client.call<{ mimeType: string; audioBase64: string }>('voice.synthesize', {
                        text: ttsText.trim(),
                        ...(ttsProvider ? { provider: ttsProvider } : {}),
                        ...(ttsVoice.trim() ? { voice: ttsVoice.trim() } : {}),
                      });
                      if (!mountedRef.current) return;
                      stopActiveAudio();
                      const audio = new Audio(`data:${res.mimeType};base64,${res.audioBase64}`);
                      activeAudioRef.current = audio;
                      audio.onended = () => {
                        if (activeAudioRef.current === audio) activeAudioRef.current = null;
                      };
                      await audio.play();
                      if (mountedRef.current) {
                        onNotify('Played synthesized speech', 'success');
                      }
                    } catch (err) {
                      if (mountedRef.current) onNotify(errMsg(err), 'error');
                    }
                  }}
                >
                  Synthesize &amp; Play
                </button>
              </div>
            </div>
          )}

          {tab === 'tailscale' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Tailscale Status</strong>
                <div className="gv-muted" style={{ fontSize: 12 }}>
                  State: {tsStatus?.backendState ?? 'unknown'} · Online: {String(Boolean(tsStatus?.self?.online))} · DNS: {tsStatus?.self?.dnsName ?? '—'}
                </div>
                <div className="gv-row">
                  <input className="gv-input" style={{ width: 90 }} value={tsPort} onChange={(e) => setTsPort(e.target.value)} />
                  <button type="button" className="gv-btn gv-btn-accent" onClick={() => void client?.call('tailscale.serveEnable', { port: Number(tsPort) || 4878 }).then(() => onNotify('Enabled Tailscale Serve', 'success')).catch((e) => onNotify(errMsg(e), 'error'))}>
                    Enable Serve
                  </button>
                  <button type="button" className="gv-btn gv-btn-danger" onClick={() => void client?.call('tailscale.serveDisable', {}).then(() => onNotify('Disabled Tailscale Serve', 'info')).catch((e) => onNotify(errMsg(e), 'error'))}>
                    Disable Serve
                  </button>
                </div>
              </div>
              <div className="gv-card">
                <strong>Tailnet Peers ({tsPeers.length})</strong>
                {tsPeers.map((p, i) => (
                  <div key={i} className="gv-row-between" style={{ fontSize: 12 }}>
                    <span>{p.hostName ?? p.dnsName ?? 'peer'}</span>
                    <span className="gv-pill">{p.online ? 'online' : 'offline'}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'cloudflare' && (
            <div className="gv-card">
              <strong>Cloudflare Tunnels</strong>
              <div className="gv-row">
                <input className="gv-input" style={{ flex: 1 }} placeholder="Account ID" value={cfAccountId} onChange={(e) => setCfAccountId(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn"
                  disabled={!cfAccountId.trim()}
                  onClick={async () => {
                    if (!client) return;
                    try {
                      const res = await client.call<{ tunnels: typeof cfTunnels }>('cloudflare.tunnels.list', { accountId: cfAccountId.trim() });
                      setCfTunnels(res.tunnels ?? []);
                    } catch (err) { onNotify(errMsg(err), 'error'); }
                  }}
                >
                  Load Tunnels
                </button>
              </div>
              <div className="gv-row">
                <input className="gv-input" style={{ flex: 1 }} placeholder="New tunnel name" value={cfTunnelName} onChange={(e) => setCfTunnelName(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!cfAccountId.trim() || !cfTunnelName.trim()}
                  onClick={async () => {
                    if (!client) return;
                    try {
                      await client.call('cloudflare.tunnels.create', { accountId: cfAccountId.trim(), name: cfTunnelName.trim() });
                      setCfTunnelName('');
                      onNotify('Created Cloudflare tunnel', 'success');
                    } catch (err) { onNotify(errMsg(err), 'error'); }
                  }}
                >
                  Create Tunnel
                </button>
              </div>
              {cfTunnels.map((t) => (
                <div key={t.id} className="gv-row-between" style={{ fontSize: 12 }}>
                  <span><strong>{t.name}</strong> ({t.id})</span>
                  <span className="gv-pill">{t.status}</span>
                </div>
              ))}
            </div>
          )}

          {tab === 'ssh' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Register SSH Host</strong>
                <input className="gv-input" placeholder="Label" value={sshLabel} onChange={(e) => setSshLabel(e.target.value)} />
                <input className="gv-input" placeholder="Host / IP" value={sshHost} onChange={(e) => setSshHost(e.target.value)} />
                <input className="gv-input" placeholder="Username" value={sshUser} onChange={(e) => setSshUser(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!sshLabel.trim() || !sshHost.trim() || !sshUser.trim()}
                  onClick={async () => {
                    if (!client) return;
                    try {
                      await client.call('ssh.hosts.upsert', { label: sshLabel.trim(), host: sshHost.trim(), username: sshUser.trim() });
                      setSshLabel(''); setSshHost(''); setSshUser('');
                      await loadTab();
                      onNotify('Saved SSH host', 'success');
                    } catch (err) { onNotify(errMsg(err), 'error'); }
                  }}
                >
                  Save Host
                </button>
              </div>
              <div className="gv-card">
                <strong>SSH Hosts ({sshHosts.length}) &amp; Remote Command</strong>
                {sshHosts.map((h) => (
                  <div key={h.id} className="gv-row-between" style={{ fontSize: 12 }}>
                    <span><strong>{h.label}</strong> ({h.username}@{h.host}:{h.port})</span>
                    <button type="button" className="gv-icon-btn" onClick={() => void client?.call('ssh.hosts.delete', { id: h.id }).then(loadTab).catch((e) => onNotify(errMsg(e), 'error'))}>
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
                {sshHosts.length > 0 && (
                  <>
                    <div className="gv-row">
                      <select className="gv-select" value={sshCmdHostId} onChange={(e) => setSshCmdHostId(e.target.value)}>
                        {sshHosts.map((h) => <option key={h.id} value={h.id}>{h.label}</option>)}
                      </select>
                      <input className="gv-input gv-mono" style={{ flex: 1 }} placeholder="uptime" value={sshCmd} onChange={(e) => setSshCmd(e.target.value)} />
                      <button
                        type="button"
                        className="gv-btn"
                        disabled={!sshCmdHostId || !sshCmd.trim()}
                        onClick={async () => {
                          if (!client) return;
                          try {
                            const res = await client.call<{ stdout: string; stderr: string; exitCode: number }>('ssh.exec', { hostId: sshCmdHostId, command: sshCmd.trim() });
                            setSshOut(`[exit ${res.exitCode}]\n${res.stdout}${res.stderr ? `\n${res.stderr}` : ''}`);
                          } catch (err) { onNotify(errMsg(err), 'error'); }
                        }}
                      >
                        Run
                      </button>
                    </div>
                    {sshOut && <pre className="gv-code">{sshOut}</pre>}
                  </>
                )}
              </div>
            </div>
          )}

          {tab === 'peers' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Create Peer Daemon Link</strong>
                <input className="gv-input" placeholder="Peer label" value={peerLabel} onChange={(e) => setPeerLabel(e.target.value)} />
                <input className="gv-input" placeholder="https://peer.tailnet.ts.net" value={peerUrl} onChange={(e) => setPeerUrl(e.target.value)} />
                <input className="gv-input" placeholder="Origin (e.g. home-desktop)" value={peerOrigin} onChange={(e) => setPeerOrigin(e.target.value)} />
                <select className="gv-select" value={peerCeiling} onChange={(e) => setPeerCeiling(e.target.value as PermissionMode)}>
                  {PERMISSION_MODES.map((m) => <option key={m} value={m}>Ceiling: {m}</option>)}
                </select>
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!peerLabel.trim() || !peerUrl.trim() || !peerOrigin.trim()}
                  onClick={async () => {
                    if (!client) return;
                    try {
                      const res = await client.call<{ bearerToken: string }>('peers.createLink', {
                        label: peerLabel.trim(),
                        url: peerUrl.trim(),
                        linkOrigin: peerOrigin.trim(),
                        requestedCeiling: peerCeiling,
                      });
                      setIssuedPeerToken(res.bearerToken);
                      setPeerLabel(''); setPeerUrl(''); setPeerOrigin('');
                      await loadTab();
                      onNotify('Created peer link (save token now)', 'success');
                    } catch (err) { onNotify(errMsg(err), 'error'); }
                  }}
                >
                  Create Link
                </button>
                {issuedPeerToken && <pre className="gv-code">{issuedPeerToken}</pre>}
              </div>
              <div className="gv-card">
                <strong>Peer Links ({peers.length})</strong>
                {peers.map((p) => (
                  <div key={p.id} className="gv-row-between" style={{ fontSize: 12 }}>
                    <span><strong>{p.label}</strong> ({p.modeCeiling}) · {p.url}</span>
                    {p.enabled ? (
                      <button type="button" className="gv-btn gv-btn-danger" onClick={() => void client?.call('peers.revokeLink', { linkId: p.id }).then(loadTab).catch((e) => onNotify(errMsg(e), 'error'))}>
                        Revoke
                      </button>
                    ) : <span className="gv-pill">revoked</span>}
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'cluster' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Register Cluster Worker Node</strong>
                <input className="gv-input" placeholder="Node label" value={nodeLabel} onChange={(e) => setNodeLabel(e.target.value)} />
                <input className="gv-input" placeholder="http://10.0.0.10:4878" value={nodeEndpoint} onChange={(e) => setNodeEndpoint(e.target.value)} />
                <input className="gv-input" placeholder="Capabilities (comma-separated)" value={nodeCaps} onChange={(e) => setNodeCaps(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!nodeLabel.trim() || !nodeEndpoint.trim()}
                  onClick={async () => {
                    if (!client) return;
                    try {
                      await client.call('cluster.registerNode', {
                        label: nodeLabel.trim(),
                        endpoint: nodeEndpoint.trim(),
                        capabilities: nodeCaps.split(',').map((s) => s.trim()).filter(Boolean),
                      });
                      setNodeLabel(''); setNodeEndpoint('');
                      await loadTab();
                      onNotify('Registered cluster node', 'success');
                    } catch (err) { onNotify(errMsg(err), 'error'); }
                  }}
                >
                  Register Node
                </button>
              </div>
              <div className="gv-card">
                <strong>Cluster Nodes ({nodes.length})</strong>
                {nodes.map((n) => (
                  <div key={n.id} className="gv-row-between" style={{ fontSize: 12 }}>
                    <span><strong>{n.label}</strong> · load {n.loadScore} · {n.online ? 'online' : 'stale'}</span>
                    <div className="gv-row">
                      <button type="button" className="gv-btn" onClick={() => void client?.call('cluster.setDraining', { id: n.id, draining: !n.draining }).then(loadTab).catch((e) => onNotify(errMsg(e), 'error'))}>
                        {n.draining ? 'Resume' : 'Drain'}
                      </button>
                      <button type="button" className="gv-icon-btn" onClick={() => void client?.call('cluster.removeNode', { id: n.id }).then(loadTab).catch((e) => onNotify(errMsg(e), 'error'))}>
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'onepassword' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>1Password Vault Metadata</strong>
                <div className="gv-row">
                  <input className="gv-input" placeholder="Vault name (optional)" value={opVault} onChange={(e) => setOpVault(e.target.value)} />
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    onClick={async () => {
                      if (!client) return;
                      try {
                        const res = await client.call<{ items: typeof opItems }>('onepassword.listItems', opVault.trim() ? { vault: opVault.trim() } : {});
                        setOpItems(res.items ?? []);
                      } catch (err) { onNotify(errMsg(err), 'error'); }
                    }}
                  >
                    List Items
                  </button>
                </div>
                <div className="gv-row">
                  <input className="gv-input gv-mono" style={{ flex: 1 }} placeholder="op://Vault/Item/field" value={opRef} onChange={(e) => setOpRef(e.target.value)} />
                  <button
                    type="button"
                    className="gv-btn"
                    disabled={!opRef.trim()}
                    onClick={async () => {
                      if (!client) return;
                      try {
                        const res = await client.call<{ present: boolean; ref: string; fingerprint?: string }>('onepassword.verifyRef', { ref: opRef.trim() });
                        setOpRefStatus(res.present ? `Verified: ${res.ref}${res.fingerprint ? ` (${res.fingerprint.slice(0, 12)})` : ''}` : `Not found: ${res.ref}`);
                      } catch (err) { onNotify(errMsg(err), 'error'); }
                    }}
                  >
                    Verify Ref
                  </button>
                </div>
                {opRefStatus && <div className="gv-pill">{opRefStatus}</div>}
              </div>
              <div className="gv-card">
                <strong>Vault Items ({opItems.length})</strong>
                {opItems.map((it) => (
                  <div key={it.id} className="gv-row-between" style={{ fontSize: 12 }}>
                    <span>{it.title}</span>
                    <span className="gv-pill">{it.category ?? 'item'}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
