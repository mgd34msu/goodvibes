import { Suspense, useEffect, useRef, useState } from 'react';
import { Briefcase, Download, Plus, ShieldAlert } from 'lucide-react';
import {
  approvalChoices, approvalDetailLabel, approvedText, CANDIDATE_COUNTS, CANDIDATE_DRIVERS, contractCandidates, fleetNodeStatus,
  newIdempotencyKey, type ChangeableContract, type ClientRuntimeState, type ContractChange as ContractChangeInput, type GoodVibesClient,
} from '@goodvibes/client-runtime';
import type { UsageMachine } from '@goodvibes/client-runtime/usage-history';
import type { ApprovalAnswer, ApprovalScope, DriverId } from '@goodvibes/contracts';
import { refreshList, type ListPage } from '@goodvibes/contracts/paged-list';
import { lazy } from '../lib/lazy-part.ts';
import { errMsg, isRpcNotFound } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { StepUpVerificationModal } from './Overlays.tsx';
import {
  parseContractCriteria,
  parseWorkApprovalParams,
  resolveTabDeepLink,
  type PendingApprovalDeepLink,
  type TabDeepLinkRequest,
  type WorkSubTab,
} from '../lib/work-deeplink.ts';
import { ApprovalQuestions } from './ApprovalQuestions.tsx';
import { AttemptComparison, type ContractAttemptView } from './AttemptComparison.tsx';
import { AutomationView } from './AutomationView.tsx';
import { ContractChange } from './ContractChange.tsx';

const EcosystemOpsPanel = lazy(() =>
  import('./EcosystemOpsPanel.tsx').then((m) => ({ default: m.EcosystemOpsPanel })),
);
const UsagePage = lazy(() => import('./UsagePage.tsx'));

export { parseContractCriteria, parseWorkApprovalParams, type PendingApprovalDeepLink, type WorkSubTab };

interface ContractRow extends ChangeableContract {
  readonly projectId: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface ContractTaskRow {
  readonly id: string;
  readonly contractId: string;
  readonly title: string;
  readonly dependsOn?: readonly string[];
  readonly status: string;
}

type AttemptRow = ContractAttemptView;

interface UnknownOutboxRowView {
  readonly id: number;
  readonly eventSeq: number;
  readonly kind: string;
  readonly sessionId?: string | undefined;
  readonly replayClass: string;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly lastError?: string | undefined;
}

export function WorkView(props: {
  readonly client: GoodVibesClient | null;
  readonly state: ClientRuntimeState;
  readonly activeProjectId?: string | undefined;
  readonly activeCwd?: string | undefined;
  readonly initialTab?: WorkSubTab | TabDeepLinkRequest<WorkSubTab> | undefined;
  readonly focusApprovalId?: string | undefined;
  readonly onSelectSession: (id: string) => void;
  /** All machines this browser is connected to, for the usage history. */
  readonly usageMachines: readonly UsageMachine[];
  readonly onOpenConversation: (sessionId: string, machineId: string) => void;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const {
    client, state, activeProjectId, activeCwd, initialTab, focusApprovalId, onSelectSession, usageMachines, onOpenConversation, onNotify,
  } = props;
  const { tab: requestedTab, seq: requestedSeq } = resolveTabDeepLink(initialTab);
  const [subTab, setSubTab] = useState<WorkSubTab>(() => requestedTab ?? (focusApprovalId ? 'approvals' : 'contracts'));
  const [contractsEnabled, setContractsEnabled] = useState(true);
  const [observeEnabled, setObserveEnabled] = useState(true);
  const [contracts, setContracts] = useState<readonly ContractRow[]>([]);
  const [hasAllContracts, setHasAllContracts] = useState(true);
  const [selectedContractId, setSelectedContractId] = useState<string | null>(null);
  const [tasks, setTasks] = useState<ContractTaskRow[]>([]);
  const [attempts, setAttempts] = useState<readonly AttemptRow[]>([]);
  const [hasAllAttempts, setHasAllAttempts] = useState(true);
  const [newTitle, setNewTitle] = useState('');
  const [newGoal, setNewGoal] = useState('');
  const [newCriteria, setNewCriteria] = useState('');
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [newTaskDep, setNewTaskDep] = useState('');
  const [bestOfCount, setBestOfCount] = useState<number>(2);
  const [bestOfDrivers, setBestOfDrivers] = useState<readonly DriverId[]>(['native', 'native', 'native', 'native']);
  const [unknownOutboxRows, setUnknownOutboxRows] = useState<UnknownOutboxRowView[]>([]);
  const [resolvingOutboxId, setResolvingOutboxId] = useState<number | null>(null);
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const notifyRpcErr = (err: unknown): void => {
    if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
  };

  const [creatingContract, setCreatingContract] = useState(false);
  const [runningContract, setRunningContract] = useState(false);
  const [addingTask, setAddingTask] = useState(false);
  const creatingContractRef = useRef(false);
  const runningContractRef = useRef(false);
  const addingTaskRef = useRef(false);
  const inFlightApprovalIdsRef = useRef<Set<string>>(new Set());

  const resolveWorkApproval = async (
    approvalId: string,
    sessionId: string,
    approved: boolean,
    scope?: 'once' | 'session' | 'workspace' | 'always',
    allowNetworkOnce?: boolean,
    answers?: readonly ApprovalAnswer[],
  ): Promise<void> => {
    const reqClient = client;
    if (!reqClient || inFlightApprovalIdsRef.current.has(approvalId)) return;
    const reqHostGen = hostGenRef.current;
    const cleanSessionId = sessionId.trim() || undefined;
    inFlightApprovalIdsRef.current.add(approvalId);
    try {
      const res = await callWithStepUp<{ scope?: ApprovalScope }>('approval.resolve', {
        approvalId,
        approved,
        ...(cleanSessionId ? { sessionId: cleanSessionId } : {}),
        ...(scope ? { scope } : {}),
        ...(allowNetworkOnce === true ? { allowNetworkOnce: true } : {}),
        ...(answers ? { answers } : {}),
      });
      if (approved && isCurrentHost(reqClient, reqHostGen)) onNotify(answers ? 'Answer sent' : approvedText(res?.scope), 'success');
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
    } finally {
      if (isCurrentHost(reqClient, reqHostGen)) {
        inFlightApprovalIdsRef.current.delete(approvalId);
      }
    }
  };

  const contractsRef = useRef(contracts);
  contractsRef.current = contracts;
  const attemptsRef = useRef(attempts);
  attemptsRef.current = attempts;
  /** The machine whose contracts are all listed, and the time of their last change when they were. */
  const listedContractsRef = useRef<{ readonly client: GoodVibesClient; readonly newestChange: number } | undefined>(undefined);
  const contractsGenRef = useRef(0);
  const detailGenRef = useRef(0);
  const outboxGenRef = useRef(0);
  const approvalCardRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const mountedRef = useRef(true);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const activeSubTabRef = useRef<WorkSubTab>(subTab);
  activeSubTabRef.current = subTab;
  const selectedContractIdRef = useRef<string | null>(selectedContractId);
  selectedContractIdRef.current = selectedContractId;
  const prevSelectedContractIdRef = useRef<string | null>(selectedContractId);
  const prevClientRef = useRef<GoodVibesClient | null>(client);
  const hostGenRef = useRef(0);
  const hostChangedSinceEffect = prevClientRef.current !== client;
  const selectedContractChanges = selectedContractId ? state.contractChanges?.[selectedContractId] : undefined;
  const isCurrentHost = (reqClient: GoodVibesClient | null, reqHostGen: number): boolean =>
    mountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      hostGenRef.current += 1;
      contractsGenRef.current += 1;
      detailGenRef.current += 1;
      outboxGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (prevClientRef.current !== client) {
      prevClientRef.current = client;
      hostGenRef.current += 1;
      contractsGenRef.current += 1;
      detailGenRef.current += 1;
      outboxGenRef.current += 1;
      inFlightApprovalIdsRef.current.clear();
      creatingContractRef.current = false;
      setCreatingContract(false);
      runningContractRef.current = false;
      setRunningContract(false);
      addingTaskRef.current = false;
      setAddingTask(false);
      setContractsEnabled(true);
      setObserveEnabled(true);
      listedContractsRef.current = undefined;
      setContracts([]);
      setHasAllContracts(true);
      setSelectedContractId(null);
      prevSelectedContractIdRef.current = null;
      setTasks([]);
      setAttempts([]);
      setHasAllAttempts(true);
      setNewTaskDep('');
      setNewTaskTitle('');
      setUnknownOutboxRows([]);
      setResolvingOutboxId(null);
    }
  }, [client]);

  useEffect(() => {
    if (requestedTab) {
      setSubTab(requestedTab);
    } else if (focusApprovalId) {
      setSubTab('approvals');
    }
  }, [requestedTab, requestedSeq, focusApprovalId]);

  useEffect(() => {
    if (subTab === 'approvals' && focusApprovalId) {
      approvalCardRefs.current[focusApprovalId]?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    }
  }, [subTab, focusApprovalId, state.approvals]);

  const loadContracts = async (): Promise<void> => {
    const reqClient = client;
    if (!reqClient || activeClientRef.current !== reqClient || activeSubTabRef.current !== 'contracts') return;
    const reqHostGen = hostGenRef.current;
    const reqGen = ++contractsGenRef.current;
    const isWanted = (): boolean =>
      reqGen === contractsGenRef.current && isCurrentHost(reqClient, reqHostGen) && activeSubTabRef.current === 'contracts';
    const listedBefore = listedContractsRef.current;
    let newestChange = 0;
    try {
      await refreshList<ContractRow>({
        readPage: async (cursor) => {
          const res = await reqClient.call<{ contracts?: ContractRow[]; nextCursor?: string }>('contracts.list', cursor ? { cursor } : {});
          const items = Array.isArray(res?.contracts) ? res.contracts : [];
          if (!cursor) newestChange = items[0]?.updatedAt ?? 0;
          return { items, nextCursor: res?.nextCursor };
        },
        idOf: ({ id }) => id,
        shown: () => contractsRef.current,
        // The first page has every contract that changed since then, so the others need not come again
        isAsShown: ({ updatedAt }) => listedBefore?.client === reqClient && updatedAt < listedBefore.newestChange,
        show: (nextContracts, isWhole) => {
          if (!isWanted()) return false;
          if (isWhole) listedContractsRef.current = { client: reqClient, newestChange };
          setContractsEnabled(true);
          setContracts(nextContracts);
          setHasAllContracts(isWhole);
          setSelectedContractId((prev) => (prev && (!isWhole || nextContracts.some((c) => c.id === prev)) ? prev : (nextContracts[0]?.id ?? null)));
          return true;
        },
      });
    } catch (err) {
      if (!isWanted()) return;
      if (isRpcNotFound(err)) setContractsEnabled(false);
      else notifyRpcErr(err);
    }
  };

  const loadContractDetail = async (contractId: string): Promise<void> => {
    const reqClient = client;
    if (!reqClient || activeClientRef.current !== reqClient || selectedContractIdRef.current !== contractId) return;
    const reqHostGen = hostGenRef.current;
    const reqGen = ++detailGenRef.current;
    const isWanted = (): boolean =>
      reqGen === detailGenRef.current && isCurrentHost(reqClient, reqHostGen) && selectedContractIdRef.current === contractId;
    const readAttempts = async (cursor: string): Promise<ListPage<AttemptRow>> => {
      if (cursor) {
        const page = await reqClient.call<{ attempts: AttemptRow[]; nextCursor?: string }>('contracts.attempts.list', { contractId, cursor });
        return { items: page.attempts, nextCursor: page.nextCursor };
      }
      const res = await reqClient.call<{ contract?: ContractRow; tasks?: ContractTaskRow[]; attempts?: AttemptRow[]; nextAttempts?: string }>(
        'contracts.detail',
        { contractId },
      );
      if (isWanted()) {
        const nextTasks = Array.isArray(res?.tasks) ? res.tasks : [];
        const fresh = res?.contract;
        if (fresh) setContracts((prev) => prev.map((c) => (c.id === fresh.id ? fresh : c)));
        setTasks(nextTasks);
        setNewTaskDep((prev) => (prev && nextTasks.some((t) => t.id === prev && t.contractId === contractId) ? prev : ''));
      }
      return { items: Array.isArray(res?.attempts) ? res.attempts : [], nextCursor: res?.nextAttempts };
    };
    try {
      await refreshList<AttemptRow>({
        readPage: readAttempts,
        idOf: ({ id }) => id,
        shown: () => attemptsRef.current.filter((attempt) => attempt.contractId === contractId),
        show: (nextAttempts, isWhole) => {
          if (!isWanted()) return false;
          setAttempts(nextAttempts);
          setHasAllAttempts(isWhole);
          return true;
        },
      });
    } catch (err) {
      if (isWanted()) notifyRpcErr(err);
    }
  };

  const loadUnknownOutbox = async (): Promise<void> => {
    const reqClient = client;
    if (!reqClient || activeClientRef.current !== reqClient || activeSubTabRef.current !== 'approvals') return;
    const reqHostGen = hostGenRef.current;
    const reqGen = ++outboxGenRef.current;
    try {
      const res = await reqClient.call<{ rows?: UnknownOutboxRowView[] }>('outbox.listUnknown', { limit: 50 });
      if (reqGen !== outboxGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeSubTabRef.current !== 'approvals') return;
      setUnknownOutboxRows(Array.isArray(res?.rows) ? res.rows : []);
    } catch {
      // Gracefully ignore when caller lacks admin scope or RPC is unavailable
      if (reqGen === outboxGenRef.current && isCurrentHost(reqClient, reqHostGen)) {
        setUnknownOutboxRows([]);
      }
    }
  };

  const resolveUnknownOutbox = async (id: number, resolution: 'requeue' | 'abandon'): Promise<void> => {
    const reqClient = client;
    if (!reqClient || resolvingOutboxId !== null) return;
    const reqHostGen = hostGenRef.current;
    setResolvingOutboxId(id);
    try {
      await callWithStepUp('outbox.resolveUnknown', { id, resolution });
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      onNotify(
        resolution === 'requeue'
          ? `Re-queued interrupted outbox item #${id}`
          : `Abandoned interrupted outbox item #${id}`,
        'info',
      );
      await loadUnknownOutbox();
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
    } finally {
      if (isCurrentHost(reqClient, reqHostGen)) setResolvingOutboxId(null);
    }
  };

  useEffect(() => {
    if (state.connection !== 'connected') return undefined;
    if (subTab === 'approvals') void loadUnknownOutbox();
    return () => {
      outboxGenRef.current += 1;
    };
  }, [subTab, state.connection, client]);

  // Loaded again whenever a contract changes: an attempt begins, is paused or ends, a round is used, one is added.
  useEffect(() => {
    if (state.connection !== 'connected') {
      // Its data can be another one afterwards, after a backup was restored
      listedContractsRef.current = undefined;
      return undefined;
    }
    if (subTab === 'contracts') void loadContracts();
    return () => {
      contractsGenRef.current += 1;
    };
  }, [subTab, state.connection, client, state.contractChanges]);

  useEffect(() => {
    if (hostChangedSinceEffect) return undefined;
    const contractChanged = prevSelectedContractIdRef.current !== selectedContractId;
    prevSelectedContractIdRef.current = selectedContractId;
    if (contractChanged || !selectedContractId || !contractsEnabled) {
      setNewTaskDep('');
      setTasks([]);
      setAttempts([]);
      setHasAllAttempts(true);
    }
    if (selectedContractId && contractsEnabled && state.connection === 'connected' && subTab === 'contracts') void loadContractDetail(selectedContractId);
    return () => {
      detailGenRef.current += 1;
    };
  }, [selectedContractId, selectedContractChanges, contractsEnabled, client, hostChangedSinceEffect, state.connection, subTab]);

  const enableMod = async (moduleId: string): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    const reqHostGen = hostGenRef.current;
    try {
      await callWithStepUp('modules.setEnabled', { moduleId, enabled: true });
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      onNotify(`Enabled ${moduleId}`, 'success');
      if (moduleId === 'mod-contracts') await loadContracts();
      if (moduleId === 'mod-observe') setObserveEnabled(true);
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
    }
  };

  const changeContract = async (contractId: string, { instruction, add, reword, dropIds }: ContractChangeInput): Promise<boolean> => {
    const reqClient = client;
    if (!reqClient) return false;
    const reqHostGen = hostGenRef.current;
    try {
      await callWithStepUp('contracts.amend', { contractId, instruction, add, reword, dropIds }, { idempotencyKey: newIdempotencyKey() });
      if (!isCurrentHost(reqClient, reqHostGen)) return false;
      await loadContractDetail(contractId);
      if (isCurrentHost(reqClient, reqHostGen)) onNotify('Changed the contract. It has new rounds.', 'success');
      return true;
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
      return false;
    }
  };

  const selectedContract = contracts.find((c) => c.id === selectedContractId);
  const projectId = activeProjectId ?? state.projects[0]?.id ?? 'default';

  return (
    <div className="gv-dest-root">
      <div className="gv-dest-header">
        <div>
          <h2><Briefcase size={18} /> Work &amp; Autonomy</h2>
          <div className="gv-muted">Work contracts, DAG tasks, best-of-N attempts, approvals, fleet, and token spend.</div>
        </div>
        <div className="gv-row-wrap">
          {(['contracts', 'automation', 'approvals', 'fleet', 'usage'] as const).map((t) => (
            <button
              key={t}
              type="button"
              className={`gv-btn ${subTab === t ? 'gv-btn-accent' : ''}`}
              onClick={() => setSubTab(t)}
            >
              {t === 'contracts'
                ? 'Contracts & Tasks'
                : t === 'automation'
                  ? 'Automation & Forges'
                  : t === 'approvals'
                    ? `Approvals (${state.approvals.length})`
                    : t === 'fleet'
                      ? 'Fleet & Sessions'
                      : 'Usage & Support'}
            </button>
          ))}
        </div>
      </div>

      {subTab === 'contracts' && (
        <div className="gv-dest-stack">
        <Suspense fallback={<div className="gv-card gv-muted">Loading…</div>}>
          <EcosystemOpsPanel client={client} state={state} activeProjectId={projectId} initialSection="kanban" isBoardOff={!contractsEnabled} onNotify={onNotify} />
        </Suspense>
        {!contractsEnabled ? (
          <div className="gv-card">
            <strong>The work contracts and the board are switched off.</strong>
            <p className="gv-muted">A contract splits a goal into tasks, and several agents can try each task. The board keeps what is to be done in columns.</p>
            <button type="button" className="gv-btn gv-btn-accent" onClick={() => void enableMod('mod-contracts')}>
              Switch on
            </button>
          </div>
        ) : (
          <div className="gv-dest-grid">
            <div className="gv-card">
              <strong>Create Work Contract</strong>
              <input className="gv-input" placeholder="Contract title" value={newTitle} onChange={(e) => setNewTitle(e.target.value)} />
              <textarea className="gv-input" rows={2} placeholder="Goal description..." value={newGoal} onChange={(e) => setNewGoal(e.target.value)} />
              <textarea
                className="gv-input"
                rows={2}
                placeholder="Acceptance criteria (one per line; defaults to goal)..."
                value={newCriteria}
                onChange={(e) => setNewCriteria(e.target.value)}
              />
              <button
                type="button"
                className="gv-btn gv-btn-accent"
                disabled={creatingContract || !newTitle.trim() || !newGoal.trim()}
                onClick={async () => {
                  const reqClient = client;
                  if (!reqClient || creatingContractRef.current) return;
                  const reqHostGen = hostGenRef.current;
                  creatingContractRef.current = true;
                  setCreatingContract(true);
                  try {
                    const criteria = parseContractCriteria(newGoal, newCriteria);
                    const created = await callWithStepUp<ContractRow>('contracts.create', {
                      projectId,
                      title: newTitle.trim(),
                      goal: newGoal.trim(),
                      criteria: criteria.length > 0 ? criteria : [newGoal.trim()],
                    });
                    if (!isCurrentHost(reqClient, reqHostGen)) return;
                    setNewTitle('');
                    setNewGoal('');
                    setNewCriteria('');
                    setSelectedContractId(created.id);
                    await loadContracts();
                    if (isCurrentHost(reqClient, reqHostGen)) onNotify('Created work contract', 'success');
                  } catch (err) {
                    if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                  } finally {
                    if (isCurrentHost(reqClient, reqHostGen)) {
                      creatingContractRef.current = false;
                      setCreatingContract(false);
                    }
                  }
                }}
              >
                <Plus size={13} /> {creatingContract ? 'Creating…' : 'Create Contract'}
              </button>

              <div className="gv-section-label">Contracts ({contracts.length}{hasAllContracts ? '' : '+'})</div>
              {contracts.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={`gv-nav-item ${selectedContractId === c.id ? 'active' : ''}`}
                  onClick={() => setSelectedContractId(c.id)}
                >
                  <span>{c.title}</span>
                  <span className="gv-pill">{c.status}</span>
                </button>
              ))}
            </div>

            <div className="gv-card">
              <div className="gv-row-between">
                <strong>DAG Tasks &amp; Best-of-N Attempts</strong>
                {selectedContractId && (
                  <div className="gv-row-wrap" style={{ gap: 6 }}>
                    <select
                      aria-label="Candidate count"
                      className="gv-select"
                      value={String(bestOfCount)}
                      onChange={(e) => setBestOfCount(Math.max(2, Math.min(4, Number(e.target.value) || 2)))}
                    >
                      {CANDIDATE_COUNTS.map((count) => <option key={count} value={count}>{count} candidates</option>)}
                    </select>
                    {Array.from({ length: bestOfCount }, (_, idx) => (
                      <select
                        key={idx}
                        aria-label={`Candidate ${idx + 1} driver`}
                        className="gv-select"
                        value={bestOfDrivers[idx] ?? 'native'}
                        onChange={(e) => {
                          const next = [...bestOfDrivers];
                          next[idx] = CANDIDATE_DRIVERS.find((driver) => driver === e.target.value) ?? 'native';
                          setBestOfDrivers(next);
                        }}
                      >
                        {CANDIDATE_DRIVERS.map((drv) => (
                          <option key={drv} value={drv}>#{idx + 1}: {drv}</option>
                        ))}
                      </select>
                    ))}
                    <button
                      type="button"
                      className="gv-btn gv-btn-accent"
                      disabled={runningContract}
                      onClick={async () => {
                        const reqClient = client;
                        const reqContractId = selectedContractId;
                        if (!reqClient || !reqContractId || runningContractRef.current) return;
                        const reqHostGen = hostGenRef.current;
                        runningContractRef.current = true;
                        setRunningContract(true);
                        try {
                          const candidates = contractCandidates(bestOfCount, bestOfDrivers);
                          await callWithStepUp('contracts.run', {
                            contractId: reqContractId,
                            candidates,
                          }, { idempotencyKey: newIdempotencyKey() });
                          if (!isCurrentHost(reqClient, reqHostGen)) return;
                          await loadContractDetail(reqContractId);
                          if (isCurrentHost(reqClient, reqHostGen)) onNotify(`Launched Best-of-${bestOfCount} contract run`, 'success');
                        } catch (err) {
                          if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                        } finally {
                          if (isCurrentHost(reqClient, reqHostGen)) {
                            runningContractRef.current = false;
                            setRunningContract(false);
                          }
                        }
                      }}
                    >
                      {runningContract ? 'Launching…' : `Run Best-of-${bestOfCount}`}
                    </button>
                  </div>
                )}
              </div>
              {selectedContractId ? (
                <>
                  {selectedContract?.structuredCriteria && (
                    <ContractChange
                      key={`criteria:${selectedContract.id}`}
                      contract={selectedContract}
                      onSave={(change) => changeContract(selectedContract.id, change)}
                    />
                  )}
                  <div className="gv-row">
                    <input
                      className="gv-input"
                      style={{ flex: 1 }}
                      placeholder="Add task to contract..."
                      value={newTaskTitle}
                      onChange={(e) => setNewTaskTitle(e.target.value)}
                    />
                    {tasks.length > 0 && (
                      <select
                        aria-label="Depends on task"
                        className="gv-select"
                        value={newTaskDep}
                        onChange={(e) => setNewTaskDep(e.target.value)}
                      >
                        <option value="">No dependency</option>
                        {tasks.map((t) => <option key={t.id} value={t.id}>After: {t.title}</option>)}
                      </select>
                    )}
                    <button
                      type="button"
                      className="gv-btn gv-btn-accent"
                      disabled={addingTask || !newTaskTitle.trim()}
                      onClick={async () => {
                        const reqClient = client;
                        const reqContractId = selectedContractId;
                        if (!reqClient || !reqContractId || addingTaskRef.current) return;
                        const reqHostGen = hostGenRef.current;
                        const validDep = newTaskDep && tasks.some((t) => t.id === newTaskDep && t.contractId === reqContractId)
                          ? newTaskDep
                          : '';
                        addingTaskRef.current = true;
                        setAddingTask(true);
                        try {
                          await callWithStepUp('contracts.tasks.add', {
                            contractId: reqContractId,
                            title: newTaskTitle.trim(),
                            ...(validDep ? { dependsOn: [validDep] } : {}),
                          });
                          if (!isCurrentHost(reqClient, reqHostGen)) return;
                          if (selectedContractIdRef.current === reqContractId) {
                            setNewTaskTitle('');
                            setNewTaskDep('');
                            await loadContractDetail(reqContractId);
                          }
                        } catch (err) {
                          if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                        } finally {
                          if (isCurrentHost(reqClient, reqHostGen)) {
                            addingTaskRef.current = false;
                            setAddingTask(false);
                          }
                        }
                      }}
                    >
                      {addingTask ? 'Adding…' : 'Add Task'}
                    </button>
                  </div>

                  <div className="gv-section-label">Task Dependency DAG ({tasks.length})</div>
                  {tasks.length > 0 && (
                    <div style={{ overflowX: 'auto', borderRadius: 8, border: '1px solid var(--border)', background: 'rgba(255,255,255,0.02)' }}>
                      <svg
                        width={Math.max(360, tasks.length * 165 + 16)}
                        height={112}
                        viewBox={`0 0 ${Math.max(360, tasks.length * 165 + 16)} 112`}
                        style={{ display: 'block' }}
                        role="img"
                        aria-label="Contract task dependency graph"
                      >
                        {tasks.map((task, idx) => {
                          const x2 = 16 + idx * 160;
                          return (task.dependsOn ?? []).map((depId) => {
                            const depIdx = tasks.findIndex((t) => t.id === depId);
                            if (depIdx < 0 || depIdx === idx) return null;
                            const x1 = 16 + depIdx * 160 + 132;
                            if (idx - depIdx === 1) {
                              return (
                                <line
                                  key={`${depId}->${task.id}`}
                                  x1={x1}
                                  y1={56}
                                  x2={x2}
                                  y2={56}
                                  stroke="var(--accent, #5ea0ff)"
                                  strokeWidth={2}
                                />
                              );
                            }
                            const midX = (x1 + x2) / 2;
                            return (
                              <path
                                key={`${depId}->${task.id}`}
                                d={`M ${x1} 40 Q ${midX} 4 ${x2} 40`}
                                fill="none"
                                stroke="var(--accent, #5ea0ff)"
                                strokeWidth={1.75}
                              />
                            );
                          });
                        })}
                        {tasks.map((task, idx) => {
                          const x = 16 + idx * 160;
                          const fill = task.status === 'completed' ? '#1f4d36' : task.status === 'failed' ? '#522026' : '#1b2333';
                          return (
                            <g key={task.id} transform={`translate(${x}, 30)`}>
                              <rect width={132} height={52} rx={8} fill={fill} stroke="var(--border, #334)" />
                              <text x={10} y={22} fill="#e6edf3" fontSize={11} fontWeight={600}>{task.title.slice(0, 16)}</text>
                              <text x={10} y={40} fill="#9aa7b8" fontSize={10}>{task.status}</text>
                            </g>
                          );
                        })}
                      </svg>
                    </div>
                  )}
                  {tasks.map((task) => (
                    <div key={task.id} className="gv-row-between">
                      <span>
                        <strong>{task.title}</strong>
                        {(task.dependsOn?.length ?? 0) > 0 && (
                          <span className="gv-muted" style={{ fontSize: 11 }}> · depends on {task.dependsOn!.join(', ')}</span>
                        )}
                      </span>
                      <span className="gv-pill">{task.status}</span>
                    </div>
                  ))}

                  <div className="gv-section-label">Best-of-N Attempts ({attempts.length}{hasAllAttempts ? '' : '+'})</div>
                  <AttemptComparison
                    key={selectedContractId}
                    client={client}
                    contractId={selectedContractId}
                    attempts={attempts}
                    onWinnerPicked={async () => {
                      await loadContractDetail(selectedContractId);
                      await loadContracts();
                    }}
                    onNotify={onNotify}
                  />
                </>
              ) : (
                <div className="gv-muted">Select or create a work contract to manage tasks and attempts.</div>
              )}
            </div>
          </div>
        )}
        </div>
      )}

      {subTab === 'automation' && (
        <AutomationView client={client} state={state} activeProjectId={activeProjectId} activeCwd={activeCwd ?? '.'} onNotify={onNotify} />
      )}

      {subTab === 'approvals' && (
        <div className="gv-dest-stack">
          {state.approvals.length === 0 ? (
            <div className="gv-card gv-muted"><ShieldAlert size={15} /> No pending approvals.</div>
          ) : (
            state.approvals.map((app) => {
              const isFocused = focusApprovalId === app.id;
              const choices = approvalChoices(app);
              return (
                <div
                  key={app.id}
                  ref={(el) => { approvalCardRefs.current[app.id] = el; }}
                  data-focused-approval={isFocused ? 'true' : undefined}
                  className="gv-approval-card"
                  style={isFocused ? { borderColor: 'var(--accent)', boxShadow: '0 0 0 1px var(--accent)' } : undefined}
                >
                  <div className="gv-row-between">
                    <strong>{app.askedBy ? `${app.askedBy} asks: ` : ''}{app.toolName} ({app.riskClass})</strong>
                    <div className="gv-row">
                      {isFocused && <span className="gv-pill gv-pill-warn">From notification</span>}
                      <span className="gv-pill">{app.sessionId}</span>
                    </div>
                  </div>
                  {!app.questions && <div>{app.summary}</div>}
                  {app.detail && app.detailKind && (
                    <div className="gv-muted" style={{ fontSize: 12 }}>{approvalDetailLabel(app.detailKind)}</div>
                  )}
                  {app.detail && <pre className="gv-code">{app.detail}</pre>}
                  {app.folder && <div className="gv-muted" style={{ fontSize: 12 }}>Folder: {app.folder}</div>}
                  {app.reason && <div className="gv-muted" style={{ fontSize: 12 }}>Reason: {app.reason}</div>}
                  {app.networkIsolated && (
                    <div className="gv-muted" style={{ fontSize: 12, marginTop: 4 }}>
                      <strong>Network isolated by default</strong>
                      {app.detectedDestinations && app.detectedDestinations.length > 0 && (
                        <span> · Destinations: {app.detectedDestinations.join(', ')}</span>
                      )}
                      <div>
                        <code>Approve Once (With Network)</code> applies only to this run and is never remembered.
                      </div>
                    </div>
                  )}
                  {!app.networkIsolated && app.networkIsolationUnavailable && (
                    <div className="gv-muted" style={{ fontSize: 12, marginTop: 4 }}>
                      <strong>External agent / unconfined host — GoodVibes cannot isolate network for this command</strong>
                      {app.detectedDestinations && app.detectedDestinations.length > 0 && (
                        <span> · Destinations: {app.detectedDestinations.join(', ')}</span>
                      )}
                    </div>
                  )}
                  {app.covers && (
                    <div className="gv-muted" style={{ fontSize: 12, marginTop: 4 }}>Longer answers cover: {app.covers}</div>
                  )}
                  {app.questions ? (
                    <ApprovalQuestions
                      questions={app.questions}
                      onSend={(answers) => void resolveWorkApproval(app.id, app.sessionId, true, 'once', false, answers)}
                      onDecline={() => void resolveWorkApproval(app.id, app.sessionId, false)}
                    />
                  ) : (
                  <div className="gv-row-wrap">
                    {app.networkIsolated && (
                      <button
                        type="button"
                        className="gv-btn gv-btn-accent"
                        onClick={() => void resolveWorkApproval(app.id, app.sessionId, true, 'once', true)}
                      >
                        Approve Once (With Network)
                      </button>
                    )}
                    {choices.includes('once') && (
                      <button
                        type="button"
                        className={`gv-btn ${app.networkIsolated ? '' : 'gv-btn-accent'}`}
                        onClick={() => void resolveWorkApproval(app.id, app.sessionId, true, 'once')}
                      >
                        {app.networkIsolated ? 'Approve Once (Offline)' : 'Approve Once'}
                      </button>
                    )}
                    {choices.includes('session') && (
                      <button type="button" className="gv-btn" onClick={() => void resolveWorkApproval(app.id, app.sessionId, true, 'session')}>Approve Session</button>
                    )}
                    {choices.includes('workspace') && (
                      <button type="button" className="gv-btn" onClick={() => void resolveWorkApproval(app.id, app.sessionId, true, 'workspace')}>Approve Workspace</button>
                    )}
                    {choices.includes('always') && (
                      <button type="button" className="gv-btn" onClick={() => void resolveWorkApproval(app.id, app.sessionId, true, 'always')}>Approve Always</button>
                    )}
                    <button type="button" className="gv-btn gv-btn-danger" onClick={() => void resolveWorkApproval(app.id, app.sessionId, false)}>Deny</button>
                  </div>
                  )}
                </div>
              );
            })
          )}
          <div className="gv-card" data-testid="outbox-recovery-panel">
            <div className="gv-row-between">
              <strong>Interrupted Side-Effect Recovery ({unknownOutboxRows.length})</strong>
              <button type="button" className="gv-btn" onClick={() => void loadUnknownOutbox()}>Refresh</button>
            </div>
            {unknownOutboxRows.length === 0 ? (
              <div className="gv-muted" style={{ fontSize: 12 }}>
                No uncertain interrupted side effects awaiting admin recovery.
              </div>
            ) : (
              unknownOutboxRows.map((row) => (
                <div key={row.id} className="gv-row-between" style={{ fontSize: 12, gap: 8 }}>
                  <div style={{ minWidth: 0 }}>
                    <strong>#{row.id}</strong> <code>{row.kind}</code>
                    {row.sessionId && <span className="gv-muted"> · session <code>{row.sessionId}</code></span>}
                    <div className="gv-muted" style={{ fontSize: 11 }}>
                      attempts {row.attempts}/{row.maxAttempts}{row.lastError ? ` · ${row.lastError}` : ''}
                    </div>
                  </div>
                  <div className="gv-row" style={{ gap: 6, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="gv-btn gv-btn-accent"
                      disabled={resolvingOutboxId !== null}
                      onClick={() => void resolveUnknownOutbox(row.id, 'requeue')}
                    >
                      Requeue
                    </button>
                    <button
                      type="button"
                      className="gv-btn gv-btn-danger"
                      disabled={resolvingOutboxId !== null}
                      onClick={() => void resolveUnknownOutbox(row.id, 'abandon')}
                    >
                      Abandon
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {subTab === 'fleet' && (
        <div className="gv-dest-grid">
          <div className="gv-card">
            <strong>Active Sessions ({state.sessions.length})</strong>
            {state.sessions.map((s) => (
              <button key={s.id} type="button" className="gv-nav-item" onClick={() => onSelectSession(s.id)}>
                <span>{s.title}</span>
                <span className="gv-pill">{s.driverId} · {s.status}</span>
              </button>
            ))}
          </div>
          <div className="gv-card">
            <strong>Active Fleet Nodes ({state.fleet.filter((n) => !n.isBackgroundService).length})</strong>
            {state.fleet.filter((n) => !n.isBackgroundService).map((n) => (
              <div key={n.id} className="gv-row-between">
                <span>
                  {n.label} ({n.kind})
                  {n.hostNodeId ? ` · remote: ${n.hostNodeId}` : ''}
                </span>
                <span className="gv-pill">{fleetNodeStatus(state, n)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {subTab === 'usage' && (
        <>
          <Suspense fallback={<div className="gv-card gv-muted">Loading the usage history…</div>}>
            <UsagePage machines={usageMachines} onOpenConversation={onOpenConversation} onNotify={onNotify} />
          </Suspense>
          {!observeEnabled ? (
            <div className="gv-card">
              <strong>A support bundle needs the Observability module (`mod-observe`), which is disabled.</strong>
              <button type="button" className="gv-btn gv-btn-accent" onClick={() => void enableMod('mod-observe')}>
                Enable Observability
              </button>
            </div>
          ) : (
            <div className="gv-card">
              <div className="gv-row-between">
                <strong>Support</strong>
                <button
                  type="button"
                  className="gv-btn"
                  onClick={async () => {
                    const reqClient = client;
                    if (!reqClient) return;
                    const reqHostGen = hostGenRef.current;
                    try {
                      const res = await reqClient.call<{ bundle: Record<string, unknown> }>('support.bundle', { note: 'Exported from WebUI' });
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      const blob = new Blob([JSON.stringify(res.bundle, null, 2)], { type: 'application/json' });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement('a');
                      a.href = url;
                      a.download = 'goodvibes-support-bundle.json';
                      a.click();
                      setTimeout(() => URL.revokeObjectURL(url), 1000);
                      onNotify('Downloaded redacted support bundle', 'success');
                    } catch (err) {
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      if (isRpcNotFound(err)) setObserveEnabled(false);
                      else notifyRpcErr(err);
                    }
                  }}
                >
                  <Download size={13} /> Export Redacted Support Bundle
                </button>
              </div>
            </div>
          )}
        </>
      )}
      <StepUpVerificationModal
        open={pendingPrompt !== null}
        prompt={pendingPrompt}
        client={client}
        onCancel={handleCancel}
        onVerified={handleVerified}
      />
    </div>
  );
}
