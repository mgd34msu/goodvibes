import { useEffect, useRef, useState } from 'react';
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
  Plus,
  RefreshCw,
  Trash2,
  Webhook,
  Workflow,
  Zap,
} from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import type { ListPage } from '@goodvibes/contracts';
import { SCHEDULES_AND_WATCHERS, scheduleTimeText, type ListedSchedule } from '@goodvibes/contracts/schedules';
import { openExternalUrl } from '../lib/desktop-actions.ts';
import { errMsg, isRpcNotFound } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useForgeList, type ForgeList } from '../lib/use-forge-list.ts';
import { ForgeListRows, forgeListCount } from './ForgeListRows.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { ProgramSwitches } from './ProgramSwitches.tsx';
import { ProjectTag } from './ProjectTag.tsx';

export type AutomationSubTab =
  | 'workflows'
  | 'schedules'
  | 'triggers'
  | 'watchers'
  | 'ci'
  | 'hooks'
  | 'gitlab'
  | 'forgejo'
  | 'linear'
  | 'jira';

const AUTO_MOD: Record<AutomationSubTab, string> = {
  workflows: 'mod-workflows',
  schedules: 'mod-schedules',
  triggers: 'mod-triggers',
  watchers: 'mod-watchers',
  ci: 'mod-ci-watch',
  hooks: 'mod-hooks',
  gitlab: 'forge-gitlab',
  forgejo: 'forge-forgejo',
  linear: 'tracker-linear',
  jira: 'tracker-jira',
};

interface MergeRequestRow {
  readonly iid: number;
  readonly title: string;
  readonly state: string;
  readonly webUrl: string;
}

interface PullRequestRow {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly url: string;
}

interface LinearIssueRow {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly state: string;
  readonly url: string;
}

interface JiraIssueRow {
  readonly id: string;
  readonly key: string;
  readonly summary: string;
  readonly status: string;
}

const iidOf = (row: MergeRequestRow): number => row.iid;
const numberOf = (row: PullRequestRow): number => row.number;
const idOf = (row: { readonly id: string }): string => row.id;

interface WorkflowDraftStep {
  readonly id: string;
  readonly name: string;
  readonly kind: 'prompt' | 'tool' | 'approval';
  readonly prompt: string;
  readonly toolName: string;
  readonly toolInputJson: string;
  readonly choicesText: string;
  readonly dependsOn: readonly string[];
  readonly placementNodeId: string;
  readonly placementCapabilitiesText: string;
  readonly placementAffinity: '' | 'prefer-remote' | 'require-remote' | 'local';
  readonly placementFallbackLocal: boolean;
}

interface WorkflowPendingApprovalView {
  readonly stepId: string;
  readonly stepName: string;
  readonly prompt: string;
  readonly choices?: readonly string[] | undefined;
  readonly requestedAt: number;
}

interface WorkflowRunView {
  readonly runId: string;
  readonly workflowId: string;
  readonly status: string;
  readonly startedAt: number;
  readonly waitsOn?: string | undefined;
  readonly pendingApprovals?: readonly WorkflowPendingApprovalView[] | undefined;
  readonly results?: ReadonlyArray<{ readonly stepId: string; readonly status: string; readonly error?: string | undefined }> | undefined;
}

interface WatcherChangeView {
  readonly watcherId: string;
  readonly path: string;
  readonly eventKind: 'created' | 'modified' | 'deleted';
  readonly at: number;
}

interface CiTargetView {
  readonly id: string;
  readonly projectId?: string;
  readonly owner: string;
  readonly repo: string;
  readonly ref: string;
  readonly lastStatus?: 'pending' | 'passing' | 'failing';
  readonly failingChecks?: readonly string[];
  readonly retiredAt?: number;
  readonly updatedAt?: number;
}

interface CiCheckView {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly detailsUrl?: string;
}

/** Not a possible grant id: stands for a trigger whose command was changed or revoked. */
const STALE_GRANT = '(none)';
const commandLine = (grant: { readonly command: string; readonly args?: readonly string[] }): string => [grant.command, ...(grant.args ?? [])].join(' ');

const SCHEDULE_SWITCHES = [SCHEDULES_AND_WATCHERS];

const MAX_ENDED_CI_WATCHES = 10;
const MAX_SHOWN_CI_CHECKS = 20;

/** The watches that go on, then the last ones that ended. */
function ciWatchRows(targets: readonly CiTargetView[]): CiTargetView[] {
  const ended = targets.filter((t) => t.retiredAt).sort((a, b) => (b.retiredAt ?? 0) - (a.retiredAt ?? 0));
  return [...targets.filter((t) => !t.retiredAt), ...ended.slice(0, MAX_ENDED_CI_WATCHES)];
}

function ciStatusText(status: CiTargetView['lastStatus'], checks?: readonly CiCheckView[]): string {
  if (status !== undefined && status !== 'pending') return status;
  if (!checks) return 'pending';
  return checks.length === 0 ? 'no checks yet' : 'not finished';
}

function createDraftStep(index: number): WorkflowDraftStep {
  return {
    id: `step-${index}`,
    name: '',
    kind: 'prompt',
    prompt: '',
    toolName: '',
    toolInputJson: '',
    choicesText: '',
    dependsOn: [],
    placementNodeId: '',
    placementCapabilitiesText: '',
    placementAffinity: '',
    placementFallbackLocal: true,
  };
}

export function AutomationView(props: {
  readonly client: GoodVibesClient | null;
  readonly state: ClientRuntimeState;
  readonly activeProjectId?: string | undefined;
  readonly activeCwd: string;
  readonly initialTab?: AutomationSubTab | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, state, activeProjectId, activeCwd, initialTab, onNotify } = props;
  const madeHere = activeProjectId ? { from: { projectId: activeProjectId } } : {};
  const [tab, setTab] = useState<AutomationSubTab>(initialTab ?? 'workflows');
  const [disabledMod, setDisabledMod] = useState<string | null>(null);

  // Workflows
  const [workflows, setWorkflows] = useState<Array<{ id: string; name: string; projectId?: string; steps: ReadonlyArray<{ id: string; name: string; kind?: string; prompt: string; dependsOn?: readonly string[] }> }>>([]);
  const [runs, setRuns] = useState<WorkflowRunView[]>([]);
  const [wfId, setWfId] = useState('');
  const [wfName, setWfName] = useState('');
  const [wfMaxConcurrency, setWfMaxConcurrency] = useState('4');
  const [wfSteps, setWfSteps] = useState<WorkflowDraftStep[]>(() => [createDraftStep(1)]);
  const [wfApprovalChoices, setWfApprovalChoices] = useState<Record<string, string>>({});

  // Schedules & Run History
  const [schedules, setSchedules] = useState<Array<ListedSchedule & { id: string; name: string; prompt: string; enabled: boolean }>>([]);
  const [defaultTimeZone, setDefaultTimeZone] = useState<string>();
  const [scheduleRuns, setScheduleRuns] = useState<Array<{ id: string; scheduleId: string; ranAt: number; status: string; note?: string }>>([]);
  const [scheduleRunFilterId, setScheduleRunFilterId] = useState('');

  // Triggers & Action Grants
  const [triggers, setTriggers] = useState<Array<{ id: string; name: string; projectId?: string; eventType: string; contains?: string; actionPrompt: string; grantId?: string; grantDigest?: string }>>([]);
  const [triggerGrants, setTriggerGrants] = useState<Array<{ id: string; description: string; command: string; args?: readonly string[]; cwd?: string; confirmedBy: string; digest: string; revokedAt?: number }>>([]);
  const [trGrantId, setTrGrantId] = useState('');
  const trGrant = triggerGrants.find((g) => g.id === trGrantId);
  const [trName, setTrName] = useState('');
  const [trEvent, setTrEvent] = useState('turn.failed');
  const [trContains, setTrContains] = useState('');
  const [trPrompt, setTrPrompt] = useState('');
  const [grantId, setGrantId] = useState('');
  const [grantDesc, setGrantDesc] = useState('');
  const [grantCmd, setGrantCmd] = useState('');
  const [grantArgs, setGrantArgs] = useState('');
  const [grantCwd, setGrantCwd] = useState('');
  const [grantConfirmedBy, setGrantConfirmedBy] = useState('owner');

  // Watchers
  const [watchers, setWatchers] = useState<Array<{
    id: string;
    projectId?: string;
    path: string;
    label?: string;
    state?: 'running' | 'paused' | 'degraded' | 'stopped' | 'failed';
    lastError?: string;
    lastEventAt?: number;
  }>>([]);
  const [watcherPath, setWatcherPath] = useState('');
  const [watcherLabel, setWatcherLabel] = useState('');
  const [watcherChanges, setWatcherChanges] = useState<WatcherChangeView[]>([]);

  // CI Watch
  const [ciTargets, setCiTargets] = useState<CiTargetView[]>([]);
  const [ciChecks, setCiChecks] = useState<Record<string, readonly CiCheckView[]>>({});
  const [ciOwner, setCiOwner] = useState('');
  const [ciRepo, setCiRepo] = useState('');
  const [ciRef, setCiRef] = useState('main');

  // Hooks
  const [hooks, setHooks] = useState<Array<{ id: string; name: string; stage: string; toolPattern: string; action: string; message: string; runner?: string; command?: string; url?: string }>>([]);
  const [hkName, setHkName] = useState('');
  const [hkStage, setHkStage] = useState<'pre-tool' | 'post-tool' | 'pre-turn' | 'post-turn'>('pre-tool');
  const [hkPattern, setHkPattern] = useState('*');
  const [hkAction, setHkAction] = useState<'allow' | 'deny' | 'warn' | 'ask'>('warn');
  const [hkRunner, setHkRunner] = useState<'pattern' | 'command' | 'http'>('pattern');
  const [hkCommand, setHkCommand] = useState('');
  const [hkUrl, setHkUrl] = useState('');
  const [hkMsg, setHkMsg] = useState('');

  // GitLab
  const [glPath, setGlPath] = useState('');
  const glMrs = useForgeList<MergeRequestRow>(iidOf, client);
  const [glTitle, setGlTitle] = useState('');
  const [glSource, setGlSource] = useState('');
  const [glTarget, setGlTarget] = useState('main');

  // Forgejo
  const [fjOwner, setFjOwner] = useState('');
  const [fjRepo, setFjRepo] = useState('');
  const fjPrs = useForgeList<PullRequestRow>(numberOf, client);

  // Linear
  const [linTeamKey, setLinTeamKey] = useState('');
  const linIssues = useForgeList<LinearIssueRow>(idOf, client);
  const [linTeamId, setLinTeamId] = useState('');
  const [linTitle, setLinTitle] = useState('');

  // Jira
  const [jiraJql, setJiraJql] = useState('ORDER BY updated DESC');
  const jiraIssues = useForgeList<JiraIssueRow>(idOf, client);
  const [jiraProj, setJiraProj] = useState('');
  const [jiraSummary, setJiraSummary] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<{
    readonly title: string;
    readonly message: string;
    readonly confirmLabel: string;
    readonly danger?: boolean | undefined;
    readonly run: () => Promise<void>;
  } | null>(null);
  const loadGenRef = useRef(0);
  const busyActionRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const activeTabRef = useRef<AutomationSubTab>(tab);
  activeTabRef.current = tab;
  const prevClientRef = useRef<GoodVibesClient | null>(client);
  const hostGenRef = useRef(0);
  const isCurrentHost = (reqClient: GoodVibesClient | null, reqHostGen: number): boolean =>
    mountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen;
  const notifyRpcErr = (err: unknown): void => {
    if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      hostGenRef.current += 1;
      loadGenRef.current += 1;
      busyActionRef.current = null;
    };
  }, []);

  const runGuardedMutation = async <T = unknown>(
    fn: (reqClient: GoodVibesClient) => Promise<T>,
    onSuccess?: (result: T) => void | Promise<void>,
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
    try {
      const res = await fn(reqClient);
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      if (onSuccess) await onSuccess(res);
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
      loadGenRef.current += 1;
      busyActionRef.current = null;
      setBusyAction(null);
      setConfirmAction(null);
      setDisabledMod(null);
      setWorkflows([]);
      setRuns([]);
      setSchedules([]);
      setScheduleRuns([]);
      setScheduleRunFilterId('');
      setTriggers([]);
      setTriggerGrants([]);
      setWatchers([]);
      setWatcherChanges([]);
      setCiTargets([]);
      setCiChecks({});
      setHooks([]);
    }
  }, [client]);

  /** Shows a list of the tab `ofTab`, page by page. Its errors are shown as long as that tab is open. */
  const showForgeList = async <T,>(
    ofTab: AutomationSubTab,
    list: ForgeList<T>,
    readPage: (reqClient: GoodVibesClient, cursor: string) => Promise<ListPage<T>>,
  ): Promise<void> => {
    const reqClient = client;
    if (!reqClient || activeTabRef.current !== ofTab) return;
    const reqHostGen = hostGenRef.current;
    await list.load((cursor) => readPage(reqClient, cursor), (err) => {
      if (!isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== ofTab) return;
      if (isRpcNotFound(err)) setDisabledMod(AUTO_MOD[ofTab]);
      else notifyRpcErr(err);
    });
  };

  const loadTab = async (expectedTab: AutomationSubTab = tab): Promise<void> => {
    const reqClient = client;
    if (!reqClient || activeClientRef.current !== reqClient) return;
    if (activeTabRef.current !== expectedTab) return;
    const reqHostGen = hostGenRef.current;
    const targetTab = expectedTab;
    const reqGen = ++loadGenRef.current;
    setDisabledMod(null);
    try {
      if (targetTab === 'workflows') {
        const [w, r] = await Promise.all([
          reqClient.call<{ workflows: typeof workflows }>('workflows.list', {}),
          reqClient.call<{ runs: typeof runs }>('workflows.runs', {}),
        ]);
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setWorkflows(w.workflows ?? []);
        setRuns(r.runs ?? []);
      } else if (targetTab === 'schedules') {
        const [schRes, runsRes] = await Promise.all([
          reqClient.call<{ schedules?: typeof schedules; defaultTimeZone?: string }>('schedules.list', {}),
          reqClient.call<{ runs?: typeof scheduleRuns }>(
            'schedules.runs',
            scheduleRunFilterId ? { scheduleId: scheduleRunFilterId, limit: 50 } : { limit: 50 },
          ).catch(() => ({ runs: [] })),
        ]);
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setSchedules(schRes.schedules ?? []);
        setDefaultTimeZone(schRes.defaultTimeZone);
        setScheduleRuns(runsRes.runs ?? []);
      } else if (targetTab === 'triggers') {
        const [res, grantsRes] = await Promise.all([
          reqClient.call<{ triggers: typeof triggers }>('triggers.list', {}),
          reqClient.call<{ grants?: typeof triggerGrants }>('triggers.grants.list', {}).catch(() => ({ grants: [] })),
        ]);
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setTriggers(res.triggers ?? []);
        setTriggerGrants(grantsRes.grants ?? []);
      } else if (targetTab === 'watchers') {
        const res = await reqClient.call<{ watchers: typeof watchers; recentChanges?: WatcherChangeView[] }>('watchers.list', {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setWatchers(res.watchers ?? []);
        setWatcherChanges(res.recentChanges ?? []);
      } else if (targetTab === 'ci') {
        const res = await reqClient.call<{ targets: typeof ciTargets }>('ci.watch.list', { includeRetired: true });
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setCiTargets(res.targets ?? []);
      } else if (targetTab === 'hooks') {
        const res = await reqClient.call<{ rules?: typeof hooks }>('hooks.list', {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setHooks(res.rules ?? []);
      } else if (targetTab === 'gitlab') {
        if (glPath.trim()) {
          await showForgeList('gitlab', glMrs, async (from, cursor) => {
            const res = await from.call<{ mergeRequests?: readonly MergeRequestRow[]; nextCursor?: string }>('gitlab.mrs.list', { projectPath: glPath.trim(), cursor });
            return { items: res.mergeRequests ?? [], nextCursor: res.nextCursor };
          });
        } else {
          // Probe enabled status via modules.list
          const mods = await reqClient.call<{ modules: Array<{ id: string; enabled: boolean }> }>('modules.list', {});
          if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
          if (!mods.modules.find((m) => m.id === 'forge-gitlab')?.enabled) setDisabledMod('forge-gitlab');
        }
      } else if (targetTab === 'forgejo') {
        const mods = await reqClient.call<{ modules: Array<{ id: string; enabled: boolean }> }>('modules.list', {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        if (!mods.modules.find((m) => m.id === 'forge-forgejo')?.enabled) setDisabledMod('forge-forgejo');
      } else if (targetTab === 'linear') {
        const mods = await reqClient.call<{ modules: Array<{ id: string; enabled: boolean }> }>('modules.list', {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        if (!mods.modules.find((m) => m.id === 'tracker-linear')?.enabled) setDisabledMod('tracker-linear');
      } else if (targetTab === 'jira') {
        const mods = await reqClient.call<{ modules: Array<{ id: string; enabled: boolean }> }>('modules.list', {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        if (!mods.modules.find((m) => m.id === 'tracker-jira')?.enabled) setDisabledMod('tracker-jira');
      }
    } catch (err) {
      if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
      if (isRpcNotFound(err)) setDisabledMod(AUTO_MOD[targetTab]);
      else notifyRpcErr(err);
    }
  };

  useEffect(() => {
    setConfirmAction(null);
    if (state.connection === 'connected') void loadTab();
    return () => {
      loadGenRef.current += 1;
    };
  }, [tab, state.connection, client]);

  const enableMod = async (modId: string): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    const reqHostGen = hostGenRef.current;
    try {
      await reqClient.call('modules.setEnabled', { moduleId: modId, enabled: true });
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      onNotify(`Enabled ${modId}`, 'success');
      await loadTab();
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
    }
  };

  const loadForgejoPrs = (): Promise<void> => showForgeList('forgejo', fjPrs, async (from, cursor) => {
    const res = await from.call<{ pullRequests?: readonly PullRequestRow[]; nextCursor?: string }>('forgejo.prs.list', { owner: fjOwner.trim(), repo: fjRepo.trim(), cursor });
    return { items: res.pullRequests ?? [], nextCursor: res.nextCursor };
  });

  const loadLinearIssues = (): Promise<void> => showForgeList('linear', linIssues, async (from, cursor) => {
    const teamKey = linTeamKey.trim();
    const res = await from.call<{ issues?: readonly LinearIssueRow[]; nextCursor?: string }>('linear.issues.list', { ...(teamKey ? { teamKey } : {}), cursor });
    return { items: res.issues ?? [], nextCursor: res.nextCursor };
  });

  const loadJiraIssues = (): Promise<void> => showForgeList('jira', jiraIssues, async (from, cursor) => {
    const res = await from.call<{ issues?: readonly JiraIssueRow[]; nextCursor?: string }>('jira.issues.search', { jql: jiraJql.trim(), cursor });
    return { items: res.issues ?? [], nextCursor: res.nextCursor };
  });

  return (
    <div className="gv-dest-stack">
      <div className="gv-row-wrap">
        {([
          ['workflows', 'Workflows', Workflow],
          ['schedules', 'Schedule Runs', Clock],
          ['triggers', 'Triggers', Zap],
          ['watchers', 'Watchers', Eye],
          ['ci', 'CI Watch', Activity],
          ['hooks', 'Hooks', Webhook],
          ['gitlab', 'GitLab', GitMerge],
          ['forgejo', 'Forgejo', GitPullRequest],
          ['linear', 'Linear', Layers],
          ['jira', 'Jira', Bell],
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
          {(tab === 'schedules' || tab === 'watchers') && (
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

          {tab === 'workflows' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <div className="gv-row-between">
                  <strong>Define DAG Workflow</strong>
                  <button
                    type="button"
                    className="gv-btn"
                    onClick={() => setWfSteps((prev) => [...prev, createDraftStep(prev.length + 1)])}
                  >
                    <Plus size={12} /> Add Step
                  </button>
                </div>
                <div className="gv-row">
                  <input className="gv-input" style={{ flex: 1 }} placeholder="Workflow ID (e.g. release-check)" value={wfId} onChange={(e) => setWfId(e.target.value)} />
                  <input className="gv-input" style={{ width: 96 }} type="number" min={1} max={16} aria-label="Max concurrency" placeholder="Conc." value={wfMaxConcurrency} onChange={(e) => setWfMaxConcurrency(e.target.value)} />
                </div>
                <input className="gv-input" placeholder="Display name" value={wfName} onChange={(e) => setWfName(e.target.value)} />
                {wfSteps.map((step, idx) => {
                  const otherStepIds = wfSteps
                    .filter((_, i) => i !== idx)
                    .map((s) => s.id.trim())
                    .filter((id) => id.length > 0);
                  const updateStep = (patch: Partial<WorkflowDraftStep>): void => {
                    setWfSteps((prev) => prev.map((s, i) => (i === idx ? { ...s, ...patch } : s)));
                  };
                  return (
                    <div key={idx} className="gv-card" style={{ padding: 10, gap: 6 }}>
                      <div className="gv-row-between">
                        <strong style={{ fontSize: 12 }}>Step {idx + 1}</strong>
                        {wfSteps.length > 1 && (
                          <button
                            type="button"
                            className="gv-icon-btn"
                            aria-label={`Remove step ${step.id || idx + 1}`}
                            onClick={() => {
                              const removedId = step.id.trim();
                              setWfSteps((prev) => prev
                                .filter((_, i) => i !== idx)
                                .map((s) => ({ ...s, dependsOn: s.dependsOn.filter((d) => d !== removedId) })));
                            }}
                          >
                            <Trash2 size={12} />
                          </button>
                        )}
                      </div>
                      <div className="gv-row">
                        <input
                          className="gv-input gv-mono"
                          style={{ width: 120 }}
                          aria-label={`Step ${idx + 1} ID`}
                          placeholder={`step-${idx + 1}`}
                          value={step.id}
                          onChange={(e) => updateStep({ id: e.target.value })}
                        />
                        <input
                          className="gv-input"
                          style={{ flex: 1 }}
                          aria-label={`Step ${idx + 1} name`}
                          placeholder={`Step ${idx + 1} name`}
                          value={step.name}
                          onChange={(e) => updateStep({ name: e.target.value })}
                        />
                        <select
                          aria-label={`Step ${idx + 1} kind`}
                          className="gv-select"
                          value={step.kind}
                          onChange={(e) => updateStep({ kind: e.target.value as WorkflowDraftStep['kind'] })}
                        >
                          <option value="prompt">prompt</option>
                          <option value="tool">tool</option>
                          <option value="approval">approval</option>
                        </select>
                      </div>
                      <textarea
                        className="gv-input"
                        rows={2}
                        aria-label={`Step ${idx + 1} prompt`}
                        placeholder={
                          step.kind === 'approval'
                            ? 'Approval gate message shown to reviewer...'
                            : step.kind === 'tool'
                              ? 'Step description / prompt...'
                              : `Step ${idx + 1} prompt...`
                        }
                        value={step.prompt}
                        onChange={(e) => updateStep({ prompt: e.target.value })}
                      />
                      {step.kind === 'tool' && (
                        <div className="gv-row">
                          <input
                            className="gv-input gv-mono"
                            style={{ flex: 1 }}
                            aria-label={`Step ${idx + 1} tool name`}
                            placeholder="Tool name (e.g. exec or read_file)"
                            value={step.toolName}
                            onChange={(e) => updateStep({ toolName: e.target.value })}
                          />
                          <input
                            className="gv-input gv-mono"
                            style={{ flex: 1 }}
                            aria-label={`Step ${idx + 1} tool input JSON`}
                            placeholder='Tool input JSON (e.g. {"cmd":"bun test"})'
                            value={step.toolInputJson}
                            onChange={(e) => updateStep({ toolInputJson: e.target.value })}
                          />
                        </div>
                      )}
                      {step.kind === 'approval' && (
                        <input
                          className="gv-input"
                          aria-label={`Step ${idx + 1} approval choices`}
                          placeholder="Optional choices (comma-separated, e.g. deploy, hold)"
                          value={step.choicesText}
                          onChange={(e) => updateStep({ choicesText: e.target.value })}
                        />
                      )}
                      {otherStepIds.length > 0 && (
                        <div className="gv-row-wrap" style={{ gap: 6, fontSize: 11 }}>
                          <span className="gv-muted">Depends on:</span>
                          {otherStepIds.map((depId) => {
                            const checked = step.dependsOn.includes(depId);
                            return (
                              <label key={depId} className="gv-row" style={{ gap: 3, cursor: 'pointer' }}>
                                <input
                                  type="checkbox"
                                  aria-label={`Step ${idx + 1} depends on ${depId}`}
                                  checked={checked}
                                  onChange={(e) => {
                                    const nextDeps = e.target.checked
                                      ? [...step.dependsOn, depId]
                                      : step.dependsOn.filter((d) => d !== depId);
                                    updateStep({ dependsOn: nextDeps });
                                  }}
                                />
                                <code>{depId}</code>
                              </label>
                            );
                          })}
                        </div>
                      )}
                      <div className="gv-row-wrap" style={{ gap: 6, fontSize: 11 }} data-testid={`workflow-step-placement-${idx + 1}`}>
                        <input
                          className="gv-input gv-mono"
                          style={{ flex: 1, minWidth: 120 }}
                          aria-label={`Step ${idx + 1} target node ID`}
                          placeholder="Cluster node ID (optional)"
                          value={step.placementNodeId}
                          onChange={(e) => updateStep({ placementNodeId: e.target.value })}
                        />
                        <input
                          className="gv-input"
                          style={{ flex: 1, minWidth: 150 }}
                          aria-label={`Step ${idx + 1} required capabilities`}
                          placeholder="Capabilities (comma-separated)"
                          value={step.placementCapabilitiesText}
                          onChange={(e) => updateStep({ placementCapabilitiesText: e.target.value })}
                        />
                        <select
                          aria-label={`Step ${idx + 1} placement affinity`}
                          className="gv-select"
                          value={step.placementAffinity}
                          onChange={(e) => updateStep({ placementAffinity: e.target.value as WorkflowDraftStep['placementAffinity'] })}
                        >
                          <option value="">Affinity (auto)</option>
                          <option value="prefer-remote">prefer-remote</option>
                          <option value="require-remote">require-remote</option>
                          <option value="local">local</option>
                        </select>
                        <label className="gv-row" style={{ gap: 4, cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            aria-label={`Step ${idx + 1} fallback local`}
                            checked={step.placementFallbackLocal}
                            onChange={(e) => updateStep({ placementFallbackLocal: e.target.checked })}
                          />
                          <span>Fallback local</span>
                        </label>
                      </div>
                    </div>
                  );
                })}
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={
                    !wfId.trim()
                    || !wfName.trim()
                    || wfSteps.length === 0
                    || wfSteps.some((s) => !s.id.trim() || !s.name.trim() || !s.prompt.trim() || (s.kind === 'tool' && !s.toolName.trim()))
                  }
                  onClick={() => {
                    const builtSteps: Array<Record<string, unknown>> = [];
                    for (const s of wfSteps) {
                      let parsedToolInput: Record<string, unknown> | undefined;
                      if (s.kind === 'tool' && s.toolInputJson.trim()) {
                        try {
                          const raw: unknown = JSON.parse(s.toolInputJson.trim());
                          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
                            onNotify(`Step "${s.id}" tool input must be a JSON object`, 'error');
                            return;
                          }
                          parsedToolInput = raw as Record<string, unknown>;
                        } catch {
                          onNotify(`Step "${s.id}" tool input is not valid JSON`, 'error');
                          return;
                        }
                      }
                      const parsedChoices = s.kind === 'approval'
                        ? s.choicesText.split(',').map((c) => c.trim()).filter((c) => c.length > 0)
                        : [];
                      const validDeps = s.dependsOn.filter((d) => d.trim().length > 0 && d !== s.id.trim());
                      const placementNodeId = s.placementNodeId.trim();
                      const placementCaps = s.placementCapabilitiesText
                        .split(',')
                        .map((cap) => cap.trim())
                        .filter((cap) => cap.length > 0);
                      const hasPlacement =
                        placementNodeId.length > 0
                        || placementCaps.length > 0
                        || s.placementAffinity !== ''
                        || !s.placementFallbackLocal;
                      const placement = hasPlacement
                        ? {
                            ...(placementNodeId ? { nodeId: placementNodeId } : {}),
                            ...(placementCaps.length > 0 ? { requiredCapabilities: placementCaps } : {}),
                            ...(s.placementAffinity ? { affinity: s.placementAffinity } : {}),
                            ...(!s.placementFallbackLocal ? { fallbackLocal: false } : {}),
                          }
                        : undefined;
                      builtSteps.push({
                        id: s.id.trim(),
                        name: s.name.trim(),
                        kind: s.kind,
                        prompt: s.prompt.trim(),
                        ...(s.kind === 'tool' && s.toolName.trim() ? { toolName: s.toolName.trim() } : {}),
                        ...(parsedToolInput ? { toolInput: parsedToolInput } : {}),
                        ...(parsedChoices.length > 0 ? { choices: parsedChoices } : {}),
                        ...(validDeps.length > 0 ? { dependsOn: validDeps } : {}),
                        ...(placement ? { placement } : {}),
                      });
                    }
                    const parsedMaxConc = Number(wfMaxConcurrency);
                    void runGuardedMutation(
                      (c) => c.call('workflows.define', {
                        id: wfId.trim(),
                        name: wfName.trim(),
                        ...madeHere,
                        ...(Number.isInteger(parsedMaxConc) && parsedMaxConc >= 1 && parsedMaxConc <= 16
                          ? { maxConcurrency: parsedMaxConc }
                          : {}),
                        steps: builtSteps,
                      }),
                      async () => {
                        setWfId('');
                        setWfName('');
                        setWfSteps([createDraftStep(1)]);
                        await loadTab();
                        onNotify(`Saved DAG workflow (${builtSteps.length} step${builtSteps.length === 1 ? '' : 's'})`, 'success');
                      },
                    );
                  }}
                >
                  <Plus size={13} /> Save Workflow
                </button>
              </div>
              <div className="gv-card">
                <div className="gv-row-between">
                  <strong>Workflows ({workflows.length}) &amp; Recent Runs ({runs.length})</strong>
                  <button type="button" className="gv-btn" onClick={() => void loadTab('workflows')}>
                    <RefreshCw size={12} /> Refresh
                  </button>
                </div>
                {workflows.map((w) => (
                  <div key={w.id} className="gv-row-between">
                    <div>
                      <strong>{w.name}</strong> <code>({w.id})</code> · {w.steps.length} step{w.steps.length === 1 ? '' : 's'}
                      <ProjectTag projects={state.projects} projectId={w.projectId} otherwise="runs in the project you start it from" />
                    </div>
                    <button
                      type="button"
                      className="gv-btn gv-btn-accent"
                      disabled={busyAction !== null}
                      onClick={() => void runGuardedMutation(
                        (c) => c.call<{ runId: string; status: string }>('workflows.start', { workflowId: w.id, ...madeHere }),
                        async (started) => {
                          await loadTab('workflows');
                          onNotify(`Started workflow run ${started.runId}`, 'success');
                        },
                        `workflow:${w.id}`,
                      )}
                    >
                      <Play size={12} /> {busyAction === `workflow:${w.id}` ? 'Starting…' : 'Run'}
                    </button>
                  </div>
                ))}
                {runs.slice(0, 10).map((r) => {
                  const canCancel = r.status === 'running' || r.status === 'waiting_approval' || r.status === 'interrupted';
                  const pending = r.pendingApprovals ?? [];
                  const failed = r.results?.filter((step) => step.status === 'failed' && step.error) ?? [];
                  const stepNames = new Map(workflows.find((w) => w.id === r.workflowId)?.steps.map((step) => [step.id, step.name]));
                  return (
                    <div key={r.runId} className="gv-card" style={{ padding: 8, gap: 6, fontSize: 12 }}>
                      <div className="gv-row-between">
                        <span><code>{r.workflowId}</code> <span className="gv-muted">({r.runId.slice(0, 12)})</span></span>
                        <div className="gv-row" style={{ gap: 6 }}>
                          <span className={`gv-pill ${r.status === 'waiting_approval' || r.waitsOn ? 'gv-pill-warn' : ''}`}>{r.status === 'running' ? r.waitsOn ?? r.status : [r.status, r.waitsOn].filter(Boolean).join(' · ')}</span>
                          {canCancel && (
                            <button
                              type="button"
                              className="gv-btn gv-btn-danger"
                              disabled={busyAction !== null}
                              onClick={() => void runGuardedMutation(
                                (c) => c.call('workflows.cancel', { runId: r.runId }),
                                async () => {
                                  await loadTab();
                                  onNotify(`Cancelled workflow run ${r.runId}`, 'info');
                                },
                                `wf-cancel:${r.runId}`,
                              )}
                            >
                              Cancel
                            </button>
                          )}
                        </div>
                      </div>
                      {failed.map((step) => (
                        <div key={step.stepId}>
                          <strong>{stepNames.get(step.stepId) ?? step.stepId}</strong> failed
                          <pre className="gv-code" tabIndex={0} style={{ maxHeight: 160, overflow: 'auto', fontSize: 11 }}>{step.error}</pre>
                        </div>
                      ))}
                      {pending.map((pa) => {
                        const choiceKey = `${r.runId}:${pa.stepId}`;
                        const selectedChoice = wfApprovalChoices[choiceKey] ?? pa.choices?.[0] ?? '';
                        return (
                          <div key={pa.stepId} className="gv-banner-warn" style={{ padding: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                            <div>
                              <strong>Approval required: {pa.stepName}</strong> (<code>{pa.stepId}</code>)
                            </div>
                            <div className="gv-muted">{pa.prompt}</div>
                            {pa.choices && pa.choices.length > 0 && (
                              <select
                                aria-label={`Approval choice for ${pa.stepName}`}
                                className="gv-select"
                                value={selectedChoice}
                                onChange={(e) => setWfApprovalChoices((prev) => ({ ...prev, [choiceKey]: e.target.value }))}
                              >
                                {pa.choices.map((ch) => <option key={ch} value={ch}>{ch}</option>)}
                              </select>
                            )}
                            <div className="gv-row" style={{ gap: 6 }}>
                              <button
                                type="button"
                                className="gv-btn gv-btn-accent"
                                disabled={busyAction !== null}
                                onClick={() => void runGuardedMutation(
                                  (c) => c.call('workflows.approveStep', {
                                    runId: r.runId,
                                    stepId: pa.stepId,
                                    decision: 'approve',
                                    ...(selectedChoice ? { choice: selectedChoice } : {}),
                                  }),
                                  async () => {
                                    await loadTab();
                                    onNotify(`Approved workflow step "${pa.stepName}"`, 'success');
                                  },
                                  `wf-approve:${r.runId}:${pa.stepId}`,
                                )}
                              >
                                Approve Step
                              </button>
                              <button
                                type="button"
                                className="gv-btn gv-btn-danger"
                                disabled={busyAction !== null}
                                onClick={() => void runGuardedMutation(
                                  (c) => c.call('workflows.approveStep', {
                                    runId: r.runId,
                                    stepId: pa.stepId,
                                    decision: 'reject',
                                  }),
                                  async () => {
                                    await loadTab();
                                    onNotify(`Rejected workflow step "${pa.stepName}"`, 'info');
                                  },
                                  `wf-reject:${r.runId}:${pa.stepId}`,
                                )}
                              >
                                Reject Step
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {tab === 'schedules' && (
            <div className="gv-card" data-testid="automation-schedule-runs-panel">
              <div className="gv-row-between">
                <strong>Schedule Run History ({scheduleRuns.length})</strong>
                <div className="gv-row" style={{ gap: 6 }}>
                  <select
                    aria-label="Filter schedule runs by schedule"
                    className="gv-select"
                    value={scheduleRunFilterId}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setScheduleRunFilterId(nextId);
                      void runGuardedMutation(
                        (c) => c.call<{ runs?: typeof scheduleRuns }>(
                          'schedules.runs',
                          nextId ? { scheduleId: nextId, limit: 50 } : { limit: 50 },
                        ),
                        (res) => setScheduleRuns(res.runs ?? []),
                      );
                    }}
                  >
                    <option value="">All schedules ({schedules.length})</option>
                    {schedules.map((s) => (
                      <option key={s.id} value={s.id}>{s.name} ({scheduleTimeText(s, defaultTimeZone)})</option>
                    ))}
                  </select>
                  <button type="button" className="gv-btn" onClick={() => void loadTab('schedules')}>
                    <RefreshCw size={12} /> Refresh
                  </button>
                </div>
              </div>
              {scheduleRuns.length === 0 ? (
                <div className="gv-muted" style={{ fontSize: 12 }}>No schedule runs recorded yet.</div>
              ) : (
                scheduleRuns.slice(0, 30).map((run) => {
                  const schedName = schedules.find((s) => s.id === run.scheduleId)?.name ?? run.scheduleId;
                  return (
                    <div key={run.id} className="gv-row-between" style={{ fontSize: 12, gap: 8 }}>
                      <div style={{ minWidth: 0 }}>
                        <strong>{schedName}</strong> · <span className="gv-muted">{new Date(run.ranAt).toLocaleString()}</span>
                        {run.note && <div className="gv-muted gv-truncate" style={{ fontSize: 11 }}>{run.note}</div>}
                      </div>
                      <span className={`gv-pill ${run.status === 'failed' ? 'gv-pill-warn' : ''}`}>{run.status}</span>
                    </div>
                  );
                })
              )}
            </div>
          )}

          {tab === 'triggers' && (
            <div className="gv-dest-stack">
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Create Event Trigger Rule</strong>
                <input className="gv-input" placeholder="Rule name" value={trName} onChange={(e) => setTrName(e.target.value)} />
                <select className="gv-select" value={trEvent} onChange={(e) => setTrEvent(e.target.value)}>
                  <option value="turn.completed">turn.completed</option>
                  <option value="turn.failed">turn.failed</option>
                  <option value="approval.requested">approval.requested</option>
                  <option value="checkpoint.created">checkpoint.created</option>
                </select>
                <input className="gv-input" placeholder="Optional payload substring match..." value={trContains} onChange={(e) => setTrContains(e.target.value)} />
                {triggerGrants.length > 0 && (
                  <select className="gv-select" aria-label="What the trigger does" value={trGrant?.id ?? ''} onChange={(e) => setTrGrantId(e.target.value)}>
                    <option value="">Send a prompt</option>
                    {triggerGrants.map((g) => <option key={g.id} value={g.id}>Run {g.id}: {commandLine(g)}</option>)}
                  </select>
                )}
                {!trGrant && <textarea className="gv-input" rows={2} placeholder="Action prompt when triggered..." value={trPrompt} onChange={(e) => setTrPrompt(e.target.value)} />}
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!trName.trim() || (!trGrant && !trPrompt.trim())}
                  onClick={() => void runGuardedMutation(
                    (c) => c.call('triggers.create', {
                      name: trName.trim(),
                      ...madeHere,
                      eventType: trEvent,
                      ...(trContains.trim() ? { contains: trContains.trim() } : {}),
                      ...(trGrant
                        ? { actionPrompt: trPrompt.trim() || trGrant.description, grantId: trGrant.id, grantDigest: trGrant.digest }
                        : { actionPrompt: trPrompt.trim() }),
                    }),
                    async () => {
                      setTrName(''); setTrContains(''); setTrPrompt(''); setTrGrantId('');
                      await loadTab();
                      onNotify('Created event trigger', 'success');
                    },
                  )}
                >
                  Create Trigger
                </button>
              </div>
              <div className="gv-card">
                <strong>Active Triggers ({triggers.length})</strong>
                {triggers.map((t) => {
                  const grant = t.grantId ? triggerGrants.find((g) => g.id === t.grantId) : undefined;
                  const isRunnable = grant !== undefined && grant.digest === t.grantDigest;
                  return (
                  <div key={t.id} className="gv-row-between">
                    <div style={{ minWidth: 0 }}>
                      <strong>{t.name}</strong> · <code>{t.eventType}</code>
                      <ProjectTag projects={state.projects} projectId={t.projectId} otherwise="runs in the project of the event" />
                      <div className="gv-muted" style={{ fontSize: 12 }}>
                        {!t.grantId ? t.actionPrompt : isRunnable ? <>Runs <code>{commandLine(grant)}</code></> : `Runs nothing: the command of ${t.grantId} was ${grant ? 'changed' : 'revoked'}.`}
                      </div>
                      {(triggerGrants.length > 0 || t.grantId) && (
                        <select
                          className="gv-select"
                          aria-label={`What trigger ${t.name} does`}
                          disabled={busyAction !== null}
                          value={!t.grantId ? '' : isRunnable ? t.grantId : STALE_GRANT}
                          onChange={(e) => {
                            const next = e.target.value;
                            void runGuardedMutation(
                              (c) => c.call('triggers.setGrant', { id: t.id, grantId: next || null }),
                              async () => {
                                await loadTab('triggers');
                                onNotify(next ? `${t.name} now runs ${next}` : `${t.name} now sends its prompt`, 'success');
                              },
                              `trigger-grant:${t.id}`,
                            );
                          }}
                        >
                          {t.grantId && !isRunnable && <option value={STALE_GRANT} disabled>Nothing</option>}
                          <option value="">Send its prompt</option>
                          {triggerGrants.map((g) => <option key={g.id} value={g.id}>Run {g.id}</option>)}
                        </select>
                      )}
                    </div>
                    <button
                      type="button"
                      className="gv-icon-btn"
                      aria-label={`Delete trigger ${t.name}`}
                      onClick={() => setConfirmAction({
                        title: 'Delete Event Trigger?',
                        message: `Permanently delete event trigger "${t.name}" (${t.eventType})?`,
                        confirmLabel: 'Delete Trigger',
                        danger: true,
                        run: () => runGuardedMutation((c) => c.call('triggers.delete', { id: t.id }), () => loadTab()),
                      })}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                  );
                })}
              </div>
            </div>
            <div className="gv-dest-grid" data-testid="trigger-grants-panel">
              <div className="gv-card">
                <strong>Register Trigger Action Grant</strong>
                <div className="gv-muted" style={{ fontSize: 11 }}>
                  Owner-confirmed immutable command grants allow event triggers to execute pinned commands without model improvisation.
                </div>
                <div className="gv-row">
                  <input className="gv-input gv-mono" style={{ flex: 1 }} aria-label="Trigger grant ID" placeholder="Grant ID (e.g. lint-check)" value={grantId} onChange={(e) => setGrantId(e.target.value)} />
                  <input className="gv-input" style={{ flex: 1 }} aria-label="Trigger grant confirmed by" placeholder="Confirmed by (owner)" value={grantConfirmedBy} onChange={(e) => setGrantConfirmedBy(e.target.value)} />
                </div>
                <input className="gv-input" aria-label="Trigger grant description" placeholder="Description (e.g. Run repository linter)" value={grantDesc} onChange={(e) => setGrantDesc(e.target.value)} />
                <div className="gv-row">
                  <input className="gv-input gv-mono" style={{ flex: 1 }} aria-label="Trigger grant command" placeholder="Command binary (e.g. bun)" value={grantCmd} onChange={(e) => setGrantCmd(e.target.value)} />
                  <input className="gv-input gv-mono" style={{ flex: 1 }} aria-label="Trigger grant args" placeholder="Args (space-separated, optional)" value={grantArgs} onChange={(e) => setGrantArgs(e.target.value)} />
                </div>
                <input className="gv-input gv-mono" aria-label="Trigger grant working directory" placeholder="Working directory (optional, else the trigger's project)" value={grantCwd} onChange={(e) => setGrantCwd(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!grantId.trim() || !grantDesc.trim() || !grantCmd.trim() || !grantConfirmedBy.trim()}
                  onClick={() => {
                    const parsedArgs = grantArgs.trim() ? grantArgs.trim().split(/\s+/) : [];
                    void runGuardedMutation(
                      (c) => c.call('triggers.grants.register', {
                        id: grantId.trim(),
                        description: grantDesc.trim(),
                        command: grantCmd.trim(),
                        ...(parsedArgs.length > 0 ? { args: parsedArgs } : {}),
                        ...(grantCwd.trim() ? { cwd: grantCwd.trim() } : {}),
                        confirmedBy: grantConfirmedBy.trim(),
                      }),
                      async () => {
                        setGrantId(''); setGrantDesc(''); setGrantCmd(''); setGrantArgs(''); setGrantCwd('');
                        await loadTab('triggers');
                        onNotify('Registered trigger action grant', 'success');
                      },
                    );
                  }}
                >
                  Register Grant
                </button>
              </div>
              <div className="gv-card">
                <div className="gv-row-between">
                  <strong>Action Grants ({triggerGrants.length})</strong>
                  <button type="button" className="gv-btn" onClick={() => void loadTab('triggers')}>
                    <RefreshCw size={12} /> Refresh
                  </button>
                </div>
                {triggerGrants.length === 0 ? (
                  <div className="gv-muted" style={{ fontSize: 12 }}>No trigger action grants registered yet.</div>
                ) : (
                  triggerGrants.map((g) => (
                    <div key={g.id} className="gv-row-between" style={{ fontSize: 12, gap: 8 }}>
                      <div style={{ minWidth: 0 }}>
                        <strong><code>{g.id}</code></strong> · <code>{g.command}{g.args?.length ? ` ${g.args.join(' ')}` : ''}</code>
                        <div className="gv-muted">{g.description} (confirmed by {g.confirmedBy})</div>
                      </div>
                      {g.revokedAt ? (
                        <span className="gv-pill">revoked</span>
                      ) : (
                        <button
                          type="button"
                          className="gv-btn gv-btn-danger"
                          onClick={() => setConfirmAction({
                            title: 'Revoke Trigger Action Grant?',
                            message: `Revoke action grant "${g.id}" (${g.command})? Triggers bound to this grant will no longer execute it.`,
                            confirmLabel: 'Revoke Grant',
                            danger: true,
                            run: () => runGuardedMutation(
                              (c) => c.call('triggers.grants.revoke', { id: g.id }),
                              async () => {
                                await loadTab('triggers');
                                onNotify(`Revoked trigger grant ${g.id}`, 'info');
                              },
                            ),
                          })}
                        >
                          Revoke
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
            </div>
          )}

          {tab === 'watchers' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Register File Watcher</strong>
                <input className="gv-input" placeholder="Relative path (e.g. package.json)" value={watcherPath} onChange={(e) => setWatcherPath(e.target.value)} />
                <input className="gv-input" placeholder="Label (optional)" value={watcherLabel} onChange={(e) => setWatcherLabel(e.target.value)} />
                <div className="gv-row">
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    disabled={!watcherPath.trim()}
                    onClick={() => void runGuardedMutation(
                      (c) => c.call('watchers.register', {
                        ...madeHere,
                        workspaceRoot: activeCwd || '.',
                        path: watcherPath.trim(),
                        ...(watcherLabel.trim() ? { label: watcherLabel.trim() } : {}),
                      }),
                      async () => {
                        setWatcherPath(''); setWatcherLabel('');
                        await loadTab();
                        onNotify('Registered file watcher', 'success');
                      },
                    )}
                  >
                    Watch Path
                  </button>
                  <button
                    type="button"
                    className="gv-btn"
                    onClick={() => void runGuardedMutation(
                      async (c) => {
                        const { changes = [] } = await c.call<{ changes?: Array<{ path: string }> }>('watchers.poll', {});
                        const { recentChanges = [] } = await c.call<{ recentChanges?: WatcherChangeView[] }>('watchers.list', {});
                        return { found: [...new Set(changes.map((change) => change.path))], last: recentChanges[0] };
                      },
                      async ({ found, last }) => {
                        onNotify(
                          found.length > 0
                            ? `Changed: ${found.slice(0, 5).join(', ')}${found.length > 5 ? ` and ${found.length - 5} more` : ''}`
                            : last
                              ? `Nothing new. Last change: ${last.path}, ${new Date(last.at).toLocaleString()}`
                              : 'Nothing new.',
                          'info',
                        );
                        await loadTab('watchers');
                      },
                      'watchers-poll',
                    )}
                    disabled={busyAction !== null}
                  >
                    <RefreshCw size={12} /> Poll Now
                  </button>
                </div>
              </div>
              <div className="gv-card">
                <strong>Watched Paths ({watchers.length})</strong>
                {watchers.map((w) => {
                  const isPaused = w.state === 'paused' || w.state === 'stopped';
                  const statusLabel = w.state ?? 'running';
                  return (
                    <div key={w.id} className="gv-row-between" style={{ gap: 8 }}>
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
                      </div>
                      <div className="gv-row" style={{ gap: 6 }}>
                        {isPaused ? (
                          <button
                            type="button"
                            className="gv-btn gv-btn-accent"
                            aria-label={`Resume watcher ${w.path}`}
                            disabled={busyAction !== null}
                            onClick={() => void runGuardedMutation(
                              (c) => c.call('watchers.resume', { id: w.id }),
                              async () => {
                                await loadTab('watchers');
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
                                await loadTab('watchers');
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
                            title: 'Remove File Watcher?',
                            message: `Stop watching "${w.path}"${w.label ? ` (${w.label})` : ''}?`,
                            confirmLabel: 'Remove Watcher',
                            danger: true,
                            run: () => runGuardedMutation((c) => c.call('watchers.remove', { id: w.id }), () => loadTab('watchers')),
                          })}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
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
          )}

          {tab === 'ci' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Watch GitHub CI Checks</strong>
                <input className="gv-input" placeholder="Owner" value={ciOwner} onChange={(e) => setCiOwner(e.target.value)} />
                <input className="gv-input" placeholder="Repo" value={ciRepo} onChange={(e) => setCiRepo(e.target.value)} />
                <input className="gv-input" placeholder="Ref (branch/SHA)" value={ciRef} onChange={(e) => setCiRef(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!ciOwner.trim() || !ciRepo.trim() || !ciRef.trim()}
                  onClick={() => void runGuardedMutation(
                    (c) => c.call('ci.watch.add', { ...madeHere, owner: ciOwner.trim(), repo: ciRepo.trim(), ref: ciRef.trim() }),
                    async () => {
                      setCiOwner(''); setCiRepo('');
                      await loadTab();
                      onNotify('Added CI watch target', 'success');
                    },
                  )}
                >
                  Add CI Watch
                </button>
              </div>
              <div className="gv-card">
                <strong>Watched Refs ({ciTargets.filter((t) => !t.retiredAt).length})</strong>
                {ciWatchRows(ciTargets).map((t) => (
                  <div key={t.id} className="gv-row-between" style={{ gap: 8 }}>
                    <div style={{ minWidth: 0 }}>
                      <strong>{t.owner}/{t.repo}</strong> @ <code>{t.ref}</code>{' '}
                      <span className={`gv-pill ${t.lastStatus === 'passing' ? 'gv-pill-ok' : t.lastStatus === 'failing' ? 'gv-pill-danger' : 'gv-pill-warn'}`}>
                        {ciStatusText(t.lastStatus, ciChecks[t.id])}
                      </span>
                      {(t.projectId || !t.retiredAt) && <ProjectTag projects={state.projects} projectId={t.projectId} otherwise="repairs open in the project used last" />}
                      <div className="gv-muted" style={{ fontSize: 11 }}>
                        {t.retiredAt ? `Everything passed, watch ended ${new Date(t.retiredAt).toLocaleString()}` : t.updatedAt ? `As of ${new Date(t.updatedAt).toLocaleString()}` : ''}
                      </div>
                      {ciChecks[t.id] ? (
                        <div style={{ fontSize: 12 }}>
                          {ciChecks[t.id]!.slice(0, MAX_SHOWN_CI_CHECKS).map((check, i) => (
                            <div key={`${check.name}:${i}`}>
                              {check.name}: {check.status === 'completed' ? (check.conclusion ?? 'done') : 'not finished'}{' '}
                              {check.detailsUrl && (
                                <button type="button" className="gv-btn" aria-label={`Open ${check.name}`} onClick={() => void openExternalUrl(check.detailsUrl!)}>
                                  Open
                                </button>
                              )}
                            </div>
                          ))}
                          {ciChecks[t.id]!.length > MAX_SHOWN_CI_CHECKS && <div>and {ciChecks[t.id]!.length - MAX_SHOWN_CI_CHECKS} more</div>}
                        </div>
                      ) : t.failingChecks && t.failingChecks.length > 0 ? (
                        <div style={{ fontSize: 12 }}>Failed: {t.failingChecks.join(', ')}</div>
                      ) : null}
                    </div>
                    <div className="gv-row">
                      {!t.retiredAt && (
                        <button
                          type="button"
                          className="gv-btn"
                          disabled={busyAction !== null}
                          onClick={() => void runGuardedMutation(
                            (c) => c.call<{ target: CiTargetView; checks?: readonly CiCheckView[] }>('ci.watch.check', { id: t.id }),
                            async ({ target, checks = [] }) => {
                              setCiChecks((prev) => ({ ...prev, [t.id]: [...checks].sort((a, b) => Number(a.conclusion === 'success') - Number(b.conclusion === 'success')) }));
                              const failed = target.failingChecks ?? [];
                              onNotify(
                                `${t.owner}/${t.repo} @ ${t.ref}: ${ciStatusText(target.lastStatus, checks)}${failed.length > 0 ? ` (${failed.slice(0, 3).join(', ')}${failed.length > 3 ? ` and ${failed.length - 3} more` : ''})` : ''}`,
                                target.lastStatus === 'passing' ? 'success' : target.lastStatus === 'failing' ? 'error' : 'info',
                              );
                              await loadTab('ci');
                            },
                            `ci-check:${t.id}`,
                          )}
                        >
                          {busyAction === `ci-check:${t.id}` ? 'Checking…' : 'Check'}
                        </button>
                      )}
                      <button
                        type="button"
                        className="gv-icon-btn"
                        aria-label={`Remove CI watch ${t.owner}/${t.repo}`}
                        onClick={() => setConfirmAction({
                          title: 'Remove CI Watch Target?',
                          message: `Stop watching GitHub CI checks for ${t.owner}/${t.repo} @ ${t.ref}?`,
                          confirmLabel: 'Remove Watch',
                          danger: true,
                          run: () => runGuardedMutation((c) => c.call('ci.watch.remove', { id: t.id }), () => loadTab()),
                        })}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'hooks' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Register Lifecycle Hook</strong>
                <input className="gv-input" placeholder="Hook name" value={hkName} onChange={(e) => setHkName(e.target.value)} />
                <div className="gv-row">
                  <select aria-label="Hook stage" className="gv-select" value={hkStage} onChange={(e) => setHkStage(e.target.value as typeof hkStage)}>
                    <option value="pre-tool">pre-tool</option>
                    <option value="post-tool">post-tool</option>
                    <option value="pre-turn">pre-turn</option>
                    <option value="post-turn">post-turn</option>
                  </select>
                  <select aria-label="Hook action" className="gv-select" value={hkAction} onChange={(e) => setHkAction(e.target.value as typeof hkAction)}>
                    <option value="warn">warn</option>
                    <option value="deny">deny</option>
                    <option value="allow">allow</option>
                    <option value="ask">ask</option>
                  </select>
                  <select aria-label="Hook runner type" className="gv-select" value={hkRunner} onChange={(e) => setHkRunner(e.target.value as typeof hkRunner)}>
                    <option value="pattern">Rule (pattern)</option>
                    <option value="command">Command</option>
                    <option value="http">HTTP</option>
                  </select>
                </div>
                <input className="gv-input" placeholder="Tool pattern (* or exec)" value={hkPattern} onChange={(e) => setHkPattern(e.target.value)} />
                {hkRunner === 'command' && (
                  <input
                    className="gv-input gv-mono"
                    aria-label="Hook runner command"
                    placeholder="Shell command to execute (e.g. ./scripts/check-hook.sh)"
                    value={hkCommand}
                    onChange={(e) => setHkCommand(e.target.value)}
                  />
                )}
                {hkRunner === 'http' && (
                  <input
                    className="gv-input gv-mono"
                    aria-label="Hook runner HTTP URL"
                    placeholder="Webhook URL (https://hooks.example.com/policy)"
                    value={hkUrl}
                    onChange={(e) => setHkUrl(e.target.value)}
                  />
                )}
                <input className="gv-input" placeholder="Hook message" value={hkMsg} onChange={(e) => setHkMsg(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={
                    !hkName.trim()
                    || !hkPattern.trim()
                    || !hkMsg.trim()
                    || (hkRunner === 'command' && !hkCommand.trim())
                    || (hkRunner === 'http' && !hkUrl.trim())
                  }
                  onClick={() => void runGuardedMutation(
                    (c) => c.call('hooks.register', {
                      name: hkName.trim(),
                      stage: hkStage,
                      toolPattern: hkPattern.trim(),
                      action: hkAction,
                      message: hkMsg.trim(),
                      runner: hkRunner,
                      ...(hkRunner === 'command' ? { command: hkCommand.trim() } : {}),
                      ...(hkRunner === 'http' ? { url: hkUrl.trim() } : {}),
                    }),
                    async () => {
                      setHkName(''); setHkMsg(''); setHkCommand(''); setHkUrl('');
                      await loadTab();
                      onNotify('Registered lifecycle hook', 'success');
                    },
                  )}
                >
                  Register Hook
                </button>
              </div>
              <div className="gv-card">
                <strong>Lifecycle Hooks ({hooks.length})</strong>
                {hooks.map((h) => (
                  <div key={h.id} className="gv-row-between">
                    <div>
                      <strong>{h.name}</strong> · <code>{h.stage}</code> · <code>{h.toolPattern}</code> → <span className="gv-pill">{h.action}</span>
                      {h.runner && <span className="gv-pill" style={{ marginLeft: 4 }}>{h.runner}</span>}
                      <div className="gv-muted" style={{ fontSize: 12 }}>{h.message}</div>
                    </div>
                    <button
                      type="button"
                      className="gv-icon-btn"
                      aria-label={`Remove hook ${h.name}`}
                      onClick={() => setConfirmAction({
                        title: h.action === 'deny' ? 'Remove Security Deny Hook?' : 'Remove Lifecycle Hook?',
                        message: h.action === 'deny'
                          ? `Permanently remove active "${h.stage}" DENY security hook "${h.name}" matching "${h.toolPattern}"? Tools previously blocked by this rule will no longer be denied.`
                          : `Permanently remove "${h.stage}" lifecycle hook "${h.name}" (${h.action} on "${h.toolPattern}")?`,
                        confirmLabel: 'Remove Hook',
                        danger: true,
                        run: () => runGuardedMutation((c) => c.call('hooks.remove', { id: h.id }), () => loadTab()),
                      })}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'gitlab' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>GitLab Merge Requests</strong>
                <div className="gv-row">
                  <input className="gv-input" style={{ flex: 1 }} placeholder="group/project" value={glPath} onChange={(e) => setGlPath(e.target.value)} />
                  <button type="button" className="gv-btn" onClick={() => void loadTab()}>Load</button>
                </div>
                <input className="gv-input" placeholder="MR Title" value={glTitle} onChange={(e) => setGlTitle(e.target.value)} />
                <div className="gv-row">
                  <input className="gv-input" placeholder="Source branch" value={glSource} onChange={(e) => setGlSource(e.target.value)} />
                  <input className="gv-input" placeholder="Target branch" value={glTarget} onChange={(e) => setGlTarget(e.target.value)} />
                </div>
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={busyAction !== null || !glPath.trim() || !glTitle.trim() || !glSource.trim()}
                  onClick={() => void runGuardedMutation(
                    (c) => c.call('gitlab.mrs.create', {
                      projectPath: glPath.trim(),
                      sourceBranch: glSource.trim(),
                      targetBranch: glTarget.trim() || 'main',
                      title: glTitle.trim(),
                    }),
                    async () => {
                      setGlTitle(''); setGlSource('');
                      await loadTab();
                      onNotify('Created GitLab MR', 'success');
                    },
                    'gitlab.mrs.create',
                  )}
                >
                  {busyAction === 'gitlab.mrs.create' ? 'Creating…' : 'Create MR'}
                </button>
              </div>
              <div className="gv-card">
                <strong>Merge Requests ({forgeListCount(glMrs)})</strong>
                <ForgeListRows list={glMrs} noun="merge requests">
                  {(mr) => (
                    <button type="button" className="gv-nav-item" onClick={() => void openExternalUrl(mr.webUrl)}>
                      <span>!{mr.iid} {mr.title}</span>
                      <span className="gv-pill">{mr.state}</span>
                    </button>
                  )}
                </ForgeListRows>
              </div>
            </div>
          )}

          {tab === 'forgejo' && (
            <div className="gv-card">
              <strong>Forgejo / Gitea Pull Requests</strong>
              <div className="gv-row">
                <input className="gv-input" placeholder="Owner" value={fjOwner} onChange={(e) => setFjOwner(e.target.value)} />
                <input className="gv-input" placeholder="Repo" value={fjRepo} onChange={(e) => setFjRepo(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!fjOwner.trim() || !fjRepo.trim()}
                  onClick={() => void loadForgejoPrs()}
                >
                  Load PRs
                </button>
              </div>
              <ForgeListRows list={fjPrs} noun="pull requests">
                {(pr) => (
                  <button type="button" className="gv-nav-item" onClick={() => void openExternalUrl(pr.url)}>
                    <span>#{pr.number} {pr.title}</span>
                    <span className="gv-pill">{pr.state}</span>
                  </button>
                )}
              </ForgeListRows>
            </div>
          )}

          {tab === 'linear' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Linear Issue Tracker</strong>
                <div className="gv-row">
                  <input className="gv-input" placeholder="Team Key (optional, e.g. ENG)" value={linTeamKey} onChange={(e) => setLinTeamKey(e.target.value)} />
                  <button
                    type="button"
                    className="gv-btn"
                    onClick={() => void loadLinearIssues()}
                  >
                    Load Issues
                  </button>
                </div>
                <input className="gv-input" placeholder="Team ID (for create)" value={linTeamId} onChange={(e) => setLinTeamId(e.target.value)} />
                <input className="gv-input" placeholder="New issue title" value={linTitle} onChange={(e) => setLinTitle(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={busyAction !== null || !linTeamId.trim() || !linTitle.trim()}
                  onClick={() => void runGuardedMutation(
                    (c) => c.call('linear.issues.create', { teamId: linTeamId.trim(), title: linTitle.trim() }),
                    async () => {
                      setLinTitle('');
                      await loadLinearIssues();
                      onNotify('Created Linear issue', 'success');
                    },
                    'linear.issues.create',
                  )}
                >
                  {busyAction === 'linear.issues.create' ? 'Creating…' : 'Create Issue'}
                </button>
              </div>
              <div className="gv-card">
                <strong>Issues ({forgeListCount(linIssues)})</strong>
                <ForgeListRows list={linIssues} noun="issues">
                  {(iss) => (
                    <button type="button" className="gv-nav-item" onClick={() => void openExternalUrl(iss.url)}>
                      <span><strong>{iss.identifier}</strong> {iss.title}</span>
                      <span className="gv-pill">{iss.state}</span>
                    </button>
                  )}
                </ForgeListRows>
              </div>
            </div>
          )}

          {tab === 'jira' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Jira Issues</strong>
                <div className="gv-row">
                  <input className="gv-input" style={{ flex: 1 }} placeholder="JQL query" value={jiraJql} onChange={(e) => setJiraJql(e.target.value)} />
                  <button
                    type="button"
                    className="gv-btn"
                    onClick={() => void loadJiraIssues()}
                  >
                    Search
                  </button>
                </div>
                <input className="gv-input" placeholder="Project key (e.g. ENG)" value={jiraProj} onChange={(e) => setJiraProj(e.target.value)} />
                <input className="gv-input" placeholder="Summary" value={jiraSummary} onChange={(e) => setJiraSummary(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={busyAction !== null || !jiraProj.trim() || !jiraSummary.trim()}
                  onClick={() => void runGuardedMutation(
                    (c) => c.call('jira.issues.create', { projectKey: jiraProj.trim(), summary: jiraSummary.trim() }),
                    async () => {
                      setJiraSummary('');
                      await loadJiraIssues();
                      onNotify('Created Jira issue', 'success');
                    },
                    'jira.issues.create',
                  )}
                >
                  {busyAction === 'jira.issues.create' ? 'Creating…' : 'Create Issue'}
                </button>
              </div>
              <div className="gv-card">
                <strong>Issues ({forgeListCount(jiraIssues)})</strong>
                <ForgeListRows list={jiraIssues} noun="issues">
                  {(iss) => (
                    <div className="gv-row-between">
                      <span><strong>{iss.key}</strong> {iss.summary}</span>
                      <span className="gv-pill">{iss.status}</span>
                    </div>
                  )}
                </ForgeListRows>
              </div>
            </div>
          )}
        </>
      )}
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
