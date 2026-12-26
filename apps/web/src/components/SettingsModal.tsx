import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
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
import { isSwitchedOn, START_AGAIN } from '@goodvibes/contracts/failed-modules';
import { keyHoldLine } from '@goodvibes/contracts/key-hold';
import { PROGRAM_SWITCHES } from '@goodvibes/contracts/programs';
import { SPEECH_LANGUAGE_SETTING, speechLanguage, speechLanguageChoices, speechLanguageName } from '@goodvibes/contracts/speech-language';
import { USAGE_SWITCHES } from '@goodvibes/contracts/usage';
import { getDesktopInfo, type DesktopInfo } from '../lib/desktop-actions.ts';
import { isDesktopShell } from '../lib/desktop-bridge.ts';
import { lazy } from '../lib/lazy-part.ts';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { assessPairingOrigin, getDefaultPairingOrigin, savePairingOrigin } from '../lib/pairing-origin.ts';
import { dispatchPermissionModeChange } from '../lib/permission-mode-guard.ts';
import { onPluginChanged } from '../lib/plugin-slash-commands.ts';
import { isRead, useReadings } from '../lib/readings.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { safeGetLocalStorage, safeSetLocalStorage } from '../lib/safe-browser.ts';
import { speechServiceDoes, speechServiceName, speechServiceStands, type SpeechService } from '../lib/speech-services.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { emptiedSince } from '../lib/typed-text.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { useSubscriptionSignIn } from '../lib/use-subscription-sign-in.ts';
import {
  getStoredWakePhrase,
  isWakeEnabledInStorage,
  setWakeSettingsInStorage,
} from '../lib/voice/wake-settings.ts';
import { AutonomySlider } from './AutonomySlider.tsx';
import { Connections } from './Connections.tsx';
import { DecisionModel, useDecisionModel } from './DecisionModel.tsx';
import { ImportButton } from './ImportButton.tsx';
import { resolveProviderDisplayName } from './ModelPicker.tsx';
import { ConfirmDialog, StepUpVerificationModal } from './Overlays.tsx';
import { ProgramSetupLine, useProgramSetups } from './ProgramSetup.tsx';
import { ProgramAccounts } from './ProgramAccounts.tsx';
import { HistorySize, ProgramSwitches } from './ProgramSwitches.tsx';
import { ReadingLine } from './ReadingLine.tsx';
import {
  SETTINGS_SEARCH_INDEX,
  SETTINGS_SECTION_META,
  type DriverUsageEntry,
  type ModuleEntry,
  type NeverRunEntry,
  type PolicyRuleEntry,
  type ProviderEntry,
  type SettingsSection,
} from './settings-sections.ts';
import { SubscriptionCard } from './SubscriptionCard.tsx';
import { SwitchedOff } from './SwitchedOff.tsx';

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

/** Something from outside that a session has read. */
interface Exposure {
  readonly surface: string;
  readonly origin: string;
  readonly at: number;
}

const exposuresOf = (sessionId: string): string => `exposures:${sessionId}`;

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
  const [sessionExposuresBySession, setSessionExposuresBySession] = useState<Record<string, readonly Exposure[]>>({});
  const sessionExposures = activeSessionId ? (sessionExposuresBySession[activeSessionId] ?? []) : [];
  const { readings, read, note: noteReading } = useReadings(client);
  const [driverUsage, setDriverUsage] = useState<DriverUsageEntry[]>([]);
  const [desktopInfo, setDesktopInfo] = useState<DesktopInfo | null>(null);
  const [importStatus, setImportStatus] = useState('');
  const [archiveV3AfterImport, setArchiveV3AfterImport] = useState(false);
  const [confirmYoloMode, setConfirmYoloMode] = useState(false);

  // Inline provider API key form
  const [editingKeyEnv, setEditingKeyEnv] = useState<string | null>(null);
  const [editingKeyValue, setEditingKeyValue] = useState('');
  const typedKey = useRef({ name: editingKeyEnv, value: editingKeyValue });
  typedKey.current = { name: editingKeyEnv, value: editingKeyValue };

  // Permissions rule + never-run forms
  const [ruleTool, setRuleTool] = useState('exec');
  const [ruleAction, setRuleAction] = useState<'allow' | 'deny'>('allow');
  const [ruleScope, setRuleScope] = useState<'always' | 'workspace' | 'session'>('workspace');
  const [ruleCmdPrefix, setRuleCmdPrefix] = useState('');
  const [rulePathPrefix, setRulePathPrefix] = useState('');
  const [neverRunInput, setNeverRunInput] = useState('');
  const [neverRunLabel, setNeverRunLabel] = useState('');

  // Voice & Remote Pairing state
  const [storedToolRounds, setStoredToolRounds] = useState('200');
  /** What stands in a field and isn't saved yet: what is stored doesn't go over it. */
  const [typedToolRounds, setTypedToolRounds] = useState<string>();
  const maxToolRoundsInput = typedToolRounds ?? storedToolRounds;
  const [savingMaxToolRounds, setSavingMaxToolRounds] = useState(false);
  const [voiceProviders, setVoiceProviders] = useState<readonly SpeechService[]>([]);
  const [voicePrefProvider, setVoicePrefProvider] = useState('');
  const [storedVoiceName, setStoredVoiceName] = useState('');
  const [typedVoiceName, setTypedVoiceName] = useState<string>();
  const voicePrefName = typedVoiceName ?? storedVoiceName;
  /** Counts the choices of a voice and a language: what was read before one of them doesn't go over it. */
  const voiceChoices = useRef(0);
  const [voiceLanguage, setVoiceLanguage] = useState('');
  const [savingVoice, setSavingVoice] = useState(false);
  const [wakeWordEnabled, setWakeWordEnabled] = useState<boolean>(isWakeEnabledInStorage);
  const [wakeWordPhrase, setWakeWordPhrase] = useState<string>(getStoredWakePhrase);
  const [showMemProvenance, setShowMemProvenance] = useState<boolean>(() => safeGetLocalStorage('gv_show_memory_provenance') === '1');
  const [pairingBaseOrigin, setPairingBaseOrigin] = useState<string>(() => getDefaultPairingOrigin(client));
  const [pairCode, setPairCode] = useState('');
  const [pairQrSvg, setPairQrSvg] = useState('');
  const [pairUrl, setPairUrl] = useState('');
  const pairingAsked = useRef(0);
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

  const refreshProviders = async (): Promise<void> => {
    if (!client) return;
    const reqHostGen = hostGenRef.current;
    const { providers: refreshed } = await client.call<{ providers: ProviderEntry[] }>('providers.list', { waitForPlugins: false });
    if (!isCurrentHost(client, reqHostGen)) return;
    setProviders(refreshed);
    noteReading('providers');
  };
  const signInInput = { client, onNotify, onError: notifyRpcErr, onSignedIn: () => void refreshProviders().catch(notifyRpcErr) };
  const chatGptSignIn = useSubscriptionSignIn({ ...signInInput, provider: 'openai-codex', name: 'ChatGPT' });
  const copilotSignIn = useSubscriptionSignIn({ ...signInInput, provider: 'github-copilot', name: 'GitHub Copilot' });
  const signOutOf = async (provider: 'openai-codex' | 'github-copilot', name: string): Promise<void> => {
    if (!client) return;
    const reqHostGen = hostGenRef.current;
    try {
      const { inEnvironment } = await callWithStepUp<{ inEnvironment?: string }>('auth.subscription.logout', { provider });
      if (!isCurrentHost(client, reqHostGen)) return;
      onNotify((inEnvironment && deletedKeyNote(inEnvironment, { deleted: false, inEnvironment: true })) || `Signed out of ${name}.`, 'info');
      await refreshProviders();
    } catch (err) {
      if (isCurrentHost(client, reqHostGen)) notifyRpcErr(err);
    }
  };

  const programSetups = useProgramSetups({
    client,
    isShown: open && section === 'harnesses' && state.connection === 'connected',
    callWithStepUp,
    onNotify,
    onError: notifyRpcErr,
    onChanged: (driverId) => void refreshUsageOf(driverId),
  });
  const decisionModel = useDecisionModel({
    client,
    isShown: open && section === 'permissions',
    isConnected: state.connection === 'connected',
    callWithStepUp,
    onNotify,
    onError: notifyRpcErr,
  });

  useEffect(() => {
    if (prevClientRef.current !== client) {
      prevClientRef.current = client;
      hostGenRef.current += 1;
      setHostEpoch(hostGenRef.current);
      usageReqGenRef.current += 1;
      stopActiveAudio();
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
      setStoredToolRounds('200');
      setTypedToolRounds(undefined);
      setSavingMaxToolRounds(false);
      setVoiceProviders([]);
      setVoicePrefProvider('');
      setStoredVoiceName('');
      setTypedVoiceName(undefined);
      setSavingVoice(false);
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
      stopActiveAudio();
    };
  }, []);

  useEffect(() => {
    if (!open) {
      chatGptSignIn.drop();
      copilotSignIn.drop();
      stopActiveAudio();
      setConfirmYoloMode(false);
      setConfirmSecurityAction(null);
      setEditingKeyEnv(null);
      setEditingKeyValue('');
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
  }, [section]);

  useEffect(() => {
    if (open && props.initialSection) setSection(props.initialSection);
  }, [open, props.initialSection]);

  // The snapshot holds the drivers' status from when this client connected; ask again on opening.
  useEffect(() => {
    if (!open || !client || state.connection !== 'connected') return;
    const reqHostGen = hostGenRef.current;
    void client.openDrivers().then(
      () => { if (isCurrentHost(client, reqHostGen)) noteReading('programs'); },
      (err: unknown) => { if (isCurrentHost(client, reqHostGen)) noteReading('programs', err); },
    );
  }, [open, client, state.connection]);

  const readModules = (): void => {
    void read<{ modules: ModuleEntry[] }>('modules', 'modules.list', {}, (r) => setModules(r.modules));
  };
  const readVoiceProviders = (): void => {
    void read<{ providers: SpeechService[] }>('voiceProviders', 'voice.providers', {}, (r) => setVoiceProviders(r.providers));
  };
  const readRules = (isByPerson = false): void => {
    void read<{ rules: PolicyRuleEntry[] }>('rules', 'permissions.rules.list', {}, (r) => setRules(r.rules), { isByPerson });
  };
  const readNeverRun = (isByPerson = false): void => {
    void read<{ patterns: NeverRunEntry[] }>('neverRun', 'permissions.neverRun.list', {}, (r) => setNeverRunPatterns(r.patterns), { isByPerson });
  };

  const refreshUsage = async (forceRefresh = false): Promise<void> => {
    const reqClient = client;
    if (!reqClient || activeClientRef.current !== reqClient) return;
    const reqHostGen = hostGenRef.current;
    const reqGen = ++usageReqGenRef.current;
    try {
      const res = await reqClient.call<{ usage: DriverUsageEntry[] }>('drivers.usage', { forceRefresh });
      if (reqGen !== usageReqGenRef.current || !isCurrentHost(reqClient, reqHostGen)) return;
      setDriverUsage(res.usage ?? []);
      noteReading('usage');
    } catch (err) {
      if (reqGen === usageReqGenRef.current && isCurrentHost(reqClient, reqHostGen)) noteReading('usage', err);
    }
  };
  const refreshUsageOf = async (driverId: DriverId): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    const reqHostGen = hostGenRef.current;
    try {
      const { usage } = await reqClient.call<{ usage: DriverUsageEntry[] }>('drivers.usage', { driverId });
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      setDriverUsage((known) => [...known.filter((entry) => entry.driverId !== driverId), ...usage]);
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) noteReading('usage', err);
    }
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
    const readProviders = (): void => {
      void read<{ providers: ProviderEntry[] }>('providers', 'providers.list', { waitForPlugins: false }, (r) => setProviders(r.providers));
    };
    readProviders();
    const unsubPlugins = onPluginChanged(client, readProviders);
    readRules();
    readNeverRun();
    readVoiceProviders();
    const choices = voiceChoices.current;
    void read<{ value: unknown }>('voiceProvider', 'settings.get', { key: 'voice.ttsProvider' }, (r) => {
      if (voiceChoices.current === choices) setVoicePrefProvider(typeof r.value === 'string' ? r.value : '');
    });
    void read<{ value: unknown }>('voiceName', 'settings.get', { key: 'voice.ttsVoice' }, (r) => setStoredVoiceName(typeof r.value === 'string' ? r.value : ''));
    void read<{ value: unknown }>('voiceLanguage', 'settings.get', { key: SPEECH_LANGUAGE_SETTING }, (r) => {
      if (voiceChoices.current === choices) setVoiceLanguage(speechLanguage(r.value) ?? '');
    });
    void read<{ value: unknown }>('toolRounds', 'settings.get', { key: 'agent.maxToolRounds' }, ({ value: raw }) => {
      const parsed = typeof raw === 'number'
        ? raw
        : (typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN);
      setStoredToolRounds(Number.isInteger(parsed) && parsed >= 0 && parsed <= 1000 ? String(parsed) : '200');
    });
    void refreshUsage();
    return () => {
      cancelled = true;
      unsubPlugins();
      usageReqGenRef.current += 1;
    };
  }, [open, client, state.connection]);

  // Again when one does not start, or was switched off or repaired somewhere else.
  useEffect(() => {
    if (open && client && state.connection === 'connected') readModules();
  }, [open, client, state.connection, state.failedModules]);

  useEffect(() => {
    if (!open || state.connection !== 'connected' || !activeSessionId) return;
    void read<{ exposures: Exposure[] }>(exposuresOf(activeSessionId), 'exposure.list', { sessionId: activeSessionId }, (r) => {
      setSessionExposuresBySession((prev) => ({ ...prev, [activeSessionId]: r.exposures }));
    });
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

  const isVoiceOff = readings['voiceProviders']?.isOff === true;
  const isPairingOff = isRead(readings['modules']) && modules.some(({ id, enabled }) => id === 'mod-remote-access' && !enabled);
  const voiceChoiceProblem = [readings['voiceProvider'], readings['voiceName']].find((reading) => reading?.problem !== undefined);
  const q = search.trim().toLowerCase();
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
              ['providers', isRead(readings['providers']) ? `Providers (${providers.length})` : 'Providers', KeyRound],
              ['permissions', 'Permissions & Jev', Shield],
              ['voice', 'Voice', Volume2],
              ['remote', 'Remote & QR Pairing', QrCode],
              ['modules', isRead(readings['modules']) ? `Modules (${modules.length})` : 'Modules', Puzzle],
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
                      onChange={(e) => setTypedToolRounds(e.target.value)}
                    />
                    <button
                      type="button"
                      className="gv-btn gv-btn-accent"
                      disabled={!client || state.connection !== 'connected' || savingMaxToolRounds || typedToolRounds === undefined}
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
                            setStoredToolRounds(String(parsed));
                            setTypedToolRounds((now) => (now === typedToolRounds ? undefined : now));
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
                  {readings['toolRounds'] && <ReadingLine reading={readings['toolRounds']} what="The number that is stored" />}
                </div>

                <div className="gv-card">
                  <div className="gv-row-between">
                    <strong>Installed Drivers &amp; Quota Windows ({state.drivers.length})</strong>
                    <button type="button" className="gv-btn" onClick={() => void refreshUsage(true)}>
                      <RefreshCw size={12} /> Probe Usage
                    </button>
                  </div>
                  {readings['programs'] && <ReadingLine reading={readings['programs']} what="How the programs are now" />}
                  {readings['usage'] && <ReadingLine reading={readings['usage']} what="How much of their quota is used" />}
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
                <ReadingLine reading={readings['providers']} what="The providers and which of them have a key" />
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
                  description="Apart from the sign-in of the program Codex."
                  isSignedIn={providers.some((p) => p.id === 'openai-codex' && p.configured)}
                  provider="OpenAI"
                  signIn={chatGptSignIn}
                  onSignOut={() => void signOutOf('openai-codex', 'ChatGPT')}
                />
                {client && (
                  <>
                    <span className="gv-muted" style={{ fontSize: 12 }}>
                      Programs sign in by themselves and keep the sign-in. GoodVibes does not read it.
                    </span>
                    <ProgramAccounts client={client} live={state.programAccounts} project={activeProject} onNotify={onNotify} />
                  </>
                )}
                <SubscriptionCard
                  title="GitHub Copilot"
                  description="Uses the models of your Copilot subscription."
                  isSignedIn={providers.some((p) => p.id === 'github-copilot' && p.configured)}
                  provider="GitHub"
                  signIn={copilotSignIn}
                  onSignOut={() => void signOutOf('github-copilot', 'GitHub Copilot')}
                />
                {client && (
                  <Connections client={client} state={state} onNotify={onNotify} onChanged={() => void refreshProviders().catch(notifyRpcErr)} />
                )}
                <div className="gv-card">
                  <strong>Built-In Native Providers{isRead(readings['providers']) ? ` (${filteredProviders.length})` : ''}</strong>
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
                                // Another key may be typed by now.
                                if (typedKey.current.name === p.apiKeyEnv && typedKey.current.value === editingKeyValue) {
                                  setEditingKeyEnv(null);
                                  setEditingKeyValue('');
                                }
                                await refreshProviders();
                                if (!isCurrentHost(reqClient, reqHostGen)) return;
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
                <DecisionModel {...decisionModel} />

                <div className="gv-card">
                  <strong>Durable Allow / Deny Rules{isRead(readings['rules']) ? ` (${rules.length})` : ''}</strong>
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
                        const emptied = emptiedSince();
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
                          noteReading('rules');
                          setRuleCmdPrefix(emptied(ruleCmdPrefix));
                          setRulePathPrefix(emptied(rulePathPrefix));
                          onNotify('Added durable permission rule', 'success');
                        } catch (err) { if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err); }
                      }}
                    >
                      <Plus size={12} /> Add
                    </button>
                  </div>
                  <ReadingLine reading={readings['rules']} what="The rules" onLoad={() => readRules(true)} />
                  {rules.length === 0 ? (
                    isRead(readings['rules']) && <div className="gv-muted" style={{ fontSize: 12 }}>No remembered permission rules yet.</div>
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
                                setRules((now) => now.filter(({ id }) => id !== r.id));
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
                  <strong>Owner Never-Run Hard-Deny Rail{isRead(readings['neverRun']) ? ` (${neverRunPatterns.length})` : ''}</strong>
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
                        const emptied = emptiedSince();
                        try {
                          const res = await callWithStepUp<{ patterns: NeverRunEntry[] }>('permissions.neverRun.add', {
                            pattern: neverRunInput.trim(),
                            ...(neverRunLabel.trim() ? { label: neverRunLabel.trim() } : {}),
                          });
                          if (!isCurrentHost(reqClient, reqHostGen)) return;
                          setNeverRunPatterns(res.patterns ?? []);
                          noteReading('neverRun');
                          setNeverRunInput(emptied(neverRunInput));
                          setNeverRunLabel(emptied(neverRunLabel));
                          onNotify('Added never-run safety pattern', 'success');
                        } catch (err) { if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err); }
                      }}
                    >
                      Block
                    </button>
                  </div>
                  <ReadingLine reading={readings['neverRun']} what="The patterns" onLoad={() => readNeverRun(true)} />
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
                                if (!isCurrentHost(reqClient, reqHostGen)) return;
                                setNeverRunPatterns(res.patterns ?? []);
                                noteReading('neverRun');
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
                    <strong>Untrusted-Content Exposure{sessionExposures.length > 0 ? ` (${sessionExposures.length})` : ''}</strong>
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
                                noteReading(exposuresOf(targetSessionId));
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
                  {activeSessionId && <ReadingLine reading={readings[exposuresOf(activeSessionId)]} what="The list" />}
                  {!activeSessionId ? (
                    <div className="gv-muted" style={{ fontSize: 12 }}>No active session selected.</div>
                  ) : sessionExposures.length === 0 ? (
                    isRead(readings[exposuresOf(activeSessionId)])
                      && <div className="gv-muted" style={{ fontSize: 12 }}>This session has read nothing from outside.</div>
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
                        voiceChoices.current += 1;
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
                  {readings['voiceLanguage'] && <ReadingLine reading={readings['voiceLanguage']} what="The language that is chosen" />}
                </div>
                <div className="gv-card">
                  <strong>Speech Services</strong>
                  <div className="gv-muted" style={{ fontSize: 12 }}>
                    They write down what you say into the microphone and read answers aloud. Without the name of a voice, a service takes one for the language of the text.
                  </div>
                  {!isVoiceOff && <ReadingLine reading={readings['voiceProviders']} what="The speech services" />}
                  {voiceChoiceProblem && <ReadingLine reading={voiceChoiceProblem} what="The service and the voice that are chosen" />}
                  {isVoiceOff && (
                    <SwitchedOff client={client} call={callWithStepUp} moduleId="mod-voice" onOn={readVoiceProviders} onError={notifyRpcErr}>
                      Voice is switched off.
                    </SwitchedOff>
                  )}
                  {voiceProviders.map((service) => (
                    <div key={service.id} className="gv-row-between" style={{ fontSize: 12 }}>
                      <span><strong>{speechServiceName(service.id)}</strong> {speechServiceDoes(service)}</span>
                      <span className={`gv-pill ${service.available ? 'gv-pill-ok' : ''}`}>{speechServiceStands(service)}</span>
                    </div>
                  ))}
                  <div className="gv-row">
                    <select
                      className="gv-select"
                      value={voicePrefProvider}
                      onChange={async (e) => {
                        const prev = voicePrefProvider;
                        const v = e.target.value;
                        const reqClient = client;
                        const reqHostGen = hostGenRef.current;
                        voiceChoices.current += 1;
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
                      <option value="">First one that is ready</option>
                      {voiceProviders.filter((v) => v.supportsTts).map((v) => <option key={v.id} value={v.id}>{speechServiceName(v.id)}</option>)}
                    </select>
                    <input
                      className="gv-input"
                      style={{ flex: 1 }}
                      placeholder="Voice name (optional)"
                      value={voicePrefName}
                      onChange={(e) => setTypedVoiceName(e.target.value)}
                    />
                    <button
                      type="button"
                      className="gv-btn"
                      disabled={!client || state.connection !== 'connected' || savingVoice || typedVoiceName === undefined}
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
                            setStoredVoiceName(nextVoice);
                            setTypedVoiceName((now) => (now === typedVoiceName ? undefined : now));
                            onNotify('Saved the voice', 'success');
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
                        } catch (err) {
                          if (isCurrentHost(reqClient, reqHostGen) && openRef.current) notifyRpcErr(err);
                        }
                      }}
                    >
                      Hear It
                    </button>
                  </div>
                </div>
                <div className="gv-card">
                  <strong>Wake Word</strong>
                  <div className="gv-muted" style={{ fontSize: 12 }}>
                    Say the wake word and then your message, without touching the page. This browser listens for it with its own speech recognition while GoodVibes is open, in one tab at a time. A speech service from above writes down what you say after it.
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
                    Listen for the wake word in this browser
                  </label>
                  <div className="gv-row">
                    <input
                      className="gv-input"
                      style={{ flex: 1 }}
                      placeholder="hey goodvibes"
                      aria-label="Wake word"
                      value={wakeWordPhrase}
                      onChange={(e) => setWakeWordPhrase(e.target.value)}
                    />
                    <button
                      type="button"
                      className="gv-btn"
                      onClick={() => {
                        setWakeSettingsInStorage(wakeWordEnabled, wakeWordPhrase);
                        onNotify(`The wake word is "${wakeWordPhrase.trim() || 'hey goodvibes'}" now`, 'success');
                      }}
                    >
                      Save Wake Word
                    </button>
                  </div>
                </div>
              </div>
            )}

            {section === 'remote' && isPairingOff && (
              <SwitchedOff client={client} call={callWithStepUp} moduleId="mod-remote-access" onOn={readModules} onError={notifyRpcErr}>
                Switch this on to reach GoodVibes from your phone or another computer.
              </SwitchedOff>
            )}

            {section === 'remote' && !isPairingOff && (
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
                      onChange={(e) => {
                        // A code is for the address it was made with.
                        pairingAsked.current += 1;
                        setPairingBaseOrigin(e.target.value);
                        setPairCode('');
                        setPairQrSvg('');
                        setPairUrl('');
                      }}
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
                        const turn = ++pairingAsked.current;
                        try {
                          const qr = await callWithStepUp<{ code: string; url: string; svg: string }>('remote.pairingQr', {
                            baseUrl: effectiveOrigin,
                            ttlMs: 300_000,
                          });
                          if (!isCurrentHost(reqClient, reqHostGen) || pairingAsked.current !== turn) return;
                          setPairCode(qr.code);
                          setPairUrl(qr.url);
                          setPairQrSvg(qr.svg);
                          onNotify('Generated pairing QR code', 'success');
                        } catch (err) {
                          if (isCurrentHost(reqClient, reqHostGen) && pairingAsked.current === turn) notifyRpcErr(err);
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
                <ReadingLine reading={readings['modules']} what="The modules" />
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
                        checked={isSwitchedOn(m)}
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
                            noteReading('modules');
                            onNotify(`${checked ? 'Enabled' : 'Disabled'} ${m.name}`, 'info');
                          } catch (err) {
                            if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                          }
                        }}
                      />
                    </div>
                    {m.bootError !== undefined && (
                      <div className="gv-banner-warn" role="alert" style={{ fontSize: 12, marginTop: 8 }}>
                        Does not start: {m.bootError}
                        <div>{START_AGAIN}</div>
                      </div>
                    )}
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
                  sessions={state.sessions}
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
