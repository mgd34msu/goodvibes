import { useEffect, useState } from 'react';
import { Cpu, Palette, Puzzle, Search, Shield, Upload, X } from 'lucide-react';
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
}

type SettingsSection = 'appearance' | 'providers' | 'harnesses' | 'permissions' | 'modules' | 'migration';

export function SettingsModal(props: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly client: GoodVibesClient | null;
  readonly state: ClientRuntimeState;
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
  const [desktopInfo, setDesktopInfo] = useState<DesktopInfo | null>(null);
  const [importStatus, setImportStatus] = useState('');

  useEffect(() => {
    if (!open) return;
    void getDesktopInfo().then(setDesktopInfo);
    if (!client || state.connection !== 'connected') return;
    void client.call<{ modules: ModuleEntry[] }>('modules.list', {}).then((r) => setModules(r.modules)).catch(() => {});
    void client.call<{ providers: ProviderEntry[] }>('providers.list', {}).then((r) => setProviders(r.providers)).catch(() => {});
    void client.call<{ rules: PolicyRuleEntry[] }>('permissions.rules.list', {}).then((r) => setRules(r.rules)).catch(() => {});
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
                  <strong>Installed Drivers ({state.drivers.length})</strong>
                  {state.drivers.map((d) => (
                    <div key={d.id} className="gv-row-between" style={{ fontSize: 12 }}>
                      <span><strong>{d.displayName}</strong> ({d.id})</span>
                      <span className="gv-pill">{d.installed ? 'installed' : 'not found'}</span>
                    </div>
                  ))}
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
                    <div key={p.id} className="gv-row-between" style={{ fontSize: 12 }}>
                      <div>
                        <strong>{p.displayName}</strong>{p.defaultModels?.[0] ? <> · <code>{p.defaultModels[0]}</code></> : null}
                        {p.apiKeyEnv && <div className="gv-muted" style={{ fontSize: 11 }}>{p.apiKeyEnv}</div>}
                      </div>
                      <span className="gv-pill">{p.configured ? 'configured' : 'unconfigured'}</span>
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
                  <strong>Durable Allow / Deny Rules ({rules.length})</strong>
                  {rules.length === 0 ? (
                    <div className="gv-muted" style={{ fontSize: 12 }}>No remembered permission rules yet.</div>
                  ) : (
                    rules.map((r) => (
                      <div key={r.id} className="gv-row-between" style={{ fontSize: 12 }}>
                        <span><code>{r.toolName}</code> · {r.action} ({r.scope})</span>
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
