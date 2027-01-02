import { Suspense, useEffect, useRef, useState } from 'react';
import { Activity, Bot, Check, Cpu, KeyRound, LogOut, Palette, Plus, Puzzle, QrCode, RefreshCw, Search, Shield, Trash2, Upload, Volume2, X } from 'lucide-react';
import {
  listNotices,
  programState,
  projectPlace,
  ruleLine,
  savedRuleNotice,
  storeKeys,
  whyNotLoaded,
  type ClientRuntimeState,
  type GoodVibesClient,
  type ModelLists,
  type SavedRules,
} from '@goodvibes/client-runtime';
import {
  deletedKeyNote,
  getAutonomyLevelSpec,
  KEEPS_CONVERSATIONS,
  mayCall,
  PERMISSION_MODE_MEANINGS,
  PERMISSION_MODES,
  REASONING_CHOICES,
  type DriverId,
  type PermissionMode,
  type ReasoningChoice,
} from '@goodvibes/contracts';
import { SANDBOX_FOR_COMMANDS } from '@goodvibes/contracts/command-sandbox';
import { clockFormat } from '@goodvibes/contracts/date-language';
import { isSwitchedOn, START_AGAIN } from '@goodvibes/contracts/module-start-failures';
import { PROGRAM_SWITCHES, programOfKey } from '@goodvibes/contracts/programs';
import { OWN_AGENT_SWITCHES } from '@goodvibes/contracts/provider-cache';
import { savedAccess } from '@goodvibes/contracts/provider-settings';
import { USAGE_SWITCHES } from '@goodvibes/contracts/usage';
import { getDesktopInfo, type DesktopInfo } from '../lib/desktop-actions.ts';
import { isDesktopShell } from '../lib/desktop-bridge.ts';
import { useFollowing } from '../lib/use-live-reading.ts';
import { lazy } from '../lib/lazy-part.ts';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { dispatchPermissionModeChange, YOLO_MESSAGE } from '../lib/permission-mode-guard.ts';
import { onPluginChanged } from '../lib/plugin-slash-commands.ts';
import { isRead, isUpToDate, useReadings } from '../lib/use-readings.ts';
import { MACHINE_PAGE_MODULES } from '../lib/page-modules.ts';
import { hasSettings, isSwitchedOff, mayDoEverything, WithFullRights } from '../lib/rights.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { safeGetLocalStorage, safeSetLocalStorage } from '../lib/safe-browser.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { COLOR_THEMES, type UiTheme } from '../lib/themes.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import { useWhyFailed } from '../lib/use-client-calls.ts';
import { useModelFailure } from '../lib/use-model-failure.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { useSubscriptionSignIn } from '../lib/use-subscription-sign-in.ts';
import { useWantedRow } from '../lib/use-row-highlight.ts';
import { AutonomySlider } from './AutonomySlider.tsx';
import { Connections } from './Connections.tsx';
import { DecisionModel, useDecisionModel } from './DecisionModel.tsx';
import { AS_TYPED, Field } from './FormField.tsx';
import { ImportButton } from './ImportButton.tsx';
import { resolveProviderDisplayName } from './ModelPicker.tsx';
import { ConfirmDialog, StepUpVerificationModal } from './Overlays.tsx';
import { PairDevice } from './PairDevice.tsx';
import { ProgramSetupLine, useProgramSetups } from './ProgramSetup.tsx';
import { ProgramAccounts } from './ProgramAccounts.tsx';
import { AgentModels } from './AgentModels.tsx';
import { BackupModels } from './BackupModels.tsx';
import { DefaultModel } from './DefaultModel.tsx';
import { ProgramChoice } from './ProgramChoice.tsx';
import { HistorySize, ProgramSwitches } from './ProgramSwitches.tsx';
import { ProviderList } from './ProviderList.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import {
  COPIED_HOME_SEARCH,
  SETTINGS_SEARCH_INDEX,
  SETTINGS_SECTION_META,
  sectionMetaFor,
  type DriverUsageEntry,
  type ModuleEntry,
  type NeverRunEntry,
  type PolicyRuleEntry,
  type ProviderEntry,
  type SettingsSection,
} from './settings-sections.ts';
import { SubscriptionCard } from './SubscriptionCard.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';
import { Tab } from './Tab.tsx';
import { WakeWord } from './WakeWord.tsx';
import '../styles/settings.css';

export type { SettingsSection };

const AssistantSettings = lazy(() =>
  import('./AssistantSettings.tsx').then((m) => ({ default: m.AssistantSettings })),
);
const DiagnosticsPanel = lazy(() =>
  import('./DiagnosticsPanel.tsx').then((m) => ({ default: m.DiagnosticsPanel })),
);
const RunningHooks = lazy(() => import('./HooksPanel.tsx').then((m) => ({ default: m.RunningHooks })));
const PluginsManagerTab = lazy(() =>
  import('./PluginsManagerTab.tsx').then((m) => ({ default: m.PluginsManagerTab })),
);
const DriversAndContextPanel = lazy(() =>
  import('./DriversAndContextPanel.tsx').then((m) => ({ default: m.DriversAndContextPanel })),
);
const VoiceSettings = lazy(() =>
  import('./VoiceSettings.tsx').then((m) => ({ default: m.VoiceSettings })),
);
const DesktopShellSettings = lazy(() =>
  import('./DesktopShellSettings.tsx').then((m) => ({ default: m.DesktopShellSettings })),
);

export type UiDensity = 'comfortable' | 'compact';

/** Something from outside that a session has read. */
interface Exposure {
  readonly surface: string;
  readonly origin: string;
  readonly at: number;
}

const exposuresOf = (sessionId: string): string => `exposures:${sessionId}`;
// Kept, because a long list is drawn anew for every key typed in the settings
const READ_AT = clockFormat({ dateStyle: 'medium', timeStyle: 'short' });
/** A command or an address without a blank wraps, so that what stands beside it stays in the row. */
const SANDBOX_SWITCHES = [SANDBOX_FOR_COMMANDS];
const LONG_TEXT = { minWidth: 0, overflowWrap: 'anywhere' } as const;
const PROVIDERS_WITH_A_PROGRAM = [['openai', 'OpenAI'], ['anthropic', 'Anthropic'], ['meta', 'Meta'], ['google', 'Google']] as const;

export function SettingsModal(props: {
  readonly open: boolean;
  readonly initialSection?: SettingsSection | undefined;
  /** What it is opened for: a provider, a connection or the account of a program. */
  readonly initialRow?: string | undefined;
  readonly onClose: () => void;
  readonly client: GoodVibesClient | null;
  readonly state: ClientRuntimeState;
  readonly activeCwd: string;
  readonly activeSessionId?: string | undefined;
  /** Keeps what is typed for one computer apart from another one's. */
  readonly hostId?: string;
  readonly theme: UiTheme;
  readonly density: UiDensity;
  readonly reducedMotion: boolean;
  readonly reasoningEffort: ReasoningChoice;
  readonly onChangeTheme: (t: UiTheme) => void;
  readonly onChangeDensity: (d: UiDensity) => void;
  readonly onChangeReducedMotion: (v: boolean) => void;
  readonly onChangeReasoningEffort: (e: ReasoningChoice) => void;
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

  const [wantedSection, setSection] = useState<SettingsSection>(props.initialSection ?? 'harnesses');
  const { rights } = state;
  const isEverythingHere = mayDoEverything(rights);
  const section = hasSettings(state, wantedSection) ? wantedSection : isEverythingHere ? 'modules' : 'appearance';
  const hasStored = mayCall(rights, 'settings.get');
  const isVoiceOff = isSwitchedOff(state, MACHINE_PAGE_MODULES.voice);
  const hasVoice = hasStored && mayCall(rights, 'voice.providers') && !isVoiceOff;
  const sectionMeta = sectionMetaFor({ hasVoice, hasImport: isEverythingHere });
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
  const levelOfOpenChat = state.sessions.find(({ id }) => id === activeSessionId)?.autonomyLevel;
  const { readings, read, note: noteReading } = useReadings(client);
  const [driverUsage, setDriverUsage] = useState<DriverUsageEntry[]>([]);
  const [desktopInfo, setDesktopInfo] = useState<DesktopInfo | null>(null);
  const [importStatus, setImportStatus] = useState('');
  const [archiveV3AfterImport, setArchiveV3AfterImport] = useState(false);
  const [confirmYoloMode, setConfirmYoloMode] = useState(false);

  /** The provider whose form is open. */
  const [providerToSet, setProviderToSet] = useState<string | null>(null);

  // Permissions rule + never-run forms
  const [ruleTool, setRuleTool] = useState('exec');
  const [ruleAction, setRuleAction] = usePlaceState<'allow' | 'deny'>('typed.rules.action', 'allow');
  const [ruleScope, setRuleScope] = usePlaceState<'always' | 'workspace' | 'session'>('typed.rules.where', 'workspace');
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
  const [showMemProvenance, setShowMemProvenance] = useState<boolean>(() => safeGetLocalStorage('gv_show_memory_provenance') === '1');
  const usageReqGenRef = useRef(0);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const activeSessionIdRef = useRef<string | undefined>(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const prevClientRef = useRef<GoodVibesClient | null>(client);
  const hostGenRef = useRef(0);
  const [hostEpoch, setHostEpoch] = useState(0);

  const mountedRef = useRef(true);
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
  useWantedRow(dialogRef, portalTarget ? props.initialRow : undefined);
  const isSameHost = (reqClient: GoodVibesClient | null, reqHostGen: number): boolean =>
    activeClientRef.current === reqClient && hostGenRef.current === reqHostGen;
  const isCurrentHost = (reqClient: GoodVibesClient | null, reqHostGen: number): boolean =>
    mountedRef.current && isSameHost(reqClient, reqHostGen);
  const whyFailed = useWhyFailed();
  const tellFailed = (err: unknown, reqClient: GoodVibesClient | null, reqHostGen: number): void => {
    const why = whyFailed(err);
    if (why !== undefined && isSameHost(reqClient, reqHostGen)) onNotify(errMsg(why), 'error');
  };

  const refreshProviders = async (): Promise<void> => {
    if (!client) return;
    const reqHostGen = hostGenRef.current;
    const { providers: refreshed } = await client.call<{ providers: ProviderEntry[] }>('providers.list', { waitForPlugins: false });
    if (!isCurrentHost(client, reqHostGen)) return;
    setProviders(refreshed);
    noteReading('providers');
  };
  const saveAccess = async (provider: ProviderEntry, keyName: string, changes: Readonly<Record<string, string | null>>): Promise<boolean> => {
    if (!client) return false;
    const reqHostGen = hostGenRef.current;
    const isPast = (): boolean => !isCurrentHost(client, reqHostGen);
    const name = resolveProviderDisplayName(provider);
    let note: string | undefined;
    try {
      note = await storeKeys(callWithStepUp, changes);
    } catch (err) {
      tellFailed(err, client, reqHostGen);
      return false;
    }
    if (isPast()) return false;
    onNotify([`${savedAccess(name, keyName, changes)}.`, note].filter(Boolean).join(' '), 'success');
    void refreshProviders().catch(notifyRpcErr);
    // Whether the provider takes what was entered shows when it is asked for its models.
    void client.call<ModelLists>('models.refresh', { force: true, providerId: provider.id }).then(
      (lists) => {
        const notice = listNotices(lists)[provider.id.toLowerCase()];
        if (notice && !isPast()) onNotify(notice, 'error');
      },
      (err: unknown) => {
        if (!isPast()) onNotify(`The models of ${name} could not be read: ${whyNotLoaded(err)}`, 'error');
      },
    );
    return true;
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
      tellFailed(err, client, reqHostGen);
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
  const modelFailure = useModelFailure({
    client,
    isConnected: open && section === 'permissions' && state.connection === 'connected',
    level: state.autonomyLevel,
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
      setConfirmSecurityAction(null);
      setModules([]);
      setProviders([]);
      setRules([]);
      setNeverRunPatterns([]);
      setSessionExposuresBySession({});
      setDriverUsage([]);
      setImportStatus('');
      setConfirmYoloMode(false);
      setProviderToSet(null);
      setStoredToolRounds('200');
      setTypedToolRounds(undefined);
      setSavingMaxToolRounds(false);
    }
  }, [client]);

  useEffect(() => {
    setConfirmSecurityAction((prev) => (prev?.sessionId && prev.sessionId !== activeSessionId ? null : prev));
  }, [activeSessionId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      chatGptSignIn.drop();
      copilotSignIn.drop();
      setConfirmYoloMode(false);
      setConfirmSecurityAction(null);
      setProviderToSet(null);
    }
  }, [open]);

  useEffect(() => {
    if (section !== 'providers') setProviderToSet(null);
  }, [section]);

  // It comes up with that section by itself. Setting it again then would undo a click made in the meantime.
  useOnChange([open, props.initialSection], () => {
    if (open && props.initialSection) setSection(props.initialSection);
  });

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
    if (isEverythingHere) {
      readRules();
      readNeverRun();
    }
    if (hasStored) {
      void read<{ value: unknown }>('toolRounds', 'settings.get', { key: 'agent.maxToolRounds' }, ({ value: raw }) => {
        const parsed = typeof raw === 'number'
          ? raw
          : (typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN);
        setStoredToolRounds(Number.isInteger(parsed) && parsed >= 0 ? String(parsed) : '200');
      });
    }
    if (mayCall(rights, 'drivers.usage')) void refreshUsage();
    return () => {
      cancelled = true;
      unsubPlugins();
      usageReqGenRef.current += 1;
    };
  }, [open, client, state.connection, isEverythingHere, hasStored]);

  // On the other tabs another account may have been signed in meanwhile, with limits of its own.
  useEffect(() => {
    if (open && section === 'harnesses' && driverUsage.length > 0) void refreshUsage();
  }, [section]);

  // The lists of the models change with the keys, and a password manager can have given one by now.
  useFollowing(String(state.listChanges?.models), { isShown: open && client !== null && state.connection === 'connected' }, async () => {
    await refreshProviders();
  });

  // Again when one does not start, or was switched on or off or repaired somewhere else.
  useEffect(() => {
    if (open && client && state.connection === 'connected' && mayCall(rights, 'modules.list')) readModules();
  }, [open, client, state.connection, state.failedModules, state.listChanges?.modules, rights]);

  useEffect(() => {
    if (!open || state.connection !== 'connected' || !activeSessionId || !isEverythingHere) return;
    void read<{ exposures: Exposure[] }>(exposuresOf(activeSessionId), 'exposure.list', { sessionId: activeSessionId }, (r) => {
      setSessionExposuresBySession((prev) => ({ ...prev, [activeSessionId]: r.exposures }));
    });
  }, [open, client, state.connection, activeSessionId, isEverythingHere]);

  if (!open) return null;
  const activeProjectId = state.sessions.find(({ id }) => id === activeSessionId)?.projectId;
  const activeProject = state.projects.find(({ id }) => id === activeProjectId);
  const storedSettings = {
    client,
    isConnected: state.connection === 'connected',
    onSet: (key: string, value: boolean | number | string) => callWithStepUp('settings.set', { key, value }),
    onError: notifyRpcErr,
  };

  const isPairingOff = isRead(readings['modules']) && modules.some(({ id, enabled }) => id === 'mod-remote-access' && !enabled);
  const q = search.trim().toLowerCase();
  // Those that are always on come last
  const filteredModules = modules
    .filter((m) => !q || m.name.toLowerCase().includes(q) || m.description.toLowerCase().includes(q) || m.id.includes(q))
    .sort((a, b) => Number(a.builtIn) - Number(b.builtIn));
  const { initialRow } = props;
  const wantedProgram = initialRow === undefined ? undefined : programOfKey(initialRow);
  const isPartWanted = initialRow === 'keys' || initialRow === 'local' || initialRow === 'decision-model';
  const goneProvider = !wantedProgram && !isPartWanted && isRead(readings['providers']) && !providers.some(({ id }) => id === initialRow) ? initialRow : undefined;
  const filteredProviders = providers.filter(
    (p) => !p.isConnection && (!q
      || resolveProviderDisplayName(p).toLowerCase().includes(q)
      || p.id.toLowerCase().includes(q)
      || (p.defaultModels ?? []).some((m) => m.toLowerCase().includes(q))),
  );

  const activeMeta = sectionMeta[section];
  const searchable = [...SETTINGS_SEARCH_INDEX, ...(state.copiedHome ? [COPIED_HOME_SEARCH] : [])]
    .filter((entry) => hasSettings(state, entry.section) && (isEverythingHere || !entry.needsFullRights));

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
              ['harnesses', Cpu],
              ['providers', KeyRound],
              ['assistant', Bot],
              ['permissions', Shield],
              ['voice', Volume2],
              ['remote', QrCode],
              ['modules', Puzzle],
              ['plugins', Puzzle],
              ['appearance', Palette],
              ['diagnostics', Activity],
              ['migration', Upload],
            ] as const).filter(([id]) => hasSettings(state, id)).map(([id, Icon]) => {
              const count = id === 'providers' ? providers.length : modules.length;
              const label = (id === 'providers' || id === 'modules') && isRead(readings[id])
                ? `${sectionMeta[id].title} (${count})`
                : sectionMeta[id].title;
              const hasSearchHit = Boolean(q) && (
                label.toLowerCase().includes(q)
                || searchable.some((entry) => entry.section === id && (entry.title.toLowerCase().includes(q) || entry.keywords.includes(q)))
                || (id === 'modules' && filteredModules.length > 0)
                || (id === 'providers' && filteredProviders.length > 0)
              );
              return (
                <button
                  key={id}
                  type="button"
                  className={`gv-nav-item ${section === id ? 'active' : ''}`}
                  aria-current={section === id ? 'page' : undefined}
                  style={q && !hasSearchHit ? { opacity: 0.45 } : undefined}
                  onClick={() => setSection(id)}
                >
                  <span className="gv-row"><Icon size={14} /> {label}</span>
                  {hasSearchHit && <span className="gv-pill gv-pill-ok">found</span>}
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
                <strong>Go to</strong>
                <div className="gv-row-wrap">
                  {searchable.filter(
                    (e) => e.title.toLowerCase().includes(q) || e.keywords.includes(q),
                  ).map((e) => (
                    <button
                      key={e.title}
                      type="button"
                      className={`gv-btn ${section === e.section ? 'gv-btn-accent' : ''}`}
                      aria-current={section === e.section ? 'page' : undefined}
                      onClick={() => setSection(e.section)}
                    >
                      {sectionMeta[e.section] === SETTINGS_SECTION_META[e.section] ? e.title : sectionMeta[e.section].title}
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
                      <div className="gv-muted" style={{ fontSize: 12 }}>Light, dark, as your system has it, or one of the others.</div>
                    </div>
                    <div className="gv-segmented" role="group" aria-label="Theme">
                      {(['light', 'dark', 'auto'] as const).map((t) => (
                        <button
                          key={t}
                          type="button"
                          className={`gv-segmented-btn ${theme === t ? 'active' : ''}`}
                          aria-pressed={theme === t}
                          onClick={() => onChangeTheme(t)}
                        >
                          {t[0]!.toUpperCase() + t.slice(1)}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="gv-theme-choices" role="group" aria-label="Themes with colors of their own">
                    {COLOR_THEMES.map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        data-theme={t.id}
                        className="gv-theme-choice"
                        aria-pressed={theme === t.id}
                        onClick={() => onChangeTheme(t.id)}
                      >
                        <span className="gv-theme-dots" aria-hidden="true"><i /><i /><i /></span>
                        {t.name}
                        {theme === t.id && <Check size={13} />}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="gv-card">
                  <div className="gv-row-between">
                    <strong>Spacing</strong>
                    <div className="gv-segmented" role="group" aria-label="Spacing">
                      <button type="button" className={`gv-segmented-btn ${density === 'comfortable' ? 'active' : ''}`} aria-pressed={density === 'comfortable'} onClick={() => onChangeDensity('comfortable')}>Comfortable</button>
                      <button type="button" className={`gv-segmented-btn ${density === 'compact' ? 'active' : ''}`} aria-pressed={density === 'compact'} onClick={() => onChangeDensity('compact')}>Compact</button>
                    </div>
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
                    Show under a reply which memories and knowledge it was given
                  </label>
                </div>
              </div>
            )}

            <Tab id="harnesses" shown={section}>{section === 'harnesses' && (
              <div className="gv-dest-stack">
                <WithFullRights><div className="gv-card">
                  <strong>New chats and agents</strong>
                  <div className="gv-muted" style={{ fontSize: 12 }}>
                    New chats begin with this program and this model, and agents too as long as there are no models for agents below. They keep them when you change it here. What you choose in a chat becomes this too.
                  </div>
                  <ProgramChoice
                    label="Program for new chats"
                    client={client}
                    programs={state.drivers}
                    value={state.defaultDriver}
                    isOff={!client || state.connection !== 'connected'}
                    onChange={(driverId) => {
                      const reqClient = client;
                      if (!reqClient || state.connection !== 'connected') return;
                      const reqHostGen = hostGenRef.current;
                      void callWithStepUp('drivers.setDefault', { driverId }).catch((err) => {
                        tellFailed(err, reqClient, reqHostGen);
                      });
                    }}
                  />
                  {/* Each ACP agent has models of its own */}
                  {state.defaultDriver !== 'acp' && (
                    <DefaultModel
                      client={client}
                      isConnected={state.connection === 'connected'}
                      driverId={state.defaultDriver}
                      reasoningEffort={reasoningEffort}
                      onSet={(key, value) => callWithStepUp('settings.set', { key, value })}
                      onError={notifyRpcErr}
                    />
                  )}
                </div>

                <AgentModels
                  client={client}
                  state={state}
                  reasoningEffort={reasoningEffort}
                  onChange={(change) => callWithStepUp('agents.changeModels', change)}
                  onError={notifyRpcErr}
                />

                <BackupModels
                  client={client}
                  isConnected={state.connection === 'connected'}
                  reasoningEffort={reasoningEffort}
                  call={callWithStepUp}
                  onError={notifyRpcErr}
                />

                <div className="gv-card">
                  <strong>Programs by provider</strong>
                  <div className="gv-muted" style={{ fontSize: 12 }}>
                    When you choose a model of one of these providers in a GoodVibes chat, this program runs it, with the account you use there.
                  </div>
                  {PROVIDERS_WITH_A_PROGRAM.map(([prov, name]) => (
                    <div key={prov} className="gv-row-between">
                      <span>{name}</span>
                      <ProgramChoice
                        label={`Program for ${name}`}
                        client={client}
                        programs={state.drivers}
                        value={state.providerDrivers[prov] ?? 'native'}
                        isOff={!client || state.connection !== 'connected'}
                        onChange={(driverId) => {
                          const reqClient = client;
                          if (!reqClient || state.connection !== 'connected') return;
                          const reqHostGen = hostGenRef.current;
                          void callWithStepUp('drivers.setProvider', { provider: prov, driverId }).catch((err) => {
                            tellFailed(err, reqClient, reqHostGen);
                          });
                        }}
                      />
                    </div>
                  ))}
                </div></WithFullRights>

                <ProgramSwitches title="Conversations with Outside Programs" switches={PROGRAM_SWITCHES} {...storedSettings}>
                  <HistorySize {...storedSettings} />
                </ProgramSwitches>
                <ProgramSwitches title="Usage History" switches={USAGE_SWITCHES} {...storedSettings} />

                <ProgramSwitches title="Chats Kept at the Provider" switches={OWN_AGENT_SWITCHES} {...storedSettings} />

                <WithFullRights><div className="gv-card">
                  <strong>Tool rounds in a reply</strong>
                  <div className="gv-muted" style={{ fontSize: 12 }}>
                    How often GoodVibes' own agent may use tools one after another in one reply, or 0 for as often as it needs. It is 200 at first.
                  </div>
                  <div className="gv-row">
                    <input
                      aria-label="Tool rounds in a reply"
                      className="gv-input"
                      type="number"
                      min={0}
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
                        if (!Number.isSafeInteger(parsed)) {
                          onNotify('Enter a whole number, or 0.', 'error');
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
                              parsed === 0 ? 'Saved: as many tool rounds as a reply needs.' : `Saved: up to ${parsed} tool rounds in a reply.`,
                              'success',
                            );
                          }
                        } catch (err) {
                          tellFailed(err, reqClient, reqHostGen);
                        } finally {
                          if (isCurrentHost(reqClient, reqHostGen)) setSavingMaxToolRounds(false);
                        }
                      }}
                    >
                      {savingMaxToolRounds ? 'Saving…' : 'Save'}
                    </button>
                  </div>
                  {readings['toolRounds'] && <LoadStatusLine reading={readings['toolRounds']} what="The number that is stored" />}
                </div></WithFullRights>

                <div className="gv-card">
                  <div className="gv-row-between">
                    <strong>Programs and what is used of their limits</strong>
                    <button type="button" className="gv-btn" onClick={() => void refreshUsage(true)}>
                      <RefreshCw size={12} /> Check again
                    </button>
                  </div>
                  {readings['programs'] && <LoadStatusLine reading={readings['programs']} what="How the programs are now" />}
                  {readings['usage'] && <LoadStatusLine reading={readings['usage']} what="What is used of their limits" />}
                  {state.drivers.map((d) => {
                    const usage = driverUsage.find((u) => u.driverId === d.id);
                    const setup = programSetups.of(d.id);
                    return (
                      <div key={d.id} data-row={`how ${d.id} is`} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <div className="gv-row-between" style={{ fontSize: 12 }}>
                          <strong>{d.displayName || d.id}</strong>
                          {programState(d) && !(setup && !setup.installed) && <span className="gv-muted">{programState(d)}</span>}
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
                <Suspense fallback={<div className="gv-lazy-fallback">Loading…</div>}>
                  <DriversAndContextPanel client={client} connected={state.connection === 'connected'} accounts={state.programAccounts} onNotify={onNotify} />
                </Suspense>
              </div>
            )}</Tab>

            <Tab id="providers" shown={section}>{section === 'providers' && (
              <div className="gv-dest-stack">
                <LoadStatusLine reading={readings['providers']} what="The providers and which of them have a key" />
                <WithFullRights><div className="gv-card">
                  <div className="gv-row-between">
                    <strong>Default Reasoning Effort</strong>
                    <select className="gv-select" aria-label="Default reasoning effort" value={reasoningEffort} onChange={(e) => onChangeReasoningEffort(e.target.value as ReasoningChoice)}>
                      {REASONING_CHOICES.map((e) => <option key={e} value={e}>{e === 'auto' ? 'auto (up to the model)' : e}</option>)}
                    </select>
                  </div>
                </div></WithFullRights>
                <SubscriptionCard
                  row="openai-codex"
                  title="ChatGPT subscription for GoodVibes' own agent"
                  description="Apart from the sign-in of the program Codex."
                  account={providers.find(({ id }) => id === 'openai-codex')}
                  provider="OpenAI"
                  signIn={chatGptSignIn}
                  onSignOut={() => void signOutOf('openai-codex', 'ChatGPT')}
                />
                {client && (
                  <>
                    <span className="gv-muted" style={{ fontSize: 12 }}>
                      Programs sign in by themselves and keep the sign-in. GoodVibes does not read it.
                    </span>
                    <ProgramAccounts client={client} live={state.programAccounts} project={activeProject} wanted={wantedProgram} onNotify={onNotify} />
                  </>
                )}
                <SubscriptionCard
                  row="github-copilot"
                  title="GitHub Copilot"
                  description="Uses the models of your Copilot subscription."
                  account={providers.find(({ id }) => id === 'github-copilot')}
                  provider="GitHub"
                  signIn={copilotSignIn}
                  onSignOut={() => void signOutOf('github-copilot', 'GitHub Copilot')}
                />
                {client && (
                  <Connections client={client} state={state} gone={goneProvider} onNotify={onNotify} onChanged={() => void refreshProviders().catch(notifyRpcErr)} />
                )}
                <ProviderList
                  providers={filteredProviders}
                  isRead={isRead(readings['providers'])}
                  openId={providerToSet}
                  onOpen={setProviderToSet}
                  onSave={saveAccess}
                />
              </div>
            )}</Tab>

            <Tab id="assistant" shown={section}>{section === 'assistant' && (
              <Suspense fallback={<div className="gv-muted">Loading…</div>}>
                <AssistantSettings
                  client={client}
                  isConnected={state.connection === 'connected'}
                  hostId={props.hostId ?? ''}
                  activeProjectId={activeProject?.id}
                  activeCwd={activeCwd}
                  onNotify={onNotify}
                  onClose={onClose}
                />
              </Suspense>
            )}</Tab>

            <Tab id="permissions" shown={section}>{section === 'permissions' && (
              <div className="gv-dest-stack">
                <div className="gv-card">
                  <AutonomySlider
                    hostEpoch={hostEpoch}
                    value={state.autonomyLevel}
                    isOfChat={false}
                    failure={modelFailure}
                    disabled={state.connection !== 'connected'}
                    onChange={async (level) => {
                      const reqClient = client;
                      if (!reqClient || state.connection !== 'connected') return;
                      const reqHostGen = hostGenRef.current;
                      try {
                        await callWithStepUp('autonomy.set', { level });
                        if (isCurrentHost(reqClient, reqHostGen)) {
                          onNotify(`Autonomy: ${level === 'yolo' ? 'YOLO!' : level}`, 'success');
                        }
                      } catch (err) {
                        tellFailed(err, reqClient, reqHostGen);
                      }
                    }}
                  />
                  <div className="gv-row-between" style={{ marginTop: 4 }}>
                    <span className="gv-muted" style={{ fontSize: 12 }}>Permission mode behind this level</span>
                    <select
                      aria-label="Permission mode behind this level"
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
                                  onNotify(`Permission mode: ${mode}`, 'success');
                                }
                              })
                              .catch((err) => {
                                tellFailed(err, reqClient, reqHostGen);
                              });
                          },
                        });
                      }}
                    >
                      {PERMISSION_MODES.map((m) => <option key={m} value={m}>{m}</option>)}
                    </select>
                  </div>
                  <div className="gv-muted" style={{ fontSize: 12 }}>{PERMISSION_MODE_MEANINGS[state.permissionMode]}</div>
                  {levelOfOpenChat && (
                    <div className="gv-muted" style={{ fontSize: 12 }}>
                      The open chat has its own level ({getAutonomyLevelSpec(levelOfOpenChat).label}). The control above the chat changes it.
                    </div>
                  )}
                </div>
                <div data-row="decision-model"><DecisionModel {...decisionModel} /></div>
                <ProgramSwitches title="Sandbox" switches={SANDBOX_SWITCHES} {...storedSettings} />

                <div className="gv-card">
                  <strong>Rules{isRead(readings['rules']) ? ` (${rules.length})` : ''}</strong>
                  <div className="gv-muted" style={{ fontSize: 12 }}>
                    What GoodVibes' own agent is always allowed or always refused, without asking you. An answer you keep on a card becomes a rule too. Programs such as Claude Code and Codex go by rules of their own.
                  </div>
                  <div className="gv-row-wrap" style={{ alignItems: 'end' }}>
                    <select aria-label="Allow or refuse" className="gv-select" value={ruleAction} onChange={(e) => setRuleAction(e.target.value as 'allow' | 'deny')}>
                      <option value="allow">Allow</option>
                      <option value="deny">Refuse</option>
                    </select>
                    <Field label="Tool">
                      <input {...AS_TYPED} className="gv-input" style={{ width: 130 }} placeholder="exec" value={ruleTool} onChange={(e) => setRuleTool(e.target.value)} />
                    </Field>
                    <select aria-label="Where the rule counts" className="gv-select" style={{ maxWidth: '100%' }} value={ruleScope} onChange={(e) => setRuleScope(e.target.value as 'always' | 'workspace' | 'session')}>
                      <option value="workspace">{activeCwd === '.' ? 'in one project' : projectPlace(activeCwd, state)}</option>
                      <option value="always">everywhere</option>
                      <option value="session">in this chat</option>
                    </select>
                  </div>
                  <div className="gv-row-wrap" style={{ alignItems: 'end' }}>
                    <Field label="Only commands that start with">
                      <input {...AS_TYPED} className="gv-input" placeholder="git status" value={ruleCmdPrefix} onChange={(e) => setRuleCmdPrefix(e.target.value)} />
                    </Field>
                    <Field label="Only files under">
                      <input {...AS_TYPED} className="gv-input" placeholder="src/" value={rulePathPrefix} onChange={(e) => setRulePathPrefix(e.target.value)} />
                    </Field>
                    <button
                      type="button"
                      className="gv-btn gv-btn-accent"
                      disabled={!ruleTool.trim()}
                      onClick={async () => {
                        const reqClient = client;
                        if (!reqClient) return;
                        const reqHostGen = hostGenRef.current;
                        if (ruleScope === 'session' && !activeSessionId) {
                          onNotify('Open the chat first in which the rule should count.', 'error');
                          return;
                        }
                        if (ruleScope === 'workspace' && activeCwd === '.') {
                          onNotify('Add the project first in which the rule should count.', 'error');
                          return;
                        }
                        const emptied = emptiedSince();
                        try {
                          const res = await callWithStepUp<SavedRules<PolicyRuleEntry>>('permissions.rules.add', {
                            scope: ruleScope,
                            toolName: ruleTool.trim(),
                            action: ruleAction,
                            ...(ruleScope === 'workspace' ? { workspaceRoot: activeCwd } : {}),
                            ...(ruleScope === 'session' && activeSessionId ? { sessionId: activeSessionId } : {}),
                            ...(ruleCmdPrefix.trim() ? { commandPrefix: ruleCmdPrefix.trim() } : {}),
                            ...(rulePathPrefix.trim() ? { pathPrefix: rulePathPrefix.trim() } : {}),
                          });
                          if (!isCurrentHost(reqClient, reqHostGen)) return;
                          setRules(res.rules ?? []);
                          noteReading('rules');
                          setRuleCmdPrefix(emptied(ruleCmdPrefix));
                          setRulePathPrefix(emptied(rulePathPrefix));
                          onNotify(savedRuleNotice(res), res.saved?.remark ? 'info' : 'success');
                        } catch (err) { tellFailed(err, reqClient, reqHostGen); }
                      }}
                    >
                      <Plus size={12} /> Add
                    </button>
                  </div>
                  <LoadStatusLine reading={readings['rules']} what="The rules" onLoad={() => readRules(true)} />
                  {rules.length === 0 ? (
                    isUpToDate(readings['rules']) && <div className="gv-muted" style={{ fontSize: 12 }}>No rules yet.</div>
                  ) : (
                    rules.map((r) => (
                      <div key={r.id} className="gv-row-between" data-row={r.id} style={{ fontSize: 12 }}>
                        <span style={LONG_TEXT}>
                          {r.action === 'deny' ? 'Refuse' : 'Allow'} <code>{r.toolName}</code>: {ruleLine(r, state)}
                          {r.remark && <span className="gv-muted" style={{ display: 'block' }}>{r.remark}</span>}
                        </span>
                        <button
                          type="button"
                          className="gv-btn gv-btn-danger"
                          onClick={() => setConfirmSecurityAction({
                            title: 'Remove this rule?',
                            message: `${r.action === 'deny' ? 'Refuse' : 'Allow'} ${r.toolName}: ${ruleLine(r, state)}. Without the rule, the autonomy level decides.`,
                            confirmLabel: 'Remove the rule',
                            run: async () => {
                              const reqClient = client;
                              if (!reqClient) return;
                              const reqHostGen = hostGenRef.current;
                              try {
                                await callWithStepUp('permissions.rules.revoke', { id: r.id });
                                if (!isCurrentHost(reqClient, reqHostGen)) return;
                                setRules((now) => now.filter(({ id }) => id !== r.id));
                              } catch (err) {
                                tellFailed(err, reqClient, reqHostGen);
                              }
                            },
                          })}
                        >
                          Remove
                        </button>
                      </div>
                    ))
                  )}
                </div>

                <div className="gv-card">
                  <strong>Commands that never run{isRead(readings['neverRun']) ? ` (${neverRunPatterns.length})` : ''}</strong>
                  <div className="gv-muted" style={{ fontSize: 12 }}>
                    GoodVibes' own agent is refused a command that fits one of these, at every level, YOLO! too.
                  </div>
                  <div className="gv-row-wrap" style={{ alignItems: 'end' }}>
                    <Field label="Command">
                      <input {...AS_TYPED} className="gv-input gv-mono" placeholder="terraform destroy" value={neverRunInput} onChange={(e) => setNeverRunInput(e.target.value)} />
                    </Field>
                    <Field label="Note for yourself (optional)">
                      <input className="gv-input" value={neverRunLabel} onChange={(e) => setNeverRunLabel(e.target.value)} />
                    </Field>
                    <button
                      type="button"
                      className="gv-btn gv-btn-accent"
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
                          onNotify('Added. Commands like this no longer run.', 'success');
                        } catch (err) { tellFailed(err, reqClient, reqHostGen); }
                      }}
                    >
                      <Plus size={12} /> Add
                    </button>
                  </div>
                  <LoadStatusLine reading={readings['neverRun']} what="These commands" onLoad={() => readNeverRun(true)} />
                  {neverRunPatterns.map((p) => (
                    <div key={p.id} className="gv-row-between" data-row={p.id} style={{ fontSize: 12 }}>
                      <span style={LONG_TEXT}><code>{p.pattern}</code> {p.note && <span className="gv-muted">({p.note})</span>}</span>
                      {p.builtIn ? (
                        <span className="gv-pill">built-in</span>
                      ) : (
                        <button
                          type="button"
                          className="gv-icon-btn"
                          aria-label={`Remove ${p.pattern} from the commands that never run`}
                          onClick={() => setConfirmSecurityAction({
                            title: 'Remove from the commands that never run?',
                            message: `Commands like "${p.pattern}" can run again then. The autonomy level and your rules decide.`,
                            confirmLabel: 'Remove',
                            run: async () => {
                              const reqClient = client;
                              if (!reqClient) return;
                              const reqHostGen = hostGenRef.current;
                              try {
                                const res = await callWithStepUp<{ patterns: NeverRunEntry[] }>('permissions.neverRun.remove', { id: p.id });
                                if (!isCurrentHost(reqClient, reqHostGen)) return;
                                setNeverRunPatterns(res.patterns ?? []);
                                noteReading('neverRun');
                              } catch (err) { tellFailed(err, reqClient, reqHostGen); }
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
                    <strong>What this chat has read from outside{sessionExposures.length > 0 ? ` (${sessionExposures.length})` : ''}</strong>
                    {activeSessionId && sessionExposures.length > 0 && (
                      <button
                        type="button"
                        className="gv-btn"
                        onClick={() => {
                          const targetSessionId = activeSessionId;
                          if (!targetSessionId) return;
                          const reqClient = client;
                          const reqHostGen = hostGenRef.current;
                          setConfirmSecurityAction({
                            title: 'Empty this list?',
                            message: 'The chat itself does not change.',
                            confirmLabel: 'Empty the list',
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
                                onNotify('Emptied the list.', 'success');
                              } catch (err) {
                                tellFailed(err, reqClient, reqHostGen);
                              }
                            },
                          });
                        }}
                      >
                        Empty the list
                      </button>
                    )}
                  </div>
                  <div className="gv-muted" style={{ fontSize: 12 }}>
                    Web pages, mails, CI logs, channels and MCP servers. A chat can read from as many as it needs, and that never locks it or makes it ask more.
                  </div>
                  {activeSessionId && <LoadStatusLine reading={readings[exposuresOf(activeSessionId)]} what="The list" />}
                  {!activeSessionId ? (
                    <div className="gv-muted" style={{ fontSize: 12 }}>No chat is open.</div>
                  ) : sessionExposures.length === 0 ? (
                    isUpToDate(readings[exposuresOf(activeSessionId)])
                      && <div className="gv-muted" style={{ fontSize: 12 }}>This chat has read nothing from outside.</div>
                  ) : (
                    <div style={{ maxHeight: 280, overflowY: 'auto' }}>
                      {sessionExposures.map((ex, idx) => (
                        <div key={`${ex.surface}-${ex.origin}-${idx}`} className="gv-row-between" style={{ fontSize: 12, alignItems: 'baseline' }}>
                          <span style={LONG_TEXT}><span className="gv-pill">{ex.surface}</span> <code>{ex.origin}</code></span>
                          <span className="gv-muted" style={{ whiteSpace: 'nowrap' }}>{READ_AT.format(ex.at)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}</Tab>

            <Tab id="voice" shown={section}>{section === 'voice' && hasVoice && (
              <Suspense fallback={null}>
                <VoiceSettings client={client} call={callWithStepUp} isConnected={state.connection === 'connected'} onNotify={onNotify} drivers={state.drivers} />
              </Suspense>
            )}</Tab>
            {section === 'voice' && !hasVoice && (
              <div className="gv-dest-stack">
                <WakeWord service={isVoiceOff ? undefined : 'GoodVibes\' speech service, where one is set up,'} onNotify={onNotify} />
              </div>
            )}

            {section === 'remote' && isPairingOff && (
              <ModuleOffNotice client={client} call={callWithStepUp} moduleId="mod-remote-access" onOn={readModules} onError={notifyRpcErr}>
                Switch this on to reach GoodVibes from your phone or another computer.
              </ModuleOffNotice>
            )}

            <Tab id="remote" shown={section}>{section === 'remote' && !isPairingOff && (
              <PairDevice client={client} call={callWithStepUp} onNotify={onNotify}>
                <button
                  type="button"
                  className="gv-btn"
                  onClick={() => {
                    if (onOpenPhoneNode) onOpenPhoneNode();
                    else window.location.hash = '#/phone';
                    onClose();
                  }}
                >
                  Set up this device
                </button>
              </PairDevice>
            )}</Tab>

            {section === 'modules' && (
              <div className="gv-dest-stack">
                <LoadStatusLine reading={readings['modules']} what="The modules" />
                {filteredModules.map((m) => (
                  <div key={m.id} className="gv-card" data-row={m.id}>
                    <div className="gv-row-between">
                      <div>
                        <strong>{m.name}</strong>
                        <div className="gv-muted" style={{ fontSize: 12 }}>{m.description}</div>
                      </div>
                      <WithFullRights instead={<span className="gv-pill">{isSwitchedOn(m) ? 'on' : 'off'}</span>}><input
                        type="checkbox"
                        aria-label={m.name}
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
                            onNotify(`${m.name} is ${checked ? 'on' : 'off'}.`, 'info');
                          } catch (err) {
                            tellFailed(err, reqClient, reqHostGen);
                          }
                        }}
                      /></WithFullRights>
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

            <Tab id="plugins" shown={section}>{section === 'plugins' && (
              <Suspense fallback={<div className="gv-lazy-fallback">Loading…</div>}>
                <RunningHooks client={client} isConnected={state.connection === 'connected'} onNotify={onNotify} />
                <PluginsManagerTab
                  client={client}
                  connected={state.connection === 'connected'}
                  callWithStepUp={callWithStepUp}
                  onNotify={onNotify}
                />
              </Suspense>
            )}</Tab>

            <Tab id="diagnostics" shown={section}>{section === 'diagnostics' && (
              <Suspense fallback={<div className="gv-lazy-fallback">Loading…</div>}>
                <DiagnosticsPanel
                  client={client}
                  connected={state.connection === 'connected'}
                  sessions={state.sessions}
                  listChanges={state.listChanges}
                  copiedHome={state.copiedHome}
                  onNotify={onNotify}
                />
              </Suspense>
            )}</Tab>

            {section === 'migration' && (
              <div className="gv-dest-stack">
                {isEverythingHere && (
                  <div className="gv-card">
                    <strong>Import from GoodVibes 3</strong>
                    <div className="gv-muted" style={{ fontSize: 12 }}>
                      Copies your settings, projects, chats, memories and calendar from <code>~/.goodvibes</code>. Version 3 keeps its own data.
                    </div>
                    <label className="gv-row" style={{ gap: 8, fontSize: 12, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={archiveV3AfterImport}
                        onChange={(e) => setArchiveV3AfterImport(e.target.checked)}
                      />
                      <span>Then move the files of version 3 into <code>~/.goodvibes/v3</code></span>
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
                          const copied = `Copied: projects ${rep.projectsImported}, chats ${rep.sessionsImported}, memories ${rep.memoriesImported}.`;
                          const moved = rep.archived?.archivedEntries.length ? ` Files and folders moved: ${rep.archived.archivedEntries.length}.` : '';
                          setImportStatus(copied + moved);
                          onNotify('The import from GoodVibes 3 is done.', 'success');
                        } catch (err) {
                          tellFailed(err, reqClient, reqHostGen);
                        }
                      }}
                    >
                      Import
                    </button>
                    {importStatus && <div className="gv-pill">{importStatus}</div>}
                  </div>
                )}

                {isDesktopShell() ? (
                  <Suspense fallback={<div className="gv-card gv-muted">Loading…</div>}>
                    <DesktopShellSettings
                      desktopInfo={desktopInfo}
                      activeSessionId={activeSessionId}
                      onNotify={onNotify}
                    />
                  </Suspense>
                ) : desktopInfo ? (
                  <div className="gv-card">
                    <strong>Desktop app</strong>
                    <div className="gv-muted" style={{ fontSize: 12 }}>
                      Version {desktopInfo.version} for {desktopInfo.platform}, data in <code>{desktopInfo.stateDir}</code>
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
      message={YOLO_MESSAGE}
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
              onNotify('Permission mode: yolo', 'success');
            }
          })
          .catch((err) => {
            tellFailed(err, reqClient, reqHostGen);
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
