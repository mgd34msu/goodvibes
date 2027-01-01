import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  AskedTooOftenError,
  BranchNotThereError,
  defineModule,
  firstChars,
  isBranchName,
  lastChars,
  projectAskedOrFrom,
  RefusedError,
  SignInNeededError,
  StartedFromSchema,
  unrefTimer,
  type GoodVibesModule,
  type ProjectResolver,
  type StartedFrom,
} from '@goodvibes/contracts';
import { importedHome, onceAfterImport, runSchemaMigrations } from '@goodvibes/kernel';
import { asItCounts, type FailedJobMeans, type RunOfCheck } from '@goodvibes/sandbox';
import { MOD_CI_WATCH_MIGRATIONS } from './migrations.ts';
import { GitHubForgeService, type GitHubCheckRun } from '@goodvibes/forge-github';
import type { ForgeAddresses, VcsContainmentOptions } from '@goodvibes/vcs-git';
import {
  fillInPush,
  findForge,
  findProjectWith,
  isFolderOf,
  readCommand,
  readRemoteUrls,
  remoteLeadsTo,
  resolveGitPushTarget,
  type DetectedCiPush,
  type ProjectFolder,
  type PushedRepository,
  type RepositoryPlace,
  type ResolvedGitPushTarget,
} from './auto-watch.ts';
import {
  mapForgejoStatusToCiCheck,
  mapGitLabStatusToCiCheck,
  MOD_CI_WATCH_OWNED_TABLES,
  gitLabPipelineName,
  publishCiWatchFleetEvent,
  registerCiWatchAbiHandlers,
  runOfForgejoStatus,
  runOfGitLabPipeline,
  verifyForgejoWebhookSignature,
} from './abi-routes.ts';
import { branchOf, isSameBranch, KnownCiFailures, runAddress, type CiBranch, type CiFailure } from './known-failures.ts';
import { LookRounds } from './poll-scheduler.ts';
import { CiPauses, type CiPause } from './rate-limit-pauses.ts';
import { PushWatch } from './push-detection.ts';
import { buildCiRepairPrompt, stripUntrustedLogControls, type CiRepairBrief } from './repair-prompt.ts';
import { failedJobsOf, noteFailures, noteRunsSince, parseFailedRuns, type FailedRun } from './reported-failures.ts';

export * from './auto-watch.ts';
export * from './known-failures.ts';
export * from './repair-prompt.ts';
export {
  gitLabPipelineName,
  mapForgejoStatusToCiCheck,
  mapGitLabStatusToCiCheck,
  MOD_CI_WATCH_OWNED_TABLES,
  runOfForgejoStatus,
  runOfGitLabPipeline,
  verifyForgejoWebhookSignature,
};

export type CiForgeKind = 'github' | 'gitlab' | 'forgejo';

export interface CiCheckRun extends GitHubCheckRun {
  readonly jobLogExcerpt?: string | undefined;
  /** The merge request that a GitLab pipeline runs for. Without it, it is one of the branch. */
  readonly mergeRequest?: number | undefined;
  /** The number of the first GitLab pipeline, for one that it or one of those has started. */
  readonly startedBy?: number | undefined;
  /** Its branch has been deleted, and nothing of it runs any more. Never stored. */
  readonly isLeftOver?: true | undefined;
}

/**
 * How the checks of a branch stand together. With the last three nothing runs any more and nothing is broken: a run
 * waits for the user, was canceled, or was given up by the forge.
 */
export type CiStatus = 'pending' | 'passing' | 'failing' | 'waiting' | 'canceled' | 'unfinished';

export interface CiWatchTarget {
  readonly id: string;
  readonly forge: CiForgeKind;
  readonly projectId?: string | undefined;
  readonly owner: string;
  readonly repo: string;
  readonly ref: string;
  readonly lastStatus: CiStatus;
  readonly failingChecks: readonly string[];
  readonly lastJobLogExcerpt?: string | undefined;
  readonly contractId?: string | undefined;
  readonly prNumber?: number | undefined;
  readonly autoRetire: boolean;
  readonly retiredAt?: number | undefined;
  /**
   * Why it has ended, when that isn't because everything has passed: the branch is gone, no check ever showed up, or the
   * user has stopped it, and can start it again.
   */
  readonly endedBy?: 'gone' | 'no-checks' | 'stopped' | undefined;
  readonly policyRevision: string;
  readonly maxRepairs: number;
  readonly repairAttempts: number;
  /** It failed again while an agent was still repairing the branch, and gets its repair when that one has ended. */
  readonly failureWaits?: boolean | undefined;
  /**
   * What is reported is the first thing heard since the watch came here in a backup. The failure may have been repaired
   * where the backup comes from, so the user is told and no repair begins by itself. Never stored.
   */
  readonly isFromBackup?: true | undefined;
  /** What is reported has waited for its repair, and the user has heard of it. Never stored. */
  readonly wasTold?: true | undefined;
  readonly updatedAt: number;
}

/** What a forge has to know to tell of a ref, watched or not. */
export type CiRef = Pick<CiWatchTarget, 'forge' | 'owner' | 'repo' | 'ref' | 'prNumber'>;

/** A watch as the lists show it. */
export interface CiWatchRow extends CiWatchTarget {
  /** Why the forge couldn't be asked the last time. */
  readonly lastError?: string | undefined;
}

/** What checks the latest commit of a watched ref. */
export type ForgeCheckFetcher = (target: CiWatchTarget) => Promise<readonly CiCheckRun[]>;

export interface CiWebhookCheckEvent {
  readonly forge: CiForgeKind;
  readonly owner: string;
  readonly repo: string;
  /** A branch, or the commit itself where the event names no branch. */
  readonly ref: string;
  /** More branches that have the commit. */
  readonly otherRefs?: readonly string[] | undefined;
  readonly commit?: string | undefined;
  /** The watches it is about, when `weighFailures` has found them. */
  readonly watches?: readonly string[] | undefined;
  readonly checks: readonly CiCheckRun[];
  readonly prNumber?: number | undefined;
  readonly projectId?: string | undefined;
  /**
   * When `true`, an omitted `projectId` only matches targets that also have no `projectId`.
   * When `event.projectId` is provided, it ALWAYS requires an exact match against `candidate.projectId`.
   */
  readonly strictProjectScope?: boolean | undefined;
  /**
   * Set to `true` only when `checks` represents a complete snapshot of all checks for the ref
   * (one suite or pipeline is not: others may still run). Partial/single-check webhooks leave this
   * false/omitted so a single fast passing job cannot prematurely auto-retire the watch.
   */
  readonly complete?: boolean | undefined;
  /** The GitLab pipeline it is about. Without it, a check with the name of a pipeline tells. */
  readonly pipeline?: CiWebhookPipeline | undefined;
}

/**
 * GitLab sends its events in any order. One about an older pipeline than the newest of that branch or merge request
 * no longer says anything about it.
 */
export interface CiWebhookPipeline {
  /** Its number, or that of the one above it when another pipeline of the project has started it. */
  readonly id: number;
  /** Started by another pipeline of the project: it belongs to that one and never takes its place. */
  readonly isChild?: boolean | undefined;
  /** The merge request it runs for. Those are counted apart from the pipelines of the branch. */
  readonly mergeRequest?: number | undefined;
}

/** Where a result comes from: the pipeline and the ref that GitLab's event gives for it. */
export interface PipelineOrigin {
  readonly ref: string;
  readonly pipeline: CiWebhookPipeline;
}

export interface CiFailureReport {
  readonly target: CiWatchTarget;
  readonly checks: readonly CiCheckRun[];
}

export interface CiCheckResult extends CiFailureReport {
  /** It fails, and this failure was not known yet. */
  readonly newlyFailing: boolean;
}

export class CiWatchValidationError extends Error {
  readonly code = 'INVALID_CI_WATCH_INPUT';
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'CiWatchValidationError';
  }
}

export function isCiWatchValidationError(err: unknown): err is CiWatchValidationError {
  return err instanceof CiWatchValidationError
    || (err instanceof Error && err.name === 'CiWatchValidationError');
}

/** A failed check that a webhook tells of. */
export interface ReportedFailure {
  readonly forge: CiForgeKind;
  readonly owner: string;
  readonly repo: string;
  readonly check: CiCheckRun;
  /** The check suite of GitHub Actions it belongs to. */
  readonly suiteId?: number | undefined;
  readonly endedAt?: string | undefined;
  /** The job of a GitLab pipeline that failed, with the commit whose configuration it goes by, when that is known. */
  readonly job?: { readonly name: string; readonly retries: number; readonly reason?: string | undefined; readonly commit?: string | undefined } | undefined;
}

export interface FailureVerdict {
  readonly means: FailedJobMeans;
  /** The run it belongs to, when the forge knows more of it than the event. */
  readonly run?: RunOfCheck | undefined;
}

export interface CiWatchServiceOptions {
  readonly forgeCheckFetcher?: ForgeCheckFetcher | undefined;
  /** Asks the forge whether a failed job was allowed to fail. */
  readonly meaningOfFailure?: ((failure: ReportedFailure) => Promise<FailureVerdict>) | undefined;
  /** Asks the forge which commit a ref is at. */
  readonly newestCommit?: ((at: CiRef) => Promise<string | undefined>) | undefined;
  /** Asks the forge for the main branch of a repository. */
  readonly mainBranch?: ((at: PushedRepository) => Promise<string | undefined>) | undefined;
  /**
   * Asks GitHub for a mark of each of these branches at once. It is another one as soon as something about its checks
   * has changed, and undefined for a branch that isn't there; one that is missing has to be looked at by itself.
   */
  readonly marksOfBranches?: ((owner: string, repo: string, branches: readonly string[]) => Promise<ReadonlyMap<string, string | undefined>>) | undefined;
  /** Stands for the server and the token that a forge is asked with now. A forge counts the requests of each token together. */
  readonly askerOf?: ((forge: CiForgeKind) => Promise<string>) | undefined;
  readonly onFailure?: ((target: CiWatchTarget, checks: readonly CiCheckRun[]) => Promise<void> | void) | undefined;
  readonly sessions?: CiRepairSessions | undefined;
  /** Where the forges are asked. Only what is pushed there is watched. */
  readonly forgeAddresses?: (() => ForgeAddresses) | undefined;
}

/** What is known where the repairing agents work. */
export interface CiRepairSessions {
  /** Whether an agent works in this session, here or on another machine, or is paused there. */
  readonly isAtWork: (sessionId: string) => boolean;
  /** Settles when `isAtWork` can tell after a start. */
  readonly ready: () => Promise<void>;
  /** The user has stopped a repair, which counts as an attempt nowhere. */
  readonly onStopped?: ((branch: CiBranch) => void) | undefined;
}

export type CiContinuationStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'revoked' | 'resolved';

/** How a repairing agent has ended; stopped is by the user. */
export type CiRepairEnd = Extract<CiContinuationStatus, 'completed' | 'failed' | 'stopped'>;

export interface CiContinuationRecord {
  readonly id: string;
  readonly watchId: string;
  readonly contractId?: string | undefined;
  readonly repo: string;
  readonly ref: string;
  readonly failingChecks: readonly string[];
  readonly sessionId?: string | undefined;
  readonly attemptNumber: number;
  readonly maxAttempts: number;
  readonly policyRevision: string;
  readonly status: CiContinuationStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface AddCiWatchOptions {
  readonly forge?: CiForgeKind | undefined;
  readonly projectId?: string | undefined;
  readonly contractId?: string | undefined;
  readonly prNumber?: number | undefined;
  readonly autoRetire?: boolean | undefined;
  readonly policyRevision?: string | undefined;
  readonly maxRepairs?: number | undefined;
}

export interface AutoMintOptions extends AddCiWatchOptions, VcsContainmentOptions {
  readonly resolveTarget?: ((cwd: string, detected: DetectedCiPush) => Promise<ResolvedGitPushTarget | null>) | undefined;
  /** The project of the folder that was pushed, when no project is named. */
  readonly projectOf?: ((pushedFolder: string) => string | undefined) | undefined;
  /** The branch another machine watches, which gave the repair of it to this one. */
  readonly watchedElsewhere?: CiBranch | undefined;
}

export interface AutoMintResult {
  readonly minted: boolean;
  readonly target?: CiWatchTarget | undefined;
  readonly reason?: string | undefined;
}

export interface BeginContinuationInput {
  readonly watchId: string;
  readonly failingChecks: readonly string[];
  readonly logs?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly contractGoal?: string | undefined;
  readonly acceptanceCriteria?: readonly string[] | undefined;
  readonly expectedPolicyRevision?: string | undefined;
}

export interface BeginContinuationResult {
  readonly allowed: boolean;
  readonly reason?: string | undefined;
  readonly continuation?: CiContinuationRecord | undefined;
  readonly repairPrompt?: string | undefined;
}

const SWITCHED_OFF = 'CI Watch was switched off meanwhile, or GoodVibes stopped.';
const PASSING_CONCLUSIONS = new Set(['success', 'skipped', 'neutral']);
const FAILING_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);
/** The ends that say nothing about the code, the one that the user can do something about first. */
const WITHOUT_RESULT: ReadonlyMap<string, CiStatus> = new Map([['action_required', 'waiting'], ['cancelled', 'canceled'], ['stale', 'unfinished']]);
const DEFAULT_MAX_REPAIRS = 3;
const MAX_RETAINED_CONTINUATIONS = 500;
const MAX_RETAINED_RETIRED_TARGETS = 200;
/** A commit that has had no checks for so long gets none, and one where all have passed for so long gets no more. */
const WAITS_FOR_CHECKS_MS = 24 * 60 * 60_000;
/** Where nothing changes, the forge is asked again after a quarter of the time that has gone by, or after this. */
const LONGEST_BETWEEN_LOOKS_MS = 6 * 60 * 60_000;
const MAX_CHECK_NAME_CHARS = 256;
const MAX_CHECK_STATUS_CHARS = 64;
const MAX_CHECK_URL_CHARS = 2_048;
const MAX_CHECK_LOG_INPUT_CHARS = 32_768;
const MAX_PIPELINE_GROUPS_PER_TARGET = 50;
const MIN_POLL_INTERVAL_MS = 10_000;
const MAX_POLL_INTERVAL_MS = 86_400_000;

const MAX_JOB_LOG_EXCERPT_CHARS = 6_000;

function sanitizeMaxRepairs(raw: number | undefined, strict = true): number {
  if (raw === undefined) return DEFAULT_MAX_REPAIRS;
  if (!Number.isFinite(raw)) {
    if (strict) {
      throw new Error(`Invalid maxRepairs: must be a finite integer between 0 and 20 (got ${String(raw)})`);
    }
    return DEFAULT_MAX_REPAIRS;
  }
  return Math.max(0, Math.min(Math.trunc(raw), 20));
}

function invokeOnFailure(
  cb: ((target: CiWatchTarget, checks: readonly CiCheckRun[]) => Promise<void> | void) | undefined,
  target: CiWatchTarget,
  checks: readonly CiCheckRun[],
  shouldRun?: () => boolean,
): void {
  if (!cb) return;
  void Promise.resolve().then(() => {
    if (shouldRun && !shouldRun()) return;
    return cb(target, checks);
  }).catch(() => {});
}

function parseForgeKind(raw: string | null | undefined): CiForgeKind {
  if (raw === 'gitlab' || raw === 'forgejo') return raw;
  return 'github';
}

const notWatched = (id: string): string => `Nothing is watched here under "${id}". It may have been removed.`;

function isPassedCheck(c: CiCheckRun): boolean {
  return c.status === 'completed' && c.conclusion !== null && PASSING_CONCLUSIONS.has(c.conclusion);
}

function isFailingCheck(c: CiCheckRun): boolean {
  if (c.conclusion === null) return false;
  if (c.status === 'completed') {
    return !PASSING_CONCLUSIONS.has(c.conclusion) && !WITHOUT_RESULT.has(c.conclusion);
  }
  return FAILING_CONCLUSIONS.has(c.conclusion);
}

/** Of all checks of a branch where none has failed. Undefined while one still runs. */
function statusWithoutResult(checks: readonly CiCheckRun[]): CiStatus | undefined {
  if (checks.some((c) => c.status !== 'completed' || c.conclusion === null)) return undefined;
  return [...WITHOUT_RESULT].find(([conclusion]) => checks.some((c) => c.conclusion === conclusion))?.[1];
}

function extractFailingJobLogExcerpt(checks: readonly CiCheckRun[]): string | undefined {
  const parts: string[] = [];
  let totalPreBounded = 0;
  const maxAggregateChars = MAX_JOB_LOG_EXCERPT_CHARS * 4;
  for (const c of checks) {
    if (!isFailingCheck(c) || !c.jobLogExcerpt) continue;
    const rawTrimmed = c.jobLogExcerpt.trim();
    if (!rawTrimmed) continue;
    const boundedRaw = rawTrimmed.length > MAX_CHECK_LOG_INPUT_CHARS
      ? firstChars(rawTrimmed, MAX_CHECK_LOG_INPUT_CHARS)
      : rawTrimmed;
    const trimmed = stripUntrustedLogControls(boundedRaw).trim();
    if (!trimmed) continue;
    const safeName = firstChars(stripUntrustedLogControls(c.name.slice(0, MAX_CHECK_NAME_CHARS * 2)), MAX_CHECK_NAME_CHARS);
    const entry = `[${safeName}]\n${trimmed}`;
    parts.push(entry);
    totalPreBounded += entry.length;
    if (totalPreBounded >= maxAggregateChars) break;
  }
  if (parts.length === 0) return undefined;
  const combined = parts.join('\n\n');
  if (combined.length <= MAX_JOB_LOG_EXCERPT_CHARS) return combined;
  const head = Math.floor(MAX_JOB_LOG_EXCERPT_CHARS * 0.4);
  const tail = MAX_JOB_LOG_EXCERPT_CHARS - head;
  const omitted = combined.length - MAX_JOB_LOG_EXCERPT_CHARS;
  return `${firstChars(combined, head)}\n... [${omitted} chars omitted] ...\n${lastChars(combined, tail)}`;
}

function safeParseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function validateRepoSlug(value: string, label: string, allowSubgroups = false): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256) {
    throw new CiWatchValidationError(`Invalid ${label}: "${value.slice(0, 80)}"`);
  }
  if (allowSubgroups) {
    const segments = trimmed.split('/');
    if (
      segments.length === 0
      || segments.length > 20
      || segments.some((seg) => !seg || seg === '.' || seg === '..' || !/^[a-zA-Z0-9._-]+$/.test(seg))
    ) {
      throw new CiWatchValidationError(`Invalid ${label}: "${value.slice(0, 80)}"`);
    }
    return trimmed;
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(trimmed) || trimmed === '.' || trimmed === '..') {
    throw new CiWatchValidationError(`Invalid ${label}: "${value.slice(0, 80)}"`);
  }
  return trimmed;
}

function validateWatchRef(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length > 256 || !isBranchName(trimmed)) {
    throw new CiWatchValidationError(`Invalid git ref: "${value.slice(0, 80)}"`);
  }
  return trimmed;
}

/** See `gitLabPipelineName`. */
const GITLAB_PIPELINE_CHECK_NAME_RE = /^Pipeline (\d+)$/;

/**
 * When a GitLab check fetcher returns historical pipelines, reduce to only the latest one
 * (highest numeric ID) of the branch and of each merge request, so older failed pipelines never permanently poison an
 * already-green branch into `'failing'`. The pipelines that such a one has started stay with it.
 */
export function selectLatestGitLabPipelineChecks(checks: readonly CiCheckRun[]): CiCheckRun[] {
  const newest = new Map<number | undefined, number>();
  for (const check of checks) {
    const id = check.startedBy ?? pipelineNumber(check.name);
    // Contains non-pipeline job checks; preserve the full snapshot untouched.
    if (id === undefined) return [...checks];
    newest.set(check.mergeRequest, Math.max(id, newest.get(check.mergeRequest) ?? 0));
  }
  return checks.filter((check) => newest.get(check.mergeRequest) === (check.startedBy ?? pipelineNumber(check.name)));
}

/** The number of the pipeline a check stands for, if it stands for a whole one. */
function pipelineNumber(checkName: string): number | undefined {
  const id = Number(GITLAB_PIPELINE_CHECK_NAME_RE.exec(checkName)?.[1]);
  return Number.isSafeInteger(id) ? id : undefined;
}

/** The newest pipeline among these checks. */
function newestPipelineOf(checks: readonly CiCheckRun[]): CiWebhookPipeline | undefined {
  const ids = checks.map((c) => pipelineNumber(c.name)).filter((id) => id !== undefined);
  return ids.length > 0 ? { id: Math.max(...ids) } : undefined;
}

const GITLAB_MERGE_REQUEST_REF_RE = /^refs\/merge-requests\/(\d+)\//;
const BRANCH_PIPELINES = 'branch';

/** What a pipeline is the newest of: the branch, or a merge request (`!7`). */
function pipelinesOf(ref: string, mergeRequest?: number): string {
  const id = mergeRequest ?? GITLAB_MERGE_REQUEST_REF_RE.exec(ref)?.[1];
  return id === undefined ? BRANCH_PIPELINES : `!${id}`;
}

function parseNewestPipelines(raw: string | null | undefined): ReadonlyMap<string, number> {
  if (!raw) return new Map();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return new Map();
    return new Map(Object.entries(parsed).filter((entry): entry is [string, number] => Number.isSafeInteger(entry[1])));
  } catch {
    return new Map();
  }
}

export function formatFailingCheckSummary(checks: readonly CiCheckRun[]): string {
  const failing = checks.filter(isFailingCheck);
  if (failing.length === 0) return '';
  return failing
    .map((c) => {
      const safeName = firstChars(stripUntrustedLogControls(c.name.slice(0, MAX_CHECK_NAME_CHARS * 2)), MAX_CHECK_NAME_CHARS);
      const safeUrl = c.detailsUrl ? stripUntrustedLogControls(c.detailsUrl.slice(0, MAX_CHECK_URL_CHARS * 2)).slice(0, MAX_CHECK_URL_CHARS) : '';
      const urlPart = safeUrl ? ` (${safeUrl})` : '';
      const excerptPart = c.jobLogExcerpt?.trim()
        ? `\n${firstChars(stripUntrustedLogControls(c.jobLogExcerpt.trim().slice(0, MAX_CHECK_LOG_INPUT_CHARS)), 1_000)}`
        : '';
      return `${safeName}: ${c.conclusion ?? c.status}${urlPart}${excerptPart}`;
    })
    .join('\n');
}

function sanitizeCheckRuns(rawChecks: readonly CiCheckRun[]): CiCheckRun[] {
  return rawChecks.map((c) => {
    const boundedName = c.name.length > MAX_CHECK_NAME_CHARS * 4 ? c.name.slice(0, MAX_CHECK_NAME_CHARS * 4) : c.name;
    const boundedUrl = c.detailsUrl !== undefined && c.detailsUrl.length > MAX_CHECK_URL_CHARS * 2
      ? c.detailsUrl.slice(0, MAX_CHECK_URL_CHARS * 2)
      : c.detailsUrl;
    const boundedLog = c.jobLogExcerpt !== undefined && c.jobLogExcerpt.length > MAX_CHECK_LOG_INPUT_CHARS * 2
      ? c.jobLogExcerpt.slice(0, MAX_CHECK_LOG_INPUT_CHARS * 2)
      : c.jobLogExcerpt;
    return {
      name: firstChars(stripUntrustedLogControls(boundedName), MAX_CHECK_NAME_CHARS),
      status: stripUntrustedLogControls(c.status.slice(0, MAX_CHECK_STATUS_CHARS * 2)).slice(0, MAX_CHECK_STATUS_CHARS),
      conclusion: c.conclusion !== null
        ? stripUntrustedLogControls(c.conclusion.slice(0, MAX_CHECK_STATUS_CHARS * 2)).slice(0, MAX_CHECK_STATUS_CHARS)
        : null,
      ...(boundedUrl !== undefined ? { detailsUrl: stripUntrustedLogControls(boundedUrl).slice(0, MAX_CHECK_URL_CHARS) } : {}),
      ...(boundedLog !== undefined ? { jobLogExcerpt: firstChars(stripUntrustedLogControls(boundedLog), MAX_CHECK_LOG_INPUT_CHARS) } : {}),
      ...(c.mergeRequest !== undefined ? { mergeRequest: c.mergeRequest } : {}),
      ...(c.startedBy !== undefined ? { startedBy: c.startedBy } : {}),
      ...(c.run ? { run: c.run } : {}),
      ...(c.commit !== undefined ? { commit: c.commit } : {}),
    };
  });
}

interface TargetDbRow {
  readonly _rowid?: number | undefined;
  readonly id: string;
  readonly forge: string | null;
  readonly project_id: string | null;
  readonly owner: string;
  readonly repo: string;
  readonly ref: string;
  readonly last_status: string;
  readonly failing_checks_json: string;
  readonly last_job_log_excerpt: string | null;
  readonly contract_id: string | null;
  readonly pr_number: number | null;
  readonly auto_retire: number;
  readonly retired_at: number | null;
  readonly policy_revision: string;
  readonly policy_revoked_at?: number | null | undefined;
  readonly max_repairs: number;
  readonly repair_attempts: number;
  readonly failure_waits: number;
  readonly updated_at: number;
  readonly newest_pipelines_json: string | null;
  readonly failed_runs_json: string | null;
  readonly waits_since: number | null;
  readonly was_there: number;
  readonly ended_by: string | null;
  readonly quiet_since: number | null;
  readonly quiet_seen: string | null;
  readonly untold_since: number | null;
  readonly passed_commit: string | null;
  readonly is_project_right: number;
}

interface ContinuationDbRow {
  readonly id: string;
  readonly watch_id: string;
  readonly contract_id: string | null;
  readonly repo: string;
  readonly ref: string;
  readonly failing_checks_json: string;
  readonly session_id: string | null;
  readonly attempt_number: number;
  readonly max_attempts: number;
  readonly policy_revision: string;
  readonly status: string;
  readonly created_at: number;
  readonly updated_at: number;
}

export class CiWatchService {
  private readonly targets = new Map<string, CiWatchTarget>();
  private readonly continuations = new Map<string, CiContinuationRecord>();
  private readonly targetMutationRevs = new Map<string, number>();
  /** The checks of a watch that webhooks have announced and that are not over yet. */
  private readonly stillRunning = new Map<string, ReadonlySet<string>>();
  private readonly targetCheckSeqs = new Map<string, number>();
  private readonly targetAppliedCheckSeqs = new Map<string, number>();
  private readonly targetRowOrders = new Map<string, number>();
  private readonly policyRevokedAtByTarget = new Map<string, number>();
  /** Per watch the newest GitLab pipeline of the branch and of each merge request, as far as known. */
  private readonly newestPipelines = new Map<string, ReadonlyMap<string, number>>();
  /** Per watch the runs whose failure is known, the oldest first. */
  private readonly failedRuns = new Map<string, readonly FailedRun[]>();
  /** Per watch the commit its branch was at when the forge was asked last. */
  private readonly newestCommits = new Map<string, string>();
  /** Per watch the commit that the last checks were of. */
  private readonly checkedCommits = new Map<string, string>();
  /** Per watch the commit where everything had passed, as long as nothing has failed since. */
  private readonly passedCommits = new Map<string, string>();
  /** Since when there have been no checks at all for the commit that a watch waits for, or since when all of them have passed. */
  private readonly waitsSince = new Map<string, number>();
  /** What the looks at a branch show again and again where nothing runs, and since when: the same failure, or no checks. */
  private readonly quiet = new Map<string, { readonly since: number; readonly seen: string }>();
  /** Per watch when the failure was found that the user is still to be told of. */
  private readonly untoldSince = new Map<string, number>();
  /** Those of them that nobody is at work on: GoodVibes ended before the user was told. */
  private readonly leftUntold = new Set<string>();
  /** The watches whose repair is about to begin for a failure that the user has heard of. Until then it is stored as one that waits. */
  private readonly repairSoon = new Set<string>();
  /** The watches whose project was named, pushed the branch, or was found to hold the repository. */
  private readonly hasRightProject = new Set<string>();
  /** The watches whose branch the forge has had. */
  private readonly wasThere = new Set<string>();
  /** Those whose branch it no longer had at the last look. It may have been deleted only to be pushed anew. */
  private readonly notThere = new Set<string>();
  /** Per watch when the forge has answered last. */
  private readonly lookedAt = new Map<string, number>();
  /**
   * Per watch the mark that its branch had when its checks were read, see `marksOfBranches`. GitHub's answers can be a
   * little apart, so the checks are read once more in the next round before the mark stands for them.
   */
  private readonly marks = new Map<string, { readonly mark: string; readonly isSettled: boolean }>();
  private nextTargetRowOrder = 1;
  private disposed = false;
  private stateGeneration = 0;

  /** Something else than a look has changed the watch: what a look under way finds is of before. */
  private bumpTargetMutationRev(id: string): number {
    const next = (this.targetMutationRevs.get(id) ?? 0) + 1;
    this.targetMutationRevs.set(id, next);
    this.marks.delete(id);
    this.notThere.delete(id);
    this.quiet.delete(id);
    return next;
  }

  private bumpTargetRowOrder(id: string): number {
    const next = this.nextTargetRowOrder;
    this.nextTargetRowOrder += 1;
    this.targetRowOrders.set(id, next);
    return next;
  }

  readonly knownFailures: KnownCiFailures;
  private readonly pauses: CiPauses;
  /** What `askerOf` has answered last, by forge. */
  private readonly askers = new Map<CiForgeKind, string>();
  /** Told of the commands that run, it watches what they push. */
  readonly pushes = new PushWatch<AutoMintOptions>(
    (push, folder, options) => this.autoMint(push, folder, options),
    () => this.forgeAddresses(),
    (repository, branch, commit) => this.isAtForge(repository, branch, commit),
  );
  /** Takes the failures that have waited for the end of a repair. */
  onHeldFailure: ((target: CiWatchTarget, checks: readonly CiCheckRun[]) => void) | undefined;
  /** Is told when a watch has ended or was removed. */
  onEnded: (() => void) | undefined;
  /** Is told of a new watch, of one that waits for the checks of another push, and when the user has stopped one or started it again. */
  onTurned: ((target: CiWatchTarget) => void) | undefined;
  /** The repairs that count here as attempts and were made by other machines or for another project, by watch, since the start. */
  private readonly countedElsewhere = new Map<string, number>();
  /** Why the last look at the forge failed, by watch. */
  private readonly lastErrors = new Map<string, string>();
  private readonly keptPerWatch: ReadonlyArray<{ delete(id: string): boolean; clear(): void }> = [
    this.targetMutationRevs,
    this.stillRunning,
    this.targetCheckSeqs,
    this.targetAppliedCheckSeqs,
    this.targetRowOrders,
    this.policyRevokedAtByTarget,
    this.newestPipelines,
    this.failedRuns,
    this.newestCommits,
    this.checkedCommits,
    this.passedCommits,
    this.waitsSince,
    this.quiet,
    this.untoldSince,
    this.leftUntold,
    this.repairSoon,
    this.hasRightProject,
    this.wasThere,
    this.notThere,
    this.lookedAt,
    this.marks,
    this.countedElsewhere,
    this.lastErrors,
  ];
  /** The watches whose forge is being asked after a repair. */
  private readonly lookedAfter = new Set<string>();
  /** When this home came here in a backup; 0 when it did not. */
  private readonly importedAt: number;

  constructor(
    private readonly github = new GitHubForgeService(),
    private readonly db?: Database,
    private readonly options?: CiWatchServiceOptions,
  ) {
    this.importedAt = this.db ? importedHome(this.db)?.at ?? 0 : 0;
    if (this.db) {
      const { db: stored } = this;
      this.ensureSchema(stored);
      onceAfterImport(stored, 'ci-watch', () => { stored.exec('UPDATE mod_ci_watch_targets SET failure_waits = 0, untold_since = NULL'); });
      this.loadFromDb(stored);
    }
    this.knownFailures = new KnownCiFailures(this.db);
    this.pauses = new CiPauses(this.db);
    void this.takeUpRepairs().catch(() => {});
  }

  private forgeAddresses(): ForgeAddresses {
    return this.options?.forgeAddresses?.() ?? {};
  }

  /** Where a repository is that a remote of this folder leads to. */
  forgeOf(folder: string, repository: RepositoryPlace): Promise<CiForgeKind | undefined> {
    return findForge(folder, repository, this.forgeAddresses());
  }

  /** `now` as it is reported; `before` is the last that was known of the watch. */
  asReported(now: CiWatchTarget, before = now): CiWatchTarget {
    return before.updatedAt <= this.importedAt ? { ...now, isFromBackup: true } : now;
  }

  /** After a start: a repair that is paused or works on another machine goes on, the others were cut off. */
  private async takeUpRepairs(): Promise<void> {
    const sessions = this.options?.sessions;
    const open = [...this.continuations.values()].filter((c) => c.status === 'running');
    if (sessions) await sessions.ready();
    if (this.disposed) return;
    for (const { id, sessionId, watchId } of open) {
      if (sessionId === undefined || !sessions?.isAtWork(sessionId)) this.completeContinuation(id, 'failed');
      // GoodVibes was killed before the repair had begun.
      if (sessionId === undefined) this.letFailureWait(watchId);
    }
    if (!sessions) return;
    for (const { id, failureWaits } of [...this.targets.values()]) if (failureWaits || this.leftUntold.has(id)) this.lookAfterRepair(id);
  }

  private ensureSchema(db: Database): void {
    runSchemaMigrations(db, 'mod-ci-watch', MOD_CI_WATCH_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
  }

  /** Those that the user has stopped are kept, as they can be started again. */
  private pruneRetiredTargets(): void {
    this.db?.query(`
      DELETE FROM mod_ci_watch_targets
      WHERE retired_at IS NOT NULL AND ended_by IS NOT 'stopped'
        AND id NOT IN (
          SELECT id FROM mod_ci_watch_targets
          WHERE retired_at IS NOT NULL AND ended_by IS NOT 'stopped'
          ORDER BY retired_at DESC, updated_at DESC, rowid DESC
          LIMIT ?
        )
    `).run(MAX_RETAINED_RETIRED_TARGETS);
    const retired = [...this.targets.values()]
      .filter((t) => t.retiredAt !== undefined && t.endedBy !== 'stopped')
      .sort((a, b) =>
        (b.retiredAt ?? b.updatedAt) - (a.retiredAt ?? a.updatedAt)
        || b.updatedAt - a.updatedAt
        || (this.targetRowOrders.get(b.id) ?? 0) - (this.targetRowOrders.get(a.id) ?? 0),
      );
    for (let i = MAX_RETAINED_RETIRED_TARGETS; i < retired.length; i += 1) {
      const removedId = retired[i]!.id;
      this.targets.delete(removedId);
      for (const kept of this.keptPerWatch) kept.delete(removedId);
    }
  }

  private loadFromDb(db: Database): void {
    this.pruneRetiredTargets();
    const activeRows = db.query<TargetDbRow, []>(
      'SELECT rowid AS _rowid, * FROM mod_ci_watch_targets WHERE retired_at IS NULL ORDER BY updated_at DESC, rowid DESC',
    ).all();
    const retiredRows = db.query<TargetDbRow, []>(
      'SELECT rowid AS _rowid, * FROM mod_ci_watch_targets WHERE retired_at IS NOT NULL ORDER BY retired_at DESC, updated_at DESC, rowid DESC',
    ).all();
    const rows = [...activeRows, ...retiredRows];
    for (const r of rows) {
      if (typeof r._rowid === 'number' && Number.isFinite(r._rowid)) {
        this.targetRowOrders.set(r.id, r._rowid);
        if (r._rowid >= this.nextTargetRowOrder) {
          this.nextTargetRowOrder = r._rowid + 1;
        }
      } else {
        this.bumpTargetRowOrder(r.id);
      }
      if (typeof r.policy_revoked_at === 'number' && Number.isFinite(r.policy_revoked_at)) {
        this.policyRevokedAtByTarget.set(r.id, r.policy_revoked_at);
      }
      this.newestPipelines.set(r.id, parseNewestPipelines(r.newest_pipelines_json));
      this.failedRuns.set(r.id, parseFailedRuns(r.failed_runs_json));
      if (r.passed_commit !== null) this.passedCommits.set(r.id, r.passed_commit);
      if (r.waits_since !== null) this.waitsSince.set(r.id, r.waits_since);
      if (r.quiet_since !== null) this.quiet.set(r.id, { since: r.quiet_since, seen: r.quiet_seen ?? '' });
      if (r.was_there !== 0) this.wasThere.add(r.id);
      if (r.is_project_right !== 0) this.hasRightProject.add(r.id);
      if (r.untold_since !== null) {
        this.untoldSince.set(r.id, r.untold_since);
        this.leftUntold.add(r.id);
      }
      this.targets.set(r.id, {
        id: r.id,
        forge: parseForgeKind(r.forge),
        ...(r.project_id !== null && r.project_id !== '' ? { projectId: r.project_id } : {}),
        owner: r.owner,
        repo: r.repo,
        ref: r.ref,
        lastStatus: r.last_status as CiWatchTarget['lastStatus'],
        failingChecks: safeParseStringArray(r.failing_checks_json),
        ...(r.last_job_log_excerpt !== null && r.last_job_log_excerpt !== '' ? { lastJobLogExcerpt: r.last_job_log_excerpt } : {}),
        ...(r.contract_id !== null ? { contractId: r.contract_id } : {}),
        ...(r.pr_number !== null ? { prNumber: r.pr_number } : {}),
        autoRetire: r.auto_retire !== 0,
        ...(r.retired_at !== null ? { retiredAt: r.retired_at } : {}),
        ...(r.ended_by === 'gone' || r.ended_by === 'no-checks' || r.ended_by === 'stopped' ? { endedBy: r.ended_by } : {}),
        policyRevision: r.policy_revision || 'v1',
        maxRepairs: sanitizeMaxRepairs(r.max_repairs, false),
        repairAttempts: Number.isFinite(r.repair_attempts) ? Math.max(0, Math.trunc(r.repair_attempts)) : 0,
        ...(r.failure_waits !== 0 ? { failureWaits: true } : {}),
        updatedAt: r.updated_at,
      });
    }
    // Load all previously-running continuations, which `takeUpRepairs` looks after,
    // plus up to MAX_RETAINED_CONTINUATIONS terminal continuations.
    const runningRows = db.query<ContinuationDbRow, []>(
      "SELECT * FROM mod_ci_continuations WHERE status = 'running' ORDER BY created_at DESC, rowid DESC",
    ).all();
    const terminalRows = db.query<ContinuationDbRow, [number]>(
      "SELECT * FROM mod_ci_continuations WHERE status != 'running' ORDER BY created_at DESC, rowid DESC LIMIT ?",
    ).all(MAX_RETAINED_CONTINUATIONS);
    for (const c of [...terminalRows.reverse(), ...runningRows.reverse()]) {
      const mapped = this.mapContinuationRow(c);
      this.continuations.set(mapped.id, mapped);
    }
  }

  private mapContinuationRow(c: ContinuationDbRow): CiContinuationRecord {
    return {
      id: c.id,
      watchId: c.watch_id,
      ...(c.contract_id !== null ? { contractId: c.contract_id } : {}),
      repo: c.repo,
      ref: c.ref,
      failingChecks: safeParseStringArray(c.failing_checks_json),
      ...(c.session_id !== null ? { sessionId: c.session_id } : {}),
      attemptNumber: c.attempt_number,
      maxAttempts: c.max_attempts,
      policyRevision: c.policy_revision,
      status: c.status as CiContinuationStatus,
      createdAt: c.created_at,
      updatedAt: c.updated_at,
    };
  }

  private persist(target: CiWatchTarget): void {
    this.bumpTargetRowOrder(target.id);
    const newestPipelines = this.newestPipelines.get(target.id);
    const failedRuns = this.failedRuns.get(target.id);
    const quiet = this.quiet.get(target.id);
    // There is nothing left to tell.
    if (target.lastStatus !== 'failing' || target.retiredAt !== undefined) this.settleUntold(target.id);
    this.db?.query(`
      INSERT OR REPLACE INTO mod_ci_watch_targets
      (id, forge, project_id, owner, repo, ref, last_status, failing_checks_json, last_job_log_excerpt, contract_id, pr_number, auto_retire, retired_at, policy_revision, policy_revoked_at, max_repairs, repair_attempts, failure_waits, updated_at, newest_pipelines_json, failed_runs_json, waits_since, was_there, ended_by, quiet_since, quiet_seen, untold_since, passed_commit, is_project_right)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      target.id,
      target.forge,
      target.projectId ?? null,
      target.owner,
      target.repo,
      target.ref,
      target.lastStatus,
      JSON.stringify(target.failingChecks),
      target.lastJobLogExcerpt ?? null,
      target.contractId ?? null,
      target.prNumber ?? null,
      target.autoRetire ? 1 : 0,
      target.retiredAt ?? null,
      target.policyRevision,
      this.policyRevokedAtByTarget.get(target.id) ?? null,
      target.maxRepairs,
      target.repairAttempts,
      target.failureWaits || (this.repairSoon.has(target.id) && target.lastStatus === 'failing') ? 1 : 0,
      target.updatedAt,
      newestPipelines?.size ? JSON.stringify(Object.fromEntries(newestPipelines)) : null,
      failedRuns?.length ? JSON.stringify(failedRuns) : null,
      this.waitsSince.get(target.id) ?? null,
      this.wasThere.has(target.id) ? 1 : 0,
      target.endedBy ?? null,
      quiet?.since ?? null,
      quiet?.seen ?? null,
      this.untoldSince.get(target.id) ?? null,
      this.passedCommits.get(target.id) ?? null,
      this.hasRightProject.has(target.id) ? 1 : 0,
    );
    if (target.retiredAt !== undefined) {
      this.pruneRetiredTargets();
      this.onEnded?.();
    }
  }

  private persistContinuation(rec: CiContinuationRecord): void {
    this.db?.query(`
      INSERT INTO mod_ci_continuations
      (id, watch_id, contract_id, repo, ref, failing_checks_json, session_id, attempt_number, max_attempts, policy_revision, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        session_id = excluded.session_id,
        updated_at = excluded.updated_at,
        failing_checks_json = excluded.failing_checks_json
    `).run(
      rec.id,
      rec.watchId,
      rec.contractId ?? null,
      rec.repo,
      rec.ref,
      JSON.stringify(rec.failingChecks),
      rec.sessionId ?? null,
      rec.attemptNumber,
      rec.maxAttempts,
      rec.policyRevision,
      rec.status,
      rec.createdAt,
      rec.updatedAt,
    );
    // Never evict active `'running'` continuations when pruning history: only prune terminal rows
    // so policy-change revocations and per-watch concurrency locks can never be bypassed under load.
    this.db?.query(`
      DELETE FROM mod_ci_continuations
      WHERE status != 'running'
        AND id NOT IN (
          SELECT id FROM mod_ci_continuations
          WHERE status != 'running'
          ORDER BY created_at DESC, rowid DESC
          LIMIT ?
        )
    `).run(MAX_RETAINED_CONTINUATIONS);
    let terminalCount = 0;
    for (const cont of this.continuations.values()) {
      if (cont.status !== 'running') terminalCount += 1;
    }
    if (terminalCount > MAX_RETAINED_CONTINUATIONS) {
      for (const [cid, cont] of this.continuations.entries()) {
        if (cont.status === 'running') continue;
        this.continuations.delete(cid);
        terminalCount -= 1;
        if (terminalCount <= MAX_RETAINED_CONTINUATIONS) break;
      }
    }
  }

  /** The running watch of this branch for the project, or one without a project, which then is for this one. */
  private runningFor(branch: CiBranch, projectId: string | undefined): CiWatchTarget | undefined {
    const running = this.list().filter((t) => isSameBranch(branchOf(t), branch)
      && (projectId === undefined || t.projectId === undefined || t.projectId === projectId));
    const found = running.find((t) => t.projectId === projectId) ?? running.find((t) => t.projectId === undefined) ?? running[0];
    return found && projectId !== undefined ? this.giveProject(found, projectId) : found;
  }

  /** The branch is looked at again at once, and the time for its checks to come begins anew. What a look under way finds is of before. */
  private expectAnew(id: string): void {
    this.bumpTargetMutationRev(id);
    this.waitsSince.set(id, Date.now());
    this.lookedAt.delete(id);
  }

  /** The user asks for a branch that is watched already. A failure that no agent is at work on is told and repaired like that of a new watch. */
  private takeUpAgain(watched: CiWatchTarget, asked: AddCiWatchOptions | undefined): CiWatchTarget {
    const { id } = watched;
    this.expectAnew(id);
    if (asked?.policyRevision !== undefined && asked.policyRevision.trim() !== watched.policyRevision) {
      this.revokeContinuationsForPolicyChange(id, asked.policyRevision);
    }
    const isLeft = watched.lastStatus === 'failing' && !this.repairAtWork(id);
    if (isLeft) for (const kept of [this.failedRuns, this.countedElsewhere]) kept.delete(id);
    const { lastJobLogExcerpt, failureWaits, ...rest } = this.targets.get(id) ?? watched;
    const target: CiWatchTarget = {
      ...rest,
      ...(isLeft
        ? { lastStatus: 'pending', failingChecks: [], repairAttempts: 0 }
        : { ...(lastJobLogExcerpt !== undefined ? { lastJobLogExcerpt } : {}), ...(failureWaits ? { failureWaits } : {}) }),
      ...(asked?.contractId?.trim() ? { contractId: asked.contractId.trim() } : {}),
      ...(asked?.prNumber !== undefined ? { prNumber: asked.prNumber } : {}),
      ...(asked?.autoRetire !== undefined ? { autoRetire: asked.autoRetire } : {}),
      ...(asked?.maxRepairs !== undefined ? { maxRepairs: sanitizeMaxRepairs(asked.maxRepairs, true) } : {}),
      updatedAt: Date.now(),
    };
    this.targets.set(id, target);
    this.persist(target);
    this.onTurned?.(target);
    return target;
  }

  /** Watches a branch. One that is watched for the same project already stays the only one. */
  /** The branch that is meant when none is named. */
  async mainBranchOf(named: RepositoryPlace, forge: CiForgeKind = 'github'): Promise<string> {
    const at: PushedRepository = { forge, owner: validateRepoSlug(named.owner, 'owner', forge === 'gitlab'), repo: validateRepoSlug(named.repo, 'repo') };
    const branch = await this.ask(forge, async () => this.options?.mainBranch?.(at));
    if (branch !== undefined) return branch;
    throw new CiWatchValidationError(`No main branch is known for ${at.owner}/${at.repo}. Name the branch to watch.`);
  }

  add(owner: string, repo: string, ref: string, opts?: AddCiWatchOptions): CiWatchTarget {
    if (this.disposed) {
      throw new Error(SWITCHED_OFF);
    }
    const forge: CiForgeKind = parseForgeKind(opts?.forge);
    const safeOwner = validateRepoSlug(owner, 'owner', forge === 'gitlab');
    const safeRepo = validateRepoSlug(repo, 'repo');
    const safeRef = validateWatchRef(ref);
    const projectId = opts?.projectId?.trim() || undefined;
    if (projectId !== undefined && projectId.length > 256) {
      throw new Error('Invalid projectId: exceeds maximum length (256)');
    }
    const contractId = opts?.contractId?.trim() || undefined;
    if (contractId !== undefined && contractId.length > 256) {
      throw new Error('Invalid contractId: exceeds maximum length (256)');
    }
    const policyRevision = (opts?.policyRevision ?? 'v1').trim();
    if (!policyRevision || policyRevision.length > 128) {
      throw new Error('Invalid policyRevision: must be 1-128 characters');
    }
    const maxRepairs = sanitizeMaxRepairs(opts?.maxRepairs, true);
    if (opts?.prNumber !== undefined && (!Number.isInteger(opts.prNumber) || opts.prNumber <= 0)) {
      throw new Error('Invalid prNumber: must be a positive integer');
    }
    const watched = this.runningFor({ forge, repo: `${safeOwner}/${safeRepo}`, ref: safeRef }, projectId);
    if (watched) return this.takeUpAgain(watched, opts);
    const id = `ci_${randomUUID().slice(0, 10)}`;
    const target: CiWatchTarget = {
      id,
      forge,
      ...(projectId !== undefined ? { projectId } : {}),
      owner: safeOwner,
      repo: safeRepo,
      ref: safeRef,
      lastStatus: 'pending',
      failingChecks: [],
      ...(contractId !== undefined ? { contractId } : {}),
      ...(opts?.prNumber !== undefined ? { prNumber: opts.prNumber } : {}),
      autoRetire: opts?.autoRetire ?? true,
      policyRevision,
      maxRepairs,
      repairAttempts: 0,
      updatedAt: Date.now(),
    };
    this.targets.set(id, target);
    if (projectId !== undefined) this.hasRightProject.add(id);
    this.bumpTargetMutationRev(id);
    this.waitsSince.set(id, target.updatedAt);
    this.persist(target);
    this.onTurned?.(target);
    return target;
  }

  /** Watches what the words of a command push, or the branch of the pull request that they make. The answer is about one of them. */
  async autoMintFromCommand(command: string, cwd: string, opts?: AutoMintOptions): Promise<AutoMintResult> {
    const results: AutoMintResult[] = [];
    for (const push of readCommand(command, cwd, this.forgeAddresses()).pushes) {
      const meant = opts?.resolveTarget ? push : await fillInPush(cwd, push, opts);
      if (meant) results.push(await this.autoMint(meant, cwd, opts));
    }
    return results.find(({ minted }) => minted) ?? results[0] ?? { minted: false, reason: 'Command is not a push or PR creation' };
  }

  /** Watches the branch that was pushed from this folder. One that is watched already waits for its checks again. */
  async autoMint(detected: DetectedCiPush, cwd: string, opts?: AutoMintOptions): Promise<AutoMintResult> {
    if (this.disposed) {
      return { minted: false, reason: SWITCHED_OFF };
    }
    const gen = this.stateGeneration;
    const resolved = opts?.resolveTarget
      ? await opts.resolveTarget(cwd, detected)
      : await resolveGitPushTarget(cwd, detected, opts, this.forgeAddresses());
    if (!resolved || (opts?.forge !== undefined && resolved.forge !== opts.forge)) {
      return { minted: false, reason: 'The push did not go to a branch whose checks can be watched' };
    }
    const { forge } = resolved;
    const isSignedIn = forge === 'github' || await this.isSignedIn(forge);
    if (this.disposed || gen !== this.stateGeneration) {
      return { minted: false, reason: SWITCHED_OFF };
    }
    if (!isSignedIn) return { minted: false, reason: `There is no sign-in for ${forge} yet` };
    const requestedProjectId = opts?.projectId?.trim() || opts?.projectOf?.(resolved.repoDir) || undefined;
    const branch = branchOf(resolved);
    const existing = this.runningFor(branch, requestedProjectId);
    if (existing) {
      this.expectAnew(existing.id);
      // Re-arm status to 'pending' on a new push so a follow-up failure on repair fix #1 fires attempt #2
      // Also clear any stale lastJobLogExcerpt from a prior failing commit.
      if (existing.lastStatus !== 'pending' || existing.lastJobLogExcerpt !== undefined) {
        const { lastJobLogExcerpt: _droppedExcerpt, failureWaits: _decidedByNewRun, ...baseExisting } = existing;
        const rearmed: CiWatchTarget = {
          ...baseExisting,
          lastStatus: 'pending',
          failingChecks: [],
          updatedAt: Date.now(),
        };
        this.targets.set(existing.id, rearmed);
        this.persist(rearmed);
        this.onTurned?.(rearmed);
        return { minted: false, target: rearmed, reason: 'Active watch re-armed for new push' };
      }
      this.persist(existing);
      return { minted: false, target: existing, reason: 'Active watch already exists for this ref' };
    }
    if (opts?.watchedElsewhere && isSameBranch(opts.watchedElsewhere, branch)) {
      return { minted: false, reason: 'Another machine watches this ref' };
    }
    const target = this.add(resolved.owner, resolved.repo, resolved.ref, {
      ...opts,
      forge,
      projectId: requestedProjectId,
      autoRetire: opts?.autoRetire ?? true,
    });
    return { minted: true, target };
  }

  private giveProject({ projectId: _before, ...target }: CiWatchTarget, projectId: string | undefined): CiWatchTarget {
    const updated: CiWatchTarget = { ...target, ...(projectId !== undefined ? { projectId } : {}) };
    if (projectId === undefined) this.hasRightProject.delete(target.id);
    else this.hasRightProject.add(target.id);
    this.targets.set(target.id, updated);
    this.persist(updated);
    return updated;
  }

  /** Give each running watch that has no project yet the project that holds its repository. */
  async assignProjects(projects: readonly ProjectFolder[]): Promise<void> {
    const without = (): CiWatchTarget[] => this.list().filter((t) => t.projectId === undefined);
    for (const project of projects) {
      if (this.disposed || without().length === 0) return;
      const remotes = await readRemoteUrls(project.path);
      if (this.disposed) return;
      for (const target of without()) {
        if (remotes.some((url) => remoteLeadsTo(url, target.owner, target.repo))) this.giveProject(target, project.id);
      }
    }
  }

  /** The project where a failure of a watched branch is repaired: it holds the repository. Where none does, the user is only told. */
  async projectOf(id: string, projects: readonly ProjectFolder[]): Promise<string | undefined> {
    const target = this.targets.get(id);
    if (!target || this.hasRightProject.has(id)) return target?.projectId;
    const own = projects.find((project) => project.id === target.projectId);
    const found = await findProjectWith(target, own ? [own, ...projects.filter((project) => project !== own)] : projects);
    const latest = this.targets.get(id);
    if (!this.disposed && latest && latest.projectId === target.projectId) this.giveProject(latest, found);
    return found;
  }

  list(includeRetired = false): CiWatchTarget[] {
    const all = [...this.targets.values()];
    return includeRetired ? all : all.filter((t) => t.retiredAt === undefined);
  }

  /** Whether to look at a branch by itself now. Where nothing changes that happens less and less often. */
  isDue(id: string, now = Date.now()): boolean {
    const quiet = this.quiet.get(id);
    const lookedAt = this.lookedAt.get(id);
    if (!quiet || lookedAt === undefined || lookedAt > now || this.notThere.has(id)) return true;
    return now - lookedAt >= Math.min((now - quiet.since) / 4, LONGEST_BETWEEN_LOOKS_MS);
  }

  /** What to look at now, those together that one question to GitHub is enough for. With that one the quiet branches cost nothing more. */
  dueTogether(isLeftOut: (target: CiWatchTarget) => boolean): ReadonlyArray<readonly CiWatchTarget[]> {
    const groups = new Map<string, CiWatchTarget[]>();
    for (const target of this.list()) {
      if (isLeftOut(target)) continue;
      const key = target.forge === 'github' && this.options?.marksOfBranches ? `${target.owner}/${target.repo}` : target.id;
      const group = groups.get(key);
      if (group) group.push(target);
      else groups.set(key, [target]);
    }
    return [...groups.values()].filter((group) => group.some(({ id }) => this.isDue(id) || (group.length > 1 && this.marks.has(id))));
  }

  /** Somebody looks at the list: from now on the branches where nothing has changed are looked at as often as the others. */
  listOpened(): void {
    this.quiet.clear();
  }

  /** GitLab and Forgejo tell nothing without a sign-in, so what is pushed there isn't watched by itself before there is one. */
  private async isSignedIn(forge: CiForgeKind): Promise<boolean> {
    try {
      await this.options?.askerOf?.(forge);
      return true;
    } catch (err) {
      return !(err instanceof SignInNeededError);
    }
  }

  private async askerOf(forge: CiForgeKind): Promise<string> {
    // Without a usable token nothing is asked anyway, and the question itself says why.
    const asker = await this.options?.askerOf?.(forge).catch(() => undefined) ?? forge;
    const before = this.askers.get(forge);
    this.askers.set(forge, asker);
    // With another token or another server there may be more to see.
    if (before !== undefined && before !== asker) for (const target of this.list()) if (target.forge === forge) this.lookedAt.delete(target.id);
    return asker;
  }

  /** Every question to a forge goes through here. `isAnswer` tells whether it was asked and has answered. */
  private async ask<T>(forge: CiForgeKind, question: () => Promise<T>, isAnswer: (answer: T) => boolean = () => true): Promise<T> {
    return this.pauses.ask(await this.askerOf(forge), question, isAnswer);
  }

  /** The forges with running watches that are not asked now, since they were asked too often. */
  async pausedForges(): Promise<ReadonlyMap<CiForgeKind, CiPause>> {
    const forges = [...new Set(this.list().map(({ forge }) => forge))];
    const pauses = await Promise.all(forges.map(async (forge) => [forge, this.pauses.of(await this.askerOf(forge))] as const));
    return new Map(pauses.flatMap(([forge, pause]) => (pause ? [[forge, pause] as const] : [])));
  }

  /** The marks of these branches of one repository, as far as GitHub tells them. */
  async marksOf(targets: readonly CiRef[]): Promise<ReadonlyMap<string, string | undefined>> {
    const [first] = targets;
    const marksOfBranches = this.options?.marksOfBranches;
    if (!first || !marksOfBranches) return new Map();
    const branches = [...new Set(targets.map(({ ref }) => ref))];
    return this.ask('github', () => marksOfBranches(first.owner, first.repo, branches), ({ size }) => size > 0)
      .catch(() => new Map<string, string | undefined>());
  }

  /** Whether a branch is at this commit; without one, whether it is there. Undefined when the forge doesn't tell. */
  private async isAtForge({ forge, owner, repo }: PushedRepository, ref: string, commit: string | undefined): Promise<boolean | undefined> {
    const at: CiRef = { forge, owner, repo, ref };
    const newest = await this.ask(forge, async () => this.options?.newestCommit?.(at), (answer) => answer !== undefined).catch(() => undefined);
    if (newest !== undefined) return commit === undefined || newest.startsWith(commit);
    if (forge !== 'github') return undefined;
    const marks = await this.marksOf([at]);
    return marks.has(ref) && marks.get(ref) === undefined ? false : undefined;
  }

  /** Whether to look at a branch by itself, with the marks of its repository known. */
  hasToBeLookedAt({ id, ref }: CiWatchTarget, marks: ReadonlyMap<string, string | undefined>): boolean {
    // Told as not there, it is looked at once more if it was there before.
    return marks.get(ref) !== undefined || (marks.has(ref) && this.marks.has(id)) || this.isDue(id);
  }

  /** The watch as it was looked at just now, if nothing about its checks has changed since they were read. */
  isAsBefore(id: string, mark: string): CiWatchTarget | undefined {
    const target = this.targets.get(id);
    const known = this.marks.get(id);
    if (!target || target.retiredAt !== undefined || known?.mark !== mark || !known.isSettled) return undefined;
    const now = Date.now();
    if (target.autoRetire && this.hasWaitedLong(id, now)) return undefined;
    const seen: CiWatchTarget = { ...target, updatedAt: now };
    this.targets.set(id, seen);
    this.lookedAt.set(id, now);
    this.lastErrors.delete(id);
    this.notThere.delete(id);
    return seen;
  }

  /** Ends a watch. Where everything had passed, such as before a merge that deletes the branch, that stays the reason. */
  private endFor(endedBy: 'gone' | 'no-checks', target: CiWatchTarget): CiWatchTarget {
    const now = Date.now();
    const { failureWaits: _nothingToRepair, ...rest } = target;
    const ended: CiWatchTarget = { ...rest, ...(target.lastStatus === 'passing' ? {} : { endedBy }), retiredAt: now, updatedAt: now };
    this.targets.set(target.id, ended);
    this.lastErrors.delete(target.id);
    this.persist(ended);
    return ended;
  }

  /** The user stops a watch, and can start it again. */
  stop(id: string): void {
    const target = this.targets.get(id);
    if (this.disposed || !target || target.retiredAt !== undefined) return;
    const { failureWaits: _nothingToRepair, ...rest } = target;
    const stopped: CiWatchTarget = { ...rest, endedBy: 'stopped', retiredAt: Date.now() };
    this.targets.set(id, stopped);
    this.lastErrors.delete(id);
    this.persist(stopped);
    this.onTurned?.(stopped);
  }

  /** The user starts a watch that was stopped. If the branch is watched anew since, that one stays the only one. */
  startAgain(id: string): void {
    const target = this.targets.get(id);
    if (this.disposed || target?.endedBy !== 'stopped') return;
    const { endedBy: _stopped, retiredAt: _since, ...rest } = target;
    if (this.list().some((t) => isSameBranch(branchOf(t), branchOf(rest)) && t.projectId === rest.projectId)) {
      this.remove(id);
      return;
    }
    this.bumpTargetMutationRev(id);
    this.lookedAt.delete(id);
    // The time for the first checks to show up counts from now on.
    if (this.waitsSince.has(id)) this.waitsSince.set(id, Date.now());
    this.targets.set(id, rest);
    this.persist(rest);
    this.onTurned?.(rest);
  }

  /** The forge doesn't have the branch. Whoever deletes one may push it anew, so the watch ends when that is so at the next look too. */
  private noteNotThere(target: CiWatchTarget): CiWatchTarget | undefined {
    const { id } = target;
    if (this.wasThere.has(id)) {
      if (this.notThere.has(id)) return this.endFor('gone', target);
      this.notThere.add(id);
    } else if (target.autoRetire && this.hasWaitedLong(id, Date.now())) {
      return this.endFor('no-checks', target);
    } else if (!this.waitsSince.has(id) || !this.quiet.has(id)) {
      const now = Date.now();
      if (!this.waitsSince.has(id)) this.waitsSince.set(id, now);
      if (!this.quiet.has(id)) this.quiet.set(id, { since: now, seen: '' });
      this.persist(target);
    }
    return undefined;
  }

  /** Notes since when a branch where nothing runs shows the same. */
  private noteQuiet(id: string, checks: readonly CiCheckRun[], status: CiWatchTarget['lastStatus'], now: number): void {
    if (checks.length > 0 && status === 'pending') {
      this.quiet.delete(id);
      return;
    }
    const seen = Bun.hash(JSON.stringify(checks.map((check) => JSON.stringify([check.name, check.status, check.conclusion, check.run, check.commit])).sort())).toString(36);
    if (this.quiet.get(id)?.seen !== seen) this.quiet.set(id, { since: now, seen });
  }

  private hasWaitedLong(id: string, now: number): boolean {
    return now - (this.waitsSince.get(id) ?? now) >= WAITS_FOR_CHECKS_MS;
  }

  rows(includeRetired?: boolean): CiWatchRow[] {
    return this.list(includeRetired).map((target) => {
      const lastError = this.lastErrors.get(target.id);
      return lastError === undefined || target.retiredAt !== undefined ? target : { ...target, lastError };
    });
  }

  get(id: string): CiWatchTarget | undefined {
    return this.targets.get(id);
  }

  remove(id: string): boolean {
    if (this.disposed) return false;
    const target = this.targets.get(id);
    // Another watch of the branch waits for the end of a repair that began for this one.
    const isLastOfBranch = !target || this.othersOf(target).length === 0;
    const delMem = this.targets.delete(id);
    for (const kept of this.keptPerWatch) kept.delete(id);
    if (isLastOfBranch) {
      for (const [cid, cont] of [...this.continuations.entries()]) {
        if (cont.watchId === id) this.continuations.delete(cid);
      }
      this.db?.query('DELETE FROM mod_ci_continuations WHERE watch_id = ?').run(id);
    }
    const delDb = this.db ? this.db.query('DELETE FROM mod_ci_watch_targets WHERE id = ?').run(id).changes > 0 : false;
    this.onEnded?.();
    return delMem || delDb;
  }

  clear(): void {
    this.stateGeneration += 1;
    this.targets.clear();
    this.continuations.clear();
    for (const kept of this.keptPerWatch) kept.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
  }

  /** What failed at a watch, as the user's other machines see it too. */
  failureOf(target: CiWatchTarget, checks: readonly CiCheckRun[]): CiFailure {
    const known = this.failedRuns.get(target.id) ?? [];
    const runs = checks.filter(isFailingCheck).flatMap(({ detailsUrl, run, commit }) => {
      if (!detailsUrl) return [];
      const address = runAddress(detailsUrl);
      if (target.forge !== 'gitlab') {
        // The page of a service can be the same one for every commit.
        if (commit !== undefined && run?.attempt === detailsUrl) return [`${address}#${commit}`];
        // The first try goes by the address alone, as with an event that does not count the tries.
        return [run?.attempt === undefined || run.attempt === 1 || run.attempt === detailsUrl ? address : `${address}#${run.attempt}`];
      }
      // GitLab does not count the tries. Machines may have seen different ones before, so the end of this one counts too.
      const pipeline = known.find(({ id }) => id === run?.id);
      return [
        pipeline?.again === undefined ? address : `${address}#${pipeline.again}`,
        ...(pipeline?.attempt === undefined ? [] : [`${address}#end-${pipeline.attempt}`]),
      ];
    });
    return { forge: target.forge, repo: `${target.owner}/${target.repo}`, ref: target.ref, runs: [...new Set(runs)] };
  }

  /** Whether a repair of this branch is at work. */
  isRepairing(branch: CiBranch): boolean {
    return this.repairOf(branch) !== undefined;
  }

  private repairOf(branch: CiBranch): CiContinuationRecord | undefined {
    return [...this.continuations.values()].find((c) =>
      isSameBranch({ forge: this.targets.get(c.watchId)?.forge ?? branch.forge, repo: c.repo, ref: c.ref }, branch) && this.isAtWork(c));
  }

  /** The agent of a repair may go on after it: the checks passed meanwhile, or the user writes to it. */
  private isAtWork({ status, sessionId }: CiContinuationRecord): boolean {
    return status === 'running' || (status !== 'revoked' && sessionId !== undefined && this.options?.sessions?.isAtWork(sessionId) === true);
  }

  /** The repair of its branch that is at work, also one that began for the watch of another project. */
  private repairAtWork(watchId: string): CiContinuationRecord | undefined {
    const target = this.targets.get(watchId);
    return target && this.repairOf(branchOf(target));
  }

  /** The other running watches of the same branch, for other projects. */
  private othersOf(target: CiWatchTarget): CiWatchTarget[] {
    return this.list().filter((t) => t.id !== target.id && isSameBranch(branchOf(t), branchOf(target)));
  }

  /**
   * The user is about to be told of a failure, or it is about to be repaired. Until `noteTold`, the next start goes on
   * with it when GoodVibes ends.
   */
  noteUntold({ id, updatedAt, wasTold }: CiWatchTarget): void {
    const target = this.targets.get(id);
    if (this.disposed || target?.lastStatus !== 'failing' || target.retiredAt !== undefined) return;
    if (wasTold) {
      this.repairSoon.add(id);
      this.storeInHand(() => this.persist(target));
      return;
    }
    this.leftUntold.delete(id);
    const since = Math.max(updatedAt, this.untoldSince.get(id) ?? 0);
    this.untoldSince.set(id, since);
    this.storeUntold(id, since);
  }

  /** The user has heard of the failure, from this machine or from another one. */
  noteTold({ id, updatedAt }: CiWatchTarget): void {
    const target = this.targets.get(id);
    if (this.repairSoon.delete(id) && target) this.storeInHand(() => this.persist(target));
    // The next one has come meanwhile, and is told too.
    if ((this.untoldSince.get(id) ?? 0) > updatedAt) return;
    this.settleUntold(id);
    this.storeUntold(id, null);
  }

  private settleUntold(id: string): void {
    this.untoldSince.delete(id);
    this.leftUntold.delete(id);
  }

  private storeUntold(id: string, since: number | null): void {
    this.storeInHand(() => { this.db?.query('UPDATE mod_ci_watch_targets SET untold_since = ? WHERE id = ?').run(since, id); });
  }

  private storeInHand(store: () => void): void {
    try {
      store();
    } catch {
      // The failure is told and repaired all the same, as long as GoodVibes doesn't end meanwhile.
    }
  }

  /** Keeps a failure for when the agent that repairs the branch has ended. */
  holdFailure(watchId: string): void {
    if (this.repairAtWork(watchId)) this.letFailureWait(watchId);
  }

  /** GoodVibes ends before a repair of the branch has begun: it begins after the next start, and this was no attempt. */
  putRepairOff(watchId: string): void {
    for (const cont of [...this.continuations.values()]) {
      if (cont.watchId === watchId && cont.sessionId === undefined) this.completeContinuation(cont.id, 'stopped');
    }
    this.letFailureWait(watchId);
  }

  private letFailureWait(watchId: string): void {
    const target = this.targets.get(watchId);
    if (this.disposed || target?.lastStatus !== 'failing' || target.failureWaits) return;
    const held: CiWatchTarget = { ...target, failureWaits: true };
    this.targets.set(watchId, held);
    this.persist(held);
  }

  /** An agent has ended in a session, here or on another machine. */
  sessionEnded(sessionId: string, end: CiRepairEnd, isElsewhere = false): void {
    for (const cont of [...this.continuations.values()]) {
      if (cont.sessionId !== sessionId) continue;
      const wasRunning = this.completeContinuation(cont.id, end) !== undefined;
      const target = this.targets.get(cont.watchId);
      // The watch here hears nothing of what was pushed on another machine.
      if (isElsewhere || target?.failureWaits || (wasRunning && target?.lastStatus === 'failing')) this.lookAfterRepair(cont.watchId);
      for (const other of this.list()) {
        const isOfBranch = isSameBranch(branchOf(other), { forge: target?.forge ?? other.forge, repo: cont.repo, ref: cont.ref });
        if (isOfBranch && other.failureWaits) this.lookAfterRepair(other.id);
      }
    }
  }

  /** Whether the branch still fails after a repair; what failed meanwhile gets the next one. */
  private lookAfterRepair(watchId: string): void {
    if (this.lookedAfter.has(watchId) || this.targets.get(watchId)?.retiredAt !== undefined) return;
    this.lookedAfter.add(watchId);
    const look = async (): Promise<void> => {
      const before = this.targets.get(watchId);
      // Where the forge can't be asked, what the webhooks have told decides.
      const seen = await this.check(watchId).catch(() => undefined);
      const target = this.targets.get(watchId);
      if (this.disposed || !target || target.retiredAt !== undefined || target.lastStatus !== 'failing') return;
      const checks = seen?.checks ?? [];
      const isNews = seen?.newlyFailing === true || this.leftUntold.has(watchId);
      if (this.repairAtWork(watchId)) {
        if (isNews) this.onHeldFailure?.(this.asReported(target, before), checks);
        return;
      }
      const { runs } = this.failureOf(target, checks);
      const { isTakenHere, takenBy } = this.knownFailures.find(runs);
      if (!target.failureWaits && !isNews && (runs.length === 0 || isTakenHere || takenBy.length > 0)) return;
      const { failureWaits, ...released } = target;
      this.targets.set(watchId, released);
      this.persist(released);
      const failure = this.asReported(released, before);
      // The user has heard of one that waited, unless GoodVibes ended before.
      if (isNews || !failureWaits) this.onHeldFailure?.(failure, checks);
      else if (!this.whyNoRepair(watchId, released.policyRevision)) this.onHeldFailure?.({ ...failure, wasTold: true }, checks);
    };
    void look().catch(() => {}).finally(() => this.lookedAfter.delete(watchId));
  }

  /** Why no repair may begin for a watch now; undefined when one may. */
  whyNoRepair(watchId: string, expectedPolicyRevision?: string): string | undefined {
    if (this.disposed) return SWITCHED_OFF;
    const target = this.targets.get(watchId);
    if (!target) return notWatched(watchId);
    if (target.retiredAt !== undefined) return `CI watch ${target.id} is already retired`;
    if (expectedPolicyRevision !== undefined) {
      const expected = expectedPolicyRevision.trim();
      if (!expected || expected !== target.policyRevision) {
        return `Policy revision mismatch (${expectedPolicyRevision} !== ${target.policyRevision}); autonomous CI repair revoked`;
      }
    } else if (this.policyRevokedAtByTarget.has(target.id)) {
      return `Policy revision mismatch (missing expectedPolicyRevision after policy change to ${target.policyRevision}); autonomous CI repair revoked`;
    }
    const safeMaxRepairs = sanitizeMaxRepairs(target.maxRepairs, false);
    if (target.repairAttempts >= safeMaxRepairs) {
      return `Max CI repair attempts reached (${target.repairAttempts}/${safeMaxRepairs}) for ${target.owner}/${target.repo}@${target.ref}`;
    }
    const active = this.repairAtWork(target.id);
    return active && `A CI repair continuation (${active.id}) is already running for watch ${target.id}`;
  }

  /** Counts one more or one less repair of the branch a watch is for. */
  private countRepair(target: CiWatchTarget, by: 1 | -1): void {
    const updated: CiWatchTarget = { ...target, repairAttempts: Math.max(0, target.repairAttempts + by), updatedAt: Date.now() };
    this.targets.set(target.id, updated);
    this.persist(updated);
  }

  /** Another machine that watches the same branch has begun the repair, which counts here too. */
  countRepairElsewhere(watchId: string): void {
    const target = this.targets.get(watchId);
    if (!target || this.whyNoRepair(watchId, target.policyRevision)) return;
    this.countForOther(target);
  }

  private countForOther(target: CiWatchTarget): void {
    this.countRepair(target, 1);
    this.countedElsewhere.set(target.id, (this.countedElsewhere.get(target.id) ?? 0) + 1);
  }

  /** The user has stopped a repair on the machine that began it, so it does not count here either. */
  repairStoppedElsewhere(branch: CiBranch): void {
    this.uncountForOthers([...this.targets.values()].filter((target) => isSameBranch(branchOf(target), branch)));
  }

  private uncountForOthers(targets: readonly CiWatchTarget[]): void {
    for (const target of targets) {
      const counted = this.countedElsewhere.get(target.id) ?? 0;
      if (counted === 0) continue;
      this.countedElsewhere.set(target.id, counted - 1);
      this.countRepair(target, -1);
    }
  }

  beginContinuation(input: BeginContinuationInput): BeginContinuationResult {
    const reason = this.whyNoRepair(input.watchId, input.expectedPolicyRevision);
    const known = this.targets.get(input.watchId);
    if (reason !== undefined || !known) return { allowed: false, reason };
    const now = Date.now();
    const attemptNumber = known.repairAttempts + 1;
    const target: CiWatchTarget = { ...known, repairAttempts: attemptNumber, updatedAt: now };

    const failingChecks = input.failingChecks.map((name) => firstChars(stripUntrustedLogControls(name), MAX_CHECK_NAME_CHARS));
    const cont: CiContinuationRecord = {
      id: `cicont_${randomUUID().slice(0, 10)}`,
      watchId: target.id,
      ...(target.contractId ? { contractId: target.contractId } : {}),
      repo: `${target.owner}/${target.repo}`,
      ref: target.ref,
      failingChecks,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      attemptNumber,
      maxAttempts: target.maxRepairs,
      policyRevision: target.policyRevision,
      status: 'running',
      createdAt: now,
      updatedAt: now,
    };
    // One that can't be stored has not begun: it would count, and hold up every later one.
    this.db?.transaction(() => {
      this.persist(target);
      this.persistContinuation(cont);
    })();
    this.targets.set(target.id, target);
    this.continuations.set(cont.id, cont);
    for (const other of this.othersOf(target)) this.storeInHand(() => this.countForOther(other));

    const effectiveLogs = input.logs && input.logs.trim().length > 0
      ? input.logs
      : (target.lastJobLogExcerpt ?? '');
    const brief: CiRepairBrief = {
      repo: `${target.owner}/${target.repo}`,
      ref: target.ref,
      ...(target.prNumber !== undefined ? { prNumber: target.prNumber } : {}),
      failingJobs: failingChecks,
      logs: effectiveLogs,
      ...(input.contractGoal ? { contractGoal: input.contractGoal } : {}),
      ...(input.acceptanceCriteria ? { acceptanceCriteria: input.acceptanceCriteria } : {}),
      attemptNumber,
      maxAttempts: target.maxRepairs,
    };
    return {
      allowed: true,
      continuation: cont,
      repairPrompt: buildCiRepairPrompt(brief),
    };
  }

  completeContinuation(id: string, status: CiContinuationStatus, sessionId?: string): CiContinuationRecord | undefined {
    if (this.disposed) return undefined;
    const existing = this.continuations.get(id);
    if (!existing || existing.status !== 'running') return undefined;
    const updated: CiContinuationRecord = {
      ...existing,
      status,
      ...(sessionId ? { sessionId } : {}),
      updatedAt: Date.now(),
    };
    this.continuations.set(id, updated);
    this.persistContinuation(updated);
    const target = this.targets.get(existing.watchId);
    if (status === 'stopped' && target) {
      this.countRepair(target, -1);
      this.uncountForOthers(this.othersOf(target));
      this.options?.sessions?.onStopped?.({ forge: target.forge, repo: existing.repo, ref: existing.ref });
    }
    return updated;
  }

  revokeContinuation(id: string): boolean {
    const updated = this.completeContinuation(id, 'revoked');
    return updated !== undefined;
  }

  revokeContinuationsForPolicyChange(watchId: string, newPolicyRevision: string): number {
    if (this.disposed) return 0;
    const safeRevision = newPolicyRevision.trim();
    if (!safeRevision || safeRevision.length > 128) {
      throw new CiWatchValidationError('Invalid policyRevision: must be 1-128 characters');
    }
    const target = this.targets.get(watchId);
    const now = Date.now();
    if (target) {
      this.policyRevokedAtByTarget.set(watchId, now);
      const updatedTarget: CiWatchTarget = { ...target, policyRevision: safeRevision, updatedAt: now };
      this.targets.set(watchId, updatedTarget);
      this.persist(updatedTarget);
    }
    let revoked = 0;
    for (const cont of this.continuations.values()) {
      if (cont.watchId === watchId && cont.status === 'running') {
        this.completeContinuation(cont.id, 'revoked');
        revoked += 1;
      }
    }
    return revoked;
  }

  listContinuations(watchId?: string, limit = 50): CiContinuationRecord[] {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(Math.trunc(limit), 500)) : 50;
    const items = [...this.continuations.values()]
      .reverse()
      .filter((c) => !watchId || c.watchId === watchId)
      .sort((a, b) => b.createdAt - a.createdAt);
    return items.slice(0, safeLimit);
  }

  /**
   * A pipeline that is newer than the one known takes its place, and what failed or still ran in that one is history.
   * The answer tells which of the checks known so far are.
   */
  private takeNewerPipeline(id: string, group: string, pipeline: CiWebhookPipeline | undefined): (checkName: string) => boolean {
    const known = this.newestPipelines.get(id);
    const before = known?.get(group);
    if (!pipeline || pipeline.isChild || pipeline.id <= (before ?? 0)) return () => false;
    const newest = new Map(known);
    newest.delete(group);
    newest.set(group, pipeline.id);
    for (const other of newest.keys()) {
      if (newest.size <= MAX_PIPELINE_GROUPS_PER_TARGET) break;
      if (other !== BRANCH_PIPELINES) newest.delete(other);
    }
    this.newestPipelines.set(id, newest);
    const ofOthers = [...newest].filter(([other]) => other !== group).map(([, pipelineId]) => pipelineId);
    return (checkName) => {
      const number = pipelineNumber(checkName);
      if (number !== undefined) return number < pipeline.id && !ofOthers.includes(number);
      // The name of a job does not tell its pipeline
      return before !== undefined && ofOthers.length === 0;
    };
  }

  private applyCheckResults(
    id: string,
    rawChecks: readonly CiCheckRun[],
    options?: {
      readonly complete?: boolean | undefined;
      readonly pipeline?: CiWebhookPipeline | undefined;
      /** What the pipeline is one of, see `pipelinesOf`. */
      readonly group?: string | undefined;
    },
  ): CiCheckResult {
    const latest = this.targets.get(id);
    if (!latest) throw new Error(notWatched(id));
    const isCompleteSnapshot = options?.complete ?? true;
    const scopedRawChecks = latest.forge === 'gitlab' && isCompleteSnapshot
      ? selectLatestGitLabPipelineChecks(rawChecks)
      : rawChecks;
    const checks = sanitizeCheckRuns(scopedRawChecks);
    if (latest.retiredAt !== undefined) {
      return { target: latest, newlyFailing: false, checks };
    }
    const pipelinesBefore = this.newestPipelines.get(id);
    const taken = options?.pipeline
      ? [this.takeNewerPipeline(id, options.group ?? pipelinesOf(latest.ref), options.pipeline)]
      : checks.filter((check) => latest.forge === 'gitlab' && check.startedBy === undefined && pipelineNumber(check.name) !== undefined)
        .map((check) => this.takeNewerPipeline(id, pipelinesOf('', check.mergeRequest), newestPipelineOf([check])));
    const known = this.failedRuns.get(id) ?? [];
    // The pipelines of GitLab are told apart by their numbers, elsewhere the next commit makes history of what was known
    const commit = latest.forge === 'gitlab' ? undefined : checks.find((check) => check.commit !== undefined)?.commit;
    const commitBefore = this.checkedCommits.get(id) ?? known.at(-1)?.commit;
    const isNextCommit = commit !== undefined && commitBefore !== undefined && commit !== commitBefore;
    if (commit !== undefined) this.checkedCommits.set(id, commit);
    const isNewStart = isNextCommit || this.newestPipelines.get(id) !== pipelinesBefore;
    const isHistory = (name: string): boolean => isNextCommit || taken.some((replaces) => replaces(name));
    const stillFailing = latest.failingChecks.filter((name) => !isHistory(name));
    // The same check failing again in a newer pipeline is a new failure
    const wasFailing = latest.lastStatus === 'failing' && !(latest.failingChecks.length > 0 && stillFailing.length === 0);
    const failed = checks.filter(isFailingCheck);
    const { isNew: newlyFailing, runs } = noteFailures(known, failed, wasFailing);
    if (runs.length > 0) this.failedRuns.set(id, noteRunsSince(runs, checks.filter((check) => !isFailingCheck(check))));
    const eventFailing = failed.map((c) => c.name);
    let failing: string[];
    if (isCompleteSnapshot) {
      // GitLab tells of a pipeline as a whole; a job of it that has failed does not run again by itself.
      const failedJobs = checks.flatMap(({ status, run }) => (run && status !== 'completed' ? failedJobsOf(known, run.id) : []));
      failing = [...new Set([...eventFailing, ...stillFailing.filter((name) => failedJobs.includes(name))])];
      this.stillRunning.delete(id);
    } else {
      const endedOtherwise = new Set(checks.filter((c) => c.status === 'completed' && c.conclusion !== null && !isFailingCheck(c)).map((c) => c.name));
      const merged = new Set(stillFailing.filter((name) => !endedOtherwise.has(name)));
      for (const failedName of eventFailing) {
        merged.add(failedName);
      }
      failing = [...merged];
      const running = new Set([...this.stillRunning.get(id) ?? []].filter((name) => !isHistory(name)));
      for (const check of checks) {
        if (check.status === 'completed') running.delete(check.name);
        else running.add(check.name);
      }
      this.stillRunning.set(id, running);
    }
    // One more check that has passed changes nothing where all others had.
    const allPassing = checks.length > 0 && checks.every(isPassedCheck) && (isCompleteSnapshot || (latest.lastStatus === 'passing' && !isNewStart));
    const lastStatus: CiWatchTarget['lastStatus'] = failing.length > 0
      ? 'failing'
      : allPassing
        ? 'passing'
        : (isCompleteSnapshot ? statusWithoutResult(checks) : undefined) ?? 'pending';
    const jobLogExcerpt = lastStatus === 'failing'
      ? (extractFailingJobLogExcerpt(checks) ?? (stillFailing.length > 0 ? latest.lastJobLogExcerpt : undefined))
      : undefined;
    const commits = checks.flatMap((check) => check.commit ?? []);
    const passedCommit = this.passedCommits.get(id);
    const isOnTopOfPassed = passedCommit !== undefined && commits.length > 0 && !commits.includes(passedCommit);
    // It gets all of its repairs, unless one of them has pushed it.
    const startsAnew = isOnTopOfPassed && !this.repairAtWork(id);
    if (startsAnew) this.countedElsewhere.delete(id);
    if (lastStatus === 'failing' || isOnTopOfPassed) this.passedCommits.delete(id);
    if (lastStatus === 'passing' && commits[0] !== undefined) this.passedCommits.set(id, commits[0]);
    const now = Date.now();
    // More workflows can begin after the first ones have passed, and another program can report its check later.
    const waitsForMore = checks.length === 0 || lastStatus === 'passing';
    if (!waitsForMore) this.waitsSince.delete(id);
    else if (isCompleteSnapshot ? !this.waitsSince.has(id) || lastStatus !== latest.lastStatus || isNewStart : checks.length > 0) this.waitsSince.set(id, now);
    if (isCompleteSnapshot) this.noteQuiet(id, checks, lastStatus, now);
    const shouldRetire = isCompleteSnapshot && waitsForMore && latest.autoRetire && this.hasWaitedLong(id, now);
    const getsNone = shouldRetire && checks.length === 0;
    const { lastJobLogExcerpt: _droppedExcerpt, failureWaits, ...baseTarget } = latest;
    const waits = lastStatus === 'failing' && (failureWaits === true || (newlyFailing && this.repairAtWork(id) !== undefined));
    const updated: CiWatchTarget = {
      ...baseTarget,
      lastStatus,
      failingChecks: failing,
      ...(startsAnew ? { repairAttempts: 0 } : {}),
      ...(waits ? { failureWaits: true } : {}),
      ...(jobLogExcerpt !== undefined ? { lastJobLogExcerpt: jobLogExcerpt } : {}),
      ...(shouldRetire ? { retiredAt: now } : {}),
      ...(getsNone ? { endedBy: 'no-checks' as const } : {}),
      updatedAt: now,
    };
    this.targets.set(id, updated);
    this.persist(updated);

    // Passing checks automatically resolve open repair continuations for this watch
    if (lastStatus === 'passing') {
      for (const cont of this.continuations.values()) {
        if (cont.watchId === id && cont.status === 'running') {
          this.completeContinuation(cont.id, 'resolved');
        }
      }
    }
    return { target: this.asReported(updated, latest), newlyFailing, checks };
  }

  hasOnFailureCallback(): boolean {
    return typeof this.options?.onFailure === 'function';
  }

  /** The running watches of what an event names, or with `inRepository` all of its repository. */
  private watchesOf(event: CiWebhookCheckEvent, inRepository = false): CiWatchTarget[] {
    const forge = parseForgeKind(event.forge);
    const safeOwner = validateRepoSlug(event.owner, 'owner', forge === 'gitlab');
    const safeRepo = validateRepoSlug(event.repo, 'repo');
    const safeRefs = [event.ref, ...(event.otherRefs ?? [])].map(validateWatchRef);
    const eventProjectId = event.projectId !== undefined ? event.projectId.trim() : undefined;
    if (event.projectId !== undefined && !eventProjectId) {
      throw new CiWatchValidationError('Invalid webhook projectId: must be non-empty when provided');
    }
    const at = { forge, owner: safeOwner, repo: safeRepo };
    return this.list().filter((candidate) => {
      const isMeant = event.watches?.includes(candidate.id) ?? (isSameBranch(branchOf(candidate), branchOf({ ...at, ref: candidate.ref }))
        && (inRepository || safeRefs.includes(candidate.ref) || (event.prNumber !== undefined && candidate.prNumber === event.prNumber)));
      if (!isMeant) return false;
      return eventProjectId !== undefined
        ? candidate.projectId === eventProjectId
        : event.strictProjectScope !== true || candidate.projectId === undefined;
    });
  }

  /**
   * For an event that names a commit and no branch: what is watched that is at this commit, which the forge is asked
   * about. Only Forgejo and Gitea leave the branch out. At GitHub it is then one of a fork.
   */
  private async watchesAt(event: CiWebhookCheckEvent): Promise<readonly CiWatchTarget[]> {
    const { forge, ref, commit, checks } = event;
    if (forge !== 'forgejo' || commit === undefined || ref !== commit) return [];
    const isKnown = ({ id }: CiWatchTarget): boolean => this.newestCommits.get(id) === commit && !checks.some(isFailingCheck);
    const found = await Promise.all(this.watchesOf(event, true).map(async (watch) =>
      (watch.ref !== commit && (isKnown(watch) || await this.newestCommitOf(watch) === commit) ? [watch] : [])));
    return found.flat();
  }

  /**
   * For an event that only says that a run has ended: looks at the checks of what it is about, and answers what that is.
   * Where the forge can't be asked, the next look tells.
   */
  async lookAfterWebhook(
    about: Omit<CiWebhookCheckEvent, 'checks' | 'pipeline'>,
    report: (target: CiWatchTarget, checks: readonly CiCheckRun[], newlyFailing: boolean) => void,
  ): Promise<readonly CiWatchTarget[]> {
    const event = { ...about, checks: [] };
    const watches = [...this.watchesOf(event), ...await this.watchesAt(event)];
    for (const { id } of watches) {
      void this.check(id).then(({ target, checks, newlyFailing }) => report(target, checks, newlyFailing)).catch(() => {});
    }
    return watches;
  }

  /**
   * The event as it counts: a job that is allowed to fail or will be started again is reported as failed all the same,
   * and an older commit than the newest one of the branch says nothing about it. The forge is asked about that only for
   * a watched ref; where it can't be asked, a failure is a failure.
   */
  async weighFailures(event: CiWebhookCheckEvent, more?: Pick<ReportedFailure, 'suiteId' | 'endedAt' | 'job'>): Promise<CiWebhookCheckEvent> {
    const atCommit = await this.watchesAt(event);
    const watches = [...this.watchesOf(event), ...atCommit];
    if (watches.length === 0) return event;
    const ask = this.options?.meaningOfFailure;
    const { forge, owner, repo, commit } = event;
    const checks = await Promise.all(event.checks.map(async (check) => {
      if (!ask || !isFailingCheck(check)) return check;
      const weigh = (): Promise<FailureVerdict> => ask({ forge, owner, repo, check, ...more });
      // For a job whose commit isn't known nothing can be asked.
      const isAsked = more?.job === undefined || more.job.commit !== undefined;
      const { means, run }: FailureVerdict = await (isAsked ? this.ask(forge, weigh, () => false) : weigh()).catch(() => ({ means: 'failure' as const }));
      return asItCounts(run ? { ...check, run } : check, means);
    }));
    if (commit === undefined) return { ...event, checks };
    const concerned = await Promise.all(watches.map(async (watch) =>
      (atCommit.includes(watch) || await this.isOfNewestCommit(watch, commit, checks) ? [watch.id] : [])));
    return { ...event, checks, watches: concerned.flat() };
  }

  /** The commit that what is watched is at. Undefined when the forge doesn't tell. */
  private async newestCommitOf(target: CiWatchTarget): Promise<string | undefined> {
    const newest = await this.ask(target.forge, async () => this.options?.newestCommit?.(target), (answer) => answer !== undefined).catch(() => undefined);
    if (newest !== undefined && !this.disposed && this.targets.has(target.id)) this.newestCommits.set(target.id, newest);
    return newest;
  }

  /**
   * Whether checks of this commit say something about what is watched: they may come late, or from a branch of the same
   * name in a fork. The forge is asked for the first ones of a commit, and before a failure counts as a new one.
   */
  private async isOfNewestCommit(target: CiWatchTarget, commit: string, checks: readonly CiCheckRun[]): Promise<boolean> {
    // At GitLab the pipeline decides, which can be of a commit that only its merge request has.
    if (!this.options?.newestCommit || commit === target.ref || target.forge === 'gitlab') return true;
    const { isNew } = noteFailures(this.failedRuns.get(target.id) ?? [], checks.filter(isFailingCheck), target.lastStatus === 'failing');
    if (!isNew && this.newestCommits.get(target.id) === commit) return true;
    const newest = await this.newestCommitOf(target);
    return newest === undefined || newest === commit;
  }

  /**
   * Ingest an inbound webhook check-run / pipeline event from GitHub, GitLab, or Forgejo
   * and update all matching active watch targets without requiring a polling roundtrip.
   */
  ingestWebhookCheckEvent(event: CiWebhookCheckEvent): {
    readonly matched: readonly CiWatchTarget[];
    readonly newlyFailing: readonly CiWatchTarget[];
    readonly checks: readonly CiCheckRun[];
  } {
    if (this.disposed) {
      throw new Error(SWITCHED_OFF);
    }
    const watches = this.watchesOf(event);

    const matched: CiWatchTarget[] = [];
    const newlyFailing: CiWatchTarget[] = [];
    let normalizedChecks: readonly CiCheckRun[] = sanitizeCheckRuns(event.checks);

    const pipeline = event.forge === 'gitlab' ? event.pipeline ?? newestPipelineOf(event.checks) : undefined;
    const group = pipelinesOf(event.ref.trim(), pipeline?.mergeRequest);

    for (const candidate of watches) {
      if (pipeline && this.isOlderThanNewest(candidate.id, group, pipeline)) continue;

      this.bumpTargetMutationRev(candidate.id);
      const applied = this.applyCheckResults(candidate.id, event.checks, { complete: event.complete === true, pipeline, group });
      normalizedChecks = applied.checks;
      matched.push(applied.target);
      if (applied.newlyFailing) {
        newlyFailing.push(applied.target);
        invokeOnFailure(this.options?.onFailure, applied.target, applied.checks, () => !this.disposed);
      }
    }

    return { matched, newlyFailing, checks: normalizedChecks };
  }

  /**
   * A webhook said that one suite or pipeline is over. That says nothing about the others, so the forge is asked
   * for all of them; where it can't be asked, what the webhooks have told so far decides.
   */
  async checkAfterWebhook(
    watches: readonly CiWatchTarget[],
    finished: readonly CiCheckRun[],
    report: (target: CiWatchTarget, checks: readonly CiCheckRun[], newlyFailing: boolean) => void,
    from?: PipelineOrigin,
  ): Promise<void> {
    await Promise.all(watches.map(async ({ id }) => {
      try {
        const { target, checks, newlyFailing } = await this.check(id);
        report(target, checks, newlyFailing);
      } catch {
        const latest = this.targets.get(id);
        if (this.disposed || !latest || latest.failingChecks.length > 0 || this.stillRunning.get(id)?.size) return;
        this.bumpTargetMutationRev(id);
        const { target, checks } = this.applyCheckResults(id, finished, {
          complete: true,
          ...(from ? { pipeline: from.pipeline, group: pipelinesOf(from.ref, from.pipeline.mergeRequest) } : {}),
        });
        report(target, checks, false);
      }
    }));
  }

  private isOlderThanNewest(id: string, group: string, pipeline: CiWebhookPipeline): boolean {
    return pipeline.id < (this.newestPipelines.get(id)?.get(group) ?? 0);
  }

  /**
   * What has failed now, after an event about the failure of a GitLab pipeline. A newer commit or pipeline may have
   * taken its place by then, with the events still on their way, so GitLab is asked; where it can't be asked, what the
   * webhooks have told so far decides. Undefined when nothing new has failed.
   */
  async confirmFailure(told: CiFailureReport, { ref, pipeline }: PipelineOrigin): Promise<CiFailureReport | undefined> {
    const { id } = told.target;
    const run = told.checks[0]?.run;
    const asTold = (): CiFailureReport | undefined => (this.isOlderThanNewest(id, pipelinesOf(ref, pipeline.mergeRequest), pipeline) ? undefined : told);
    if (!asTold() || !this.targets.has(id) || !this.options?.forgeCheckFetcher) return asTold();
    const seen = await this.check(id).catch(() => undefined);
    if (!seen) return asTold();
    const now = seen.checks.find((check) => (run ? check.run?.id === run.id : check.name === gitLabPipelineName(pipeline.id)));
    // While the pipeline still runs, a job of it that has failed counts already.
    const isJobOfRunning = (!run || run.job !== undefined) && now?.conclusion === null;
    if (now && (isFailingCheck(now) || isJobOfRunning)) return told;
    return seen.newlyFailing ? { target: seen.target, checks: seen.checks } : undefined;
  }

  /** Looks at the checks of a watched branch. `mark` is the one it had just before, see `marksOfBranches`. */
  async check(id: string, mark?: string): Promise<CiCheckResult> {
    if (this.disposed) throw new Error(SWITCHED_OFF);
    const existing = this.targets.get(id);
    if (!existing) throw new Error(notWatched(id));
    const gen = this.stateGeneration;
    const startMutationRev = this.targetMutationRevs.get(id) ?? 0;
    const myCheckSeq = (this.targetCheckSeqs.get(id) ?? 0) + 1;
    this.targetCheckSeqs.set(id, myCheckSeq);
    const isNewestLook = (): boolean => this.targetCheckSeqs.get(id) === myCheckSeq && this.targets.has(id);
    let rawChecks: readonly CiCheckRun[];
    try {
      rawChecks = await this.ask(existing.forge, async () => {
        if (this.options?.forgeCheckFetcher) return this.options.forgeCheckFetcher(existing);
        if (existing.forge === 'github') return this.github.getChecks(existing.owner, existing.repo, existing.ref, { verdict: true });
        throw new Error(`No forgeCheckFetcher configured for ${existing.forge} target "${existing.id}"`);
      });
    } catch (err) {
      // Nothing was found out about this branch, and the pause is told for all of the forge.
      if (err instanceof AskedTooOftenError || !isNewestLook()) throw err;
      // Without a connection, or when the forge has a fault, it is asked again in the next round.
      if (err instanceof RefusedError && err.code !== 'SERVICE_REFUSED') {
        const now = Date.now();
        this.lookedAt.set(id, now);
        // It refuses this as long as nothing is changed there, as with a repository that was deleted or made private.
        if (!this.quiet.has(id)) this.quiet.set(id, { since: now, seen: '' });
      }
      let problem = err;
      if (err instanceof BranchNotThereError) {
        const target = this.targets.get(id);
        const isStillMeant = target && target.retiredAt === undefined && (this.targetMutationRevs.get(id) ?? 0) === startMutationRev;
        const ended = isStillMeant ? this.noteNotThere(target) : undefined;
        if (ended) return { target: ended, checks: [], newlyFailing: false };
        problem = new BranchNotThereError(err.service, err.branch, this.wasThere.has(id));
      }
      this.lastErrors.set(id, firstChars(problem instanceof Error ? problem.message : String(problem), 500));
      throw problem;
    }
    if (isNewestLook()) {
      this.lastErrors.delete(id);
      this.lookedAt.set(id, Date.now());
    }
    if (this.disposed || gen !== this.stateGeneration) {
      throw new Error(SWITCHED_OFF);
    }
    const latest = this.targets.get(id);
    if (!latest) throw new Error(notWatched(id));
    const currentMutationRev = this.targetMutationRevs.get(id) ?? 0;
    const appliedCheckSeq = this.targetAppliedCheckSeqs.get(id) ?? 0;
    if (currentMutationRev !== startMutationRev || myCheckSeq < appliedCheckSeq) {
      const scopedRaw = latest.forge === 'gitlab'
        ? selectLatestGitLabPipelineChecks(rawChecks)
        : rawChecks;
      return {
        target: latest,
        checks: sanitizeCheckRuns(scopedRaw),
        newlyFailing: false,
      };
    }
    this.targetAppliedCheckSeqs.set(id, myCheckSeq);
    this.wasThere.add(id);
    if (mark !== undefined) {
      const before = this.marks.get(id)?.mark;
      this.marks.set(id, { mark, isSettled: before === mark });
      // Also a commit without checks after another one without any is a change.
      if (before !== undefined && before !== mark) {
        this.quiet.delete(id);
        if (this.waitsSince.has(id)) this.waitsSince.set(id, Date.now());
      }
    }
    const applied = this.applyCheckResults(id, rawChecks, { complete: true });
    if (applied.newlyFailing) {
      invokeOnFailure(this.options?.onFailure, applied.target, applied.checks, () => !this.disposed);
    }
    if (rawChecks.length === 0 || !rawChecks.every(({ isLeftOver }) => isLeftOver)) {
      this.notThere.delete(id);
      return applied;
    }
    const after = this.targets.get(id);
    const ended = after && after.retiredAt === undefined ? this.noteNotThere(after) : undefined;
    return ended ? { ...applied, target: ended } : applied;
  }
}

export function createCiWatchModule(
  serviceOrFactory: CiWatchService | (() => CiWatchService) = () => new CiWatchService(),
  options?: {
    readonly onFailure?: ((target: CiWatchTarget, checks?: readonly CiCheckRun[]) => Promise<void> | void) | undefined;
    readonly pollIntervalMs?: number | undefined;
    readonly onReady?: ((svc: CiWatchService | null) => void) | undefined;
    readonly resolveSecretAsync?: ((key: string) => Promise<string | undefined>) | undefined;
    readonly resolveProject?: ProjectResolver | undefined;
    readonly listProjects?: (() => readonly ProjectFolder[]) | undefined;
  },
): GoodVibesModule {
  /** The project of a place, if it has one. */
  const projectOfPlace = (from: StartedFrom): string | undefined => {
    try {
      return options?.resolveProject?.(from);
    } catch {
      return undefined;
    }
  };
  /** The project that holds a repository: the one where the user asks for it, or else another one. */
  const projectWith = async (repository: RepositoryPlace, from: StartedFrom | undefined): Promise<string | undefined> => {
    const opened = from && projectOfPlace(from);
    if (opened !== undefined && from?.cwd !== undefined && await isFolderOf(from.cwd, repository)) return opened;
    const projects = options?.listProjects?.() ?? [];
    return findProjectWith(repository, [...projects.filter(({ id }) => id === opened), ...projects.filter(({ id }) => id !== opened)]);
  };
  /** The folder where the user asks for something. */
  const folderOf = (from: StartedFrom | undefined): string | undefined => {
    const opened = from?.cwd === undefined && from ? projectOfPlace(from) : undefined;
    return from?.cwd ?? options?.listProjects?.().find(({ id }) => id === opened)?.path;
  };
  let service: CiWatchService | null = typeof serviceOrFactory === 'function' ? null : serviceOrFactory;
  const getService = (): CiWatchService => {
    if (!service) service = typeof serviceOrFactory === 'function' ? serviceOrFactory() : serviceOrFactory;
    return service;
  };
  let poller: ReturnType<typeof setInterval> | null = null;
  let rounds: LookRounds | null = null;
  const endRounds = (): void => {
    if (poller) clearInterval(poller);
    rounds?.end();
    poller = null;
    rounds = null;
  };
  let disposed = false;
  let generation = 0;
  return defineModule({
    manifest: {
      id: 'mod-ci-watch',
      name: 'CI Watch',
      version: '4.7.1',
      kind: 'tool-pack',
      description: 'Persistent multi-forge (GitHub/GitLab/Forgejo) pull request and branch CI monitoring with webhook ingestion, job log excerpts, push auto-minting, hardened repair prompts, and bounded continuation ledgers',
      capabilities: [
        'ci.watch.add',
        'ci.watch.list',
        'ci.watch.check',
        'ci.watch.remove',
        'ci.watch.autoMint',
        'ci.watch.ingestWebhook',
        'ci.watch.continuations',
        'ci.watch.revokeContinuation',
      ],
    },
    setup(ctx) {
      disposed = false;
      generation += 1;
      const gen = generation;
      const svc = getService();
      const assertActive = (): CiWatchService => {
        if (disposed || gen !== generation) {
          throw new Error(SWITCHED_OFF);
        }
        return svc;
      };
      svc.onHeldFailure = (target, checks) => {
        if (disposed || gen !== generation) return;
        publishCiWatchFleetEvent(ctx, target);
        dispatchModuleFailure(target, checks);
      };
      svc.onTurned = (target) => {
        if (!disposed && gen === generation) publishCiWatchFleetEvent(ctx, target);
      };
      options?.onReady?.(svc);
      if (options?.listProjects) void svc.assignProjects(options.listProjects()).catch(() => {});
      const directDispatchFailure = (target: CiWatchTarget, checks: readonly CiCheckRun[]): void => {
        if (!options?.onFailure || svc.hasOnFailureCallback()) return;
        invokeOnFailure(options.onFailure, target, checks, () => !disposed && gen === generation);
      };
      const dispatchAbiFailure = registerCiWatchAbiHandlers(ctx, {
        getActiveService: () => (!disposed && gen === generation ? svc : null),
        isActive: () => !disposed && gen === generation,
        isValidationError: isCiWatchValidationError,
        onFailure: options?.onFailure,
        directDispatchFailure,
        resolveSecretAsync: options?.resolveSecretAsync,
      });
      const dispatchModuleFailure = (target: CiWatchTarget, checks: readonly CiCheckRun[]): void => {
        if (!options?.onFailure || svc.hasOnFailureCallback()) return;
        dispatchAbiFailure(target, checks);
      };
      endRounds();
      if (options?.pollIntervalMs !== undefined) {
        if (!Number.isFinite(options.pollIntervalMs)) {
          throw new Error(`Invalid CI watch pollIntervalMs: must be a finite number (got ${String(options.pollIntervalMs)})`);
        }
        if (options.pollIntervalMs >= MIN_POLL_INTERVAL_MS) {
          const safeIntervalMs = Math.min(Math.floor(options.pollIntervalMs), MAX_POLL_INTERVAL_MS);
          const looks = new LookRounds(svc, ({ target, checks, newlyFailing }) => {
            publishCiWatchFleetEvent(ctx, target);
            if (newlyFailing) dispatchModuleFailure(target, checks);
          });
          rounds = looks;
          poller = setInterval(() => void looks.begin().catch(() => {}), safeIntervalMs);
          unrefTimer(poller);
        }
      }
      ctx.registerRpc({
        method: 'ci.watch.add',
        riskClass: 'admin',
        description: 'Watch CI checks for a GitHub, GitLab, or Forgejo repository ref',
        inputSchema: z.object({
          forge: z.enum(['github', 'gitlab', 'forgejo']).optional(),
          projectId: z.string().min(1).max(256).optional(),
          from: StartedFromSchema.optional(),
          owner: z.string().min(1).max(256),
          repo: z.string().min(1).max(256),
          /** The main branch without one. */
          ref: z.string().min(1).max(256).optional(),
          contractId: z.string().min(1).max(256).optional(),
          prNumber: z.number().int().positive().optional(),
          autoRetire: z.boolean().optional(),
          policyRevision: z.string().min(1).max(128).optional(),
          maxRepairs: z.number().int().min(0).max(20).optional(),
        }),
        handler: async ({ from, ...p }) => {
          const projectId = p.projectId
            ? projectAskedOrFrom(options?.resolveProject, p.projectId, undefined)
            : await projectWith(p, from);
          const folder = p.forge === undefined ? folderOf(from) : undefined;
          const forge = p.forge ?? (folder === undefined ? undefined : await assertActive().forgeOf(folder, p));
          const ref = p.ref ?? await assertActive().mainBranchOf(p, forge);
          return assertActive().add(p.owner, p.repo, ref, { ...p, forge, projectId });
        },
      });
      ctx.registerRpc({
        method: 'ci.watch.list',
        riskClass: 'read',
        description: 'List CI watch targets',
        inputSchema: z.object({
          includeRetired: z.boolean().optional(),
          /** Not only read again after a change. */
          isOpened: z.boolean().optional(),
        }).optional(),
        handler: async (p) => {
          const active = assertActive();
          if (p?.isOpened) active.listOpened();
          const pauses = await active.pausedForges();
          return { targets: active.rows(p?.includeRetired), pauses: [...pauses.values()] };
        },
      });
      ctx.registerRpc({
        method: 'ci.watch.check',
        riskClass: 'network',
        description: 'Fetch latest CI check runs for a watched ref',
        inputSchema: z.object({ id: z.string().min(1).max(128) }),
        handler: async (p) => {
          const result = await assertActive().check(p.id);
          if (!disposed && gen === generation) {
            publishCiWatchFleetEvent(ctx, result.target);
            if (result.newlyFailing) dispatchModuleFailure(result.target, result.checks);
          }
          return { target: result.target, checks: result.checks };
        },
      });
      ctx.registerRpc({
        method: 'ci.watch.remove',
        riskClass: 'admin',
        description: 'Stop watching a CI ref',
        inputSchema: z.object({ id: z.string().min(1).max(128) }),
        handler: async (p) => ({ removed: assertActive().remove(p.id) }),
      });
      ctx.registerRpc({
        method: 'ci.watch.autoMint',
        riskClass: 'exec',
        description: 'Detect a git push or PR creation command and mint a CI watch automatically',
        inputSchema: z.object({
          command: z.string().min(1).max(16_384),
          cwd: z.string().min(1).max(4_096),
          forge: z.enum(['github', 'gitlab', 'forgejo']).optional(),
          projectId: z.string().min(1).max(256).optional(),
          contractId: z.string().min(1).max(256).optional(),
          maxRepairs: z.number().int().min(0).max(20).optional(),
        }),
        handler: async (p) => assertActive().autoMintFromCommand(p.command, p.cwd, {
          ...p,
          projectOf: (pushedFolder) => projectOfPlace({ cwd: pushedFolder }),
        }),
      });
      ctx.registerRpc({
        method: 'ci.watch.ingestWebhook',
        riskClass: 'admin',
        description: 'Ingest an inbound GitHub, GitLab, or Forgejo webhook check event',
        inputSchema: z.object({
          forge: z.enum(['github', 'gitlab', 'forgejo']),
          owner: z.string().min(1).max(256),
          repo: z.string().min(1).max(256),
          ref: z.string().min(1).max(256),
          prNumber: z.number().int().positive().optional(),
          projectId: z.string().min(1).max(256).optional(),
          strictProjectScope: z.boolean().optional(),
          complete: z.boolean().optional(),
          checks: z.array(z.object({
            name: z.string().min(1).max(MAX_CHECK_NAME_CHARS),
            status: z.string().min(1).max(MAX_CHECK_STATUS_CHARS),
            conclusion: z.string().max(MAX_CHECK_STATUS_CHARS).nullable(),
            detailsUrl: z.string().max(MAX_CHECK_URL_CHARS).optional(),
            jobLogExcerpt: z.string().max(MAX_CHECK_LOG_INPUT_CHARS).optional(),
          })),
        }),
        handler: async (p) => {
          const active = assertActive();
          const result = active.ingestWebhookCheckEvent(p);
          if (!disposed && gen === generation) {
            for (const target of result.matched) publishCiWatchFleetEvent(ctx, target);
          }
          if (result.newlyFailing.length > 0) {
            for (const target of result.newlyFailing) {
              if (disposed || gen !== generation) break;
              dispatchModuleFailure(target, result.checks);
            }
          }
          return result;
        },
      });
      ctx.registerRpc({
        method: 'ci.watch.continuations',
        riskClass: 'read',
        description: 'List CI repair continuation attempts and statuses',
        inputSchema: z.object({
          watchId: z.string().min(1).max(128).optional(),
          limit: z.number().int().min(1).max(500).optional(),
        }).optional(),
        handler: async (p) => ({ continuations: assertActive().listContinuations(p?.watchId, p?.limit) }),
      });
      ctx.registerRpc({
        method: 'ci.watch.revokeContinuation',
        riskClass: 'admin',
        description: 'Revoke a CI repair continuation or all continuations for a watch on policy change',
        inputSchema: z.object({
          id: z.string().min(1).max(128).optional(),
          watchId: z.string().min(1).max(128).optional(),
          newPolicyRevision: z.string().min(1).max(128).optional(),
        }),
        handler: async (p) => {
          const active = assertActive();
          if (p.watchId && p.newPolicyRevision) {
            return { revokedCount: active.revokeContinuationsForPolicyChange(p.watchId, p.newPolicyRevision) };
          }
          if (p.id) {
            return { revoked: active.revokeContinuation(p.id) };
          }
          throw new Error('Provide either continuation id or watchId + newPolicyRevision');
        },
      });
    },
    dispose() {
      disposed = true;
      generation += 1;
      endRounds();
      options?.onReady?.(null);
      if (typeof serviceOrFactory === 'function') {
        service?.dispose();
        service = null;
      }
    },
  });
}
