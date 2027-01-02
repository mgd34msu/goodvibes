import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Bell,
  Clock,
  Eye,
  GitMerge,
  GitPullRequest,
  Layers,
  Pause,
  Play,
  RefreshCw,
  Trash2,
  Webhook,
  Workflow,
  Zap,
} from 'lucide-react';
import { projectPlace, stateWords, type ClientRuntimeState, type GoodVibesClient } from '@goodvibes/client-runtime';
import { type AskingPause, askingPauseText, WATCHED_BRANCH_WORDS, watchedCheckWords, watchEndText, type WatchedCheck, type WatchEnd } from '@goodvibes/client-runtime/ci-check-text';
import { watchedForgeName, type WatchedForgeId } from '@goodvibes/client-runtime/watched-branch-form';
import { CI_WATCH_NODE_PREFIX, mayCall, splitCommandLine } from '@goodvibes/contracts';
import { SCHEDULES_AND_WATCHERS } from '@goodvibes/contracts/schedules';
import {
  commandFolderText,
  commandOfTrigger,
  placeOfWords,
  savedCommandText,
  TRIGGER_EVENTS,
  triggerCommandLine,
  triggerText,
  triggerWhenText,
  type ListedTrigger,
  type TriggerCommand,
} from '@goodvibes/contracts/triggers';
import type { AskedFor } from '../lib/navigation-target.ts';
import { openExternalUrl } from '../lib/desktop-actions.ts';
import { useOtherMachines } from '../lib/machines.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { folderPlaces, projectPlaces, useProjectOfForm } from '../lib/form-project.ts';
import { useModelFailure } from '../lib/use-model-failure.ts';
import { countOf, isRead, isUpToDate, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { AUTOMATION_MODULES } from '../lib/page-modules.ts';
import { mayDoEverything, pageFor, pagesFor, WithFullRights, type PageCalls } from '../lib/rights.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { emptiedSince, type Emptied } from '../lib/form-reset.ts';
import { useIsThere, useOnNew } from '../lib/use-on-change.ts';
import { LIST_PAGE_ROWS } from '../lib/use-paged-list.ts';
import type { SavedWorkflow } from '../lib/workflow-draft.ts';
import { ForgeCards } from './ForgeCards.tsx';
import { HooksPanel, RunningHooks } from './HooksPanel.tsx';
import { JiraIssues } from './JiraIssues.tsx';
import { LinearIssues } from './LinearIssues.tsx';
import { LoadMore } from './LoadMore.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { ProgramSwitches } from './ProgramSwitches.tsx';
import { ProjectSelect } from './ProjectSelect.tsx';
import { ProjectTag } from './ProjectTag.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { SchedulesPanel } from './SchedulesPanel.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';
import { Tab } from './Tab.tsx';
import { TriggerRuns } from './TriggerRuns.tsx';
import { WatchChecksForm } from './WatchChecksForm.tsx';
import { WatchedFiles, type WatcherExtent } from './WatchedFiles.tsx';
import { ChangesToDeleted, WorkflowForm, WorkflowRow } from './WorkflowForm.tsx';
import { WorkflowRuns } from './WorkflowRuns.tsx';

export type AutomationSubTab =
  | 'workflows'
  | 'schedules'
  | 'triggers'
  | 'watchers'
  | 'ci'
  | 'hooks'
  | 'gitlab'
  | 'forgejo'
  | 'bitbucket'
  | 'azure-devops'
  | 'linear'
  | 'jira';

const TAB_CALLS: PageCalls<AutomationSubTab> = {
  workflows: 'workflows.list',
  schedules: 'schedules.list',
  triggers: 'triggers.list',
  watchers: 'watchers.list',
  ci: 'ci.watch.list',
  hooks: 'full',
  gitlab: 'full',
  forgejo: 'full',
  bitbucket: 'full',
  'azure-devops': 'full',
  linear: 'full',
  jira: 'full',
};

const WHEN_OFF: Record<AutomationSubTab, string> = {
  workflows: 'Workflows are switched off.',
  schedules: 'Schedules are switched off.',
  triggers: 'Triggers are switched off.',
  watchers: 'Watched files are switched off.',
  ci: 'Watching checks is switched off.',
  hooks: 'Your own hooks are switched off.',
  gitlab: 'GitLab is switched off.',
  forgejo: 'Forgejo is switched off.',
  bitbucket: 'Bitbucket is switched off.',
  'azure-devops': 'Azure DevOps is switched off.',
  linear: 'Linear is switched off.',
  jira: 'Jira is switched off.',
};

const TABS_WITHOUT_ICONS = 10;

interface WatcherChangeView {
  readonly watcherId: string;
  readonly path: string;
  readonly eventKind: 'created' | 'modified' | 'deleted';
  readonly at: number;
}

interface CiTargetView {
  readonly id: string;
  readonly projectId?: string;
  readonly forge: WatchedForgeId;
  readonly owner: string;
  readonly repo: string;
  readonly ref: string;
  readonly lastStatus?: keyof typeof WATCHED_BRANCH_WORDS;
  readonly failingChecks?: readonly string[];
  readonly retiredAt?: number;
  readonly endedBy?: WatchEnd;
  readonly updatedAt?: number;
  readonly lastError?: string;
}

/** Not a possible grant id: stands for a trigger whose command was changed or revoked. */
const STALE_GRANT = '(none)';

const SCHEDULE_SWITCHES = [SCHEDULES_AND_WATCHERS];

/** The watches that go on, then those that ended, the last one first. */
function ciWatchRows(targets: readonly CiTargetView[]): CiTargetView[] {
  const ended = targets.filter((t) => t.retiredAt).sort((a, b) => (b.retiredAt ?? 0) - (a.retiredAt ?? 0));
  return [...targets.filter((t) => !t.retiredAt), ...ended];
}

function ciStatusText(status: CiTargetView['lastStatus'], checks?: readonly WatchedCheck[]): string {
  return status !== 'passing' && status !== 'failing' && checks?.length === 0 ? 'no checks yet' : WATCHED_BRANCH_WORDS[status ?? 'pending'];
}

const firstNames = (names: readonly string[], count: number): string =>
  `${names.slice(0, count).join(', ')}${names.length > count ? ` and ${names.length - count} more` : ''}`;

/** What the last look at a watched branch has found. A commit can have thousands of checks. */
function CiCheckRows({ checks }: { readonly checks: readonly WatchedCheck[] }) {
  const [drawn, setDrawn] = useState(LIST_PAGE_ROWS);
  return (
    <div className="gv-long-list" style={{ fontSize: 12, gap: 2, maxHeight: 320 }}>
      {checks.slice(0, drawn).map((check, i) => (
        <div key={`${check.name}:${i}`} data-row={`${check.name}:${i}`}>
          {check.name}: {watchedCheckWords(check)}{' '}
          {check.detailsUrl && (
            <button type="button" className="gv-btn" aria-label={`Open ${check.name}`} onClick={() => void openExternalUrl(check.detailsUrl!)}>
              Open
            </button>
          )}
        </div>
      ))}
      <LoadMore shown={drawn} hasMore={drawn < checks.length} onMore={() => setDrawn((n) => n + LIST_PAGE_ROWS)} />
    </div>
  );
}

export function AutomationView(props: {
  readonly client: GoodVibesClient | null;
  readonly hostId?: string | undefined;
  readonly state: ClientRuntimeState;
  readonly activeProjectId?: string | undefined;
  readonly activeCwd: string;
  readonly initialTab?: AutomationSubTab | undefined;
  /** What another page leads to: one of these tabs. */
  readonly wanted?: AskedFor | undefined;
  readonly onOpenChat: (sessionId: string) => void;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, hostId = 'default', state, activeProjectId, activeCwd, initialTab, wanted, onOpenChat, onNotify } = props;
  const madeHere = activeProjectId ? { from: { projectId: activeProjectId } } : {};
  const [wantedTab, setTab] = usePlaceState<AutomationSubTab>('automation', initialTab ?? 'workflows');
  const isHere = pagesFor(state, TAB_CALLS, AUTOMATION_MODULES);
  const tab = pageFor(state, TAB_CALLS, wantedTab, AUTOMATION_MODULES);
  useOnNew([wanted], () => {
    const asked = wanted?.tab;
    if (asked === 'ci' || asked === 'schedules') setTab(asked);
  });
  /** The tab that found its part of GoodVibes switched off, where it isn't one of the readings. */
  const [offTab, setOffTab] = useState<AutomationSubTab>();
  const { readings, read } = useReadings(client);

  // Workflows
  const [workflows, setWorkflows] = useState<readonly SavedWorkflow[]>([]);
  const [startedRuns, setStartedRuns] = useState(0);
  const otherMachines = useOtherMachines(client, state.connection === 'connected', state.listChanges?.machines, tab === 'workflows');

  // Triggers & Action Grants
  const [triggers, setTriggers] = useState<readonly ListedTrigger[]>([]);
  const [openTrigger, setOpenTrigger] = usePlaceState<string | undefined>('triggers.open', undefined);
  const [triggerGrants, setTriggerGrants] = useState<ReadonlyArray<TriggerCommand & { readonly revokedAt?: number }>>([]);
  const [trGrantId, setTrGrantId] = usePlaceState('typed.triggers.command', '');
  const trGrant = triggerGrants.find((g) => g.id === trGrantId);
  const [trName, setTrName] = usePlaceState('typed.triggers.name', '');
  const [trEvent, setTrEvent] = usePlaceState('typed.triggers.event', 'turn.failed');
  const [trContains, setTrContains] = usePlaceState('typed.triggers.words', '');
  const [trPrompt, setTrPrompt] = usePlaceState('typed.triggers.prompt', '');
  const [trProject, setTrProject, onTriggerSent] = useProjectOfForm('typed.triggers.project', activeProjectId, `${trName}${trContains}${trPrompt}${trGrantId}` !== '');
  const [grantId, setGrantId] = useState('');
  const [grantDesc, setGrantDesc] = useState('');
  const [grantCmd, setGrantCmd] = useState('');
  const [grantArgs, setGrantArgs] = useState('');
  const [grantCwd, setGrantCwd] = useState('');

  // Watchers
  const [watchers, setWatchers] = useState<Array<WatcherExtent & {
    id: string;
    projectId?: string;
    workspaceRoot?: string;
    path: string;
    label?: string;
    state?: 'running' | 'paused' | 'degraded' | 'stopped' | 'failed';
    lastError?: string;
    lastEventAt?: number;
  }>>([]);
  const [watcherPath, setWatcherPath] = usePlaceState('typed.watchers.path', '');
  const [watcherLabel, setWatcherLabel] = usePlaceState('typed.watchers.name', '');
  /** Where the open chat works: in the folder of its project or in a worktree of its own. */
  const openFolder = useMemo(() => (activeCwd === '.' ? undefined : { projectId: activeProjectId, folder: activeCwd }), [activeProjectId, activeCwd]);
  const [watcherAt, setWatcherAt, onWatcherSent] = useProjectOfForm('typed.watchers.folder', openFolder, `${watcherPath}${watcherLabel}` !== '');
  const watcherPlaces = folderPlaces(state.projects, [openFolder, watcherAt]);
  const [watcherChanges, setWatcherChanges] = useState<WatcherChangeView[]>([]);

  // CI Watch
  const [ciTargets, setCiTargets] = useState<CiTargetView[]>([]);
  const [ciPauses, setCiPauses] = useState<readonly AskingPause[]>([]);
  const [ciChecks, setCiChecks] = useState<Record<string, readonly WatchedCheck[]>>({});

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<{
    readonly title: string;
    readonly message: string;
    readonly confirmLabel: string;
    readonly danger?: boolean | undefined;
    readonly run: () => Promise<void>;
  } | null>(null);
  const busyActionRef = useRef<string | null>(null);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const prevClientRef = useRef<GoodVibesClient | null>(client);
  const hostGenRef = useRef(0);
  const mountedRef = useIsThere(() => {
    hostGenRef.current += 1;
    busyActionRef.current = null;
  });
  const isCurrentHost = (reqClient: GoodVibesClient | null, reqHostGen: number): boolean =>
    mountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen;
  const notifyRpcErr = (err: unknown): void => {
    if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
  };

  const runGuardedMutation = async <T = unknown>(
    fn: (reqClient: GoodVibesClient) => Promise<T>,
    onSuccess?: (result: T, emptied: Emptied) => void | Promise<void>,
    lockKey?: string,
  ): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    if (lockKey && busyActionRef.current !== null) return;
    const reqHostGen = hostGenRef.current;
    if (lockKey) {
      busyActionRef.current = lockKey;
      setBusyAction(lockKey);
    }
    const emptied = emptiedSince();
    try {
      const res = await fn(reqClient);
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      if (onSuccess) await onSuccess(res, emptied);
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
    } finally {
      if (lockKey && isCurrentHost(reqClient, reqHostGen) && busyActionRef.current === lockKey) {
        busyActionRef.current = null;
        setBusyAction(null);
      }
    }
  };

  useEffect(() => {
    if (prevClientRef.current !== client) {
      prevClientRef.current = client;
      hostGenRef.current += 1;
      busyActionRef.current = null;
      setBusyAction(null);
      setConfirmAction(null);
      setOffTab(undefined);
      setWorkflows([]);
      setTriggers([]);
      setTriggerGrants([]);
      setWatchers([]);
      setWatcherChanges([]);
      setCiTargets([]);
      setCiPauses([]);
      setCiChecks({});
    }
  }, [client]);

  /** Reads what the open tab shows. Without anything, after a press of the person that changed something. */
  const loadTab = async (why: WhyRead = { isByPerson: true, isChanged: true }): Promise<void> => {
    if (tab === 'workflows') {
      await read<{ workflows?: typeof workflows }>('workflows', 'workflows.list', {}, (res) => setWorkflows(res.workflows ?? []), why);
    } else if (tab === 'triggers') {
      await Promise.all([
        read<{ triggers?: typeof triggers }>('triggers', 'triggers.list', {}, (res) => setTriggers(res.triggers ?? []), why),
        read<{ grants?: typeof triggerGrants }>('grants', 'triggers.grants.list', {}, (res) => setTriggerGrants(res.grants ?? []), why),
      ]);
    } else if (tab === 'watchers') {
      await read<{ watchers?: typeof watchers; recentChanges?: WatcherChangeView[] }>('watchers', 'watchers.list', {}, (res) => {
        setWatchers(res.watchers ?? []);
        setWatcherChanges(res.recentChanges ?? []);
      }, why);
    } else if (tab === 'ci') {
      await read<{ targets?: typeof ciTargets; pauses?: typeof ciPauses }>('ci', 'ci.watch.list', { includeRetired: true, isOpened: !why.isChanged }, (res) => {
        setCiTargets(res.targets ?? []);
        setCiPauses(res.pauses ?? []);
      }, why);
    } else if (tab !== 'schedules' && tab !== 'hooks') {
      await read<{ modules: ReadonlyArray<{ id: string; enabled: boolean }> }>('modules', 'modules.list', {}, ({ modules }) => {
        if (!modules.find(({ id }) => id === AUTOMATION_MODULES[tab])?.enabled) setOffTab(tab);
      });
    }
  };

  useEffect(() => {
    if (state.connection === 'connected') setOffTab(undefined);
  }, [tab, state.connection, client, state.listChanges?.modules]);
  useEffect(() => () => setConfirmAction(null), [tab, state.connection, client]);
  /** Another value whenever the agent, another app or the service changed something in what this tab shows. */
  const news = tab === 'ci'
    ? state.fleet.filter(({ id }) => id.startsWith(CI_WATCH_NODE_PREFIX)).map(({ id, updatedAt }) => `${id} ${updatedAt}`).join()
    : tab === 'workflows' || tab === 'triggers' || tab === 'watchers' ? state.listChanges?.[tab] : undefined;
  useReadingByItself(client, state.connection === 'connected', news, (why) => void loadTab(why), tab);
  const isTabOff = offTab === tab || readings[tab]?.isOff === true;
  const shown = client && isTabOff ? undefined : tab;
  const modelFailure = useModelFailure({
    client,
    isConnected: state.connection === 'connected' && (shown === 'schedules' || shown === 'triggers' || shown === 'watchers'),
    level: state.autonomyLevel,
  });
  const workflowPart = { client, hostId, machines: otherMachines, onSaved: () => loadTab(), onNotify };
  const isEverythingHere = mayDoEverything(state.rights);
  /** It stands in the form for what is watched. A device that has no form finds it above the list. */
  const lookNow = (
    <button
      type="button"
      className="gv-btn"
      onClick={() => void runGuardedMutation(
        async (c) => {
          const { changes = [], total = changes.length } = await c.call<{ changes?: Array<{ path: string }>; total?: number }>('watchers.poll', {});
          const { recentChanges = [] } = await c.call<{ recentChanges?: WatcherChangeView[] }>('watchers.list', {});
          const found = [...new Set(changes.map((change) => change.path))];
          // Of many changes only the first are named
          return { found, count: total > changes.length ? total : found.length, last: recentChanges[0] };
        },
        async ({ found, count, last }) => {
          onNotify(
            found.length > 0
              ? `Changed: ${found.slice(0, 5).join(', ')}${count > 5 ? ` and ${(count - 5).toLocaleString()} more` : ''}`
              : last
                ? `Nothing new. Last change: ${last.path}, ${new Date(last.at).toLocaleString()}`
                : 'Nothing new.',
            'info',
          );
          await loadTab();
        },
        'watchers-poll',
      )}
      disabled={busyAction !== null}
    >
      <RefreshCw size={12} /> Look Now
    </button>
  );

  const tabs = ([
    ['workflows', 'Workflows', Workflow],
    ['schedules', 'Schedules', Clock],
    ['triggers', 'Triggers', Zap],
    ['watchers', 'Watchers', Eye],
    ['ci', 'Checks', Activity],
    ['hooks', 'Hooks', Webhook],
    ['gitlab', 'GitLab', GitMerge],
    ['forgejo', 'Forgejo', GitPullRequest],
    ['bitbucket', 'Bitbucket', GitPullRequest],
    ['azure-devops', 'Azure DevOps', GitPullRequest],
    ['linear', 'Linear', Layers],
    ['jira', 'Jira', Bell],
  ] as const).filter(([id]) => isHere(id));

  return (
    <div className="gv-dest-stack">
      <div className="gv-row-wrap">
        {tabs.map(([id, label, Icon]) => (
          <button key={id} type="button" className={`gv-btn ${tab === id ? 'gv-btn-accent' : ''}`} aria-pressed={tab === id} onClick={() => setTab(id)}>
            {/* All of them stay on one row: with this many there is no room for icons */}
            {tabs.length < TABS_WITHOUT_ICONS && <Icon size={13} />} {label}
          </button>
        ))}
      </div>

      {/* Also while the hooks are off: those of plugins run then too. */}
      {tab === 'hooks' && <RunningHooks client={client} isConnected={state.connection === 'connected'} onNotify={onNotify} />}

      {client && isTabOff && (
        <ModuleOffNotice
          key={tab}
          client={client}
          call={(method, params) => client.call(method, params)}
          moduleId={AUTOMATION_MODULES[tab]}
          onOn={() => {
            setOffTab(undefined);
            void loadTab();
          }}
          onError={notifyRpcErr}
        >
          {WHEN_OFF[tab]}
        </ModuleOffNotice>
      )}
        <>
          {modelFailure?.actsLike === 'low' && (shown === 'schedules' || shown === 'triggers' || shown === 'watchers') && (
            <div className="gv-muted" role="note" style={{ fontSize: 12 }}>
              What starts here can only read for now: no decision model answers, and nobody is there to be asked. With one, or at a higher autonomy level, it can do its work.
            </div>
          )}
          {shown === 'watchers' && (
            <ProgramSwitches
              title="Schedules and Watchers"
              switches={SCHEDULE_SWITCHES}
              client={client}
              isConnected={state.connection === 'connected'}
              onSet={async (key, value) => {
                await client?.call('settings.set', { key, value });
                await loadTab();
              }}
              onError={notifyRpcErr}
            />
          )}

          <Tab id="workflows" shown={shown}>{shown === 'workflows' && (
            <div className="gv-dest-grid">
              <WithFullRights>
                <WorkflowForm {...workflowPart} workflows={workflows} projects={state.projects} openProjectId={activeProjectId} />
              </WithFullRights>
              <div className="gv-card">
                <strong>Workflows{countOf(workflows.length)}</strong>
                <LoadStatusLine reading={readings['workflows']} what="The workflows" onLoad={() => void loadTab({ isByPerson: true })} />
                {isUpToDate(readings['workflows']) && workflows.length === 0 && <div className="gv-muted">There are no workflows yet.</div>}
                {workflows.map((w) => (
                  <WorkflowRow
                    key={`${hostId} ${w.id}`}
                    {...workflowPart}
                    saved={w}
                    projects={state.projects}
                    isStarting={busyAction === `workflow:${w.id}`}
                    isBusy={busyAction !== null}
                    onStart={() => void runGuardedMutation(
                      (c) => c.call<{ status: string }>('workflows.start', { workflowId: w.id, ...madeHere }),
                      ({ status }) => {
                        setStartedRuns((n) => n + 1);
                        onNotify(`"${w.name}" ${status === 'running' ? 'is running' : `was started: ${stateWords(status)}`}`, 'success');
                      },
                      `workflow:${w.id}`,
                    )}
                  />
                ))}
                {isRead(readings['workflows']) && <WithFullRights><ChangesToDeleted {...workflowPart} workflows={workflows} /></WithFullRights>}
                <WorkflowRuns
                  client={client}
                  isConnected={state.connection === 'connected'}
                  workflows={workflows}
                  chats={state.sessions}
                  onOpenChat={onOpenChat}
                  changes={`${startedRuns} ${state.listChanges?.workflows} ${state.listChanges?.workflowRuns}`}
                  onNotify={onNotify}
                />
              </div>
            </div>
          )}</Tab>

          <Tab id="triggers" shown={shown}>{shown === 'triggers' && (
            <div className="gv-dest-stack">
            <div className="gv-dest-grid">
              <WithFullRights><div className="gv-card">
                <strong>New Trigger</strong>
                <input className="gv-input" aria-label="Name of the trigger" placeholder="Name" value={trName} onChange={(e) => setTrName(e.target.value)} />
                <select className="gv-select" aria-label="What it waits for" value={trEvent} onChange={(e) => setTrEvent(e.target.value)}>
                  {Object.entries(TRIGGER_EVENTS).map(([id, words]) => <option key={id} value={id}>{words}</option>)}
                </select>
                <input className="gv-input" aria-label="Words that have to occur" placeholder={`Only if these words occur in ${placeOfWords(trEvent)} (optional)`} value={trContains} onChange={(e) => setTrContains(e.target.value)} />
                {triggerGrants.length > 0 && (
                  <select className="gv-select" aria-label="What the trigger does" value={trGrant?.id ?? ''} onChange={(e) => setTrGrantId(e.target.value)}>
                    <option value="">Send a prompt</option>
                    {triggerGrants.map((g) => <option key={g.id} value={g.id}>Run {g.id}: {triggerCommandLine(g)}</option>)}
                  </select>
                )}
                {!trGrant && <textarea className="gv-input" rows={2} aria-label="What the agent should do then" placeholder="What the agent should do then" value={trPrompt} onChange={(e) => setTrPrompt(e.target.value)} />}
                <ProjectSelect label="Project of the trigger" places={projectPlaces(state.projects, trProject)} value={trProject ?? ''} onChange={setTrProject} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!trName.trim() || (!trGrant && !trPrompt.trim())}
                  onClick={() => void runGuardedMutation(
                    (c) => c.call('triggers.create', {
                      name: trName.trim(),
                      ...(trProject ? { from: { projectId: trProject } } : {}),
                      eventType: trEvent,
                      ...(trContains.trim() ? { contains: trContains.trim() } : {}),
                      ...(trGrant
                        ? { actionPrompt: trPrompt.trim() || trGrant.description, grantId: trGrant.id, grantDigest: trGrant.digest }
                        : { actionPrompt: trPrompt.trim() }),
                    }),
                    async (_, emptied) => {
                      setTrName(emptied(trName));
                      setTrContains(emptied(trContains));
                      setTrPrompt(emptied(trPrompt));
                      setTrGrantId(emptied(trGrantId));
                      onTriggerSent();
                      await loadTab();
                      onNotify('Added the trigger', 'success');
                    },
                  )}
                >
                  Add Trigger
                </button>
              </div></WithFullRights>
              <div className="gv-card">
                <strong>Triggers{countOf(triggers.length)}</strong>
                <LoadStatusLine reading={readings['triggers']} what="The triggers" onLoad={() => void loadTab({ isByPerson: true })} />
                {isUpToDate(readings['triggers']) && triggers.length === 0 && <div className="gv-muted">There are no triggers yet.</div>}
                {triggers.map((t) => {
                  const areCommandsKnown = readings['grants']?.isShown === true;
                  const command = commandOfTrigger(t, triggerGrants);
                  return (
                  <div key={t.id} className="gv-card" data-row={t.id}>
                  <div className="gv-row-between">
                    <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                      <strong>{t.name}</strong> · {triggerWhenText(t)}
                      <ProjectTag projects={state.projects} projectId={t.projectId} otherwise="runs in the project of the event" />
                      <div className="gv-muted" style={{ fontSize: 12 }}>
                        {command ? <>Runs <code>{triggerCommandLine(command)}</code></> : triggerText(t, areCommandsKnown ? triggerGrants : undefined)}
                      </div>
                      {isEverythingHere && areCommandsKnown && (triggerGrants.length > 0 || t.grantId) && (
                        <select
                          className="gv-select"
                          aria-label={`What trigger ${t.name} does`}
                          disabled={busyAction !== null}
                          value={!t.grantId ? '' : command ? t.grantId : STALE_GRANT}
                          onChange={(e) => {
                            const next = e.target.value;
                            void runGuardedMutation(
                              (c) => c.call('triggers.setGrant', { id: t.id, grantId: next || null }),
                              async () => {
                                await loadTab();
                                onNotify(next ? `${t.name} now runs ${next}` : `${t.name} now sends its prompt`, 'success');
                              },
                              `trigger-grant:${t.id}`,
                            );
                          }}
                        >
                          {t.grantId && !command && <option value={STALE_GRANT} disabled>Nothing</option>}
                          <option value="">Send its prompt</option>
                          {triggerGrants.map((g) => <option key={g.id} value={g.id}>Run {g.id}</option>)}
                        </select>
                      )}
                    </div>
                    <WithFullRights>
                      <button
                        type="button"
                        className="gv-icon-btn"
                        aria-label={`Delete trigger ${t.name}`}
                        onClick={() => setConfirmAction({
                          title: 'Delete Trigger?',
                          message: `Permanently delete the trigger "${t.name}"? What runs or waits for it now is stopped.`,
                          confirmLabel: 'Delete Trigger',
                          danger: true,
                          run: () => runGuardedMutation((c) => c.call('triggers.delete', { id: t.id }), () => loadTab()),
                        })}
                      >
                        <Trash2 size={13} />
                      </button>
                    </WithFullRights>
                  </div>
                  <TriggerRuns
                    client={client}
                    isConnected={state.connection === 'connected'}
                    trigger={t}
                    changes={state.listChanges?.triggers}
                    isOpen={openTrigger === t.id}
                    onOpen={(isOpen) => setOpenTrigger(isOpen ? t.id : undefined)}
                    onNotify={onNotify}
                  />
                  </div>
                  );
                })}
              </div>
            </div>
            <div className="gv-dest-grid" data-testid="trigger-grants-panel">
              <WithFullRights><div className="gv-card">
                <strong>New Command for Triggers</strong>
                <div className="gv-muted" style={{ fontSize: 12 }}>
                  A trigger can run a command instead of asking the agent. It runs exactly what you enter here.
                </div>
                <input className="gv-input gv-mono" aria-label="Short name of the command" placeholder="Short name, such as lint-check" value={grantId} onChange={(e) => setGrantId(e.target.value)} />
                <input className="gv-input" aria-label="What the command does" placeholder="What it does" value={grantDesc} onChange={(e) => setGrantDesc(e.target.value)} />
                <div className="gv-row-wrap">
                  <input className="gv-input gv-mono" style={{ flex: '1 1 150px', minWidth: 0 }} aria-label="Program" placeholder="Program, such as bun" value={grantCmd} onChange={(e) => setGrantCmd(e.target.value)} />
                  <input className="gv-input gv-mono" style={{ flex: '1 1 230px', minWidth: 0 }} aria-label="What the program is given" placeholder="What it is given, such as run lint" value={grantArgs} onChange={(e) => setGrantArgs(e.target.value)} />
                </div>
                <input className="gv-input gv-mono" aria-label="Folder the command runs in" placeholder="Folder, if not the project's, such as tools or ~/scripts" value={grantCwd} onChange={(e) => setGrantCwd(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!grantId.trim() || !grantDesc.trim() || !grantCmd.trim()}
                  onClick={() => {
                    const id = grantId.trim();
                    const parsedArgs = splitCommandLine(grantArgs);
                    const same = triggerGrants.find((g) => g.id === id);
                    const add = (): Promise<void> => runGuardedMutation(
                      (c) => c.call<TriggerCommand>('triggers.grants.register', {
                        id,
                        description: grantDesc.trim(),
                        command: grantCmd.trim(),
                        ...(parsedArgs.length > 0 ? { args: parsedArgs } : {}),
                        ...(grantCwd.trim() ? { cwd: grantCwd.trim() } : {}),
                        confirmedBy: 'owner',
                        ...(same ? { replaces: true } : {}),
                      }),
                      async (command, emptied) => {
                        setGrantId(emptied(grantId));
                        setGrantDesc(emptied(grantDesc));
                        setGrantCmd(emptied(grantCmd));
                        setGrantArgs(emptied(grantArgs));
                        setGrantCwd(emptied(grantCwd));
                        await loadTab();
                        onNotify(savedCommandText(command, same !== undefined), command.isFolderMissing ? 'error' : 'success');
                      },
                    );
                    // With another description only, its triggers go on
                    const isSameLine = same !== undefined && (same.cwd ?? '') === grantCwd.trim()
                      && triggerCommandLine(same) === triggerCommandLine({ command: grantCmd.trim(), args: parsedArgs });
                    if (!same || isSameLine) void add();
                    else setConfirmAction({
                      title: 'Replace the Command?',
                      message: `There is a command "${id}" already (${triggerCommandLine(same)}). Triggers that run it will run nothing until you choose the new one for them.`,
                      confirmLabel: 'Replace',
                      danger: true,
                      run: add,
                    });
                  }}
                >
                  Add Command
                </button>
              </div></WithFullRights>
              <div className="gv-card">
                <strong>Commands for Triggers{countOf(triggerGrants.length)}</strong>
                <LoadStatusLine reading={readings['grants']} what="The commands" onLoad={() => void loadTab({ isByPerson: true })} />
                {triggerGrants.length === 0 ? (
                  isUpToDate(readings['grants']) && <div className="gv-muted">There are no commands yet.</div>
                ) : (
                  triggerGrants.map((g) => (
                    <div key={g.id} className="gv-row-between" data-row={g.id} style={{ fontSize: 12, gap: 8 }}>
                      <div style={{ minWidth: 0 }}>
                        <strong><code>{g.id}</code></strong> · <code>{triggerCommandLine(g)}</code>
                        <div className="gv-muted" style={{ overflowWrap: 'anywhere' }}>{g.description}<br />{commandFolderText(g)}</div>
                      </div>
                      {g.revokedAt ? (
                        <span className="gv-pill">taken back</span>
                      ) : isEverythingHere && (
                        <button
                          type="button"
                          className="gv-btn gv-btn-danger"
                          style={{ flexShrink: 0 }}
                          onClick={() => setConfirmAction({
                            title: 'Take Back the Command?',
                            message: `Triggers that run "${g.id}" (${triggerCommandLine(g)}) will run nothing then.`,
                            confirmLabel: 'Take Back',
                            danger: true,
                            run: () => runGuardedMutation(
                              (c) => c.call('triggers.grants.revoke', { id: g.id }),
                              async () => {
                                await loadTab();
                                onNotify(`Took back the command ${g.id}`, 'info');
                              },
                            ),
                          })}
                        >
                          Take Back
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
            </div>
          )}</Tab>

          <Tab id="watchers" shown={shown}>{shown === 'watchers' && (
            <div className="gv-dest-grid">
              {isEverythingHere && <div className="gv-card">
                <strong>Watch a File or Folder</strong>
                <div className="gv-muted" style={{ fontSize: 12 }}>A folder is watched with everything in it, except .git, node_modules and .goodvibes.</div>
                <input className="gv-input" aria-label="Path in the project" placeholder={`Its path ${watcherAt ? projectPlace(watcherAt.folder, state) : 'in the project'}`} value={watcherPath} onChange={(e) => setWatcherPath(e.target.value)} />
                <input className="gv-input" aria-label="Name of what is watched" placeholder="Name (optional)" value={watcherLabel} onChange={(e) => setWatcherLabel(e.target.value)} />
                <ProjectSelect
                  label="Project the path is in"
                  places={watcherPlaces}
                  value={watcherPlaces.find(({ folder }) => folder === watcherAt?.folder)?.id ?? ''}
                  onChange={(id) => {
                    const place = watcherPlaces.find((one) => one.id === id);
                    if (place) setWatcherAt({ projectId: place.projectId, folder: place.folder });
                  }}
                />
                <div className="gv-row">
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    disabled={!watcherPath.trim()}
                    onClick={() => {
                      if (!watcherAt) {
                        onNotify('Add the project first in which something is to be watched.', 'error');
                        return;
                      }
                      void runGuardedMutation(
                        (c) => c.call('watchers.register', {
                          ...(watcherAt.projectId ? { from: { projectId: watcherAt.projectId } } : {}),
                          workspaceRoot: watcherAt.folder,
                          path: watcherPath.trim(),
                          ...(watcherLabel.trim() ? { label: watcherLabel.trim() } : {}),
                        }),
                        async (_, emptied) => {
                          setWatcherPath(emptied(watcherPath));
                          setWatcherLabel(emptied(watcherLabel));
                          onWatcherSent();
                          await loadTab();
                          onNotify('Watching it now', 'success');
                        },
                      );
                    }}
                  >
                    Watch
                  </button>
                  {lookNow}
                </div>
              </div>}
              <div className="gv-card">
                {isEverythingHere ? <strong>Watched{countOf(watchers.length)}</strong> : (
                  <div className="gv-row-between"><strong>Watched{countOf(watchers.length)}</strong>{lookNow}</div>
                )}
                <LoadStatusLine reading={readings['watchers']} what="The watched files and folders" onLoad={() => void loadTab({ isByPerson: true })} />
                {isUpToDate(readings['watchers']) && watchers.length === 0 && <div className="gv-muted">Nothing is watched yet.</div>}
                {watchers.map((w) => {
                  const isPaused = w.state === 'paused' || w.state === 'stopped';
                  const statusLabel = w.state ?? 'running';
                  return (
                    <div key={w.id} className="gv-row-between" data-row={w.id} style={{ gap: 8 }}>
                      <div style={{ minWidth: 0 }}>
                        <span><code>{w.path}</code> {w.label ? `(${w.label})` : ''}</span>{' '}
                        <span className={`gv-pill ${statusLabel === 'paused' || statusLabel === 'degraded' || statusLabel === 'failed' ? 'gv-pill-warn' : ''}`}>
                          {statusLabel}
                        </span>
                        <ProjectTag projects={state.projects} projectId={w.projectId} otherwise="outside every project" />
                        <div className="gv-muted" style={{ fontSize: 11 }}>
                          {w.lastEventAt ? `Last change ${new Date(w.lastEventAt).toLocaleString()}` : 'No change yet'}
                        </div>
                        {w.lastError && <div className="gv-muted" style={{ fontSize: 11 }}>{w.lastError}</div>}
                        {!isPaused && <WatchedFiles client={client} id={w.id} folder={w.workspaceRoot} extent={w} onNotify={onNotify} />}
                      </div>
                      {isEverythingHere && <div className="gv-row" style={{ gap: 6 }}>
                        {isPaused ? (
                          <button
                            type="button"
                            className="gv-btn gv-btn-accent"
                            aria-label={`Resume watcher ${w.path}`}
                            disabled={busyAction !== null}
                            onClick={() => void runGuardedMutation(
                              (c) => c.call('watchers.resume', { id: w.id }),
                              async () => {
                                await loadTab();
                                onNotify(`Resumed watcher ${w.path}`, 'success');
                              },
                              `watcher-resume:${w.id}`,
                            )}
                          >
                            <Play size={12} /> {busyAction === `watcher-resume:${w.id}` ? 'Resuming…' : 'Resume'}
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="gv-btn"
                            aria-label={`Pause watcher ${w.path}`}
                            disabled={busyAction !== null}
                            onClick={() => void runGuardedMutation(
                              (c) => c.call('watchers.pause', { id: w.id }),
                              async () => {
                                await loadTab();
                                onNotify(`Paused watcher ${w.path}`, 'info');
                              },
                              `watcher-pause:${w.id}`,
                            )}
                          >
                            <Pause size={12} /> {busyAction === `watcher-pause:${w.id}` ? 'Pausing…' : 'Pause'}
                          </button>
                        )}
                        <button
                          type="button"
                          className="gv-icon-btn"
                          aria-label={`Remove watcher ${w.path}`}
                          onClick={() => setConfirmAction({
                            title: 'Stop Watching?',
                            message: `Stop watching "${w.path}"${w.label ? ` (${w.label})` : ''}?`,
                            confirmLabel: 'Stop Watching',
                            danger: true,
                            run: () => runGuardedMutation((c) => c.call('watchers.remove', { id: w.id }), () => loadTab()),
                          })}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>}
                    </div>
                  );
                })}
              </div>
              {watcherChanges.length > 0 && (
                <div className="gv-card">
                  <strong>Latest Changes</strong>
                  {watcherChanges.map((change, i) => (
                    <div key={`${change.at}:${change.watcherId}:${change.path}:${i}`} className="gv-row-between" style={{ fontSize: 12, gap: 8 }}>
                      <span><code>{change.path}</code> {change.eventKind}</span>
                      <span className="gv-muted">{new Date(change.at).toLocaleString()}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}</Tab>

          <Tab id="ci" shown={shown}>{shown === 'ci' && (
            <div className="gv-dest-grid">
              <WithFullRights>
                <WatchChecksForm
                  key={`${hostId} ${activeCwd}`}
                  client={client}
                  isConnected={state.connection === 'connected'}
                  hostId={hostId}
                  cwd={activeCwd}
                  from={madeHere}
                  onAdded={() => void loadTab()}
                  onNotify={onNotify}
                />
              </WithFullRights>
              <div className="gv-card">
                <strong>Watched{countOf(ciTargets.filter((t) => !t.retiredAt).length)}</strong>
                <LoadStatusLine reading={readings['ci']} what="The watched checks" onLoad={() => void loadTab({ isByPerson: true })} />
                {ciPauses.filter(({ until }) => until > Date.now()).map((pause) => <div key={pause.why} role="status" style={{ fontSize: 12 }}>{askingPauseText(pause)}</div>)}
                {isUpToDate(readings['ci']) && ciTargets.length === 0 && <div className="gv-muted">Nothing is watched yet.</div>}
                <div className="gv-long-list">
                {ciWatchRows(ciTargets).map((t) => (
                  <div key={t.id} className="gv-row-between" data-row={t.id} style={{ gap: 8 }}>
                    <div style={{ minWidth: 0 }}>
                      <strong>{t.owner}/{t.repo}</strong> @ <code>{t.ref}</code>{' '}
                      {(!t.endedBy || t.lastStatus === 'failing') && (
                        <span className={`gv-pill ${t.lastStatus === 'passing' ? 'gv-pill-ok' : t.lastStatus === 'failing' ? 'gv-pill-danger' : 'gv-pill-warn'}`}>
                          {ciStatusText(t.lastStatus, ciChecks[t.id])}
                        </span>
                      )}
                      {(t.projectId || !t.retiredAt) && <ProjectTag projects={state.projects} projectId={t.projectId} otherwise="you are only told of failures" />}
                      <div className="gv-muted" style={{ fontSize: 11 }}>
                        {watchedForgeName(t.forge)}
                        {t.retiredAt ? ` · ${watchEndText(t.endedBy)}, watch ended ${new Date(t.retiredAt).toLocaleString()}` : t.updatedAt ? ` · As of ${new Date(t.updatedAt).toLocaleString()}` : ''}
                      </div>
                      {t.lastError && <div style={{ fontSize: 12 }}>The last look failed: {t.lastError}</div>}
                      {ciChecks[t.id] ? (
                        <CiCheckRows checks={ciChecks[t.id]!} />
                      ) : t.failingChecks && t.failingChecks.length > 0 ? (
                        <div style={{ fontSize: 12 }}>Failed: {firstNames(t.failingChecks, 20)}</div>
                      ) : null}
                    </div>
                    <div className="gv-row">
                      {!t.retiredAt && mayCall(state.rights, 'ci.watch.check') && (
                        <button
                          type="button"
                          className="gv-btn"
                          disabled={busyAction !== null}
                          onClick={() => void runGuardedMutation(
                            (c) => c.call<{ target: CiTargetView; checks?: readonly WatchedCheck[] }>('ci.watch.check', { id: t.id }),
                            async ({ target, checks = [] }) => {
                              setCiChecks((prev) => ({ ...prev, [t.id]: [...checks].sort((a, b) => Number(a.conclusion === 'success') - Number(b.conclusion === 'success')) }));
                              const failed = target.failingChecks ?? [];
                              onNotify(
                                `${t.owner}/${t.repo} @ ${t.ref}: ${target.endedBy
                                  ? `${watchEndText(target.endedBy)}, so the watch has ended`
                                  : `${ciStatusText(target.lastStatus, checks)}${failed.length > 0 ? ` (${firstNames(failed, 3)})` : ''}`}`,
                                target.endedBy ? 'info' : target.lastStatus === 'passing' ? 'success' : target.lastStatus === 'failing' ? 'error' : 'info',
                              );
                              await loadTab();
                            },
                            `ci-check:${t.id}`,
                          )}
                        >
                          {busyAction === `ci-check:${t.id}` ? 'Checking…' : 'Check'}
                        </button>
                      )}
                      <WithFullRights>
                        <button
                          type="button"
                          className="gv-icon-btn"
                          aria-label={`Remove CI watch ${t.owner}/${t.repo}`}
                          onClick={() => setConfirmAction({
                            title: 'Stop Watching?',
                            message: `Stop watching the checks of ${t.owner}/${t.repo} @ ${t.ref}?`,
                            confirmLabel: 'Stop Watching',
                            danger: true,
                            run: () => runGuardedMutation((c) => c.call('ci.watch.remove', { id: t.id }), () => loadTab()),
                          })}
                        >
                          <Trash2 size={13} />
                        </button>
                      </WithFullRights>
                    </div>
                  </div>
                ))}
                </div>
              </div>
            </div>
          )}</Tab>
        </>
      <Tab id="schedules" shown={shown}>
        <SchedulesPanel
          where="work"
          client={client}
          isConnected={state.connection === 'connected'}
          projects={state.projects}
          activeProjectId={activeProjectId}
          assistant={state.assistantProject}
          fleet={state.fleet}
          changes={state.listChanges?.schedules}
          onNotify={onNotify}
          onModuleOff={() => setOffTab('schedules')}
        />
      </Tab>
      <Tab id="hooks" shown={shown}>
        <HooksPanel
          client={client}
          isConnected={state.connection === 'connected'}
          changes={state.listChanges?.hooks}
          onNotify={onNotify}
          onModuleOff={() => setOffTab('hooks')}
        />
      </Tab>
      {(['gitlab', 'forgejo', 'bitbucket', 'azure-devops'] as const).map((id) => (
        <Tab key={id} id={id} shown={shown}>
          <ForgeCards
            client={client}
            isConnected={state.connection === 'connected'}
            hostId={hostId}
            cwd={activeCwd}
            forgeId={id}
            onNotify={onNotify}
          />
        </Tab>
      ))}
      <Tab id="linear" shown={shown}><LinearIssues client={client} isConnected={state.connection === 'connected'} hostId={hostId} onNotify={onNotify} /></Tab>
      <Tab id="jira" shown={shown}><JiraIssues client={client} isConnected={state.connection === 'connected'} hostId={hostId} onNotify={onNotify} /></Tab>
      <ConfirmDialog
        open={confirmAction !== null}
        title={confirmAction?.title ?? ''}
        message={confirmAction?.message ?? ''}
        confirmLabel={confirmAction?.confirmLabel ?? 'Confirm'}
        danger={confirmAction?.danger}
        onCancel={() => setConfirmAction(null)}
        onConfirm={() => {
          const pending = confirmAction;
          setConfirmAction(null);
          if (pending) void pending.run();
        }}
      />
    </div>
  );
}
