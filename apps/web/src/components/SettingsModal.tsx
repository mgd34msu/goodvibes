import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, Cpu, KeyRound, LogOut, Palette, Plus, Puzzle, QrCode, RefreshCw, Search, Shield, ShieldAlert, Sparkles, Trash2, Upload, Volume2, X } from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import {
  deletedKeyNote,
  DRIVER_IDS,
  KEEPS_CONVERSATIONS,
  PERMISSION_MODES,
  REASONING_EFFORTS,
  type DriverId,
  type PermissionMode,
  type ReasoningEffort,
} from '@goodvibes/contracts';
import { keyHoldLine } from '@goodvibes/contracts/key-hold';
import { PROGRAM_SWITCHES } from '@goodvibes/contracts/programs';
import { SPEECH_LANGUAGE_SETTING, speechLanguage, speechLanguageChoices, speechLanguageName } from '@goodvibes/contracts/speech-language';
import { USAGE_SWITCHES } from '@goodvibes/contracts/usage';
import { getDesktopInfo, openExternalUrl, type DesktopInfo } from '../lib/desktop-actions.ts';
import { isDesktopShell } from '../lib/desktop-bridge.ts';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { assessPairingOrigin, getDefaultPairingOrigin, savePairingOrigin } from '../lib/pairing-origin.ts';
import { validateOAuthAuthorizationUrl } from '../lib/oauth-url.ts';
import { dispatchPermissionModeChange } from '../lib/permission-mode-guard.ts';
import { onPluginChanged } from '../lib/plugin-slash-commands.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { safeGetLocalStorage, safeSetLocalStorage } from '../lib/safe-browser.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import {
  getStoredWakePhrase,
  isWakeEnabledInStorage,
  setWakeSettingsInStorage,
} from '../lib/voice/wake-settings.ts';
import { AutonomySlider } from './AutonomySlider.tsx';
import { Connections } from './Connections.tsx';
import { ImportButton } from './ImportButton.tsx';
import { resolveProviderDisplayName } from './ModelPicker.tsx';
import { ConfirmDialog, StepUpVerificationModal } from './Overlays.tsx';
import { ProgramSetupLine, useProgramSetups } from './ProgramSetup.tsx';
import { ProgramAccounts } from './ProgramAccounts.tsx';
import { HistorySize, ProgramSwitches } from './ProgramSwitches.tsx';
import {
  SETTINGS_SEARCH_INDEX,
  SETTINGS_SECTION_META,
  type DecisionFallbackEntry,
  type DriverUsageEntry,
  type ModuleEntry,
  type NeverRunEntry,
  type PolicyRuleEntry,
  type ProviderEntry,
  type SettingsSection,
} from './settings-sections.ts';
import { SubscriptionCard } from './SubscriptionCard.tsx';

export type { SettingsSection };

const DiagnosticsPanel = lazy(() =>
  import('./DiagnosticsPanel.tsx').then((m) => ({ default: m.DiagnosticsPanel })),
);
const PluginsManagerTab = lazy(() =>
  import('./PluginsManagerTab.tsx').then((m) => ({ default: m.PluginsManagerTab })),
);
const DriversAndContextPanel = lazy(() =>
  import('./DriversAndContextPanel.tsx').then((m) => ({ default: m.DriversAndContextPanel })),
);
const DesktopShellSettings = lazy(() =>
  import('./DesktopShellSettings.tsx').then((m) => ({ default: m.DesktopShellSettings })),
);

export type UiTheme = 'dark' | 'light' | 'auto' | 'neon';
export type UiDensity = 'comfortable' | 'compact';

export function SettingsModal(props: {
  readonly open: boolean;
  readonly initialSection?: SettingsSection | undefined;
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
  readonly onSignOut?: (() => void) | undefined;
  readonly onOpenPhoneNode?: (() => void) | undefined;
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
    onSignOut,
    onOpenPhoneNode,
  } = props;

  const [section, setSection] = useState<SettingsSection>(props.initialSection ?? 'harnesses');
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const notifyRpcErr = (err: unknown): void => {
    if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
  };
  const [search, setSearch] = useState('');
  const [modules, setModules] = useState<ModuleEntry[]>([]);
  const [providers, setProviders] = useState<ProviderEntry[]>([]);
  const [rules, setRules] = useState<PolicyRuleEntry[]>([]);
  const [neverRunPatterns, setNeverRunPatterns] = useState<NeverRunEntry[]>([]);
  const [sessionExposuresBySession, setSessionExposuresBySession] = useState<Record<string, Array<{ surface: string; origin: string; at: number }>>>({});
  const sessionExposures = activeSessionId ? (sessionExposuresBySession[activeSessionId] ?? []) : [];
  const [driverUsage, setDriverUsage] = useState<DriverUsageEntry[]>([]);
  const [desktopInfo, setDesktopInfo] = useState<DesktopInfo | null>(null);
  const [importStatus, setImportStatus] = useState('');
  const [archiveV3AfterImport, setArchiveV3AfterImport] = useState(false);
  const [confirmYoloMode, setConfirmYoloMode] = useState(false);

  // Inline provider API key form
  const [editingKeyEnv, setEditingKeyEnv] = useState<string | null>(null);
  const [editingKeyValue, setEditingKeyValue] = useState('');

  // Permissions rule + never-run + Jev System One + ordered fallbacks forms
  const [ruleTool, setRuleTool] = useState('exec');
  const [ruleAction, setRuleAction] = useState<'allow' | 'deny'>('allow');
  const [ruleScope, setRuleScope] = useState<'always' | 'workspace' | 'session'>('workspace');
  const [ruleCmdPrefix, setRuleCmdPrefix] = useState('');
  const [rulePathPrefix, setRulePathPrefix] = useState('');
  const [neverRunInput, setNeverRunInput] = useState('');
  const [neverRunLabel, setNeverRunLabel] = useState('');
  // `undefined` until loaded (or, for the two fields, typed into): saving writes only what is known.
  const [jevEndpoint, setJevEndpoint] = useState<string | undefined>(undefined);
  const [jevModel, setJevModel] = useState<string | undefined>(undefined);
  const [jevApiKey, setJevApiKey] = useState('');
  const [jevFallbacks, setJevFallbacks] = useState<DecisionFallbackEntry[] | undefined>(undefined);
  const [jevFallbacksFailed, setJevFallbacksFailed] = useState(false);
  const [fbBaseUrl, setFbBaseUrl] = useState('');
  const [fbModel, setFbModel] = useState('');

  // Voice & Remote Pairing state
  const [maxToolRoundsInput, setMaxToolRoundsInput] = useState('200');
  const [savingMaxToolRounds, setSavingMaxToolRounds] = useState(false);
  const [voiceProviders, setVoiceProviders] = useState<Array<{ id: string; supportsStt: boolean; supportsTts: boolean; available: boolean }>>([]);
  const [voicePrefProvider, setVoicePrefProvider] = useState('');
  const [voicePrefName, setVoicePrefName] = useState('');
  const [voiceLanguage, setVoiceLanguage] = useState('');
  const [savingVoice, setSavingVoice] = useState(false);
  const [wakeWordEnabled, setWakeWordEnabled] = useState<boolean>(isWakeEnabledInStorage);
  const [wakeWordPhrase, setWakeWordPhrase] = useState<string>(getStoredWakePhrase);
  const [showMemProvenance, setShowMemProvenance] = useState<boolean>(() => safeGetLocalStorage('gv_show_memory_provenance') === '1');
  const [copilotFlow, setCopilotFlow] = useState<{ deviceCode: string; userCode: string; verificationUri: string } | null>(null);
  const [codexSubFlow, setCodexSubFlow] = useState<{ flowId: string; authorizationUrl: string; localCallbackListening?: boolean | undefined } | null>(null);
  const [codexSubCode, setCodexSubCode] = useState('');
  const [pairingBaseOrigin, setPairingBaseOrigin] = useState<string>(() => getDefaultPairingOrigin(client));
  const [pairCode, setPairCode] = useState('');
  const [pairQrSvg, setPairQrSvg] = useState('');
  const [pairUrl, setPairUrl] = useState('');
  const usageReqGenRef = useRef(0);
  const activeAudioRef = useRef<HTMLAudioElement | null>(null);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const activeSessionIdRef = useRef<string | undefined>(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const prevClientRef = useRef<GoodVibesClient | null>(client);
  const hostGenRef = useRef(0);
  const [hostEpoch, setHostEpoch] = useState(0);

  const pairingAssessment = useMemo(() => assessPairingOrigin(pairingBaseOrigin), [pairingBaseOrigin]);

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

  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const activeCodexFlowRef = useRef<{ readonly flowId: string; readonly client: GoodVibesClient } | null>(null);
  const [confirmSecurityAction, setConfirmSecurityAction] = useState<{
    readonly title: string;
    readonly message: string;
    readonly confirmLabel: string;
    readonly sessionId?: string | undefined;
    readonly run: () => Promise<void>;
  } | null>(null);
  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap({ open, backdropRef, dialogRef, portalTarget, layer: 'default', onEscape: onClose });
  const isCurrentHost = (reqClient: GoodVibesClient | null, reqHostGen: number): boolean =>
    mountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen;

  const cancelCodexSubFlow = (notifyUser = false): void => {
    const active = activeCodexFlowRef.current;
    activeCodexFlowRef.current = null;
    if (active) {
      void active.client.call('auth.subscription.cancel', { flowId: active.flowId }).catch(() => {});
    }
    if (mountedRef.current) {
      setCodexSubFlow(null);
      setCodexSubCode('');
      if (notifyUser && active) {
        onNotify('Cancelled OpenAI sign-in flow and closed localhost callback listener.', 'info');
      }
    }
  };

  const signOutOfSubscription = async (provider: 'openai-codex' | 'github-copilot', name: string): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    const reqHostGen = hostGenRef.current;
    try {
      const { inEnvironment } = await callWithStepUp<{ inEnvironment?: string }>('auth.subscription.logout', { provider });
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      const refreshed = await reqClient.call<{ providers: ProviderEntry[] }>('providers.list', { waitForPlugins: false });
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      setProviders(refreshed.providers);
      onNotify((inEnvironment && deletedKeyNote(inEnvironment, { deleted: false, inEnvironment: true })) || `Signed out of ${name}.`, 'info');
    } catch (err) { if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err); }
  };

  const programSetups = useProgramSetups({
    client,
    isShown: open && section === 'harnesses' && state.connection === 'connected',
    callWithStepUp,
    onNotify,
    onError: notifyRpcErr,
    onChanged: (driverId) => void refreshUsageOf(driverId),
  });

  useEffect(() => {
    if (prevClientRef.current !== client) {
      prevClientRef.current = client;
      hostGenRef.current += 1;
      setHostEpoch(hostGenRef.current);
      usageReqGenRef.current += 1;
      stopActiveAudio();
      cancelCodexSubFlow(false);
      setConfirmSecurityAction(null);
      setModules([]);
      setProviders([]);
      setRules([]);
      setNeverRunPatterns([]);
      setSessionExposuresBySession({});
      setDriverUsage([]);
      setImportStatus('');
      setConfirmYoloMode(false);
      setEditingKeyEnv(null);
      setEditingKeyValue('');
      setJevEndpoint(undefined);
      setJevModel(undefined);
      setJevApiKey('');
      setJevFallbacks(undefined);
      setJevFallbacksFailed(false);
      setFbBaseUrl('');
      setFbModel('');
      setMaxToolRoundsInput('200');
      setSavingMaxToolRounds(false);
      setVoiceProviders([]);
      setVoicePrefProvider('');
      setVoicePrefName('');
      setSavingVoice(false);
      setCopilotFlow(null);
      setCodexSubFlow(null);
      setCodexSubCode('');
      setPairingBaseOrigin(getDefaultPairingOrigin(client));
      setPairCode('');
      setPairQrSvg('');
      setPairUrl('');
    }
  }, [client]);

  useEffect(() => {
    setConfirmSecurityAction((prev) => (prev?.sessionId && prev.sessionId !== activeSessionId ? null : prev));
  }, [activeSessionId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelCodexSubFlow(false);
      stopActiveAudio();
    };
  }, []);

  useEffect(() => {
    if (!open) {
      cancelCodexSubFlow(false);
      stopActiveAudio();
      setConfirmYoloMode(false);
      setConfirmSecurityAction(null);
      setEditingKeyEnv(null);
      setEditingKeyValue('');
      setJevApiKey('');
    }
    return () => {
      stopActiveAudio();
    };
  }, [open]);

  useEffect(() => {
    if (section !== 'providers') {
      setEditingKeyEnv(null);
      setEditingKeyValue('');
    }
    if (section !== 'permissions') {
      setJevApiKey('');
    }
  }, [section]);

  useEffect(() => {
    if (open && props.initialSection) setSection(props.initialSection);
  }, [open, props.initialSection]);

  // The snapshot holds the drivers' status from when this client connected; ask again on opening.
  useEffect(() => {
    if (!open || !client || state.connection !== 'connected') return;
    // Without an answer the list already shown stays.
    void client.openDrivers().catch(() => {});
  }, [open, client, state.connection]);

  const refreshUsage = async (forceRefresh = false): Promise<void> => {
    const reqClient = client;
    if (!reqClient || activeClientRef.current !== reqClient) return;
    const reqHostGen = hostGenRef.current;
    const reqGen = ++usageReqGenRef.current;
    try {
      const res = await reqClient.call<{ usage: DriverUsageEntry[] }>('drivers.usage', { forceRefresh });
      if (reqGen !== usageReqGenRef.current || !isCurrentHost(reqClient, reqHostGen)) return;
      setDriverUsage(res.usage ?? []);
    } catch { /* ignore */ }
  };
  const refreshUsageOf = async (driverId: DriverId): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    const reqHostGen = hostGenRef.current;
    try {
      const { usage } = await reqClient.call<{ usage: DriverUsageEntry[] }>('drivers.usage', { driverId });
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      setDriverUsage((known) => [...known.filter((entry) => entry.driverId !== driverId), ...usage]);
    } catch { /* ignore */ }
  };

  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    void getDesktopInfo().then((info) => {
      if (!cancelled) setDesktopInfo(info);
    });
    if (!client || state.connection !== 'connected') {
      return () => {
        cancelled = true;
      };
    }
    void client.call<{ modules: ModuleEntry[] }>('modules.list', {}).then((r) => {
      if (!cancelled) setModules(r.modules);
    }).catch(() => {});
    const readProviders = (): void => {
      void client.call<{ providers: ProviderEntry[] }>('providers.list', { waitForPlugins: false }).then((r) => {
        if (!cancelled) setProviders(r.providers);
      }).catch(() => {});
    };
    readProviders();
    const unsubPlugins = onPluginChanged(client, readProviders);
    void client.call<{ rules: PolicyRuleEntry[] }>('permissions.rules.list', {}).then((r) => {
      if (!cancelled) setRules(r.rules);
    }).catch(() => {});
    void client.call<{ patterns: NeverRunEntry[] }>('permissions.neverRun.list', {}).then((r) => {
      if (!cancelled) setNeverRunPatterns(r.patterns ?? []);
    }).catch(() => {});
    if (activeSessionId) {
      const reqClient = client;
      const reqHostGen = hostGenRef.current;
      const reqSessionId = activeSessionId;
      void reqClient
        .call<{ sessionId?: string; exposures?: Array<{ surface: string; origin: string; at: number }> }>('exposure.list', { sessionId: reqSessionId })
        .then((r) => {
          if (!cancelled && isCurrentHost(reqClient, reqHostGen)) {
            const list = Array.isArray(r?.exposures) ? r.exposures : [];
            setSessionExposuresBySession((prev) => ({ ...prev, [reqSessionId]: list }));
          }
        })
        .catch(() => {
          if (!cancelled && isCurrentHost(reqClient, reqHostGen)) {
            setSessionExposuresBySession((prev) => ({ ...prev, [reqSessionId]: [] }));
          }
        });
    }
    void client.call<{ value: unknown }>('settings.get', { key: 'decision.baseUrl' }).then((r) => {
      if (!cancelled) setJevEndpoint(typeof r.value === 'string' ? r.value : '');
    }).catch(() => {});
    void client.call<{ value: unknown }>('settings.get', { key: 'decision.model' }).then((r) => {
      if (!cancelled) setJevModel(typeof r.value === 'string' ? r.value : '');
    }).catch(() => {});
    void client.call<{ value: unknown }>('settings.get', { key: 'decision.fallbacks' }).then((r) => {
      if (cancelled) return;
      setJevFallbacksFailed(false);
      if (Array.isArray(r.value)) {
        setJevFallbacks(
          r.value.filter((x): x is DecisionFallbackEntry => Boolean(x && typeof x === 'object' && typeof (x as Record<string, unknown>)['baseUrl'] === 'string')),
        );
      } else {
        setJevFallbacks([]);
      }
    }).catch(() => {
      if (!cancelled) setJevFallbacksFailed(true);
    });
    void client.call<{ providers: Array<{ id: string; supportsStt: boolean; supportsTts: boolean; available: boolean }> }>('voice.providers', {})
      .then((r) => {
        if (!cancelled) setVoiceProviders(r.providers ?? []);
      })
      .catch(() => {
        if (!cancelled) setVoiceProviders([]);
      });
    void client.call<{ value: unknown }>('settings.get', { key: 'voice.ttsProvider' }).then((r) => {
      if (!cancelled) setVoicePrefProvider(typeof r.value === 'string' ? r.value : '');
    }).catch(() => {});
    void client.call<{ value: unknown }>('settings.get', { key: 'voice.ttsVoice' }).then((r) => {
      if (!cancelled) setVoicePrefName(typeof r.value === 'string' ? r.value : '');
    }).catch(() => {});
    void client.call<{ value: unknown }>('settings.get', { key: SPEECH_LANGUAGE_SETTING }).then((r) => {
      if (!cancelled) setVoiceLanguage(speechLanguage(r.value) ?? '');
    }).catch(() => {});
    void client.call<{ value: unknown }>('settings.get', { key: 'agent.maxToolRounds' }).then((r) => {
      if (cancelled) return;
      const raw = r.value;
      const parsed = typeof raw === 'number'
        ? raw
        : (typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN);
      setMaxToolRoundsInput(Number.isInteger(parsed) && parsed >= 0 && parsed <= 1000 ? String(parsed) : '200');
    }).catch(() => {});
    void refreshUsage();
    return () => {
      cancelled = true;
      unsubPlugins();
      usageReqGenRef.current += 1;
    };
  }, [open, client, state.connection, activeSessionId]);

  if (!open) return null;
  const activeProjectId = state.sessions.find(({ id }) => id === activeSessionId)?.projectId;
  const activeProject = state.projects.find(({ id }) => id === activeProjectId);
  const storedSettings = {
    client,
    isConnected: state.connection === 'connected',
    onSet: (key: string, value: boolean | number) => callWithStepUp('settings.set', { key, value }),
    onError: notifyRpcErr,
  };

  const q =search.trim().toLowerCase();
  const filteredModules = modules.filter((m) => !q || m.name.toLowerCase().includes(q) || m.description.toLowerCase().includes(q) || m.id.includes(q));
  const filteredProviders = providers.filter(
    (p) => !p.isConnection && (!q
      || resolveProviderDisplayName(p).toLowerCase().includes(q)
      || p.id.toLowerCase().includes(q)
      || (p.defaultModels ?? []).some((m) => m.toLowerCase().includes(q))),
  );

  const activeMeta = SETTINGS_SECTION_META[section];

  const settingsBackdrop = (
    <div ref={backdropRef} className="gv-modal-backdrop gv-settings-backdrop" onClick={onClose}>
      <div ref={dialogRef} tabIndex={-1} className="gv-modal gv-settings-modal" role="dialog" aria-modal="true" aria-label="Settings" onClick={(e) => e.stopPropagation()}>
        <div className="gv-settings-body">
          <nav className="gv-settings-nav" aria-label="Settings sections">
            <div className="gv-settings-search">
              <Search size={14} className="gv-settings-search-icon" />
              <input
                placeholder="Search settings"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>

            {([
              ['harnesses', 'Harnesses & Routing', Cpu],
              ['providers', `Providers (${providers.length || 50})`, KeyRound],
              ['permissions', 'Permissions & Jev', Shield],
              ['voice', 'Voice (TTS / STT)', Volume2],
              ['remote', 'Remote & QR Pairing', QrCode],
              ['modules', `Modules (${modules.length})`, Puzzle],
              ['plugins', 'Plugins & Bundles', Puzzle],
              ['appearance', 'Appearance & Theme', Palette],
              ['diagnostics', 'Diagnostics & Health', Activity],
              ['migration', 'v3 Import & System', Upload],
            ] as const).map(([id, label, Icon]) => {
              const hasSearchHit = Boolean(q) && (
                label.toLowerCase().includes(q)
                || SETTINGS_SEARCH_INDEX.some((entry) => entry.section === id && (entry.title.toLowerCase().includes(q) || entry.keywords.includes(q)))
                || (id === 'modules' && filteredModules.length > 0)
                || (id === 'providers' && filteredProviders.length > 0)
              );
              return (
                <button
                  key={id}
                  type="button"
                  className={`gv-nav-item ${section === id ? 'active' : ''}`}
                  style={q && !hasSearchHit ? { opacity: 0.45 } : undefined}
                  onClick={() => setSection(id)}
                >
                  <span className="gv-row"><Icon size={14} /> {label}</span>
                  {hasSearchHit && <span className="gv-pill gv-pill-ok">hit</span>}
                </button>
              );
            })}

            {onSignOut && (
              <div className="gv-settings-nav-footer">
                <button
                  type="button"
                  className="gv-nav-item"
                  style={{ color: 'var(--bad)' }}
                  onClick={() => onSignOut()}
                >
                  <span className="gv-row"><LogOut size={14} /> Sign Out</span>
                </button>
              </div>
            )}
          </nav>

          <div className="gv-settings-main">
            <div className="gv-settings-pane-head">
              <div>
                <h3 className="gv-settings-pane-title">{activeMeta.title}</h3>
                <p className="gv-settings-pane-sub">{activeMeta.subtitle}</p>
              </div>
              <button type="button" className="gv-icon-btn" aria-label="Close settings" onClick={onClose}>
                <X size={16} />
              </button>
            </div>

            <div className="gv-settings-pane">
            {q && (
              <div className="gv-card" style={{ marginBottom: 12 }}>
                <strong>Matching Settings Sections</strong>
                <div className="gv-row-wrap">
                  {SETTINGS_SEARCH_INDEX.filter(
                    (e) => e.title.toLowerCase().includes(q) || e.keywords.includes(q),
                  ).map((e) => (
                    <button
                      key={e.section}
                      type="button"
                      className={`gv-btn ${section === e.section ? 'gv-btn-accent' : ''}`}
                      onClick={() => setSection(e.section)}
                    >
                      {e.title}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {section === 'appearance' && (
              <div className="gv-dest-stack">
                <div className="gv-card">
                  <div className="gv-row-between">
                    <div>
                      <strong>Theme</strong>
                      <div className="gv-muted" style={{ fontSize: 12 }}>Choose your default light or dark palette.</div>
                    </div>
                    <div className="gv-segmented" role="group" aria-label="Theme">
                      {(['light', 'dark', 'auto'] as const).map((t) => (
                        <button
                          key={t}
                          type="button"
                          className={`gv-segmented-btn ${theme === t ? 'active' : ''}`}
                          onClick={() => onChangeTheme(t)}
                        >
                          {t[0]!.toUpperCase() + t.slice(1)}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="gv-row-between" style={{ paddingTop: 8, borderTop: '1px solid var(--line)' }}>
                    <div className="gv-row">
                      <Sparkles size={15} style={{ color: theme === 'neon' ? 'var(--accent)' : 'var(--text-3)' }} />
                      <div>
                        <strong>GoodVibes Neon</strong>
                        <div className="gv-muted" style={{ fontSize: 12 }}>Deep midnight obsidian with cyan &amp; magenta synthwave glow.</div>
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={theme === 'neon'}
                      aria-label="Toggle GoodVibes Neon"
                      className="gv-switch"
                      onClick={() => onChangeTheme(theme === 'neon' ? 'dark' : 'neon')}
                    >
                      <span className="gv-switch-thumb" />
                    </button>
                  </div>
                </div>
                <div className="gv-card">
                  <strong>Density &amp; Motion</strong>
                  <div className="gv-row-wrap">
                    <div className="gv-segmented" role="group" aria-label="Density">
                      <button type="button" className={`gv-segmented-btn ${density === 'comfortable' ? 'active' : ''}`} onClick={() => onChangeDensity('comfortable')}>Comfortable</button>
                      <button type="button" className={`gv-segmented-btn ${density === 'compact' ? 'active' : ''}`} onClick={() => onChangeDensity('compact')}>Compact</button>
                    </div>
                    <label className="gv-check-label">
                      <input type="checkbox" checked={reducedMotion} onChange={(e) => onChangeReducedMotion(e.target.checked)} />
                      Reduced motion
                    </label>
                    <label className="gv-check-label">
                      <input
                        type="checkbox"
                        checked={showMemProvenance}
                        onChange={(e) => {
                          const next = e.target.checked;
                          setShowMemProvenance(next);
                          safeSetLocalStorage('gv_show_memory_provenance', next ? '1' : '0');
                          window.dispatchEvent(new CustomEvent('gv-memory-provenance-changed', { detail: next }));
                        }}
                      />
                      Show Memory Provenance chips in chat (opt-in)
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
                    disabled={!client || state.connection !== 'connected'}
                    onChange={(e) => {
                      const reqClient = client;
                      if (!reqClient || state.connection !== 'connected') return;
                      const reqHostGen = hostGenRef.current;
                      void callWithStepUp('drivers.setDefault', { driverId: e.target.value as DriverId }).catch((err) => {
                        if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                      });
                    }}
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
                        disabled={!client || state.connection !== 'connected'}
                        onChange={(e) => {
                          const reqClient = client;
                          if (!reqClient || state.connection !== 'connected') return;
                          const reqHostGen = hostGenRef.current;
                          void callWithStepUp('drivers.setProvider', { provider: prov, driverId: e.target.value as DriverId }).catch((err) => {
                            if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                          });
                        }}
                      >
                        {DRIVER_IDS.map((id) => <option key={id} value={id}>{id}</option>)}
                      </select>
                    </div>
                  ))}
                  {state.drivers.some((d) => d.e2eTestingPaused) && (
                    <div className="gv-banner-warn">
                      One or more CLI harnesses are currently paused by runtime policy.
                    </div>
                  )}
                </div>

                <ProgramSwitches title="Conversations with Outside Programs" switches={PROGRAM_SWITCHES} {...storedSettings}>
                  <HistorySize {...storedSettings} />
                </ProgramSwitches>
                <ProgramSwitches title="Usage History" switches={USAGE_SWITCHES} {...storedSettings} />

                <div className="gv-card">
                  <strong>Max Tool Rounds</strong>
                  <div className="gv-muted" style={{ fontSize: 12 }}>
                    Maximum sequential tool-call rounds per turn for GoodVibes Native (default <code>200</code>, <code>0</code> = unlimited, <code>1–1000</code>).
                  </div>
                  <div className="gv-row">
                    <input
                      aria-label="Max Tool Rounds"
                      className="gv-input"
                      type="number"
                      min={0}
                      max={1000}
                      step={1}
                      style={{ width: 120 }}
                      value={maxToolRoundsInput}
                      disabled={!client || state.connection !== 'connected' || savingMaxToolRounds}
                      onChange={(e) => setMaxToolRoundsInput(e.target.value)}
                    />
                    <button
                      type="button"
                      className="gv-btn gv-btn-accent"
                      disabled={!client || state.connection !== 'connected' || savingMaxToolRounds}
                      onClick={async () => {
                        const reqClient = client;
                        if (!reqClient || state.connection !== 'connected' || savingMaxToolRounds) return;
                        const trimmed = maxToolRoundsInput.trim();
                        const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
                        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 1000) {
                          onNotify('Max Tool Rounds must be an integer between 0 and 1000 (0 = unlimited).', 'error');
                          return;
                        }
                        const reqHostGen = hostGenRef.current;
                        setSavingMaxToolRounds(true);
                        try {
                          await callWithStepUp('settings.set', { key: 'agent.maxToolRounds', value: parsed });
                          if (isCurrentHost(reqClient, reqHostGen)) {
                            setMaxToolRoundsInput(String(parsed));
                            onNotify(
                              parsed === 0
                                ? 'Saved Max Tool Rounds: unlimited (0)'
                                : `Saved Max Tool Rounds: ${parsed}`,
                              'success',
                            );
                          }
                        } catch (err) {
                          if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                        } finally {
                          if (isCurrentHost(reqClient, reqHostGen)) setSavingMaxToolRounds(false);
                        }
                      }}
                    >
                      {savingMaxToolRounds ? 'Saving…' : 'Save'}
                    </button>
                  </div>
                </div>

                <div className="gv-card">
                  <div className="gv-row-between">
                    <strong>Installed Drivers &amp; Quota Windows ({state.drivers.length})</strong>
                    <button type="button" className="gv-btn" onClick={() => void refreshUsage(true)}>
                      <RefreshCw size={12} /> Probe Usage
                    </button>
                  </div>
                  {state.drivers.map((d) => {
                    const usage = driverUsage.find((u) => u.driverId === d.id);
                    const setup = programSetups.of(d.id);
                    return (
                      <div key={d.id} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <div className="gv-row-between" style={{ fontSize: 12 }}>
                          <span><strong>{d.displayName || d.id}</strong> ({d.id})</span>
                          <div className="gv-row">
                            <span className={`gv-pill ${d.installed ? 'gv-pill-ok' : ''}`}>{d.installed ? 'installed' : 'not found'}</span>
                            <span className={`gv-pill ${d.authenticated ? 'gv-pill-ok' : ''}`}>{d.authenticated ? 'auth ok' : d.signInUnknown ? 'sign-in not known' : 'unauth'}</span>
                          </div>
                        </div>
                        {setup && <ProgramSetupLine setup={setup} setups={programSetups} />}
                        {d.installed && KEEPS_CONVERSATIONS.includes(d.id) && (
                          <span className="gv-row"><ImportButton className="gv-btn" program={d.id} /></span>
                        )}
                        {d.installed && usage?.windows.length === 0 && usage.summary && (
                          <span className="gv-muted" style={{ fontSize: 11 }}>{usage.summary}</span>
                        )}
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
                <SubscriptionCard
                  title="ChatGPT subscription for GoodVibes' own agent"
                  description="Apart from the sign-in of the program Codex. Returns to localhost:1455, or paste the address or code."
                  signedIn={providers.some((p) => p.id === 'openai-codex' && p.configured)}
                  signInLabel="Sign In with OpenAI"
                  onSignOut={() => void signOutOfSubscription('openai-codex', 'OpenAI Codex subscription')}
                  onSignIn={async () => {
                    const reqClient = client;
                    if (!reqClient) return;
                    const reqHostGen = hostGenRef.current;
                    // Cancel any prior pending OpenAI OAuth PKCE listener before starting a new flow
                    cancelCodexSubFlow(false);
                    try {
                      const flow = await reqClient.call<{ flowId: string; authorizationUrl?: string; localCallbackListening?: boolean }>('auth.subscription.start', { provider: 'openai-codex' });
                      if (!isCurrentHost(reqClient, reqHostGen) || !openRef.current) {
                        if (flow?.flowId) {
                          void reqClient.call('auth.subscription.cancel', { flowId: flow.flowId }).catch(() => {});
                        }
                        return;
                      }
                      if (flow.authorizationUrl) {
                        const safeAuthUrl = validateOAuthAuthorizationUrl(flow.authorizationUrl);
                        if (!safeAuthUrl) {
                          void reqClient.call('auth.subscription.cancel', { flowId: flow.flowId }).catch(() => {});
                          onNotify('Refused unsafe OAuth authorization URL (must be https:// or loopback http://).', 'error');
                          return;
                        }
                        activeCodexFlowRef.current = { flowId: flow.flowId, client: reqClient };
                        setCodexSubFlow({ flowId: flow.flowId, authorizationUrl: safeAuthUrl, localCallbackListening: flow.localCallbackListening });
                        setCodexSubCode('');
                        const opened = await openExternalUrl(safeAuthUrl);
                        if (!isCurrentHost(reqClient, reqHostGen) || !openRef.current) return;
                        onNotify(
                          opened
                            ? 'Opened OpenAI sign-in in your browser. Complete sign-in or paste the callback URL below.'
                            : 'Could not launch browser automatically. Use the OpenAI sign-in link below or paste the callback URL.',
                          'info',
                        );
                      }
                    } catch (err) { if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err); }
                  }}
                  flow={codexSubFlow ? {
                    authorizationUrl: codexSubFlow.authorizationUrl,
                    linkLabel: 'Open OpenAI Sign-In Link',
                    note: codexSubFlow.localCallbackListening ? ' · Listening on localhost:1455/auth/callback' : '',
                    placeholder: 'Paste callback URL or authorization code (if not auto-completed)...',
                  } : null}
                  onOpenLink={(url) => void openExternalUrl(url)}
                  code={codexSubCode}
                  onCodeChange={setCodexSubCode}
                  onComplete={async () => {
                    const reqClient = client;
                    if (!reqClient || !codexSubFlow) return;
                    const reqHostGen = hostGenRef.current;
                    try {
                      if (codexSubCode.trim()) {
                        await reqClient.call('auth.subscription.complete', { flowId: codexSubFlow.flowId, codeOrUrl: codexSubCode.trim() });
                      } else {
                        const st = await reqClient.call<{ status: string; message?: string }>('auth.subscription.status', { flowId: codexSubFlow.flowId });
                        if (!isCurrentHost(reqClient, reqHostGen)) return;
                        if (st.status !== 'authorized') {
                          onNotify(`Sign-in status: ${st.status}${st.message ? ` (${st.message})` : ''}`, 'info');
                          return;
                        }
                      }
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      activeCodexFlowRef.current = null;
                      setCodexSubFlow(null);
                      setCodexSubCode('');
                      const refreshed = await reqClient.call<{ providers: ProviderEntry[] }>('providers.list', { waitForPlugins: false });
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      setProviders(refreshed.providers);
                      onNotify('OpenAI ChatGPT / Codex subscription connected!', 'success');
                    } catch (err) { if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err); }
                  }}
                  onCancel={() => cancelCodexSubFlow(true)}
                />
                {client && (
                  <>
                    <span className="gv-muted" style={{ fontSize: 12 }}>
                      Programs sign in by themselves and keep the sign-in. GoodVibes does not read it.
                    </span>
                    <ProgramAccounts client={client} live={state.programAccounts} project={activeProject} onNotify={onNotify} />
                  </>
                )}
                <div className="gv-card">
                  <div className="gv-row-between">
                    <strong>GitHub Copilot OAuth Sign-In</strong>
                    <div className="gv-row-wrap">
                      {providers.some((p) => p.id === 'github-copilot' && p.configured) && (
                        <button type="button" className="gv-btn" onClick={() => void signOutOfSubscription('github-copilot', 'GitHub Copilot')}>
                          Sign Out
                        </button>
                      )}
                      <button
                        type="button"
                        className="gv-btn gv-btn-accent"
                        onClick={async () => {
                          const reqClient = client;
                          if (!reqClient) return;
                          const reqHostGen = hostGenRef.current;
                          try {
                            const flow = await reqClient.call<{ deviceCode: string; userCode: string; verificationUri: string }>('auth.deviceFlow.start', { provider: 'github-copilot' });
                            if (!isCurrentHost(reqClient, reqHostGen)) return;
                            setCopilotFlow(flow);
                            onNotify(`Enter code ${flow.userCode} at ${flow.verificationUri}`, 'info');
                          } catch (err) { if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err); }
                        }}
                      >
                        Start Device Sign-In
                      </button>
                    </div>
                  </div>
                  {copilotFlow && (
                    <div className="gv-row-between" style={{ fontSize: 12 }}>
                      <span>
                        Open <code>{copilotFlow.verificationUri}</code> and enter code <strong>{copilotFlow.userCode}</strong>
                      </span>
                      <button
                        type="button"
                        className="gv-btn"
                        onClick={async () => {
                          const reqClient = client;
                          if (!reqClient) return;
                          const reqHostGen = hostGenRef.current;
                          try {
                            const poll = await reqClient.call<{ status: string; error?: string }>('auth.deviceFlow.poll', {
                              provider: 'github-copilot',
                              deviceCode: copilotFlow.deviceCode,
                            });
                            if (!isCurrentHost(reqClient, reqHostGen)) return;
                            if (poll.status === 'authorized') {
                              setCopilotFlow(null);
                              const refreshed = await reqClient.call<{ providers: ProviderEntry[] }>('providers.list', { waitForPlugins: false });
                              if (!isCurrentHost(reqClient, reqHostGen)) return;
                              setProviders(refreshed.providers);
                              onNotify('GitHub Copilot authenticated and saved securely!', 'success');
                            } else {
                              onNotify(`Device flow status: ${poll.status}${poll.error ? ` (${poll.error})` : ''}`, 'info');
                            }
                          } catch (err) { if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err); }
                        }}
                      >
                        Verify Sign-In
                      </button>
                    </div>
                  )}
                </div>
                {client && (
                  <Connections
                    client={client}
                    onNotify={onNotify}
                    onChanged={() => {
                      const reqHostGen = hostGenRef.current;
                      void client.call<{ providers: ProviderEntry[] }>('providers.list', { waitForPlugins: false }).then((r) => {
                        if (isCurrentHost(client, reqHostGen)) setProviders(r.providers);
                      }).catch(() => {});
                    }}
                  />
                )}
                <div className="gv-card">
                  <strong>Built-In Native Providers ({filteredProviders.length})</strong>
                  {filteredProviders.map((p) => (
                    <div key={p.id} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <div className="gv-row-between" style={{ fontSize: 12 }}>
                        <div>
                          <strong>{resolveProviderDisplayName(p)}</strong>{p.defaultModels?.[0] ? <> · <code>{p.defaultModels[0]}</code></> : null}
                          {p.apiKeyEnv && <div className="gv-muted" style={{ fontSize: 11 }}>{p.apiKeyEnv}</div>}
                        </div>
                        <div className="gv-row">
                          {p.hold
                            ? <span className="gv-pill gv-pill-warn">{keyHoldLine(p.hold)}</span>
                            : <span className={`gv-pill ${p.configured ? 'gv-pill-ok' : ''}`}>{p.configured ? 'configured' : 'unconfigured'}</span>}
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
                              const reqClient = client;
                              if (!reqClient) return;
                              const reqHostGen = hostGenRef.current;
                              try {
                                await callWithStepUp('secrets.set', { key: p.apiKeyEnv!, value: editingKeyValue.trim() });
                                if (!isCurrentHost(reqClient, reqHostGen)) return;
                                setEditingKeyEnv(null);
                                setEditingKeyValue('');
                                const refreshed = await reqClient.call<{ providers: ProviderEntry[] }>('providers.list', { waitForPlugins: false });
                                if (!isCurrentHost(reqClient, reqHostGen)) return;
                                setProviders(refreshed.providers ?? []);
                                onNotify(`Stored encrypted key ${p.apiKeyEnv}`, 'success');
                              } catch (err) { if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err); }
                            }}
                          >
                            Save
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
                <Suspense fallback={<div className="gv-lazy-fallback">Loading Driver Auth &amp; Context Windows…</div>}>
                  <DriversAndContextPanel client={client} connected={state.connection === 'connected'} onNotify={onNotify} />
                </Suspense>
              </div>
            )}

            {section === 'permissions' && (
              <div className="gv-dest-stack">
                <div className="gv-card">
                  <AutonomySlider
                    hostEpoch={hostEpoch}
                    value={state.autonomyLevel}
                    variant="full"
                    disabled={state.connection !== 'connected'}
                    onChange={async (level) => {
                      const reqClient = client;
                      if (!reqClient || state.connection !== 'connected') return;
                      const reqHostGen = hostGenRef.current;
                      try {
                        await callWithStepUp('autonomy.set', { level });
                        if (isCurrentHost(reqClient, reqHostGen)) {
                          onNotify(`Autonomy level set to ${level === 'yolo' ? 'YOLO!' : level}`, 'success');
                        }
                      } catch (err) {
                        if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                      }
                    }}
                  />
                  <div className="gv-row-between" style={{ marginTop: 4 }}>
                    <span className="gv-muted" style={{ fontSize: 12 }}>Underlying Permission Mode</span>
                    <select
                      aria-label="Underlying Permission Mode"
                      className="gv-select"
                      value={state.permissionMode}
                      disabled={state.connection !== 'connected'}
                      onChange={(e) => {
                        const nextMode = e.target.value as PermissionMode;
                        dispatchPermissionModeChange(nextMode, {
                          currentMode: state.permissionMode,
                          onConfirmYolo: () => setConfirmYoloMode(true),
                          onApply: (mode) => {
                            const reqClient = client;
                            if (!reqClient || state.connection !== 'connected') return;
                            const reqHostGen = hostGenRef.current;
                            void callWithStepUp('permissions.setMode', { mode })
                              .then(() => {
                                if (isCurrentHost(reqClient, reqHostGen)) {
                                  onNotify(`Permission mode set to ${mode}`, 'success');
                                }
                              })
                              .catch((err) => {
                                if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                              });
                          },
                        });
                      }}
                    >
                      {PERMISSION_MODES.map((m) => <option key={m} value={m}>{m}</option>)}
                    </select>
                  </div>
                </div>
                <div className="gv-card">
                  <strong>Decisions System (Jev / Local System One Model)</strong>
                  <div className="gv-muted" style={{ fontSize: 12 }}>
                    Configure hosted Jev or any self-hosted System One-compatible endpoint for <code>jev-decides</code> mode.
                    Local endpoints (e.g. <code>http://127.0.0.1:11434/v1</code>) work without an API key.
                  </div>
                  <input className="gv-input" placeholder="Primary Endpoint URL (e.g. http://127.0.0.1:11434/v1)" value={jevEndpoint ?? ''} onChange={(e) => setJevEndpoint(e.target.value)} />
                  <input className="gv-input" placeholder="Decision model ID (e.g. jev-s1-7b)" value={jevModel ?? ''} onChange={(e) => setJevModel(e.target.value)} />
                  <input className="gv-input" type="password" placeholder="Optional GOODVIBES_DECISION_API_KEY (not required for local endpoints)" value={jevApiKey} onChange={(e) => setJevApiKey(e.target.value)} />

                  <div className="gv-section-label">Ordered Fallback Endpoints{jevFallbacks ? ` (${jevFallbacks.length})` : ''}</div>
                  {!jevFallbacks && jevFallbacksFailed && (
                    <div className="gv-muted" style={{ fontSize: 12 }}>Could not load the fallback endpoints</div>
                  )}
                  {jevFallbacks?.map((fb, idx) => (
                    <div key={`${fb.baseUrl}-${idx}`} className="gv-row-between" style={{ fontSize: 12 }}>
                      <span className="gv-mono">#{idx + 1} {fb.baseUrl}{fb.model ? ` (${fb.model})` : ''}</span>
                      <div className="gv-row">
                        <button
                          type="button"
                          className="gv-icon-btn"
                          aria-label={`Move fallback endpoint ${fb.baseUrl} up`}
                          disabled={idx === 0}
                          onClick={() => setJevFallbacks((prev) => {
                            if (!prev) return prev;
                            const next = [...prev];
                            const tmp = next[idx - 1]!;
                            next[idx - 1] = next[idx]!;
                            next[idx] = tmp;
                            return next;
                          })}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="gv-icon-btn"
                          aria-label={`Move fallback endpoint ${fb.baseUrl} down`}
                          disabled={idx === (jevFallbacks?.length ?? 0) - 1}
                          onClick={() => setJevFallbacks((prev) => {
                            if (!prev) return prev;
                            const next = [...prev];
                            const tmp = next[idx + 1]!;
                            next[idx + 1] = next[idx]!;
                            next[idx] = tmp;
                            return next;
                          })}
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          className="gv-icon-btn"
                          aria-label={`Remove fallback endpoint ${fb.baseUrl}`}
                          onClick={() => setJevFallbacks((prev) => prev?.filter((_, i) => i !== idx))}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>
                  ))}
                  <div className="gv-row">
                    <input className="gv-input" style={{ flex: 1 }} placeholder="Fallback baseUrl (e.g. http://127.0.0.1:8080/v1)" value={fbBaseUrl} onChange={(e) => setFbBaseUrl(e.target.value)} />
                    <input className="gv-input" style={{ width: 140 }} placeholder="Model (optional)" value={fbModel} onChange={(e) => setFbModel(e.target.value)} />
                    <button
                      type="button"
                      className="gv-btn"
                      disabled={!jevFallbacks || !fbBaseUrl.trim()}
                      onClick={() => {
                        setJevFallbacks((prev) => prev && [...prev, { baseUrl: fbBaseUrl.trim(), ...(fbModel.trim() ? { model: fbModel.trim() } : {}) }]);
                        setFbBaseUrl('');
                        setFbModel('');
                      }}
                    >
                      <Plus size={12} /> Add Fallback
                    </button>
                  </div>
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    onClick={async () => {
                      const reqClient = client;
                      if (!reqClient) return;
                      const reqHostGen = hostGenRef.current;
                      try {
                        if (jevApiKey.trim()) {
                          await callWithStepUp('secrets.set', { key: 'GOODVIBES_DECISION_API_KEY', value: jevApiKey.trim() });
                          if (!isCurrentHost(reqClient, reqHostGen)) return;
                          setJevApiKey('');
                        }
                        if (jevEndpoint !== undefined) await callWithStepUp('settings.set', { key: 'decision.baseUrl', value: jevEndpoint.trim() });
                        if (!isCurrentHost(reqClient, reqHostGen)) return;
                        if (jevModel !== undefined) await callWithStepUp('settings.set', { key: 'decision.model', value: jevModel.trim() });
                        if (!isCurrentHost(reqClient, reqHostGen)) return;
                        if (jevFallbacks !== undefined) await callWithStepUp('settings.set', { key: 'decision.fallbacks', value: jevFallbacks });
                        if (isCurrentHost(reqClient, reqHostGen)) onNotify('Saved & reloaded Decisions System + fallbacks', 'success');
                      } catch (err) { if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err); }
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
                        const reqClient = client;
                        if (!reqClient) return;
                        const reqHostGen = hostGenRef.current;
                        if (ruleScope === 'session' && !activeSessionId) {
                          onNotify('Open a chat session first to add a session-scoped rule', 'error');
                          return;
                        }
                        try {
                          const res = await callWithStepUp<{ rules: PolicyRuleEntry[] }>('permissions.rules.add', {
                            scope: ruleScope,
                            toolName: ruleTool.trim(),
                            action: ruleAction,
                            ...(ruleScope === 'workspace' ? { workspaceRoot: activeCwd || '.' } : {}),
                            ...(ruleScope === 'session' && activeSessionId ? { sessionId: activeSessionId } : {}),
                            ...(ruleCmdPrefix.trim() ? { commandPrefix: ruleCmdPrefix.trim() } : {}),
                            ...(rulePathPrefix.trim() ? { pathPrefix: rulePathPrefix.trim() } : {}),
                          });
                          if (!isCurrentHost(reqClient, reqHostGen)) return;
                          setRules(res.rules ?? []);
                          setRuleCmdPrefix('');
                          setRulePathPrefix('');
                          onNotify('Added durable permission rule', 'success');
                        } catch (err) { if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err); }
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
                          {r.covers && !r.commandPrefix && !r.pathPrefix ? <> · <code>{r.covers}</code></> : null}
                        </span>
                        <button
                          type="button"
                          className="gv-btn gv-btn-danger"
                          onClick={() => setConfirmSecurityAction({
                            title: 'Revoke Permission Rule?',
                            message: `Revoke durable ${r.action} rule for "${r.toolName}" (${r.scope})${r.commandPrefix ? ` [cmd: ${r.commandPrefix}]` : ''}${r.pathPrefix ? ` [path: ${r.pathPrefix}]` : ''}${r.covers && !r.commandPrefix && !r.pathPrefix ? ` [${r.covers}]` : ''}?`,
                            confirmLabel: 'Revoke Rule',
                            run: async () => {
                              const reqClient = client;
                              if (!reqClient) return;
                              const reqHostGen = hostGenRef.current;
                              try {
                                await callWithStepUp('permissions.rules.revoke', { id: r.id });
                                if (!isCurrentHost(reqClient, reqHostGen)) return;
                                const refreshed = await reqClient.call<{ rules: PolicyRuleEntry[] }>('permissions.rules.list', {});
                                if (isCurrentHost(reqClient, reqHostGen)) setRules(refreshed.rules);
                              } catch (err) {
                                if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                              }
                            },
                          })}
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
                        const reqClient = client;
                        if (!reqClient) return;
                        const reqHostGen = hostGenRef.current;
                        try {
                          const res = await callWithStepUp<{ patterns: NeverRunEntry[] }>('permissions.neverRun.add', {
                            pattern: neverRunInput.trim(),
                            ...(neverRunLabel.trim() ? { label: neverRunLabel.trim() } : {}),
                          });
                          if (!isCurrentHost(reqClient, reqHostGen)) return;
                          setNeverRunPatterns(res.patterns ?? []);
                          setNeverRunInput('');
                          setNeverRunLabel('');
                          onNotify('Added never-run safety pattern', 'success');
                        } catch (err) { if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err); }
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
                          aria-label={`Remove never-run pattern ${p.pattern}`}
                          onClick={() => setConfirmSecurityAction({
                            title: 'Remove Never-Run Safety Rail?',
                            message: `Remove hard-deny shell pattern "${p.pattern}"${p.label ? ` (${p.label})` : ''}? Never-Run patterns remain enforced even in YOLO! mode.`,
                            confirmLabel: 'Remove Pattern',
                            run: async () => {
                              const reqClient = client;
                              if (!reqClient) return;
                              const reqHostGen = hostGenRef.current;
                              try {
                                const res = await callWithStepUp<{ patterns: NeverRunEntry[] }>('permissions.neverRun.remove', { id: p.id });
                                if (isCurrentHost(reqClient, reqHostGen)) setNeverRunPatterns(res.patterns ?? []);
                              } catch (err) { if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err); }
                            },
                          })}
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  ))}
                </div>

                <div className="gv-card">
                  <div className="gv-row-between">
                    <strong>Untrusted-Content Exposure ({sessionExposures.length})</strong>
                    {activeSessionId && sessionExposures.length > 0 && (
                      <button
                        type="button"
                        className="gv-btn gv-btn-danger"
                        onClick={() => {
                          const targetSessionId = activeSessionId;
                          if (!targetSessionId) return;
                          const reqClient = client;
                          const reqHostGen = hostGenRef.current;
                          setConfirmSecurityAction({
                            title: 'Clear Untrusted-Content Exposure?',
                            message: `Clear the list of ${sessionExposures.length} place(s) session "${targetSessionId}" has read from? The conversation itself does not change.`,
                            confirmLabel: 'Clear Exposure',
                            sessionId: targetSessionId,
                            run: async () => {
                              if (!reqClient || !isCurrentHost(reqClient, reqHostGen)) return;
                              if (activeSessionIdRef.current !== targetSessionId) return;
                              try {
                                await callWithStepUp('exposure.clear', { sessionId: targetSessionId });
                                if (!isCurrentHost(reqClient, reqHostGen)) return;
                                setSessionExposuresBySession((prev) => ({
                                  ...prev,
                                  [targetSessionId]: [],
                                }));
                                onNotify(`Cleared untrusted-content exposure for session ${targetSessionId}`, 'success');
                              } catch (err) {
                                if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                              }
                            },
                          });
                        }}
                      >
                        Clear Untrusted Exposure
                      </button>
                    )}
                  </div>
                  <div className="gv-muted" style={{ fontSize: 12 }}>
                    The web pages, email, CI logs, channels and MCP servers this session has read from. A session can read from as many as it needs, and that never locks it or makes it ask more.
                  </div>
                  {!activeSessionId ? (
                    <div className="gv-muted" style={{ fontSize: 12 }}>No active session selected.</div>
                  ) : sessionExposures.length === 0 ? (
                    <div className="gv-muted" style={{ fontSize: 12 }}>Active session is clean (no external untrusted exposure).</div>
                  ) : (
                    <div style={{ maxHeight: 280, overflowY: 'auto' }}>
                      {sessionExposures.map((ex, idx) => (
                        <div key={`${ex.surface}-${ex.origin}-${idx}`} className="gv-row-between" style={{ fontSize: 12 }}>
                          <span><span className="gv-pill">{ex.surface}</span> <code>{ex.origin}</code></span>
                          <span className="gv-muted">{new Date(ex.at).toLocaleTimeString()}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {section === 'voice' && (
              <div className="gv-dest-stack">
                <div className="gv-card">
                  <div className="gv-row-between">
                    <strong>Language You Speak</strong>
                    <select
                      aria-label="Language You Speak"
                      className="gv-select"
                      value={voiceLanguage}
                      disabled={!client || state.connection !== 'connected'}
                      onChange={async (e) => {
                        const prev = voiceLanguage;
                        const next = e.target.value;
                        const reqClient = client;
                        const reqHostGen = hostGenRef.current;
                        setVoiceLanguage(next);
                        try {
                          await callWithStepUp('settings.set', { key: SPEECH_LANGUAGE_SETTING, value: next });
                        } catch (err) {
                          if (isCurrentHost(reqClient, reqHostGen)) {
                            setVoiceLanguage(prev);
                            notifyRpcErr(err);
                          }
                        }
                      }}
                    >
                      <option value="">Automatic ({speechLanguageName(speechLanguage(navigator.language) ?? 'en-US')})</option>
                      {speechLanguageChoices().map(({ tag, name }) => <option key={tag} value={tag}>{name}</option>)}
                    </select>
                  </div>
                  <div className="gv-muted" style={{ fontSize: 12 }}>
                    For the microphone and the wake word. Automatic takes the language of the browser you speak to.
                  </div>
                </div>
                <div className="gv-card">
                  <strong>Voice Providers (TTS / STT)</strong>
                  <div className="gv-muted" style={{ fontSize: 12 }}>
                    Used for chat microphone dictation (MediaRecorder fallback on Linux/Firefox) and read-aloud TTS. Without a voice name, the provider speaks each text in its language.
                  </div>
                  {voiceProviders.length === 0 ? (
                    <div className="gv-muted" style={{ fontSize: 12 }}>
                      Enable <code>mod-voice</code> in the Modules tab to activate OpenAI/ElevenLabs/local Whisper/Piper voice runtimes.
                    </div>
                  ) : (
                    voiceProviders.map((vp) => (
                      <div key={vp.id} className="gv-row-between" style={{ fontSize: 12 }}>
                        <span><strong>{vp.id}</strong> ({vp.supportsStt ? 'STT' : ''}{vp.supportsStt && vp.supportsTts ? '/' : ''}{vp.supportsTts ? 'TTS' : ''})</span>
                        <span className={`gv-pill ${vp.available ? 'gv-pill-ok' : ''}`}>{vp.available ? 'ready' : 'unconfigured'}</span>
                      </div>
                    ))
                  )}
                  <div className="gv-row">
                    <select
                      className="gv-select"
                      value={voicePrefProvider}
                      onChange={async (e) => {
                        const prev = voicePrefProvider;
                        const v = e.target.value;
                        const reqClient = client;
                        const reqHostGen = hostGenRef.current;
                        setVoicePrefProvider(v);
                        if (!reqClient) return;
                        try {
                          await callWithStepUp('settings.set', { key: 'voice.ttsProvider', value: v });
                        } catch (err) {
                          if (isCurrentHost(reqClient, reqHostGen)) {
                            setVoicePrefProvider(prev);
                            notifyRpcErr(err);
                          }
                        }
                      }}
                    >
                      <option value="">Auto TTS provider</option>
                      {voiceProviders.filter((v) => v.supportsTts).map((v) => <option key={v.id} value={v.id}>{v.id}</option>)}
                    </select>
                    <input
                      className="gv-input"
                      style={{ flex: 1 }}
                      placeholder="Voice name (optional)"
                      value={voicePrefName}
                      onChange={(e) => setVoicePrefName(e.target.value)}
                    />
                    <button
                      type="button"
                      className="gv-btn"
                      disabled={!client || state.connection !== 'connected' || savingVoice}
                      onClick={async () => {
                        const reqClient = client;
                        if (!reqClient || state.connection !== 'connected' || savingVoice) return;
                        const reqHostGen = hostGenRef.current;
                        const nextProvider = voicePrefProvider;
                        const nextVoice = voicePrefName.trim();
                        setSavingVoice(true);
                        try {
                          await callWithStepUp('settings.set', { key: 'voice.ttsProvider', value: nextProvider });
                          if (!isCurrentHost(reqClient, reqHostGen)) return;
                          await callWithStepUp('settings.set', { key: 'voice.ttsVoice', value: nextVoice });
                          if (isCurrentHost(reqClient, reqHostGen)) {
                            onNotify('Saved voice preferences', 'success');
                          }
                        } catch (err) {
                          if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                        } finally {
                          if (isCurrentHost(reqClient, reqHostGen)) setSavingVoice(false);
                        }
                      }}
                    >
                      {savingVoice ? 'Saving…' : 'Save'}
                    </button>
                    <button
                      type="button"
                      className="gv-btn gv-btn-accent"
                      onClick={async () => {
                        const reqClient = client;
                        if (!reqClient) return;
                        const reqHostGen = hostGenRef.current;
                        try {
                          const res = await reqClient.call<{ mimeType: string; audioBase64: string }>('voice.synthesize', {
                            text: 'GoodVibes voice is ready.',
                            language: navigator.language,
                            ...(voicePrefProvider ? { provider: voicePrefProvider } : {}),
                            ...(voicePrefName.trim() ? { voice: voicePrefName.trim() } : {}),
                          });
                          if (!isCurrentHost(reqClient, reqHostGen) || !openRef.current) return;
                          stopActiveAudio();
                          const audio = new Audio(`data:${res.mimeType};base64,${res.audioBase64}`);
                          activeAudioRef.current = audio;
                          audio.onended = () => {
                            if (activeAudioRef.current === audio) activeAudioRef.current = null;
                          };
                          await audio.play();
                          if (isCurrentHost(reqClient, reqHostGen) && openRef.current) {
                            onNotify('Voice test succeeded', 'success');
                          }
                        } catch (err) {
                          if (isCurrentHost(reqClient, reqHostGen) && openRef.current) notifyRpcErr(err);
                        }
                      }}
                    >
                      Test TTS
                    </button>
                  </div>
                </div>
                <div className="gv-card">
                  <strong>Hands-Free Wake Word (Opt-In)</strong>
                  <div className="gv-muted" style={{ fontSize: 12 }}>
                    Off by default. Uses single-tab Web Locks + local speech detection + VAD before sending audio to your configured STT provider.
                  </div>
                  <label className="gv-check-label">
                    <input
                      type="checkbox"
                      checked={wakeWordEnabled}
                      onChange={(e) => {
                        const next = e.target.checked;
                        setWakeWordEnabled(next);
                        setWakeSettingsInStorage(next, wakeWordPhrase);
                        void callWithStepUp('settings.set', { key: 'voice.wake.enabled', value: next }).catch(() => {});
                      }}
                    />
                    Enable wake-word listening in this browser
                  </label>
                  <div className="gv-row">
                    <input
                      className="gv-input"
                      style={{ flex: 1 }}
                      placeholder="Wake phrase (e.g. hey goodvibes)"
                      value={wakeWordPhrase}
                      onChange={(e) => setWakeWordPhrase(e.target.value)}
                    />
                    <button
                      type="button"
                      className="gv-btn"
                      onClick={() => {
                        setWakeSettingsInStorage(wakeWordEnabled, wakeWordPhrase);
                        onNotify(`Updated wake phrase to "${wakeWordPhrase.trim() || 'hey goodvibes'}"`, 'success');
                      }}
                    >
                      Save Phrase
                    </button>
                  </div>
                </div>
              </div>
            )}

            {section === 'remote' && (
              <div className="gv-dest-stack">
                <div className="gv-card">
                  <strong>Remote Device Pairing &amp; QR Code</strong>
                  <div className="gv-muted" style={{ fontSize: 12 }}>
                    Generate a single-use 5-minute pairing code &amp; scannable ISO 18004 QR handoff link for mobile or remote browsers.
                  </div>
                  <label className="gv-muted" style={{ fontSize: 11 }}>
                    Reachable Daemon Origin (Tailscale HTTPS, Cloudflare Tunnel, or LAN URL)
                    <input
                      className="gv-input"
                      style={{ marginTop: 4 }}
                      aria-label="Settings pairing base origin URL"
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
                  <div className="gv-row-wrap">
                    <button
                      type="button"
                      className="gv-btn gv-btn-accent"
                      disabled={pairingAssessment.posture === 'invalid'}
                      onClick={async () => {
                        const reqClient = client;
                        if (!reqClient) return;
                        const reqHostGen = hostGenRef.current;
                        const assessment = assessPairingOrigin(pairingBaseOrigin);
                        if (assessment.posture === 'invalid') {
                          onNotify(assessment.warning ?? 'Enter a valid http:// or https:// pairing origin', 'error');
                          return;
                        }
                        const effectiveOrigin = savePairingOrigin(assessment.origin, reqClient) ?? assessment.origin;
                        try {
                          const qr = await callWithStepUp<{ code: string; url: string; svg: string }>('remote.pairingQr', {
                            baseUrl: effectiveOrigin,
                            ttlMs: 300_000,
                          });
                          if (!isCurrentHost(reqClient, reqHostGen)) return;
                          setPairCode(qr.code);
                          setPairUrl(qr.url);
                          setPairQrSvg(qr.svg);
                          onNotify('Generated pairing QR code', 'success');
                        } catch (err) {
                          if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                        }
                      }}
                    >
                      <QrCode size={13} /> Generate Pairing QR
                    </button>
                    <button
                      type="button"
                      className="gv-btn"
                      onClick={() => {
                        if (onOpenPhoneNode) {
                          onOpenPhoneNode();
                        } else {
                          window.location.hash = '#/phone';
                        }
                        onClose();
                      }}
                    >
                      Open Mobile / Phone Node (#/phone)
                    </button>
                  </div>
                  {pairCode && (
                    <div className="gv-dest-stack" style={{ alignItems: 'center' }}>
                      <pre className="gv-code" style={{ fontSize: 18, letterSpacing: '0.15em', textAlign: 'center', width: '100%' }}>{pairCode}</pre>
                      {pairQrSvg && (
                        <img
                          src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(pairQrSvg)}`}
                          alt="Remote Pairing QR Code"
                          style={{ width: 196, height: 196, borderRadius: 8, background: '#fff', padding: 6 }}
                        />
                      )}
                      {pairUrl && <div className="gv-muted gv-mono" style={{ fontSize: 11, wordBreak: 'break-all' }}>{pairUrl}</div>}
                    </div>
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
                        aria-label={`Toggle module ${m.name}`}
                        checked={m.enabled}
                        disabled={m.builtIn}
                        onChange={async (e) => {
                          const reqClient = client;
                          if (!reqClient) return;
                          const reqHostGen = hostGenRef.current;
                          const checked = e.target.checked;
                          try {
                            await callWithStepUp('modules.setEnabled', { moduleId: m.id, enabled: checked });
                            if (!isCurrentHost(reqClient, reqHostGen)) return;
                            const refreshed = await reqClient.call<{ modules: ModuleEntry[] }>('modules.list', {});
                            if (!isCurrentHost(reqClient, reqHostGen)) return;
                            setModules(refreshed.modules);
                            onNotify(`${checked ? 'Enabled' : 'Disabled'} ${m.name}`, 'info');
                          } catch (err) {
                            if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                          }
                        }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}

            {section === 'plugins' && (
              <Suspense fallback={<div className="gv-lazy-fallback">Loading Plugins Manager…</div>}>
                <PluginsManagerTab
                  client={client}
                  connected={state.connection === 'connected'}
                  callWithStepUp={callWithStepUp}
                  onNotify={onNotify}
                />
              </Suspense>
            )}

            {section === 'diagnostics' && (
              <Suspense fallback={<div className="gv-lazy-fallback">Loading Diagnostics…</div>}>
                <DiagnosticsPanel
                  client={client}
                  connected={state.connection === 'connected'}
                  onNotify={onNotify}
                />
              </Suspense>
            )}

            {section === 'migration' && (
              <div className="gv-dest-stack">
                <div className="gv-card">
                  <strong>Import from GoodVibes v3 (`~/.goodvibes/v3` or `~/.goodvibes`)</strong>
                  <div className="gv-muted" style={{ fontSize: 12 }}>
                    One-way read-only import of v3 settings, projects, companion chat JSONL transcripts, memory, and calendar into isolated `~/.goodvibes/v4`.
                  </div>
                  <label className="gv-row" style={{ gap: 8, fontSize: 12, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={archiveV3AfterImport}
                      onChange={(e) => setArchiveV3AfterImport(e.target.checked)}
                    />
                    <span>Also organize loose legacy `~/.goodvibes/*` v3 files into `~/.goodvibes/v3/` after import</span>
                  </label>
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    onClick={async () => {
                      const reqClient = client;
                      if (!reqClient) return;
                      const reqHostGen = hostGenRef.current;
                      try {
                        const rep = await callWithStepUp<{
                          projectsImported: number;
                          sessionsImported: number;
                          memoriesImported: number;
                          archived?: { archivedEntries: string[] };
                        }>('v3.import', archiveV3AfterImport ? { archiveV3: true } : {});
                        if (!isCurrentHost(reqClient, reqHostGen)) return;
                        const archivedNote = rep.archived && rep.archived.archivedEntries.length > 0
                          ? ` · archived ${rep.archived.archivedEntries.length} legacy v3 items to ~/.goodvibes/v3`
                          : '';
                        setImportStatus(`Imported ${rep.projectsImported} projects, ${rep.sessionsImported} sessions, ${rep.memoriesImported} memories${archivedNote}`);
                        onNotify('Completed GoodVibes v3 import', 'success');
                      } catch (err) {
                        if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                      }
                    }}
                  >
                    Run v3 Import
                  </button>
                  {importStatus && <div className="gv-pill">{importStatus}</div>}
                </div>

                {isDesktopShell() ? (
                  <Suspense fallback={<div className="gv-card gv-muted">Loading Desktop Shell controls…</div>}>
                    <DesktopShellSettings
                      desktopInfo={desktopInfo}
                      activeSessionId={activeSessionId}
                      onNotify={onNotify}
                    />
                  </Suspense>
                ) : desktopInfo ? (
                  <div className="gv-card">
                    <strong>Tauri Desktop Shell Diagnostics</strong>
                    <div className="gv-muted" style={{ fontSize: 12 }}>
                      Version {desktopInfo.version} · Platform: {desktopInfo.platform} · State: <code>{desktopInfo.stateDir}</code>
                    </div>
                  </div>
                ) : null}
              </div>
            )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <>
    {renderInModalPortal(settingsBackdrop, portalTarget)}
    <ConfirmDialog
      open={confirmSecurityAction !== null}
      title={confirmSecurityAction?.title ?? ''}
      message={confirmSecurityAction?.message ?? ''}
      confirmLabel={confirmSecurityAction?.confirmLabel ?? 'Confirm'}
      danger
      onCancel={() => setConfirmSecurityAction(null)}
      onConfirm={() => {
        const pending = confirmSecurityAction;
        setConfirmSecurityAction(null);
        if (pending) void pending.run();
      }}
    />
    <ConfirmDialog
      open={confirmYoloMode}
      title="Enable YOLO! Permission Mode?"
      message="YOLO! auto-approves tool execution without asking, keeping only your hard Never-Run rails, OS sandboxing, and payment-card containment active. You're asked about purchases, and without an answer in time the agent buys within your limits. Continue?"
      confirmLabel="Enable YOLO!"
      danger
      onCancel={() => setConfirmYoloMode(false)}
      onConfirm={() => {
        setConfirmYoloMode(false);
        const reqClient = client;
        if (!reqClient || state.connection !== 'connected') return;
        const reqHostGen = hostGenRef.current;
        void callWithStepUp('permissions.setMode', { mode: 'yolo' })
          .then(() => {
            if (isCurrentHost(reqClient, reqHostGen)) {
              onNotify('Permission mode set to yolo', 'success');
            }
          })
          .catch((err) => {
            if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
          });
      }}
    />
    <StepUpVerificationModal
      open={pendingPrompt !== null}
      prompt={pendingPrompt}
      client={client}
      onCancel={handleCancel}
      onVerified={handleVerified}
    />
    </>
  );
}
