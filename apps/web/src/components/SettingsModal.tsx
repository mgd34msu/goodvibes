import { Suspense, useEffect, useRef, useState } from 'react';
import { Activity, Cpu, KeyRound, LogOut, Palette, Plus, Puzzle, QrCode, RefreshCw, Search, Shield, Sparkles, Trash2, Upload, Volume2, X } from 'lucide-react';
import {
  listNotices,
  programState,
  projectPlace,
  ruleLine,
  savedRuleNotice,
  SPEECH_WORDS,
  speechServiceName,
  storeKeys,
  whyNotLoaded,
  type ClientRuntimeState,
  type GoodVibesClient,
  type ModelLists,
  type SavedRules,
  type SpeechService,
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
import { isSwitchedOn, START_AGAIN } from '@goodvibes/contracts/failed-modules';
import { keyHoldLine, keyHoldReason } from '@goodvibes/contracts/key-hold';
import { PROGRAM_SWITCHES, programOfKey } from '@goodvibes/contracts/programs';
import { keyPlaceLine, onlyMissing, savedAccess } from '@goodvibes/contracts/provider-settings';
import { SPEECH_LANGUAGE_SETTING, speechLanguage, speechLanguageChoices, speechLanguageName } from '@goodvibes/contracts/speech-language';
import { USAGE_SWITCHES } from '@goodvibes/contracts/usage';
import { getDesktopInfo, type DesktopInfo } from '../lib/desktop-actions.ts';
import { isDesktopShell } from '../lib/desktop-bridge.ts';
import { useFollowing } from '../lib/following.ts';
import { lazy } from '../lib/lazy-part.ts';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { usePlaceState } from '../lib/page-place.ts';
import { dispatchPermissionModeChange, YOLO_MESSAGE } from '../lib/permission-mode-guard.ts';
import { onPluginChanged } from '../lib/plugin-slash-commands.ts';
import { isRead, isUpToDate, useReadings } from '../lib/readings.ts';
import { hasSettings, mayDoEverything } from '../lib/rights.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { safeGetLocalStorage, safeSetLocalStorage } from '../lib/safe-browser.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { emptiedSince } from '../lib/typed-text.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { useSubscriptionSignIn } from '../lib/use-subscription-sign-in.ts';
import { useWantedRow } from '../lib/use-wanted-row.ts';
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
import { ProgramChoice } from './ProgramChoice.tsx';
import { HistorySize, ProgramSwitches } from './ProgramSwitches.tsx';
import { ProviderForm } from './ProviderForm.tsx';
import { ReadingLine } from './ReadingLine.tsx';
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
import { SpeechServices } from './SpeechServices.tsx';
import { SubscriptionCard } from './SubscriptionCard.tsx';
import { SwitchedOff } from './SwitchedOff.tsx';
import { Tab } from './Tab.tsx';
import { WakeWord } from './WakeWord.tsx';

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
// Kept, because a long list is drawn anew for every key typed in the settings
const READ_AT = new Intl.DateTimeFormat([], { dateStyle: 'medium', timeStyle: 'short' });
/** A command or an address without a blank wraps, so that what stands beside it stays in the row. */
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
  readonly theme: UiTheme;
  readonly density: UiDensity;
  readonly reducedMotion: boolean;
  readonly reasoningEffort: ReasoningChoice;
  readonly onChangeTheme: (t: UiTheme) => void;
  readonly onToggleNeonTheme: () => void;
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
    onToggleNeonTheme,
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
  const section = hasSettings(rights, wantedSection) ? wantedSection : 'appearance';
  const hasStored = mayCall(rights, 'settings.get');
  const hasVoice = hasStored && mayCall(rights, 'voice.providers');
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
  const [voiceProviders, setVoiceProviders] = useState<readonly SpeechService[]>([]);
  const [voicePrefProvider, setVoicePrefProvider] = useState('');
  const [storedVoiceName, setStoredVoiceName] = useState('');
  const [typedVoiceName, setTypedVoiceName] = useState<string>();
  const voicePrefName = typedVoiceName ?? storedVoiceName;
  /** Counts the choices of a voice and a language: what was read before one of them doesn't go over it. */
  const voiceChoices = useRef(0);
  const [voiceLanguage, setVoiceLanguage] = useState('');
  const [savingVoice, setSavingVoice] = useState(false);
  const [showMemProvenance, setShowMemProvenance] = useState<boolean>(() => safeGetLocalStorage('gv_show_memory_provenance') === '1');
  const usageReqGenRef = useRef(0);
  const activeAudioRef = useRef<HTMLAudioElement | null>(null);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const activeSessionIdRef = useRef<string | undefined>(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const prevClientRef = useRef<GoodVibesClient | null>(client);
  const hostGenRef = useRef(0);
  const [hostEpoch, setHostEpoch] = useState(0);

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
  useWantedRow(dialogRef, portalTarget ? props.initialRow : undefined);
  const isSameHost = (reqClient: GoodVibesClient | null, reqHostGen: number): boolean =>
    activeClientRef.current === reqClient && hostGenRef.current === reqHostGen;
  const isCurrentHost = (reqClient: GoodVibesClient | null, reqHostGen: number): boolean =>
    mountedRef.current && isSameHost(reqClient, reqHostGen);
  /** Says why a change failed, also when the settings were closed before the answer came: it would be taken for done. */
  const tellFailed = (err: unknown, reqClient: GoodVibesClient | null, reqHostGen: number): void => {
    const why = isStepUpCancelledError(err) ? (err as Error).cause : err;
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
      setProviderToSet(null);
      setStoredToolRounds('200');
      setTypedToolRounds(undefined);
      setSavingMaxToolRounds(false);
      setVoiceProviders([]);
      setVoicePrefProvider('');
      setStoredVoiceName('');
      setTypedVoiceName(undefined);
      setSavingVoice(false);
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
      setProviderToSet(null);
    }
    return () => {
      stopActiveAudio();
    };
  }, [open]);

  useEffect(() => {
    if (section !== 'providers') setProviderToSet(null);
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
    if (isEverythingHere) {
      readRules();
      readNeverRun();
    }
    if (hasVoice) {
      readVoiceProviders();
      const choices = voiceChoices.current;
      void read<{ value: unknown }>('voiceProvider', 'settings.get', { key: 'voice.ttsProvider' }, (r) => {
        if (voiceChoices.current === choices) setVoicePrefProvider(typeof r.value === 'string' ? r.value : '');
      });
      void read<{ value: unknown }>('voiceName', 'settings.get', { key: 'voice.ttsVoice' }, (r) => setStoredVoiceName(typeof r.value === 'string' ? r.value : ''));
      void read<{ value: unknown }>('voiceLanguage', 'settings.get', { key: SPEECH_LANGUAGE_SETTING }, (r) => {
        if (voiceChoices.current === choices) setVoiceLanguage(speechLanguage(r.value) ?? '');
      });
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
  }, [open, client, state.connection, isEverythingHere, hasVoice, hasStored]);

  // The lists of the models change with the keys, and a password manager can have given one by now.
  useFollowing(String(state.listChanges?.models), { isShown: open && client !== null && state.connection === 'connected' }, async () => {
    if (hasVoice && readings['voiceProviders']?.isOff !== true) readVoiceProviders();
    await refreshProviders();
  });

  // Again when one does not start, or was switched on or off or repaired somewhere else.
  useEffect(() => {
    if (open && client && state.connection === 'connected' && mayCall(rights, 'modules.list')) readModules();
  }, [open, client, state.connection, state.failedModules, state.listChanges?.modules, rights]);
  useOnChange([state.listChanges?.modules], () => {
    if (open && client && state.connection === 'connected' && hasVoice) readVoiceProviders();
  });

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
    onSet: (key: string, value: boolean | number) => callWithStepUp('settings.set', { key, value }),
    onError: notifyRpcErr,
  };

  const isVoiceOff = readings['voiceProviders']?.isOff === true;
  const isPairingOff = isRead(readings['modules']) && modules.some(({ id, enabled }) => id === 'mod-remote-access' && !enabled);
  const voiceChoiceProblem = [readings['voiceProvider'], readings['voiceName']].find((reading) => reading?.problem !== undefined);
  const q = search.trim().toLowerCase();
  const filteredModules = modules.filter((m) => !q || m.name.toLowerCase().includes(q) || m.description.toLowerCase().includes(q) || m.id.includes(q));
  const { initialRow } = props;
  const wantedProgram = initialRow === undefined ? undefined : programOfKey(initialRow);
  const goneProvider = !wantedProgram && isRead(readings['providers']) && !providers.some(({ id }) => id === initialRow) ? initialRow : undefined;
  const filteredProviders = providers.filter(
    (p) => !p.isConnection && (!q
      || resolveProviderDisplayName(p).toLowerCase().includes(q)
      || p.id.toLowerCase().includes(q)
      || (p.defaultModels ?? []).some((m) => m.toLowerCase().includes(q))),
  );

  const activeMeta = sectionMeta[section];
  const searchable = [...SETTINGS_SEARCH_INDEX, ...(state.copiedHome ? [COPIED_HOME_SEARCH] : [])].filter((entry) => hasSettings(rights, entry.section));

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
              ['permissions', Shield],
              ['voice', Volume2],
              ['remote', QrCode],
              ['modules', Puzzle],
              ['plugins', Puzzle],
              ['appearance', Palette],
              ['diagnostics', Activity],
              ['migration', Upload],
            ] as const).filter(([id]) => hasSettings(rights, id)).map(([id, Icon]) => {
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
                      <div className="gv-muted" style={{ fontSize: 12 }}>Choose your default light or dark palette.</div>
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
                  <div className="gv-row-between" style={{ paddingTop: 8, borderTop: '1px solid var(--line)' }}>
                    <div className="gv-row">
                      <Sparkles size={15} style={{ color: theme === 'neon' ? 'var(--accent)' : 'var(--text-3)' }} />
                      <div>
                        <strong>GoodVibes Neon</strong>
                        <div className="gv-muted" style={{ fontSize: 12 }}>Almost black, with cyan and magenta.</div>
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={theme === 'neon'}
                      aria-label="Toggle GoodVibes Neon"
                      className="gv-switch"
                      onClick={onToggleNeonTheme}
                    >
                      <span className="gv-switch-thumb" />
                    </button>
                  </div>
                </div>
                <div className="gv-card">
                  <strong>Spacing, motion and chats</strong>
                  <div className="gv-row-wrap">
                    <div className="gv-segmented" role="group" aria-label="Spacing">
                      <button type="button" className={`gv-segmented-btn ${density === 'comfortable' ? 'active' : ''}`} aria-pressed={density === 'comfortable'} onClick={() => onChangeDensity('comfortable')}>Comfortable</button>
                      <button type="button" className={`gv-segmented-btn ${density === 'compact' ? 'active' : ''}`} aria-pressed={density === 'compact'} onClick={() => onChangeDensity('compact')}>Compact</button>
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
              </div>
            )}

            <Tab id="harnesses" shown={section}>{section === 'harnesses' && (
              <div className="gv-dest-stack">
                <div className="gv-card">
                  <strong>Program for new chats</strong>
                  <div className="gv-muted" style={{ fontSize: 12 }}>The one you choose in a chat becomes this one.</div>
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
                </div>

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
                </div>

                <ProgramSwitches title="Conversations with Outside Programs" switches={PROGRAM_SWITCHES} {...storedSettings}>
                  <HistorySize {...storedSettings} />
                </ProgramSwitches>
                <ProgramSwitches title="Usage History" switches={USAGE_SWITCHES} {...storedSettings} />

                <div className="gv-card">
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
                  {readings['toolRounds'] && <ReadingLine reading={readings['toolRounds']} what="The number that is stored" />}
                </div>

                <div className="gv-card">
                  <div className="gv-row-between">
                    <strong>Programs and what is used of their limits</strong>
                    <button type="button" className="gv-btn" onClick={() => void refreshUsage(true)}>
                      <RefreshCw size={12} /> Check again
                    </button>
                  </div>
                  {readings['programs'] && <ReadingLine reading={readings['programs']} what="How the programs are now" />}
                  {readings['usage'] && <ReadingLine reading={readings['usage']} what="What is used of their limits" />}
                  {state.drivers.map((d) => {
                    const usage = driverUsage.find((u) => u.driverId === d.id);
                    const setup = programSetups.of(d.id);
                    return (
                      <div key={d.id} data-row={`how ${d.id} is`} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <div className="gv-row-between" style={{ fontSize: 12 }}>
                          <strong>{d.displayName || d.id}</strong>
                          <span className={`gv-pill ${programState(d) === 'ready' ? 'gv-pill-ok' : ''}`}>{programState(d)}</span>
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
                <ReadingLine reading={readings['providers']} what="The providers and which of them have a key" />
                <div className="gv-card">
                  <div className="gv-row-between">
                    <strong>Default Reasoning Effort</strong>
                    <select className="gv-select" aria-label="Default reasoning effort" value={reasoningEffort} onChange={(e) => onChangeReasoningEffort(e.target.value as ReasoningChoice)}>
                      {REASONING_CHOICES.map((e) => <option key={e} value={e}>{e === 'auto' ? 'auto (up to the model)' : e}</option>)}
                    </select>
                  </div>
                </div>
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
                <div className="gv-card">
                  <strong>All providers{isRead(readings['providers']) ? ` (${filteredProviders.length})` : ''}</strong>
                  <div className="gv-muted" style={{ fontSize: 12 }}>With your key, their models are in the model picker.</div>
                  {filteredProviders.map((p) => (
                    <div key={p.id} data-row={p.id} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <div className="gv-row-between" style={{ fontSize: 12 }}>
                        <div>
                          <strong>{resolveProviderDisplayName(p)}</strong>{p.defaultModels?.[0] ? <> · <code>{p.defaultModels[0]}</code></> : null}
                          {p.apiKeyEnv && <div className="gv-muted" style={{ fontSize: 11 }}>{p.keyPlace ? keyPlaceLine(p.keyPlace) : p.apiKeyEnv}</div>}
                          {p.hold && keyHoldReason(p.hold) && <div style={{ fontSize: 11, overflowWrap: 'anywhere' }}>{keyHoldReason(p.hold)}</div>}
                        </div>
                        <div className="gv-row">
                          {p.hold
                            ? <span className="gv-pill gv-pill-warn">{keyHoldLine(p.hold)}</span>
                            : <span className={`gv-pill ${p.configured ? 'gv-pill-ok' : ''}`}>{p.configured ? 'ready' : onlyMissing(p) ?? 'not set up'}</span>}
                          {p.apiKeyEnv && (
                            <button type="button" className="gv-btn" onClick={() => setProviderToSet(providerToSet === p.id ? null : p.id)}>
                              <KeyRound size={11} /> {p.settings ? 'Set it up' : 'Set key'}
                            </button>
                          )}
                        </div>
                      </div>
                      {p.apiKeyEnv && providerToSet === p.id && (
                        <ProviderForm
                          provider={p}
                          keyName={p.apiKeyEnv}
                          onSave={(changes) => saveAccess(p, p.apiKeyEnv!, changes)}
                          onClose={() => setProviderToSet((now) => (now === p.id ? null : now))}
                        />
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}</Tab>

            <Tab id="permissions" shown={section}>{section === 'permissions' && (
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
                <DecisionModel {...decisionModel} />

                <div className="gv-card">
                  <strong>Rules{isRead(readings['rules']) ? ` (${rules.length})` : ''}</strong>
                  <div className="gv-muted" style={{ fontSize: 12 }}>
                    What is always allowed or always refused, without asking you. An answer you keep on a card becomes a rule too.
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
                  <ReadingLine reading={readings['rules']} what="The rules" onLoad={() => readRules(true)} />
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
                  <ReadingLine reading={readings['neverRun']} what="These commands" onLoad={() => readNeverRun(true)} />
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
                  {activeSessionId && <ReadingLine reading={readings[exposuresOf(activeSessionId)]} what="The list" />}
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
                          if (isCurrentHost(reqClient, reqHostGen)) setVoiceLanguage(prev);
                          tellFailed(err, reqClient, reqHostGen);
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
                  <strong>{SPEECH_WORDS.title}</strong>
                  <div className="gv-muted" style={{ fontSize: 12 }}>{SPEECH_WORDS.about}</div>
                  {!isVoiceOff && <ReadingLine reading={readings['voiceProviders']} what="The speech services" />}
                  {voiceChoiceProblem && <ReadingLine reading={voiceChoiceProblem} what="The service and the voice that are chosen" />}
                  {isVoiceOff && (
                    <SwitchedOff client={client} call={callWithStepUp} moduleId="mod-voice" onOn={readVoiceProviders} onError={notifyRpcErr}>
                      {SPEECH_WORDS.isOff}
                    </SwitchedOff>
                  )}
                  <SpeechServices where="settings" client={client} call={callWithStepUp} services={voiceProviders} onNotify={onNotify} onSaved={readVoiceProviders} />
                  <Field label={SPEECH_WORDS.reader}>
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
                          if (isCurrentHost(reqClient, reqHostGen)) setVoicePrefProvider(prev);
                          tellFailed(err, reqClient, reqHostGen);
                        }
                      }}
                    >
                      <option value="">{SPEECH_WORDS.anyReader}</option>
                      {voiceProviders.filter((v) => v.supportsTts).map((v) => <option key={v.id} value={v.id}>{speechServiceName(v.id)}</option>)}
                    </select>
                  </Field>
                  <Field label={SPEECH_WORDS.voice}>
                    <input {...AS_TYPED} className="gv-input" value={voicePrefName} onChange={(e) => setTypedVoiceName(e.target.value)} />
                  </Field>
                  <div className="gv-row">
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
                          if (!isSameHost(reqClient, reqHostGen)) return;
                          await callWithStepUp('settings.set', { key: 'voice.ttsVoice', value: nextVoice });
                          if (isCurrentHost(reqClient, reqHostGen)) {
                            setStoredVoiceName(nextVoice);
                            setTypedVoiceName((now) => (now === typedVoiceName ? undefined : now));
                            onNotify('Saved the voice', 'success');
                          }
                        } catch (err) {
                          tellFailed(err, reqClient, reqHostGen);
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
                <WakeWord
                  writer="A speech service from above"
                  onSwitched={(isOn) => void callWithStepUp('settings.set', { key: 'voice.wake.enabled', value: isOn }).catch(() => {})}
                  onNotify={onNotify}
                />
              </div>
            )}</Tab>
            {section === 'voice' && !hasVoice && (
              <div className="gv-dest-stack">
                <WakeWord writer="The speech service GoodVibes uses" onNotify={onNotify} />
              </div>
            )}

            {section === 'remote' && isPairingOff && (
              <SwitchedOff client={client} call={callWithStepUp} moduleId="mod-remote-access" onOn={readModules} onError={notifyRpcErr}>
                Switch this on to reach GoodVibes from your phone or another computer.
              </SwitchedOff>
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
                <ReadingLine reading={readings['modules']} what="The modules" />
                {filteredModules.map((m) => (
                  <div key={m.id} className="gv-card" data-row={m.id}>
                    <div className="gv-row-between">
                      <div>
                        <strong>{m.name}</strong>
                        <div className="gv-muted" style={{ fontSize: 12 }}>{m.description}</div>
                      </div>
                      <input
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

            <Tab id="plugins" shown={section}>{section === 'plugins' && (
              <Suspense fallback={<div className="gv-lazy-fallback">Loading…</div>}>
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
                  undelivered={state.listChanges?.undelivered}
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
