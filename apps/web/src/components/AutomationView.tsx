import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  Bell,
  Eye,
  GitMerge,
  GitPullRequest,
  Layers,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  Webhook,
  Workflow,
  Zap,
} from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { openExternalUrl } from '../lib/desktop-bridge.ts';
import { errMsg, isRpcNotFound } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { ConfirmDialog } from './Overlays.tsx';

export type AutomationSubTab =
  | 'workflows'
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
  triggers: 'mod-triggers',
  watchers: 'mod-watchers',
  ci: 'mod-ci-watch',
  hooks: 'mod-hooks',
  gitlab: 'forge-gitlab',
  forgejo: 'forge-forgejo',
  linear: 'tracker-linear',
  jira: 'tracker-jira',
};

export function AutomationView(props: {
  readonly client: GoodVibesClient | null;
  readonly state: ClientRuntimeState;
  readonly activeCwd: string;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, state, activeCwd, onNotify } = props;
  const [tab, setTab] = useState<AutomationSubTab>('workflows');
  const [disabledMod, setDisabledMod] = useState<string | null>(null);

  // Workflows
  const [workflows, setWorkflows] = useState<Array<{ id: string; name: string; steps: ReadonlyArray<{ id: string; name: string; prompt: string }> }>>([]);
  const [runs, setRuns] = useState<Array<{ runId: string; workflowId: string; status: string; startedAt: number }>>([]);
  const [wfId, setWfId] = useState('');
  const [wfName, setWfName] = useState('');
  const [wfStepName, setWfStepName] = useState('');
  const [wfStepPrompt, setWfStepPrompt] = useState('');

  // Triggers
  const [triggers, setTriggers] = useState<Array<{ id: string; name: string; eventType: string; contains?: string; actionPrompt: string }>>([]);
  const [trName, setTrName] = useState('');
  const [trEvent, setTrEvent] = useState('turn.failed');
  const [trContains, setTrContains] = useState('');
  const [trPrompt, setTrPrompt] = useState('');

  // Watchers
  const [watchers, setWatchers] = useState<Array<{ id: string; path: string; label?: string }>>([]);
  const [watcherPath, setWatcherPath] = useState('');
  const [watcherLabel, setWatcherLabel] = useState('');
  const [watcherChanges, setWatcherChanges] = useState<string[]>([]);

  // CI Watch
  const [ciTargets, setCiTargets] = useState<Array<{ id: string; owner: string; repo: string; ref: string; lastState?: string }>>([]);
  const [ciOwner, setCiOwner] = useState('');
  const [ciRepo, setCiRepo] = useState('');
  const [ciRef, setCiRef] = useState('main');

  // Hooks
  const [hooks, setHooks] = useState<Array<{ id: string; name: string; stage: string; toolPattern: string; action: string; message: string }>>([]);
  const [hkName, setHkName] = useState('');
  const [hkStage, setHkStage] = useState<'pre-tool' | 'post-tool' | 'pre-turn' | 'post-turn'>('pre-tool');
  const [hkPattern, setHkPattern] = useState('*');
  const [hkAction, setHkAction] = useState<'allow' | 'deny' | 'warn'>('warn');
  const [hkMsg, setHkMsg] = useState('');

  // GitLab
  const [glPath, setGlPath] = useState('');
  const [glMrs, setGlMrs] = useState<Array<{ iid: number; title: string; state: string; webUrl: string }>>([]);
  const [glTitle, setGlTitle] = useState('');
  const [glSource, setGlSource] = useState('');
  const [glTarget, setGlTarget] = useState('main');

  // Forgejo
  const [fjOwner, setFjOwner] = useState('');
  const [fjRepo, setFjRepo] = useState('');
  const [fjPrs, setFjPrs] = useState<Array<{ number: number; title: string; state: string; url: string }>>([]);

  // Linear
  const [linTeamKey, setLinTeamKey] = useState('');
  const [linIssues, setLinIssues] = useState<Array<{ id: string; identifier: string; title: string; state: string; url: string }>>([]);
  const [linTeamId, setLinTeamId] = useState('');
  const [linTitle, setLinTitle] = useState('');

  // Jira
  const [jiraJql, setJiraJql] = useState('ORDER BY updated DESC');
  const [jiraIssues, setJiraIssues] = useState<Array<{ id: string; key: string; summary: string; status: string }>>([]);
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
      setTriggers([]);
      setWatchers([]);
      setWatcherChanges([]);
      setCiTargets([]);
      setHooks([]);
      setGlMrs([]);
      setFjPrs([]);
      setLinIssues([]);
      setJiraIssues([]);
    }
  }, [client]);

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
      } else if (targetTab === 'triggers') {
        const res = await reqClient.call<{ triggers: typeof triggers }>('triggers.list', {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setTriggers(res.triggers ?? []);
      } else if (targetTab === 'watchers') {
        const res = await reqClient.call<{ watchers: typeof watchers }>('watchers.list', {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setWatchers(res.watchers ?? []);
      } else if (targetTab === 'ci') {
        const res = await reqClient.call<{ targets: typeof ciTargets }>('ci.watch.list', {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setCiTargets(res.targets ?? []);
      } else if (targetTab === 'hooks') {
        const res = await reqClient.call<{ rules?: typeof hooks; hooks?: typeof hooks }>('hooks.list', {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setHooks(res.rules ?? res.hooks ?? []);
      } else if (targetTab === 'gitlab') {
        if (glPath.trim()) {
          const res = await reqClient.call<{ mergeRequests: typeof glMrs }>('gitlab.mrs.list', { projectPath: glPath.trim() });
          if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
          setGlMrs(res.mergeRequests ?? []);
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

  return (
    <div className="gv-dest-stack">
      <div className="gv-row-wrap">
        {([
          ['workflows', 'Workflows', Workflow],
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
          {tab === 'workflows' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Define DAG Workflow</strong>
                <input className="gv-input" placeholder="Workflow ID (e.g. release-check)" value={wfId} onChange={(e) => setWfId(e.target.value)} />
                <input className="gv-input" placeholder="Display name" value={wfName} onChange={(e) => setWfName(e.target.value)} />
                <input className="gv-input" placeholder="Step 1 name" value={wfStepName} onChange={(e) => setWfStepName(e.target.value)} />
                <textarea className="gv-input" rows={3} placeholder="Step 1 prompt..." value={wfStepPrompt} onChange={(e) => setWfStepPrompt(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!wfId.trim() || !wfName.trim() || !wfStepName.trim() || !wfStepPrompt.trim()}
                  onClick={() => void runGuardedMutation(
                    (c) => c.call('workflows.define', {
                      id: wfId.trim(),
                      name: wfName.trim(),
                      steps: [{ id: 'step-1', name: wfStepName.trim(), prompt: wfStepPrompt.trim() }],
                    }),
                    async () => {
                      setWfId(''); setWfName(''); setWfStepName(''); setWfStepPrompt('');
                      await loadTab();
                      onNotify('Saved DAG workflow', 'success');
                    },
                  )}
                >
                  <Plus size={13} /> Save Workflow
                </button>
              </div>
              <div className="gv-card">
                <strong>Workflows ({workflows.length}) &amp; Recent Runs ({runs.length})</strong>
                {workflows.map((w) => (
                  <div key={w.id} className="gv-row-between">
                    <div><strong>{w.name}</strong> <code>({w.id})</code> · {w.steps.length} steps</div>
                    <button
                      type="button"
                      className="gv-btn gv-btn-accent"
                      disabled={busyAction !== null}
                      onClick={() => void runGuardedMutation(
                        (c) => c.call('workflows.run', { workflowId: w.id }),
                        async () => {
                          await loadTab();
                          onNotify(`Ran workflow ${w.name}`, 'success');
                        },
                        `workflow:${w.id}`,
                      )}
                    >
                      <Play size={12} /> {busyAction === `workflow:${w.id}` ? 'Running…' : 'Run'}
                    </button>
                  </div>
                ))}
                {runs.slice(0, 8).map((r) => (
                  <div key={r.runId} className="gv-row-between" style={{ fontSize: 12 }}>
                    <code>{r.workflowId}</code>
                    <span className="gv-pill">{r.status}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'triggers' && (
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
                <textarea className="gv-input" rows={2} placeholder="Action prompt when triggered..." value={trPrompt} onChange={(e) => setTrPrompt(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!trName.trim() || !trPrompt.trim()}
                  onClick={() => void runGuardedMutation(
                    (c) => c.call('triggers.create', {
                      name: trName.trim(),
                      eventType: trEvent,
                      ...(trContains.trim() ? { contains: trContains.trim() } : {}),
                      actionPrompt: trPrompt.trim(),
                    }),
                    async () => {
                      setTrName(''); setTrContains(''); setTrPrompt('');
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
                {triggers.map((t) => (
                  <div key={t.id} className="gv-row-between">
                    <div>
                      <strong>{t.name}</strong> · <code>{t.eventType}</code>
                      <div className="gv-muted" style={{ fontSize: 12 }}>{t.actionPrompt}</div>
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
                ))}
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
                      (c) => c.call<{ changes: Array<{ path: string }> }>('watchers.poll', {}),
                      (res) => {
                        setWatcherChanges((res.changes ?? []).map((c) => c.path));
                        onNotify(`Polled watchers: ${(res.changes ?? []).length} change(s)`, 'info');
                      },
                    )}
                  >
                    <RefreshCw size={12} /> Poll Now
                  </button>
                </div>
              </div>
              <div className="gv-card">
                <strong>Watched Paths ({watchers.length})</strong>
                {watchers.map((w) => (
                  <div key={w.id} className="gv-row-between">
                    <span><code>{w.path}</code> {w.label ? `(${w.label})` : ''}</span>
                    <button
                      type="button"
                      className="gv-icon-btn"
                      aria-label={`Remove watcher ${w.path}`}
                      onClick={() => setConfirmAction({
                        title: 'Remove File Watcher?',
                        message: `Stop watching "${w.path}"${w.label ? ` (${w.label})` : ''}?`,
                        confirmLabel: 'Remove Watcher',
                        danger: true,
                        run: () => runGuardedMutation((c) => c.call('watchers.remove', { id: w.id }), () => loadTab()),
                      })}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
                {watcherChanges.length > 0 && (
                  <div className="gv-pill gv-pill-warn">Changed: {watcherChanges.join(', ')}</div>
                )}
              </div>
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
                    (c) => c.call('ci.watch.add', { owner: ciOwner.trim(), repo: ciRepo.trim(), ref: ciRef.trim() }),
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
                <strong>Watched Refs ({ciTargets.length})</strong>
                {ciTargets.map((t) => (
                  <div key={t.id} className="gv-row-between">
                    <span><strong>{t.owner}/{t.repo}</strong> @ <code>{t.ref}</code></span>
                    <div className="gv-row">
                      <button type="button" className="gv-btn" onClick={() => void runGuardedMutation((c) => c.call('ci.watch.check', { id: t.id }), async () => { onNotify('Checked CI status', 'info'); await loadTab(); })}>
                        Check
                      </button>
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
                  <select className="gv-select" value={hkStage} onChange={(e) => setHkStage(e.target.value as typeof hkStage)}>
                    <option value="pre-tool">pre-tool</option>
                    <option value="post-tool">post-tool</option>
                    <option value="pre-turn">pre-turn</option>
                    <option value="post-turn">post-turn</option>
                  </select>
                  <select className="gv-select" value={hkAction} onChange={(e) => setHkAction(e.target.value as typeof hkAction)}>
                    <option value="warn">warn</option>
                    <option value="deny">deny</option>
                    <option value="allow">allow</option>
                  </select>
                </div>
                <input className="gv-input" placeholder="Tool pattern (* or exec)" value={hkPattern} onChange={(e) => setHkPattern(e.target.value)} />
                <input className="gv-input" placeholder="Hook message" value={hkMsg} onChange={(e) => setHkMsg(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!hkName.trim() || !hkPattern.trim() || !hkMsg.trim()}
                  onClick={() => void runGuardedMutation(
                    (c) => c.call('hooks.register', {
                      name: hkName.trim(),
                      stage: hkStage,
                      toolPattern: hkPattern.trim(),
                      action: hkAction,
                      message: hkMsg.trim(),
                    }),
                    async () => {
                      setHkName(''); setHkMsg('');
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
                <strong>Merge Requests ({glMrs.length})</strong>
                {glMrs.map((mr) => (
                  <div key={mr.iid} className="gv-row-between">
                    <button type="button" className="gv-nav-item" onClick={() => void openExternalUrl(mr.webUrl)}>
                      <span>!{mr.iid} {mr.title}</span>
                      <span className="gv-pill">{mr.state}</span>
                    </button>
                  </div>
                ))}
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
                  onClick={async () => {
                    const reqClient = client;
                    if (!reqClient || activeTabRef.current !== 'forgejo') return;
                    const reqHostGen = hostGenRef.current;
                    const reqGen = ++loadGenRef.current;
                    try {
                      const res = await reqClient.call<{ pullRequests?: typeof fjPrs }>('forgejo.prs.list', { owner: fjOwner.trim(), repo: fjRepo.trim() });
                      if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== 'forgejo') return;
                      setFjPrs(Array.isArray(res?.pullRequests) ? res.pullRequests : []);
                    } catch (err) {
                      if (reqGen === loadGenRef.current && isCurrentHost(reqClient, reqHostGen) && activeTabRef.current === 'forgejo') {
                        notifyRpcErr(err);
                      }
                    }
                  }}
                >
                  Load PRs
                </button>
              </div>
              {fjPrs.map((pr) => (
                <button key={pr.number} type="button" className="gv-nav-item" onClick={() => void openExternalUrl(pr.url)}>
                  <span>#{pr.number} {pr.title}</span>
                  <span className="gv-pill">{pr.state}</span>
                </button>
              ))}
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
                    onClick={async () => {
                      const reqClient = client;
                      if (!reqClient || activeTabRef.current !== 'linear') return;
                      const reqHostGen = hostGenRef.current;
                      const reqGen = ++loadGenRef.current;
                      try {
                        const res = await reqClient.call<{ issues?: typeof linIssues }>('linear.issues.list', linTeamKey.trim() ? { teamKey: linTeamKey.trim() } : {});
                        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== 'linear') return;
                        setLinIssues(Array.isArray(res?.issues) ? res.issues : []);
                      } catch (err) {
                        if (reqGen === loadGenRef.current && isCurrentHost(reqClient, reqHostGen) && activeTabRef.current === 'linear') {
                          notifyRpcErr(err);
                        }
                      }
                    }}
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
                    () => {
                      setLinTitle('');
                      onNotify('Created Linear issue', 'success');
                    },
                    'linear.issues.create',
                  )}
                >
                  {busyAction === 'linear.issues.create' ? 'Creating…' : 'Create Issue'}
                </button>
              </div>
              <div className="gv-card">
                <strong>Issues ({linIssues.length})</strong>
                {linIssues.map((iss) => (
                  <button key={iss.id} type="button" className="gv-nav-item" onClick={() => void openExternalUrl(iss.url)}>
                    <span><strong>{iss.identifier}</strong> {iss.title}</span>
                    <span className="gv-pill">{iss.state}</span>
                  </button>
                ))}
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
                    onClick={async () => {
                      const reqClient = client;
                      if (!reqClient || activeTabRef.current !== 'jira') return;
                      const reqHostGen = hostGenRef.current;
                      const reqGen = ++loadGenRef.current;
                      try {
                        const res = await reqClient.call<{ issues?: typeof jiraIssues }>('jira.issues.search', { jql: jiraJql.trim() });
                        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== 'jira') return;
                        setJiraIssues(Array.isArray(res?.issues) ? res.issues : []);
                      } catch (err) {
                        if (reqGen === loadGenRef.current && isCurrentHost(reqClient, reqHostGen) && activeTabRef.current === 'jira') {
                          notifyRpcErr(err);
                        }
                      }
                    }}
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
                    () => {
                      setJiraSummary('');
                      onNotify('Created Jira issue', 'success');
                    },
                    'jira.issues.create',
                  )}
                >
                  {busyAction === 'jira.issues.create' ? 'Creating…' : 'Create Issue'}
                </button>
              </div>
              <div className="gv-card">
                <strong>Issues ({jiraIssues.length})</strong>
                {jiraIssues.map((iss) => (
                  <div key={iss.id} className="gv-row-between">
                    <span><strong>{iss.key}</strong> {iss.summary}</span>
                    <span className="gv-pill">{iss.status}</span>
                  </div>
                ))}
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
