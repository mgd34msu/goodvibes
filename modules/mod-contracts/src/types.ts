import { homedir, userInfo } from 'node:os';
import { redactValue, type ExportRedactionContext } from '@goodvibes/redaction';
import type {
  AcceptancePolicySnapshot,
  ContractStakes,
  WorkspaceArtifactProof,
} from './evidence.ts';

/** `verifying` and `ready to take` are never stored: a contract is shown so while only checks are on, or none is and an attempt has passed. */
export type ContractStatus = 'draft' | 'running' | 'stopped' | 'verifying' | 'ready to take' | 'completed' | 'failed' | 'cancelled';
export type ContractTaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped';

export interface StructuredCriterion {
  readonly id: string;
  readonly text: string;
  readonly origin: 'initial' | 'owner';
  readonly disposition: 'judged' | 'retained';
  readonly status: 'unread' | 'met' | 'unmet';
}

export interface WorkContractRecord {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly goal: string;
  readonly criteria: readonly string[];
  readonly structuredCriteria: readonly StructuredCriterion[];
  readonly expectedArtifacts: readonly string[];
  readonly stakes: ContractStakes;
  readonly locked: boolean;
  readonly fixRounds: number;
  readonly maxFixRounds: number;
  readonly status: ContractStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ContractTaskRecord {
  readonly id: string;
  readonly contractId: string;
  readonly title: string;
  readonly dependsOn: readonly string[];
  readonly status: ContractTaskStatus;
  readonly sessionId?: string | undefined;
  readonly evidence?: string | undefined;
  readonly updatedAt: number;
}

/** `unclear`: the decision model is not sure, or with these stakes only the user decides. */
export type CriteriaCheck = 'met' | 'unclear' | 'unmet';

export interface ContractAttemptRecord {
  readonly id: string;
  readonly contractId: string;
  readonly label: string;
  readonly driverId: string;
  readonly model?: string | undefined;
  readonly sessionId?: string | undefined;
  /** The top of the worktree. */
  readonly worktreePath?: string | undefined;
  /** Where the project lies in the worktree, such as "packages/app". Not there when the project is the whole repository. */
  readonly projectFolder?: string | undefined;
  readonly branchName?: string | undefined;
  readonly verifiedHeadSha?: string | undefined;
  /** The start of the answer. */
  readonly summary: string;
  /** What it said at the end, or the error it ended with. */
  readonly answer?: string | undefined;
  readonly diffStat?: string | undefined;
  readonly unifiedDiff?: string | undefined;
  readonly verificationStatus: 'pending' | 'passed' | 'failed';
  readonly failureReason?: string | undefined;
  /** How it stands with the criteria of its contract. Missing when they were not judged. */
  readonly criteriaCheck?: CriteriaCheck | undefined;
  /** Why the decision model that is set gave no answer about them. */
  readonly criteriaError?: string | undefined;
  /** The user paused it, and it goes on when they resume it. */
  readonly isPaused?: true | undefined;
  /** It has ended, and its work is being checked or waits for that. */
  readonly isChecking?: true | undefined;
  readonly decisionId?: string | undefined;
  readonly winner: boolean;
  readonly createdAt: number;
}

export interface ContractWorktreeInfo {
  readonly worktreePath: string;
  readonly projectFolder?: string | undefined;
  readonly branchName: string;
  readonly baseRef?: string | undefined;
}

export interface ContractWorktreeDiff {
  readonly diffStat: string;
  readonly unifiedDiff: string;
  readonly touchedPaths?: readonly string[] | undefined;
  readonly headSha?: string | undefined;
  readonly clean?: boolean | undefined;
}

export interface ContractWorktreeMergeResult {
  readonly ok: boolean;
  readonly conflicted?: boolean | undefined;
  readonly conflictFiles?: readonly string[] | undefined;
  readonly error?: string | undefined;
  readonly mergeCommitSha?: string | undefined;
}

export interface ContractWorktreeVerification {
  readonly valid: boolean;
  readonly branch?: string | undefined;
  readonly headSha?: string | undefined;
  readonly clean?: boolean | undefined;
  readonly reason?: string | undefined;
}

export interface ContractWorktreeProvisioner {
  /** What a person has to do first before attempts can work in this project; undefined when it is ready. */
  readonly whatIsNeeded?: ((projectPath: string) => Promise<string | undefined>) | undefined;
  readonly createWorktree: (input: {
    readonly projectId: string;
    readonly projectPath: string;
    readonly contractId: string;
    readonly attemptId: string;
    readonly label: string;
  }) => Promise<ContractWorktreeInfo>;
  /** `touchedPaths` start at the top of the worktree. */
  readonly diffWorktree: (input: {
    readonly projectPath: string;
    readonly worktreePath: string;
    readonly branchName: string;
  }) => Promise<ContractWorktreeDiff>;
  readonly mergeWorktree: (input: {
    readonly projectPath: string;
    readonly worktreePath: string;
    readonly branchName: string;
    readonly contractId: string;
    readonly attemptId: string;
    readonly expectedHeadSha?: string | undefined;
  }) => Promise<ContractWorktreeMergeResult>;
  /** Removes the worktree with its branch. Without `force` it throws and removes nothing when files in it are in no commit or a session is at work in it. */
  readonly removeWorktree: (input: {
    readonly projectPath: string;
    readonly worktreePath: string;
    readonly branchName: string;
    readonly force: boolean;
    /** What its chat says after "because". */
    readonly because: string;
  }) => Promise<void>;
  readonly verifyWorktree?: ((input: {
    readonly projectPath: string;
    readonly worktreePath: string;
    readonly branchName: string;
  }) => Promise<ContractWorktreeVerification> | ContractWorktreeVerification) | undefined;
}

/** How far an attempt's session has got. One that is paused is still at work. */
export type AttemptSessionState =
  | { readonly at: 'work' }
  | { readonly at: 'interrupted' }
  | { readonly at: 'end'; readonly status: 'completed' | 'failed'; readonly content: string; readonly endedAt: number }
  | { readonly at: 'gone' };

/** What the daemon does with the sessions attempts work in. */
export interface ContractAttemptSessions {
  /** Settles once the daemon has started. */
  readonly ready: () => Promise<void>;
  readonly state: (sessionId: string) => AttemptSessionState;
  /** Lets a session go on with what a restart interrupted, or gives the reason why it doesn't. */
  readonly goOn: (sessionId: string) => string | undefined;
  readonly isPaused: (sessionId: string) => boolean;
  /** The session whose agent started this one: as a subagent, or for a step of a workflow. */
  readonly startedBy: (sessionId: string) => string | undefined;
  /** Ends what the session works on and waits until it has ended. False when it wasn't working. */
  readonly stop: (sessionId: string) => Promise<boolean>;
}

export interface ContractEngineOptions {
  readonly attemptSessions?: ContractAttemptSessions | undefined;
  readonly worktreeProvisioner?: ContractWorktreeProvisioner | undefined;
  readonly resolveProjectPath?: ((projectId: string) => string | undefined) | undefined;
  readonly getSessionProjectId?: ((sessionId: string) => string | undefined) | undefined;
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
}

export interface ContractVerificationSnapshot {
  readonly criteriaJson: string;
  readonly stakes: ContractStakes;
  readonly amendmentCount: number;
}

export interface PickWinnerResult {
  readonly ok: boolean;
  readonly merged?: boolean | undefined;
  readonly conflicted?: boolean | undefined;
  readonly conflictFiles?: readonly string[] | undefined;
  readonly error?: string | undefined;
  readonly mergeCommitSha?: string | undefined;
  /** The worktrees that were removed with their branches. */
  readonly cleanedWorktrees?: readonly string[] | undefined;
  /** What is left of the attempts and why, one text for each. */
  readonly keptWorktrees?: readonly string[] | undefined;
}

export interface ContractPostTurnInput {
  readonly sessionId: string;
  /** `paused`: the turn ended because the user paused it, and the work goes on when they resume it. */
  readonly status: 'completed' | 'cancelled' | 'failed' | 'paused';
  readonly content: string;
  readonly projectPath?: string | undefined;
}

export interface ContractCheckReceipt {
  readonly id: string;
  readonly contractId: string;
  readonly scope: 'unit' | 'group' | 'deliverable' | 'best-of-n' | 'final-answer' | 'citation';
  readonly targetId: string;
  readonly result: 'pass' | 'fail' | 'escalate';
  readonly policy: AcceptancePolicySnapshot;
  readonly decisionIds: readonly string[];
  readonly evidenceDigest?: string | undefined;
  readonly receipt: Record<string, unknown>;
  readonly createdAt: number;
}

export interface ContractAmendmentRecord {
  readonly id: string;
  readonly contractId: string;
  readonly instruction: string;
  readonly notes: readonly string[];
  readonly beforeCriteria: readonly StructuredCriterion[];
  readonly afterCriteria: readonly StructuredCriterion[];
  readonly createdAt: number;
}

export interface ContractProofRecord {
  readonly id: string;
  readonly contractId: string;
  readonly attemptId?: string | undefined;
  readonly workspaceRoot: string;
  readonly verifiedHeadSha?: string | undefined;
  readonly proof: WorkspaceArtifactProof;
  readonly decisionIds: readonly string[];
  readonly createdAt: number;
}

export interface RawContractRow {
  id: string;
  project_id: string;
  title: string;
  goal: string;
  criteria_json: string;
  criteria_structured_json: string | null;
  expected_artifacts_json: string | null;
  stakes: string | null;
  locked: number | null;
  fix_rounds: number | null;
  max_fix_rounds: number | null;
  status: string;
  created_at: number;
  updated_at: number;
}

export interface RawAttemptRow {
  id: string;
  contract_id: string;
  label: string;
  driver_id: string;
  model: string | null;
  session_id: string | null;
  worktree_path: string | null;
  project_folder: string | null;
  branch_name: string | null;
  verified_head_sha: string | null;
  summary: string;
  answer: string | null;
  diff_stat: string | null;
  unified_diff: string | null;
  verification_status: string | null;
  failure_reason: string | null;
  criteria_check: string | null;
  criteria_error: string | null;
  decision_id: string | null;
  winner: number;
  created_at: number;
}

export function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface ContractDetailRecord {
  readonly contract: WorkContractRecord;
  readonly tasks: ContractTaskRecord[];
  readonly attempts: ContractAttemptRecord[];
  readonly checks: ContractCheckReceipt[];
  readonly amendments: ContractAmendmentRecord[];
  readonly proofs: ContractProofRecord[];
}

export function toStructuredCriteria(criteria: readonly string[], existing?: string | null): StructuredCriterion[] {
  if (existing) {
    const parsed = safeParseJson<unknown>(existing, null);
    if (Array.isArray(parsed)) return parsed as StructuredCriterion[];
  }
  return criteria.map((text, idx) => ({
    id: `crit_${idx + 1}`,
    text,
    origin: 'initial',
    disposition: 'judged',
    status: 'unread',
  }));
}

export function rowToContract(r: RawContractRow): WorkContractRecord {
  const parsedCriteria = safeParseJson<unknown>(r.criteria_json, []);
  const criteria = Array.isArray(parsedCriteria)
    ? parsedCriteria.filter((x): x is string => typeof x === 'string')
    : [];
  const structuredCriteria = toStructuredCriteria(criteria, r.criteria_structured_json);
  const parsedExpected = safeParseJson<unknown>(r.expected_artifacts_json, []);
  const expectedArtifacts = Array.isArray(parsedExpected)
    ? parsedExpected.filter((x): x is string => typeof x === 'string')
    : [];
  return {
    id: r.id,
    projectId: r.project_id,
    title: r.title,
    goal: r.goal,
    criteria,
    structuredCriteria,
    expectedArtifacts,
    stakes: r.stakes === 'critical' ? 'critical' : 'high',
    locked: r.locked === 1,
    fixRounds: r.fix_rounds ?? 0,
    maxFixRounds: r.max_fix_rounds ?? 3,
    status: r.status as ContractStatus,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function rowToAttempt(a: RawAttemptRow): ContractAttemptRecord {
  return {
    id: a.id,
    contractId: a.contract_id,
    label: a.label,
    driverId: a.driver_id,
    ...(a.model !== null ? { model: a.model } : {}),
    ...(a.session_id !== null ? { sessionId: a.session_id } : {}),
    ...(a.worktree_path !== null ? { worktreePath: a.worktree_path } : {}),
    ...(a.project_folder !== null ? { projectFolder: a.project_folder } : {}),
    ...(a.branch_name !== null ? { branchName: a.branch_name } : {}),
    ...(a.verified_head_sha !== null ? { verifiedHeadSha: a.verified_head_sha } : {}),
    summary: a.summary,
    ...(a.answer !== null ? { answer: a.answer } : {}),
    ...(a.diff_stat !== null ? { diffStat: a.diff_stat } : {}),
    ...(a.unified_diff !== null ? { unifiedDiff: a.unified_diff } : {}),
    verificationStatus: (a.verification_status === 'passed' || a.verification_status === 'failed'
      ? a.verification_status
      : 'pending'),
    ...(a.failure_reason !== null ? { failureReason: a.failure_reason } : {}),
    ...(a.criteria_check !== null ? { criteriaCheck: a.criteria_check as CriteriaCheck } : {}),
    ...(a.criteria_error !== null ? { criteriaError: a.criteria_error } : {}),
    ...(a.decision_id !== null ? { decisionId: a.decision_id } : {}),
    winner: a.winner === 1,
    createdAt: a.created_at,
  };
}

/** An attempt that began and has no verdict yet. */
export interface OpenAttempt {
  readonly id: string;
  readonly contractId: string;
  /** Missing when the daemon stopped before the session was there. */
  readonly sessionId?: string | undefined;
  readonly worktreePath?: string | undefined;
  /** False for the ones an earlier version began. */
  readonly goesOn: boolean;
}

export const LAUNCHING_ATTEMPT = 'Launching attempt session...';

export interface AttemptPatch {
  readonly summary?: string | undefined;
  readonly answer?: string | undefined;
  readonly diffStat?: string | undefined;
  readonly unifiedDiff?: string | undefined;
  readonly worktreePath?: string | undefined;
  readonly projectFolder?: string | undefined;
  readonly branchName?: string | undefined;
  /** What was found at the last check goes with it. Only a check lets an attempt pass. */
  readonly verificationStatus?: 'pending' | 'failed' | undefined;
}

export interface BufferedPostTurn {
  readonly input: ContractPostTurnInput;
  readonly bufferedAt: number;
}

export const PENDING_LAUNCH_BUFFER_TTL_MS = 30_000;
export const MAX_PENDING_LAUNCH_BUFFERS = 64;

export function isTerminalContractStatus(status: string): boolean {
  return status === 'cancelled' || status === 'completed';
}

export function isFixRoundBudgetExhausted(
  status: string,
  fixRounds: number | null | undefined,
  maxFixRounds: number | null | undefined,
): boolean {
  const rounds = fixRounds ?? 0;
  const max = maxFixRounds ?? 3;
  return rounds > max || (rounds >= max && (max > 0 || status === 'failed'));
}

type CheckedAttempt = Pick<ContractAttemptRecord, 'verificationStatus' | 'criteriaCheck'>;

/** Whether an attempt can't be taken because it failed. When only the criteria are not met, the user may take it all the same. */
export const hasFailed = ({ verificationStatus, criteriaCheck }: CheckedAttempt): boolean => verificationStatus === 'failed' && criteriaCheck !== 'unmet';

/** Whether the files of an attempt were checked and are in order. */
export const isSound = (attempt: CheckedAttempt): boolean => attempt.verificationStatus !== 'pending' && !hasFailed(attempt);

/** A failed attempt gets no further verdict once the fix rounds are used up. One still at work, or one that can be taken, does. */
export function isPastFixing(
  contract: Pick<WorkContractRecord, 'status' | 'fixRounds' | 'maxFixRounds'>,
  attempt: CheckedAttempt | null | undefined,
): boolean {
  return (!attempt || hasFailed(attempt))
    && isFixRoundBudgetExhausted(contract.status, contract.fixRounds, contract.maxFixRounds);
}

/** A text the prompt names but does not hold, because it is long. */
export interface LongText {
  readonly name: string;
  readonly text: string;
  /** How an agent with GoodVibes' tools reads it. The others get it as a file. */
  readonly readWith: string;
}

export type ContractRunLauncherFn = (input: {
  readonly projectId: string;
  readonly title: string;
  readonly prompt: string;
  readonly longTexts?: readonly LongText[] | undefined;
  readonly driverId?: string | undefined;
  readonly model?: string | undefined;
  readonly cwd?: string | undefined;
  readonly worktree?: boolean | undefined;
  readonly worktreePath?: string | undefined;
  readonly branchName?: string | undefined;
  readonly contractId?: string | undefined;
  readonly attemptId?: string | undefined;
  readonly onSessionCreated?: ((sessionId: string) => void) | undefined;
}) => Promise<{ readonly sessionId: string }>;

export interface ContractDetailBundle {
  readonly contract: WorkContractRecord;
  readonly tasks: ContractTaskRecord[];
  readonly attempts: ContractAttemptRecord[];
  readonly checks: ContractCheckReceipt[];
  readonly amendments: ContractAmendmentRecord[];
  readonly proofs: ContractProofRecord[];
}

export function buildHostExportRedactionContext(): ExportRedactionContext {
  let currentUser: string | undefined;
  try {
    currentUser = userInfo().username;
  } catch {
    // ignore
  }
  return {
    homeDirectory: homedir(),
    ...(currentUser ? { userName: currentUser } : {}),
  };
}

function sanitizeProofsForPeer(proofs: readonly ContractProofRecord[]): ContractProofRecord[] {
  const ctx = buildHostExportRedactionContext();
  return proofs.map((prf) =>
    redactValue({ ...prf, workspaceRoot: '[workspace]' }, 'export', ctx) as ContractProofRecord,
  );
}

export function sanitizeAttemptsForPeer(attempts: readonly ContractAttemptRecord[]): ContractAttemptRecord[] {
  const ctx = buildHostExportRedactionContext();
  return attempts.map(({ worktreePath: _wt, ...rest }) => redactValue(rest, 'export', ctx) as ContractAttemptRecord);
}

export function sanitizeContractDetailForPeer(detail: ContractDetailBundle): ContractDetailBundle {
  const ctx = buildHostExportRedactionContext();
  return {
    contract: redactValue(detail.contract, 'export', ctx) as WorkContractRecord,
    tasks: redactValue(detail.tasks, 'export', ctx) as ContractTaskRecord[],
    attempts: sanitizeAttemptsForPeer(detail.attempts),
    checks: redactValue(detail.checks, 'export', ctx) as ContractCheckReceipt[],
    amendments: redactValue(detail.amendments, 'export', ctx) as ContractAmendmentRecord[],
    proofs: sanitizeProofsForPeer(detail.proofs),
  };
}
