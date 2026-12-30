import { memo, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Briefcase, Download, Plus, ShieldAlert } from 'lucide-react';
import {
  AGENT_WORDS, approvalChoices, approvalDetailLabel, approvalKind, approvedText, askerElsewhere, CANDIDATE_COUNTS, CANDIDATE_DRIVERS,
  contractCandidates, fleetNodeStatus, isContractOver, isRefused, listedChats, nameOfProgram, newIdempotencyKey, parseContractCriteria, stateWords, TASK_NOT_CHANGED,
  type ChangeableContract, type ClientRuntimeState, type ContractChange as ContractChangeInput, type ContractTask, type GoodVibesClient,
} from '@goodvibes/client-runtime';
import type { UsageMachine } from '@goodvibes/client-runtime/usage-history';
import { listedAgents } from '@goodvibes/client-runtime/agents-at-work';
import { beforeQuestions, firstChars, mayCall, type ApprovalAnswer, type ApprovalScope, type DriverId } from '@goodvibes/contracts';
import { refreshList, type ListPage } from '@goodvibes/contracts/paged-list';
import { useAskedTab } from '../lib/use-asked-for.ts';
import { emptiedSince } from '../lib/typed-text.ts';
import { lazy } from '../lib/lazy-part.ts';
import { useOtherMachines, useOutsideAgents } from '../lib/machines.ts';
import { usePlaceState } from '../lib/page-place.ts';
import { projectPlaces, useProjectOfForm } from '../lib/project-of-form.ts';
import { mayDoEverything, pageFor, pagesFor, type PageCalls } from '../lib/rights.ts';
import { errMsg, isRpcNotFound } from '../lib/rpc-helpers.ts';
import { saveFile } from '../lib/save-file.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useIsShown, useIsThere, useOnNew } from '../lib/use-on-change.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { useWayToCard } from '../lib/way-to-card.ts';
import { StepUpVerificationModal } from './Overlays.tsx';
import {
  parseWorkApprovalParams,
  resolveTabDeepLink,
  type PendingApprovalDeepLink,
  type TabDeepLinkRequest,
  type WorkSubTab,
} from '../lib/work-deeplink.ts';
import { ApprovalNetwork } from './ApprovalNetwork.tsx';
import { ApprovalQuestions } from './ApprovalQuestions.tsx';
import { AttemptComparison, type ContractAttemptView } from './AttemptComparison.tsx';
import { AutomationView } from './AutomationView.tsx';
import { ContractChange } from './ContractChange.tsx';
import { ContractTasks, type TaskChange } from './ContractTasks.tsx';
import { DeletedPaths } from './DeletedPaths.tsx';
import { ListParts } from './ListParts.tsx';
import { OutboxList } from './OutboxList.tsx';
import { ProgramChoice } from './ProgramChoice.tsx';
import { ProjectSelect } from './ProjectSelect.tsx';
import { Tab } from './Tab.tsx';

const EcosystemOpsPanel = lazy(() =>
  import('./EcosystemOpsPanel.tsx').then((m) => ({ default: m.EcosystemOpsPanel })),
);
const UsagePage = lazy(() => import('./UsagePage.tsx'));

export { parseWorkApprovalParams, type PendingApprovalDeepLink, type WorkSubTab };

interface ContractRow extends ChangeableContract {
  readonly projectId: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

type AttemptRow = ContractAttemptView;

const SUB_TABS: readonly WorkSubTab[] = ['contracts', 'automation', 'approvals', 'fleet', 'usage'];
const SUB_TAB_CALLS: PageCalls<WorkSubTab> = {
  contracts: 'contracts.list', automation: 'triggers.list', approvals: 'approval.resolve', fleet: 'all', usage: 'usage.history',
};

/**
 * The last press on a notification that led to its approval. Each press does that once, as soon as the approval is there, also
 * when Work is left and opened again: after that the page stays where somebody reads or answers.
 */
let ledBy: string | undefined;

/** Drawn again only when a chat changes, not with every other change on the page. */
const ChatRows = memo(function ChatRows({ chats, onSelect }: {
  readonly chats: ClientRuntimeState['sessions'];
  readonly onSelect: (id: string) => void;
}) {
  return (
    <div className="gv-long-list">
      <ListParts rows={chats}>
        {(chat) => (
          <button type="button" className="gv-nav-item" data-row={chat.id} onClick={() => onSelect(chat.id)}>
            <span style={{ minWidth: 0 }}>{chat.title}</span>
            <span className="gv-pill">{nameOfProgram(chat.driverId)} · {stateWords(chat.status)}</span>
          </button>
        )}
      </ListParts>
    </div>
  );
});

export function WorkView(props: {
  readonly client: GoodVibesClient | null;
  readonly hostId?: string | undefined;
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
    client, hostId, state, activeProjectId, activeCwd, initialTab, focusApprovalId, onSelectSession, usageMachines, onOpenConversation, onNotify,
  } = props;
  const onSelect = useRef(onSelectSession);
  onSelect.current = onSelectSession;
  const selectChat = useCallback((id: string) => onSelect.current(id), []);
  const { tab: requestedTab, seq: requestedSeq } = resolveTabDeepLink(initialTab);
  const [wantedSubTab, setSubTab] = usePlaceState<WorkSubTab>('work', () => requestedTab ?? (focusApprovalId ? 'approvals' : 'contracts'));
  const { pageRef, wanted } = useAskedTab('work', () => setSubTab('automation'));
  const isEverythingHere = mayDoEverything(state.rights);
  const subTabs = SUB_TABS.filter(pagesFor(state.rights, SUB_TAB_CALLS));
  const subTab = pageFor(state.rights, SUB_TAB_CALLS, wantedSubTab);
  const otherMachines = useOtherMachines(
    client, state.connection === 'connected', state.listChanges?.machines, subTab === 'fleet' && state.fleet.some(({ hostNodeId }) => hostNodeId),
  );
  useOutsideAgents(client, state.connection === 'connected', subTab === 'fleet');
  const agentsAtWork = listedAgents(state.fleet, { ended: false, services: false });
  const [contractsEnabled, setContractsEnabled] = useState(true);
  const [observeEnabled, setObserveEnabled] = useState(true);
  const [contracts, setContracts] = useState<readonly ContractRow[]>([]);
  const [hasAllContracts, setHasAllContracts] = useState(true);
  const [selectedContractId, setSelectedContractId] = usePlaceState<string | null>('work.contract', null);
  const [tasks, setTasks] = useState<readonly ContractTask[]>([]);
  const [attempts, setAttempts] = useState<readonly AttemptRow[]>([]);
  const [hasAllAttempts, setHasAllAttempts] = useState(true);
  const [newTitle, setNewTitle] = usePlaceState('typed.work.title', '');
  const [newGoal, setNewGoal] = usePlaceState('typed.work.goal', '');
  const [newCriteria, setNewCriteria] = usePlaceState('typed.work.criteria', '');
  const [newProject, setNewProject, onContractSent] = useProjectOfForm('typed.work.project', activeProjectId, `${newTitle}${newGoal}${newCriteria}` !== '');
  const [newTaskTitle, setNewTaskTitle] = usePlaceState('typed.work.task', '');
  const [newTaskDep, setNewTaskDep] = usePlaceState('typed.work.taskAfter', '');
  const [bestOfCount, setBestOfCount] = usePlaceState<number>('typed.work.bestOf', 2);
  const [bestOfDrivers, setBestOfDrivers] = usePlaceState<readonly DriverId[]>('typed.work.drivers', ['native', 'native', 'native', 'native']);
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
  /** The machine whose contracts are all listed, the time of their last change when they were, and how often each had changed by then. */
  const listedContractsRef = useRef<{
    readonly client: GoodVibesClient; readonly newestChange: number; readonly changes: ClientRuntimeState['contractChanges'];
  } | undefined>(undefined);
  /** The contracts that were deleted in this window, which says so by itself. */
  const deletedHereRef = useRef(new Set<string>());
  const contractsGenRef = useRef(0);
  const detailGenRef = useRef(0);
  const approvalCardRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const isThere = useIsThere(() => {
    hostGenRef.current += 1;
    contractsGenRef.current += 1;
    detailGenRef.current += 1;
  });
  /** What is loaded again when the page is opened need not be loaded while another one is. */
  const isShown = useIsShown();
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
    isThere.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen;

  useEffect(() => {
    if (prevClientRef.current !== client) {
      const isFirst = !prevClientRef.current;
      prevClientRef.current = client;
      hostGenRef.current += 1;
      contractsGenRef.current += 1;
      detailGenRef.current += 1;
      if (isFirst) return;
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
    }
  }, [client]);

  useOnNew([requestedTab, requestedSeq, focusApprovalId], () => {
    if (requestedTab) {
      setSubTab(requestedTab);
    } else if (focusApprovalId) {
      setSubTab('approvals');
    }
  });

  const way = useWayToCard();
  useEffect(() => {
    const card = subTab === 'approvals' && focusApprovalId ? approvalCardRefs.current[focusApprovalId] : undefined;
    const notification = `${requestedSeq} ${focusApprovalId}`;
    if (!card) way.end();
    else if (ledBy === notification) way.goOn(card);
    else {
      ledBy = notification;
      way.begin(card);
    }
  }, [subTab, focusApprovalId, requestedSeq, state.approvals, way]);

  const loadContracts = async (): Promise<void> => {
    const reqClient = client;
    if (!reqClient || !isShown.current || activeClientRef.current !== reqClient || activeSubTabRef.current !== 'contracts') return;
    const reqHostGen = hostGenRef.current;
    const reqGen = ++contractsGenRef.current;
    const isWanted = (): boolean =>
      reqGen === contractsGenRef.current && isCurrentHost(reqClient, reqHostGen) && activeSubTabRef.current === 'contracts';
    const listedBefore = listedContractsRef.current;
    const changes = state.contractChanges;
    const changedIds = Object.keys(changes ?? {}).filter((id) => changes?.[id] !== listedBefore?.changes?.[id]);
    const comeIds = new Set<string>();
    let newestChange = 0;
    try {
      await refreshList<ContractRow>({
        readPage: async (cursor) => {
          const res = await reqClient.call<{ contracts?: ContractRow[]; nextCursor?: string }>('contracts.list', cursor ? { cursor } : {});
          const items = Array.isArray(res?.contracts) ? res.contracts : [];
          if (!cursor) newestChange = items[0]?.updatedAt ?? 0;
          for (const { id } of items) comeIds.add(id);
          return { items, nextCursor: res?.nextCursor };
        },
        idOf: ({ id }) => id,
        shown: () => contractsRef.current,
        // The first page has every contract that changed since then, so the others need not come again. One that was deleted is on no page
        isAsShown: ({ updatedAt }) => listedBefore?.client === reqClient && updatedAt < listedBefore.newestChange
          && changedIds.every((id) => comeIds.has(id) || !contractsRef.current.some((c) => c.id === id)),
        show: (nextContracts, isWhole) => {
          if (!isWanted()) return false;
          if (isWhole) {
            listedContractsRef.current = { client: reqClient, newestChange, changes };
            const opened = contractsRef.current.find(({ id }) => id === selectedContractIdRef.current);
            if (opened && !deletedHereRef.current.has(opened.id) && !nextContracts.some(({ id }) => id === opened.id)) onNotify(`"${opened.title}" was deleted.`);
          }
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
    if (!reqClient || !isShown.current || activeClientRef.current !== reqClient || selectedContractIdRef.current !== contractId) return;
    const reqHostGen = hostGenRef.current;
    const reqGen = ++detailGenRef.current;
    const isWanted = (): boolean =>
      reqGen === detailGenRef.current && isCurrentHost(reqClient, reqHostGen) && selectedContractIdRef.current === contractId;
    const readAttempts = async (cursor: string): Promise<ListPage<AttemptRow>> => {
      if (cursor) {
        const page = await reqClient.call<{ attempts: AttemptRow[]; nextCursor?: string }>('contracts.attempts.list', { contractId, cursor });
        return { items: page.attempts, nextCursor: page.nextCursor };
      }
      const res = await reqClient.call<{ contract?: ContractRow; tasks?: ContractTask[]; attempts?: AttemptRow[]; nextAttempts?: string }>(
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
      // Of one that was deleted, the list says so
      if (isWanted() && !isRefused(err, 'CONTRACT_NOT_FOUND')) notifyRpcErr(err);
    }
  };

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
  }, [subTab, state.connection, client, state.contractChanges, state.listChanges?.modules]);
  // Nothing is read for the file for support. While it can't be made, the page says so after a press.
  useEffect(() => setObserveEnabled(true), [state.listChanges?.modules]);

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
      onNotify('Switched on', 'success');
      if (moduleId === 'mod-contracts') await loadContracts();
      if (moduleId === 'mod-observe') setObserveEnabled(true);
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
    }
  };

  const changeContract = async (contractId: string, { instruction, title, goal, add, reword, dropIds }: ContractChangeInput): Promise<boolean> => {
    const reqClient = client;
    if (!reqClient) return false;
    const reqHostGen = hostGenRef.current;
    try {
      await callWithStepUp('contracts.amend', { contractId, instruction, title, goal, add, reword, dropIds }, { idempotencyKey: newIdempotencyKey() });
      if (!isCurrentHost(reqClient, reqHostGen)) return false;
      await loadContractDetail(contractId);
      if (isCurrentHost(reqClient, reqHostGen)) onNotify('Changed the contract. It has new rounds.', 'success');
      return true;
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
      return false;
    }
  };

  const endContract = async ({ id, title }: ContractRow, how: 'cancel' | 'delete'): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    const reqHostGen = hostGenRef.current;
    if (how === 'delete') deletedHereRef.current.add(id);
    try {
      if (how === 'delete') {
        await callWithStepUp('contracts.delete', { contractId: id }, { idempotencyKey: newIdempotencyKey() });
        if (!isCurrentHost(reqClient, reqHostGen)) return;
        const others = contractsRef.current.filter((contract) => contract.id !== id);
        setContracts(others);
        setSelectedContractId((shown) => (shown === id ? others[0]?.id ?? null : shown));
        onNotify(`Deleted "${title}"`, 'success');
        return;
      }
      const { updated } = await callWithStepUp<{ updated: boolean }>(
        'contracts.updateStatus', { contractId: id, status: 'cancelled' }, { idempotencyKey: newIdempotencyKey() },
      );
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      await loadContractDetail(id);
      if (isCurrentHost(reqClient, reqHostGen)) onNotify(updated ? `Cancelled "${title}"` : `"${title}" was over already.`, updated ? 'success' : 'info');
    } catch (err) {
      deletedHereRef.current.delete(id);
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
    }
  };

  /** Whether the task was changed or deleted. */
  const changeTask = async ({ id, contractId }: ContractTask, change: TaskChange | 'delete'): Promise<boolean> => {
    const reqClient = client;
    if (!reqClient) return false;
    const reqHostGen = hostGenRef.current;
    try {
      const { updated, deleted } = await (change === 'delete'
        ? callWithStepUp<{ updated?: boolean; deleted?: boolean }>('contracts.tasks.delete', { taskId: id }, { idempotencyKey: newIdempotencyKey() })
        : callWithStepUp<{ updated?: boolean; deleted?: boolean }>('contracts.tasks.update', { taskId: id, ...change }, { idempotencyKey: newIdempotencyKey() }));
      if (!isCurrentHost(reqClient, reqHostGen)) return false;
      const isDone = updated === true || deleted === true;
      if (!isDone) onNotify(TASK_NOT_CHANGED, 'error');
      await loadContractDetail(contractId);
      return isDone;
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
      return false;
    }
  };

  const onPicked = useRef(async (): Promise<void> => {});
  onPicked.current = async () => {
    if (selectedContractId) await loadContractDetail(selectedContractId);
    await loadContracts();
  };
  /** Always the same function, so that the attempts aren't drawn again with everything else on the page. */
  const loadPicked = useCallback(() => onPicked.current(), []);

  const selectedContract = contracts.find((c) => c.id === selectedContractId);
  const isSelectedOver = selectedContract !== undefined && isContractOver(selectedContract);
  const projectId = activeProjectId ?? state.projects[0]?.id ?? 'default';

  return (
    <div ref={pageRef} className="gv-dest-root">
      <div className="gv-dest-header">
        <div>
          <h2><Briefcase size={18} /> Work</h2>
          <div className="gv-muted">
            {subTabs.includes('contracts')
              ? `Contracts that several agents try, automations,${subTabs.includes('approvals') ? ' what waits for your answer,' : ''} running agents and what they used.`
              : `${subTabs.includes('approvals') ? 'What waits for your answer, the' : 'The'} running agents and what they used.`}
          </div>
        </div>
        <div className="gv-row-wrap">
          {subTabs.map((t) => (
            <button
              key={t}
              type="button"
              className={`gv-btn ${subTab === t ? 'gv-btn-accent' : ''}`}
              aria-pressed={subTab === t}
              onClick={() => setSubTab(t)}
            >
              {t === 'contracts'
                ? 'Contracts & Tasks'
                : t === 'automation'
                  ? 'Automation'
                  : t === 'approvals'
                    ? `Approvals (${state.approvals.length})`
                    : t === 'fleet'
                      ? 'Agents & Chats'
                      : 'Usage & Support'}
            </button>
          ))}
        </div>
      </div>

      <Tab id="contracts" shown={subTab}>{subTab === 'contracts' && (
        <div className="gv-dest-stack">
        <Suspense fallback={<div className="gv-card gv-muted">Loading…</div>}>
          <EcosystemOpsPanel client={client} state={state} activeProjectId={projectId} isBoardOff={!contractsEnabled} onNotify={onNotify} />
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
              <strong>New Contract</strong>
              <input className="gv-input" placeholder="Title" value={newTitle} onChange={(e) => setNewTitle(e.target.value)} />
              <textarea className="gv-input" rows={2} placeholder="What is to be reached" value={newGoal} onChange={(e) => setNewGoal(e.target.value)} />
              <textarea
                className="gv-input"
                rows={2}
                placeholder="What must be true when it is done, one per line (empty: the goal)"
                value={newCriteria}
                onChange={(e) => setNewCriteria(e.target.value)}
              />
              <ProjectSelect label="Project of the contract" places={projectPlaces(state.projects)} value={newProject ?? ''} onChange={setNewProject} />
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
                  const emptied = emptiedSince();
                  try {
                    const created = await callWithStepUp<ContractRow>('contracts.create', {
                      projectId: newProject ?? projectId,
                      title: newTitle.trim(),
                      goal: newGoal.trim(),
                      criteria: parseContractCriteria(newGoal, newCriteria),
                    });
                    if (!isCurrentHost(reqClient, reqHostGen)) return;
                    setNewTitle(emptied(newTitle));
                    setNewGoal(emptied(newGoal));
                    setNewCriteria(emptied(newCriteria));
                    onContractSent();
                    setSelectedContractId(created.id);
                    await loadContracts();
                    if (isCurrentHost(reqClient, reqHostGen)) onNotify('The contract was created.', 'success');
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
              <div className="gv-list-part">
                {contracts.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className={`gv-nav-item ${selectedContractId === c.id ? 'active' : ''}`}
                    aria-current={selectedContractId === c.id ? 'true' : undefined}
                    data-row={c.id}
                    onClick={() => setSelectedContractId(c.id)}
                  >
                    <span style={{ overflowWrap: 'anywhere' }}>{c.title}</span>
                    <span className="gv-pill">{c.status}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="gv-card gv-attempts">
              <div className="gv-row-between">
                <strong>Tasks and Attempts</strong>
                {selectedContractId && !isSelectedOver && (
                  <div className="gv-row-wrap" style={{ gap: 6 }}>
                    <select
                      aria-label="Number of attempts"
                      className="gv-select"
                      value={String(bestOfCount)}
                      onChange={(e) => setBestOfCount(Math.max(2, Math.min(4, Number(e.target.value) || 2)))}
                    >
                      {CANDIDATE_COUNTS.map((count) => <option key={count} value={count}>{count} attempts</option>)}
                    </select>
                    {Array.from({ length: bestOfCount }, (_, idx) => (
                      <ProgramChoice
                        key={idx}
                        label={`Program for attempt ${idx + 1}`}
                        client={client}
                        programs={state.drivers}
                        ids={CANDIDATE_DRIVERS}
                        startsHere
                        prefix={`${idx + 1}: `}
                        value={bestOfDrivers[idx] ?? 'native'}
                        onChange={(driver) => {
                          const next = [...bestOfDrivers];
                          next[idx] = driver;
                          setBestOfDrivers(next);
                        }}
                      />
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
                          if (isCurrentHost(reqClient, reqHostGen)) onNotify(`Started ${bestOfCount} attempts`, 'success');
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
                      {runningContract ? 'Starting…' : `Start ${bestOfCount} Attempts`}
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
                      onEnd={(how) => endContract(selectedContract, how)}
                    />
                  )}
                  {!isSelectedOver && <div className="gv-row-wrap">
                    <input
                      className="gv-input"
                      style={{ flex: '1 1 150px', minWidth: 0 }}
                      placeholder="New task"
                      value={newTaskTitle}
                      onChange={(e) => setNewTaskTitle(e.target.value)}
                    />
                    {tasks.length > 0 && (
                      <select
                        aria-label="Task that has to be done first"
                        className="gv-select"
                        value={newTaskDep}
                        onChange={(e) => setNewTaskDep(e.target.value)}
                      >
                        <option value="">Can start at once</option>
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
                        const emptied = emptiedSince();
                        try {
                          await callWithStepUp('contracts.tasks.add', {
                            contractId: reqContractId,
                            title: newTaskTitle.trim(),
                            ...(validDep ? { dependsOn: [validDep] } : {}),
                          });
                          if (!isCurrentHost(reqClient, reqHostGen)) return;
                          if (selectedContractIdRef.current === reqContractId) {
                            setNewTaskTitle(emptied(newTaskTitle));
                            setNewTaskDep(emptied(newTaskDep));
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
                  </div>}

                  <div className="gv-section-label">Tasks ({tasks.length})</div>
                  {tasks.length > 0 && (
                    <div style={{ overflowX: 'auto', borderRadius: 8, border: '1px solid var(--border)', background: 'rgba(255,255,255,0.02)' }}>
                      <svg
                        width={Math.max(360, tasks.length * 165 + 16)}
                        height={112}
                        viewBox={`0 0 ${Math.max(360, tasks.length * 165 + 16)} 112`}
                        style={{ display: 'block' }}
                        role="img"
                        aria-label="Which task waits for which"
                      >
                        {tasks.map((task, idx) => {
                          const x2 = 16 + idx * 160;
                          return task.dependsOn.map((depId) => {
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
                              <text x={10} y={22} fill="#e6edf3" fontSize={11} fontWeight={600}>{firstChars(task.title, 16)}{task.title.length > 16 ? '…' : ''}</text>
                              <text x={10} y={40} fill="#9aa7b8" fontSize={10}>{task.status}</text>
                            </g>
                          );
                        })}
                      </svg>
                    </div>
                  )}
                  <ContractTasks
                    key={`tasks:${selectedContractId}`}
                    tasks={tasks}
                    isOver={isSelectedOver}
                    onChange={changeTask}
                    onDelete={async (task) => { await changeTask(task, 'delete'); }}
                  />

                  <div className="gv-section-label">Attempts ({attempts.length}{hasAllAttempts ? '' : '+'})</div>
                  <AttemptComparison
                    key={selectedContractId}
                    client={client}
                    contractId={selectedContractId}
                    status={selectedContract?.status}
                    criteria={selectedContract?.structuredCriteria}
                    attempts={attempts}
                    chats={state.sessions}
                    onOpenChat={selectChat}
                    onWinnerPicked={loadPicked}
                    onNotify={onNotify}
                  />
                </>
              ) : (
                <div className="gv-muted">Choose a contract to see its tasks and attempts, or create one.</div>
              )}
            </div>
          </div>
        )}
        </div>
      )}</Tab>

      <Tab id="automation" shown={subTab}>
        <AutomationView client={client} hostId={hostId} state={state} activeProjectId={activeProjectId} activeCwd={activeCwd ?? '.'} wanted={wanted} onOpenChat={selectChat} onNotify={onNotify} />
      </Tab>

      <Tab id="approvals" shown={subTab}>{subTab === 'approvals' && (
        <div className="gv-dest-stack">
          {state.approvals.length === 0 ? (
            <div className="gv-card gv-muted"><ShieldAlert size={15} /> Nothing waits for your answer.</div>
          ) : (
            state.approvals.map((app) => {
              const isFocused = focusApprovalId === app.id;
              const choices = approvalChoices(app);
              return (
                <div
                  key={app.id}
                  data-row={app.id}
                  ref={(el) => { approvalCardRefs.current[app.id] = el; }}
                  data-focused-approval={isFocused ? 'true' : undefined}
                  className="gv-approval-card"
                  style={isFocused ? { borderColor: 'var(--accent)', boxShadow: '0 0 0 1px var(--accent)' } : undefined}
                >
                  <div className="gv-row-between">
                    <strong>{app.askedBy ? `${app.askedBy} asks: ` : ''}{app.toolName} ({approvalKind(app)})</strong>
                    <div className="gv-row">
                      {isFocused && <span className="gv-pill gv-pill-warn">From notification</span>}
                      <span className="gv-pill">{askerElsewhere(app) ?? state.sessions.find(({ id }) => id === app.sessionId)?.title ?? app.sessionId}</span>
                    </div>
                  </div>
                  {(!app.questions || beforeQuestions(app)) && <div>{app.summary}</div>}
                  <DeletedPaths id={app.id} deletes={app.deletes} />
                  {app.detail && app.detailKind && (
                    <div className="gv-muted" style={{ fontSize: 12 }}>{approvalDetailLabel(app.detailKind)}</div>
                  )}
                  {app.detail && <pre className="gv-code">{app.detail}</pre>}
                  {app.folder && <div className="gv-muted" style={{ fontSize: 12 }}>Folder: {app.folder}</div>}
                  {app.reason && <div className="gv-muted" style={{ fontSize: 12 }}>Reason: {app.reason}</div>}
                  <ApprovalNetwork approval={app} />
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
                      <button type="button" className="gv-btn" onClick={() => void resolveWorkApproval(app.id, app.sessionId, true, 'session')}>Approve for This Chat</button>
                    )}
                    {choices.includes('workspace') && (
                      <button type="button" className="gv-btn" onClick={() => void resolveWorkApproval(app.id, app.sessionId, true, 'workspace')}>Approve for This Project</button>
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
          {isEverythingHere && (
            <OutboxList
              list="cut-off"
              changes={state.listChanges?.undelivered}
              client={client}
              call={callWithStepUp}
              isConnected={state.connection === 'connected'}
              nameOfChat={(id) => state.sessions.find((s) => s.id === id)?.title}
              onNotify={onNotify}
            />
          )}
        </div>
      )}</Tab>

      <Tab id="fleet" shown={subTab}>{subTab === 'fleet' && (
        <div className="gv-dest-grid">
          <div className="gv-card">
            <strong>Chats ({listedChats(state).length})</strong>
            <ChatRows chats={listedChats(state)} onSelect={selectChat} />
          </div>
          <div className="gv-card">
            <strong>Agents at Work ({agentsAtWork.length})</strong>
            {agentsAtWork.map((n) => (
              <div key={n.id} className="gv-row-between" data-row={n.id}>
                <span>
                  {n.label} ({AGENT_WORDS[n.kind]})
                  {n.hostNodeId ? ` · on ${otherMachines.nameOf(n.hostNodeId)}` : ''}
                </span>
                <span className="gv-pill">{stateWords(fleetNodeStatus(state, n))}</span>
              </div>
            ))}
          </div>
        </div>
      )}</Tab>

      <Tab id="usage" shown={subTab}>{subTab === 'usage' && (
        <>
          <Suspense fallback={<div className="gv-card gv-muted">Loading the usage history…</div>}>
            <UsagePage machines={usageMachines} onOpenConversation={onOpenConversation} onNotify={onNotify} />
          </Suspense>
          {!mayCall(state.rights, 'support.bundle') ? null : !observeEnabled ? (
            <div className="gv-card">
              <strong>The file for support needs the module “Measurements”, which is switched off.</strong>
              <button type="button" className="gv-btn gv-btn-accent" onClick={() => void enableMod('mod-observe')}>
                Switch On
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
                      await saveFile('goodvibes-support-bundle.json', blob, onNotify, 'The file for support was saved.');
                    } catch (err) {
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      if (isRpcNotFound(err)) setObserveEnabled(false);
                      else notifyRpcErr(err);
                    }
                  }}
                >
                  <Download size={13} /> Save a File for Support
                </button>
              </div>
              <div className="gv-muted">Your version, system and usage of the last seven days. No chats, and no keys or passwords.</div>
            </div>
          )}
        </>
      )}</Tab>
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
