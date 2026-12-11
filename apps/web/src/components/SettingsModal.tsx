import { useEffect, useState } from 'react';
import { Cpu, KeyRound, Palette, Plus, Puzzle, RefreshCw, Search, Shield, Trash2, Upload, X } from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import {
  DRIVER_IDS,
  PERMISSION_MODES,
  REASONING_EFFORTS,
  type DriverId,
  type PermissionMode,
  type ReasoningEffort,
} from '@goodvibes/contracts';
import { getDesktopInfo, type DesktopInfo } from '../lib/desktop-bridge.ts';
import { errMsg } from '../lib/rpc-helpers.ts';

export type UiTheme = 'dark' | 'light' | 'auto' | 'neon';
export type UiDensity = 'comfortable' | 'compact';

interface ModuleEntry {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly kind: string;
  readonly enabled: boolean;
  readonly builtIn: boolean;
}

interface ProviderEntry {
  readonly id: string;
  readonly displayName: string;
  readonly defaultModels: readonly string[];
  readonly apiKeyEnv?: string;
  readonly configured: boolean;
}

interface PolicyRuleEntry {
  readonly id: string;
  readonly scope: string;
  readonly toolName: string;
  readonly action: string;
  readonly commandPrefix?: string | undefined;
  readonly pathPrefix?: string | undefined;
}

interface NeverRunEntry {
  readonly id: string;
  readonly pattern: string;
  readonly label?: string | undefined;
  readonly builtIn?: boolean | undefined;
}

interface DriverUsageEntry {
  readonly driverId: string;
  readonly available: boolean;
  readonly plan?: string | undefined;
  readonly windows: ReadonlyArray<{ readonly label: string; readonly usedPct?: number | undefined; readonly resetsAt?: string | undefined }>;
}

type SettingsSection = 'appearance' | 'providers' | 'harnesses' | 'permissions' | 'modules' | 'migration';

export function SettingsModal(props: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly client: GoodVibesClient | null;
  readonly state: ClientRuntimeState;
  readonly activeCwd: string;
  readonly activeSessionId?: string | undefined;
  readonly theme: UiTheme;
  readonly density: UiDensity;
  readonly reducedMotion: boolean;
  readonly reasoningEffort: ReasoningEffort;
  readonly onChangeTheme: (t: UiTheme) => void;
  readonly onChangeDensity: (d: UiDensity) => void;
  readonly onChangeReducedMotion: (v: boolean) => void;
  readonly onChangeReasoningEffort: (e: ReasoningEffort) => void;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const {
    open,
    onClose,
    client,
    state,
    activeCwd,
    activeSessionId,
    theme,
    density,
    reducedMotion,
    reasoningEffort,
    onChangeTheme,
    onChangeDensity,
    onChangeReducedMotion,
    onChangeReasoningEffort,
    onNotify,
  } = props;

  const [section, setSection] = useState<SettingsSection>('harnesses');
  const [search, setSearch] = useState('');
  const [modules, setModules] = useState<ModuleEntry[]>([]);
  const [providers, setProviders] = useState<ProviderEntry[]>([]);
  const [rules, setRules] = useState<PolicyRuleEntry[]>([]);
  const [neverRunPatterns, setNeverRunPatterns] = useState<NeverRunEntry[]>([]);
  const [driverUsage, setDriverUsage] = useState<DriverUsageEntry[]>([]);
  const [desktopInfo, setDesktopInfo] = useState<DesktopInfo | null>(null);
  const [importStatus, setImportStatus] = useState('');

  // Inline provider API key form
  const [editingKeyEnv, setEditingKeyEnv] = useState<string | null>(null);
  const [editingKeyValue, setEditingKeyValue] = useState('');

  // Permissions rule + never-run + Jev System One forms
  const [ruleTool, setRuleTool] = useState('exec');
  const [ruleAction, setRuleAction] = useState<'allow' | 'deny'>('allow');
  const [ruleScope, setRuleScope] = useState<'always' | 'workspace' | 'session'>('workspace');
  const [ruleCmdPrefix, setRuleCmdPrefix] = useState('');
  const [rulePathPrefix, setRulePathPrefix] = useState('');
  const [neverRunInput, setNeverRunInput] = useState('');
  const [neverRunLabel, setNeverRunLabel] = useState('');
  const [jevEndpoint, setJevEndpoint] = useState('');
  const [jevModel, setJevModel] = useState('');
  const [jevApiKey, setJevApiKey] = useState('');

  const refreshUsage = async (): Promise<void> => {
    if (!client) return;
    try {
      const res = await client.call<{ usage: DriverUsageEntry[] }>('drivers.usage', {});
      setDriverUsage(res.usage ?? []);
    } catch { /* ignore */ }
  };

  useEffect(() => {
    if (!open) return;
    void getDesktopInfo().then(setDesktopInfo);
    if (!client || state.connection !== 'connected') return;
    void client.call<{ modules: ModuleEntry[] }>('modules.list', {}).then((r) => setModules(r.modules)).catch(() => {});
    void client.call<{ providers: ProviderEntry[] }>('providers.list', {}).then((r) => setProviders(r.providers)).catch(() => {});
    void client.call<{ rules: PolicyRuleEntry[] }>('permissions.rules.list', {}).then((r) => setRules(r.rules)).catch(() => {});
    void client.call<{ patterns: NeverRunEntry[] }>('permissions.neverRun.list', {}).then((r) => setNeverRunPatterns(r.patterns ?? [])).catch(() => {});
    void client.call<{ value: unknown }>('settings.get', { key: 'decision.baseUrl' }).then((r) => setJevEndpoint(typeof r.value === 'string' ? r.value : '')).catch(() => {});
    void client.call<{ value: unknown }>('settings.get', { key: 'decision.model' }).then((r) => setJevModel(typeof r.value === 'string' ? r.value : '')).catch(() => {});
    void refreshUsage();
  }, [open, client, state.connection]);

  if (!open) return null;

  const q = search.trim().toLowerCase();
  const filteredModules = modules.filter((m) => !q || m.name.toLowerCase().includes(q) || m.description.toLowerCase().includes(q) || m.id.includes(q));
  const filteredProviders = providers.filter(
    (p) => !q
      || (p.displayName ?? '').toLowerCase().includes(q)
      || p.id.toLowerCase().includes(q)
      || (p.defaultModels ?? []).some((m) => m.toLowerCase().includes(q)),
  );

  return (
    <div className="gv-modal-backdrop" onClick={onClose}>
      <div className="gv-modal gv-settings-modal" role="dialog" aria-label="Settings" onClick={(e) => e.stopPropagation()}>
        <div className="gv-settings-head">
          <div className="gv-row">
            <h3>Settings</h3>
            <div className="gv-search-pill">
              <Search size={14} />
              <input placeholder="Filter settings, providers, modules..." value={search} onChange={(e) => setSearch(e.target.value)} />
            </div>
          </div>
          <button type="button" className="gv-icon-btn" onClick={onClose}><X size={16} /></button>
        </div>

        <div className="gv-settings-body">
          <nav className="gv-settings-nav">
            {([
              ['harnesses', 'Harnesses & Routing', Cpu],
              ['providers', `Providers (${providers.length || 50})`, Cpu],
              ['permissions', 'Permissions & Jev', Shield],
              ['modules', `Modules (${modules.length})`, Puzzle],
              ['appearance', 'Appearance & Theme', Palette],
              ['migration', 'v3 Import & System', Upload],
            ] as const).map(([id, label, Icon]) => (
              <button
                key={id}
                type="button"
                className={`gv-nav-item ${section === id ? 'active' : ''}`}
                onClick={() => setSection(id)}
              >
                <span className="gv-row"><Icon size={14} /> {label}</span>
              </button>
            ))}
          </nav>

          <div className="gv-settings-pane">
            {section === 'appearance' && (
              <div className="gv-dest-stack">
                <div className="gv-card">
                  <strong>Theme</strong>
                  <div className="gv-row-wrap">
                    {(['dark', 'light', 'auto', 'neon'] as const).map((t) => (
                      <button
                        key={t}
                        type="button"
                        className={`gv-btn ${theme === t ? 'gv-btn-accent' : ''}`}
                        onClick={() => onChangeTheme(t)}
                      >
                        {t === 'neon' ? 'GoodVibes Neon' : t[0]!.toUpperCase() + t.slice(1)}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="gv-card">
                  <strong>Density &amp; Motion</strong>
                  <div className="gv-row-wrap">
                    <button type="button" className={`gv-btn ${density === 'comfortable' ? 'gv-btn-accent' : ''}`} onClick={() => onChangeDensity('comfortable')}>Comfortable</button>
                    <button type="button" className={`gv-btn ${density === 'compact' ? 'gv-btn-accent' : ''}`} onClick={() => onChangeDensity('compact')}>Compact</button>
                    <label className="gv-check-label">
                      <input type="checkbox" checked={reducedMotion} onChange={(e) => onChangeReducedMotion(e.target.checked)} />
                      Reduced motion
                    </label>
                  </div>
                </div>
              </div>
            )}

            {section === 'harnesses' && (
              <div className="gv-dest-stack">
                <div className="gv-card">
                  <strong>Default Harness (Unmapped Providers)</strong>
                  <select
                    className="gv-select"
                    value={state.defaultDriver}
                    onChange={(e) => void client?.call('drivers.setDefault', { driverId: e.target.value as DriverId }).catch((err) => onNotify(errMsg(err), 'error'))}
                  >
                    {DRIVER_IDS.map((id) => <option key={id} value={id}>{id}</option>)}
                  </select>
                </div>

                <div className="gv-card">
                  <strong>Concurrent Per-Provider CLI Harnesses</strong>
                  <div className="gv-muted" style={{ fontSize: 12 }}>
                    Run OpenAI, Anthropic (Claude), Meta, and Google subscriptions concurrently without cross-vendor routing.
                  </div>
                  {(['openai', 'anthropic', 'meta', 'google'] as const).map((prov) => (
                    <div key={prov} className="gv-row-between">
                      <span style={{ textTransform: 'capitalize' }}>{prov}</span>
                      <select
                        className="gv-select"
                        value={state.providerDrivers[prov] ?? 'native'}
                        onChange={(e) => void client?.call('drivers.setProvider', { provider: prov, driverId: e.target.value as DriverId }).catch((err) => onNotify(errMsg(err), 'error'))}
                      >
                        {DRIVER_IDS.map((id) => <option key={id} value={id}>{id}</option>)}
                      </select>
                    </div>
                  ))}
                  <div className="gv-banner-warn">
                    Antigravity (agy) is implemented behind AgentDriver, but live/E2E testing is paused until Google further clarifies its Terms of Service and Acceptable Use Policy.
                  </div>
                </div>

                <div className="gv-card">
                  <div className="gv-row-between">
                    <strong>Installed Drivers &amp; Quota Windows ({state.drivers.length})</strong>
                    <button type="button" className="gv-btn" onClick={() => void refreshUsage()}>
                      <RefreshCw size={12} /> Probe Usage
                    </button>
                  </div>
                  {state.drivers.map((d) => {
                    const usage = driverUsage.find((u) => u.driverId === d.id);
                    return (
                      <div key={d.id} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <div className="gv-row-between" style={{ fontSize: 12 }}>
                          <span><strong>{d.displayName}</strong> ({d.id})</span>
                          <div className="gv-row">
                            <span className={`gv-pill ${d.installed ? 'gv-pill-ok' : ''}`}>{d.installed ? 'installed' : 'not found'}</span>
                            <span className={`gv-pill ${d.authenticated ? 'gv-pill-ok' : ''}`}>{d.authenticated ? 'auth ok' : 'unauth'}</span>
                          </div>
                        </div>
                        {usage && usage.windows.length > 0 && (
                          <div className="gv-row-wrap" style={{ fontSize: 11 }}>
                            {usage.windows.map((w) => (
                              <span key={w.label} className="gv-pill">
                                {w.label}: {w.usedPct !== undefined ? `${Math.round(w.usedPct)}% used` : 'ok'}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {section === 'providers' && (
              <div className="gv-dest-stack">
                <div className="gv-card">
                  <div className="gv-row-between">
                    <strong>Default Reasoning Effort</strong>
                    <select className="gv-select" value={reasoningEffort} onChange={(e) => onChangeReasoningEffort(e.target.value as ReasoningEffort)}>
                      {REASONING_EFFORTS.map((e) => <option key={e} value={e}>{e}</option>)}
                    </select>
                  </div>
                </div>
                <div className="gv-card">
                  <strong>Built-In Native Providers ({filteredProviders.length})</strong>
                  {filteredProviders.map((p) => (
                    <div key={p.id} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <div className="gv-row-between" style={{ fontSize: 12 }}>
                        <div>
                          <strong>{p.displayName}</strong>{p.defaultModels?.[0] ? <> · <code>{p.defaultModels[0]}</code></> : null}
                          {p.apiKeyEnv && <div className="gv-muted" style={{ fontSize: 11 }}>{p.apiKeyEnv}</div>}
                        </div>
                        <div className="gv-row">
                          <span className={`gv-pill ${p.configured ? 'gv-pill-ok' : ''}`}>{p.configured ? 'configured' : 'unconfigured'}</span>
                          {p.apiKeyEnv && (
                            <button
                              type="button"
                              className="gv-btn"
                              onClick={() => {
                                setEditingKeyEnv(editingKeyEnv === p.apiKeyEnv ? null : p.apiKeyEnv!);
                                setEditingKeyValue('');
                              }}
                            >
                              <KeyRound size={11} /> Set Key
                            </button>
                          )}
                        </div>
                      </div>
                      {p.apiKeyEnv && editingKeyEnv === p.apiKeyEnv && (
                        <div className="gv-row">
                          <input
                            className="gv-input"
                            style={{ flex: 1 }}
                            type="password"
                            placeholder={`Enter ${p.apiKeyEnv} (encrypted with AES-256-GCM)...`}
                            value={editingKeyValue}
                            onChange={(e) => setEditingKeyValue(e.target.value)}
                          />
                          <button
                            type="button"
                            className="gv-btn gv-btn-accent"
                            disabled={!editingKeyValue.trim()}
                            onClick={async () => {
                              if (!client) return;
                              try {
                                await client.call('secrets.set', { key: p.apiKeyEnv!, value: editingKeyValue.trim() });
                                setEditingKeyEnv(null);
                                setEditingKeyValue('');
                                const refreshed = await client.call<{ providers: ProviderEntry[] }>('providers.list', {});
                                setProviders(refreshed.providers ?? []);
                                onNotify(`Stored encrypted key ${p.apiKeyEnv}`, 'success');
                              } catch (err) { onNotify(errMsg(err), 'error'); }
                            }}
                          >
                            Save
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {section === 'permissions' && (
              <div className="gv-dest-stack">
                <div className="gv-card">
                  <strong>Active Permission Mode</strong>
                  <select
                    className="gv-select"
                    value={state.permissionMode}
                    onChange={(e) => void client?.call('permissions.setMode', { mode: e.target.value as PermissionMode }).catch((err) => onNotify(errMsg(err), 'error'))}
                  >
                    {PERMISSION_MODES.map((m) => <option key={m} value={m}>{m}</option>)}
                  </select>
                </div>
                <div className="gv-card">
                  <strong>Decisions System (Jev / Local System One Model)</strong>
                  <div className="gv-muted" style={{ fontSize: 12 }}>
                    Configure hosted Jev or any self-hosted System One-compatible decision endpoint for <code>jev-decides</code> mode.
                  </div>
                  <input className="gv-input" placeholder="Endpoint URL (e.g. http://127.0.0.1:8080/v1)" value={jevEndpoint} onChange={(e) => setJevEndpoint(e.target.value)} />
                  <input className="gv-input" placeholder="Decision model ID (e.g. jev-s1-7b)" value={jevModel} onChange={(e) => setJevModel(e.target.value)} />
                  <input className="gv-input" type="password" placeholder="Optional GOODVIBES_DECISION_API_KEY (AES-256-GCM encrypted)" value={jevApiKey} onChange={(e) => setJevApiKey(e.target.value)} />
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    onClick={async () => {
                      if (!client) return;
                      try {
                        if (jevApiKey.trim()) {
                          await client.call('secrets.set', { key: 'GOODVIBES_DECISION_API_KEY', value: jevApiKey.trim() });
                          setJevApiKey('');
                        }
                        await client.call('settings.set', { key: 'decision.baseUrl', value: jevEndpoint.trim() });
                        await client.call('settings.set', { key: 'decision.model', value: jevModel.trim() });
                        onNotify('Saved & reloaded Decisions System configuration', 'success');
                      } catch (err) { onNotify(errMsg(err), 'error'); }
                    }}
                  >
                    Save Decision Model Settings
                  </button>
                </div>

                <div className="gv-card">
                  <strong>Durable Allow / Deny Rules ({rules.length})</strong>
                  <div className="gv-row-wrap">
                    <input className="gv-input" style={{ width: 100 }} placeholder="Tool (exec)" value={ruleTool} onChange={(e) => setRuleTool(e.target.value)} />
                    <select className="gv-select" value={ruleAction} onChange={(e) => setRuleAction(e.target.value as 'allow' | 'deny')}>
                      <option value="allow">allow</option>
                      <option value="deny">deny</option>
                    </select>
                    <select className="gv-select" value={ruleScope} onChange={(e) => setRuleScope(e.target.value as 'always' | 'workspace' | 'session')}>
                      <option value="workspace">workspace</option>
                      <option value="always">always</option>
                      <option value="session">session</option>
                    </select>
                  </div>
                  <div className="gv-row">
                    <input className="gv-input" style={{ flex: 1 }} placeholder="Optional commandPrefix (e.g. git status)" value={ruleCmdPrefix} onChange={(e) => setRuleCmdPrefix(e.target.value)} />
                    <input className="gv-input" style={{ flex: 1 }} placeholder="Optional pathPrefix (e.g. src/)" value={rulePathPrefix} onChange={(e) => setRulePathPrefix(e.target.value)} />
                    <button
                      type="button"
                      className="gv-btn gv-btn-accent"
                      disabled={!ruleTool.trim()}
                      onClick={async () => {
                        if (!client) return;
                        if (ruleScope === 'session' && !activeSessionId) {
                          onNotify('Open a chat session first to add a session-scoped rule', 'error');
                          return;
                        }
                        try {
                          const res = await client.call<{ rules: PolicyRuleEntry[] }>('permissions.rules.add', {
                            scope: ruleScope,
                            toolName: ruleTool.trim(),
                            action: ruleAction,
                            ...(ruleScope === 'workspace' ? { workspaceRoot: activeCwd || '.' } : {}),
                            ...(ruleScope === 'session' && activeSessionId ? { sessionId: activeSessionId } : {}),
                            ...(ruleCmdPrefix.trim() ? { commandPrefix: ruleCmdPrefix.trim() } : {}),
                            ...(rulePathPrefix.trim() ? { pathPrefix: rulePathPrefix.trim() } : {}),
                          });
                          setRules(res.rules ?? []);
                          setRuleCmdPrefix('');
                          setRulePathPrefix('');
                          onNotify('Added durable permission rule', 'success');
                        } catch (err) { onNotify(errMsg(err), 'error'); }
                      }}
                    >
                      <Plus size={12} /> Add
                    </button>
                  </div>
                  {rules.length === 0 ? (
                    <div className="gv-muted" style={{ fontSize: 12 }}>No remembered permission rules yet.</div>
                  ) : (
                    rules.map((r) => (
                      <div key={r.id} className="gv-row-between" style={{ fontSize: 12 }}>
                        <span>
                          <code>{r.toolName}</code> · {r.action} ({r.scope})
                          {r.commandPrefix ? <> · cmd: <code>{r.commandPrefix}</code></> : null}
                          {r.pathPrefix ? <> · path: <code>{r.pathPrefix}</code></> : null}
                        </span>
                        <button
                          type="button"
                          className="gv-btn gv-btn-danger"
                          onClick={async () => {
                            if (!client) return;
                            try {
                              await client.call('permissions.rules.revoke', { id: r.id });
                              const refreshed = await client.call<{ rules: PolicyRuleEntry[] }>('permissions.rules.list', {});
                              setRules(refreshed.rules);
                            } catch (err) {
                              onNotify(errMsg(err), 'error');
                            }
                          }}
                        >
                          Revoke
                        </button>
                      </div>
                    ))
                  )}
                </div>

                <div className="gv-card">
                  <strong>Owner Never-Run Hard-Deny Rail ({neverRunPatterns.length})</strong>
                  <div className="gv-muted" style={{ fontSize: 12 }}>
                    Hard-denied shell patterns enforced even in <code>yolo</code> mode.
                  </div>
                  <div className="gv-row">
                    <input className="gv-input gv-mono" style={{ flex: 1 }} placeholder="Pattern (e.g. terraform destroy)" value={neverRunInput} onChange={(e) => setNeverRunInput(e.target.value)} />
                    <input className="gv-input" style={{ width: 140 }} placeholder="Label (optional)" value={neverRunLabel} onChange={(e) => setNeverRunLabel(e.target.value)} />
                    <button
                      type="button"
                      className="gv-btn gv-btn-danger"
                      disabled={!neverRunInput.trim()}
                      onClick={async () => {
                        if (!client) return;
                        try {
                          const res = await client.call<{ patterns: NeverRunEntry[] }>('permissions.neverRun.add', {
                            pattern: neverRunInput.trim(),
                            ...(neverRunLabel.trim() ? { label: neverRunLabel.trim() } : {}),
                          });
                          setNeverRunPatterns(res.patterns ?? []);
                          setNeverRunInput('');
                          setNeverRunLabel('');
                          onNotify('Added never-run safety pattern', 'success');
                        } catch (err) { onNotify(errMsg(err), 'error'); }
                      }}
                    >
                      Block
                    </button>
                  </div>
                  {neverRunPatterns.map((p) => (
                    <div key={p.id} className="gv-row-between" style={{ fontSize: 12 }}>
                      <span><code>{p.pattern}</code> {p.label ? <span className="gv-muted">({p.label})</span> : null}</span>
                      {p.builtIn ? (
                        <span className="gv-pill">built-in</span>
                      ) : (
                        <button
                          type="button"
                          className="gv-icon-btn"
                          onClick={async () => {
                            if (!client) return;
                            try {
                              const res = await client.call<{ patterns: NeverRunEntry[] }>('permissions.neverRun.remove', { id: p.id });
                              setNeverRunPatterns(res.patterns ?? []);
                            } catch (err) { onNotify(errMsg(err), 'error'); }
                          }}
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {section === 'modules' && (
              <div className="gv-dest-stack">
                {filteredModules.map((m) => (
                  <div key={m.id} className="gv-card">
                    <div className="gv-row-between">
                      <div>
                        <strong>{m.name}</strong> <span className="gv-muted" style={{ fontSize: 11 }}>({m.id})</span>
                        <div className="gv-muted" style={{ fontSize: 12 }}>{m.description}</div>
                      </div>
                      <input
                        type="checkbox"
                        checked={m.enabled}
                        disabled={m.builtIn}
                        onChange={async (e) => {
                          if (!client) return;
                          try {
                            await client.call('modules.setEnabled', { moduleId: m.id, enabled: e.target.checked });
                            const refreshed = await client.call<{ modules: ModuleEntry[] }>('modules.list', {});
                            setModules(refreshed.modules);
                            onNotify(`${e.target.checked ? 'Enabled' : 'Disabled'} ${m.name}`, 'info');
                          } catch (err) {
                            onNotify(errMsg(err), 'error');
                          }
                        }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}

            {section === 'migration' && (
              <div className="gv-dest-stack">
                <div className="gv-card">
                  <strong>Import from GoodVibes v3 (`~/.goodvibes`)</strong>
                  <div className="gv-muted" style={{ fontSize: 12 }}>
                    One-way read-only import of v3 settings, projects, companion chat JSONL transcripts, memory, and calendar into isolated `~/.goodvibes/next`.
                  </div>
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    onClick={async () => {
                      if (!client) return;
                      try {
                        const rep = await client.call<{ projectsImported: number; sessionsImported: number; memoriesImported: number }>('v3.import', {});
                        setImportStatus(`Imported ${rep.projectsImported} projects, ${rep.sessionsImported} sessions, ${rep.memoriesImported} memories`);
                        onNotify('Completed GoodVibes v3 import', 'success');
                      } catch (err) {
                        onNotify(errMsg(err), 'error');
                      }
                    }}
                  >
                    Run v3 Import
                  </button>
                  {importStatus && <div className="gv-pill">{importStatus}</div>}
                </div>

                {desktopInfo && (
                  <div className="gv-card">
                    <strong>Tauri Desktop Shell Diagnostics</strong>
                    <div className="gv-muted" style={{ fontSize: 12 }}>
                      Version {desktopInfo.version} · Platform: {desktopInfo.platform} · State: <code>{desktopInfo.stateDir}</code>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
