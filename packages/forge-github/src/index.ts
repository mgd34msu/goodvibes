import { createHmac, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { z } from 'zod';
import {
  AskedTooOftenError,
  askedTooOften,
  BranchNotThereError,
  cantBeRead,
  defineModule,
  eachListPage,
  type GoodVibesModule,
  inMinutes,
  isBranchName,
  type ListPage,
  notEncrypted,
  readListPage,
  RefusedError,
  serviceMoved,
  ServiceRefusedError,
  SignInNeededError,
  whyNotSent,
} from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { redactKnownValues } from '@goodvibes/redaction';
import {
  asItCounts,
  askerAt,
  assertSafeWorkspaceDir,
  everyGitSetting,
  type FailedJobMeans,
  isRestrictedHost,
  MAX_LIST_CURSOR_CHARS,
  MAX_LIST_PAGE_BYTES,
  meaningOfFailedJob,
  nextPageQuery,
  pageQuery,
  readBoundedJsonStrict,
  reasonGiven,
  requestFromService,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  waitSaid,
  whyServiceFailed,
  type DnsLookupFn,
  type ResolvedDestination,
  type RunOfCheck,
} from '@goodvibes/sandbox';
import { commitStaged, execHardenedGit, sendLfsFiles, stageFiles, type VcsContainmentOptions } from '@goodvibes/vcs-git';
import { type AnswerForMarks, BRANCHES_AT_ONCE, isNeverAnswered, isOverPoints, marksIn, questionForMarks } from './branch-marks.ts';
import { ForgeGitHardeningError, pinnedAddresses } from './git-hardening.ts';
import { GITHUB_COM, type GitHubServer, questionAddress, readGitHubAddress, type SavedKeys, serverInForce } from './server.ts';

export { ForgeGitHardeningError };

const MAX_GITHUB_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_FORGE_REMOTE_URL_LENGTH = 2048;
const MAX_FORGE_PUSH_URLS = 16;
const MAX_REMOTE_URL_LIST_BYTES = 64 * 1024;
/** GitHub lists the jobs of the newest suites of a commit, up to this many. A workflow on a schedule adds one with every run. */
const SUITES_WITH_LISTED_JOBS = 1_000;
/** GitHub refuses to be asked for a hundred things at the same time. */
const SUITES_AT_ONCE = 10;
const MAX_KNOWN_WORKFLOWS = 100;
const TOKEN_KEYS = ['GITHUB_TOKEN', 'GH_TOKEN'] as const;
/** The app that the jobs of a workflow report as. */
export const GITHUB_ACTIONS_APP = 'github-actions';
const PASSING_CONCLUSIONS: ReadonlySet<string> = new Set(['success', 'skipped', 'neutral']);

interface GitHubAccess extends GitHubServer {
  readonly token: string | undefined;
  /** The name of the variable the token is from. */
  readonly variable?: string | undefined;
}

function canonicalizeGitHubHost(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

export interface GitHubPullRequest {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly url: string;
  readonly headBranch: string;
  readonly baseBranch: string;
}

export interface GitHubIssue {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly url: string;
}

type GitHubListState = 'open' | 'closed' | 'all';

export interface GitHubCheckRun {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly detailsUrl?: string | undefined;
  readonly run?: RunOfCheck | undefined;
  /** The commit it has checked. */
  readonly commit?: string | undefined;
}

/** A check run as GitHub gives it, in a list and in an event. */
export interface RawGitHubCheckRun {
  readonly id?: number | undefined;
  readonly name: string;
  readonly head_sha?: string | undefined;
  readonly completed_at?: string | null | undefined;
  readonly details_url?: string | null | undefined;
  readonly check_suite?: { readonly id?: number | undefined } | null | undefined;
  readonly app?: { readonly slug?: string | undefined } | null | undefined;
}

type ListedCheckRun = RawGitHubCheckRun & { readonly status: string; readonly conclusion: string | null };

interface CommitStatus {
  readonly id?: number;
  readonly context: string;
  readonly state: string;
  readonly target_url?: string | null;
}

interface CheckSuite {
  readonly id?: number;
  readonly status: string | null;
  readonly conclusion?: string | null;
  readonly latest_check_runs_count?: number;
  readonly app?: { readonly slug?: string; readonly name?: string } | null;
}

/** The run a failed job of GitHub Actions belongs to, and what its failure means. */
export interface GitHubJobVerdict {
  readonly means: FailedJobMeans;
  /** The run with the number of the try that ended at that time. */
  readonly runOf: (check: RunOfCheck | undefined, endedAt: string | null | undefined) => RunOfCheck | undefined;
}

interface WorkflowRun {
  readonly id?: number;
  readonly check_suite_id?: number;
  readonly path?: string;
  readonly head_sha?: string;
  readonly status?: string | null;
  readonly conclusion?: string | null;
  readonly run_attempt?: number;
  /** When its latest try started. */
  readonly run_started_at?: string;
}

const WORKFLOW_RUN_RE = /^https?:\/\/[^/]+\/.+\/actions\/runs\/(\d+)/;

/** The address of the workflow run that an address of GitHub leads to, or to a job or try of. */
export function workflowRunAddress(url: string): string | undefined {
  return WORKFLOW_RUN_RE.exec(url)?.[0];
}

export const runOfWorkflow = (id: number | string, attempt?: number): RunOfCheck => ({ id: `run ${id}`, ...(attempt !== undefined ? { attempt } : {}) });

/** The run of a check run. For a job of GitHub Actions the number of the try is missing, which `judgeFailedJob` knows. */
export function runOfCheckRun({ id, name, app, details_url: url }: RawGitHubCheckRun): RunOfCheck | undefined {
  const job = id === undefined ? undefined : { name, id };
  if (app?.slug !== GITHUB_ACTIONS_APP) return job && { id: `check ${app?.slug ?? ''} ${name}`, attempt: job.id };
  const run = WORKFLOW_RUN_RE.exec(url ?? '')?.[1];
  return run === undefined ? undefined : { ...runOfWorkflow(run), ...(job ? { job } : {}) };
}

/** A service that reports to GitHub makes a new page for a new try, but may tell of one twice. */
export function runOfCommitStatus({ id, context, target_url: url }: { readonly id?: number | undefined; readonly context: string; readonly target_url?: string | null | undefined }): RunOfCheck | undefined {
  const attempt = url || id;
  return attempt === undefined ? undefined : { id: `status ${context}`, attempt };
}

export interface GitHubWebhookEvent {
  readonly event: string;
  readonly deliveryId: string;
  readonly action?: string | undefined;
  readonly repository?: { readonly owner: string; readonly name: string; readonly fullName: string } | undefined;
  readonly sender?: string | undefined;
  readonly number?: number | undefined;
  readonly body?: string | undefined;
  readonly payload: Readonly<Record<string, unknown>>;
}

export type GitHubFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface GitHubForgeOptions {
  /** With this or `token`, what was entered by the user isn't looked at. */
  readonly apiBaseUrl?: string | undefined;
  readonly token?: string | undefined;
  readonly fetchImpl?: GitHubFetchLike | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  readonly savedKeys?: SavedKeys | undefined;
  /**
   * Enforce OS-level containment (`bwrap` / Seatbelt / Landlock) for git subprocesses
   * (`commit()` / `push()`). Accepts a boolean or live predicate (e.g. `() => policy.requiresOsContainment()`).
   */
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  /** Prefer OS sandbox wrapping for git subprocesses even when containment is not strictly required. */
  readonly useBubblewrap?: boolean | undefined;
  readonly stop?: AbortSignal | undefined;
}

function safeSlug(value: string, label: string): string {
  if (!/^[a-zA-Z0-9._-]+$/.test(value) || value === '.' || value === '..') {
    throw new Error(`Invalid GitHub ${label}: "${value}"`);
  }
  return encodeURIComponent(value);
}

function safeGitHubState(state: string): 'open' | 'closed' | 'all' {
  if (state === 'open' || state === 'closed' || state === 'all') {
    return state;
  }
  throw new Error(`Invalid GitHub state filter: "${state}"`);
}

const SAFE_GIT_REMOTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Strictly validate a git remote name: rejects raw URLs, schemes (`ext::`, `https://`),
 * colons, slashes, backslashes, `..`, leading `-`, `.lock`, whitespace, and control chars.
 */
function safeGitRemoteName(value: string): string {
  const trimmed = value.trim();
  if (
    !trimmed
    || /[\x00-\x20\x7f]/.test(value)
    || !SAFE_GIT_REMOTE_NAME_RE.test(trimmed)
    || trimmed.includes('..')
    || trimmed.endsWith('.')
    || /\.lock$/i.test(trimmed)
  ) {
    throw new Error(`Invalid git remote name: "${value}"`);
  }
  return trimmed;
}

/** A `+` in front would ask for a push by force, which isn't done here. */
function safeGitBranchName(value: string): string {
  if (!isBranchName(value) || value.startsWith('+')) throw new Error(`Invalid git branch name: "${value}"`);
  return value;
}

interface ParsedForgeRemoteUrl {
  readonly kind: 'https';
  readonly host: string;
  readonly port: string;
  readonly origin: string;
}

/**
 * Only allow `https://` remote URLs without embedded credentials targeting non-restricted
 * public hosts (or the explicitly configured custom GHES API hostname).
 * Rejects SSH (`ssh://`, SCP-style `user@host:path`, which cannot enforce SSRF DNS validation
 * and are blocked by `-c core.sshCommand=false` / `-c protocol.allow=never`), embedded
 * `user[:pass]@` credentials, local filesystem paths, `file://`, `ext::`, `fd::`, arbitrary
 * `helper::` remote helpers, plaintext `http://`, loopback, RFC1918, link-local, and cloud
 * metadata hosts via `@goodvibes/sandbox`'s `isRestrictedHost`.
 */
function parseAllowedForgeRemoteUrl(
  rawUrl: string,
  allowedCustomHost?: string,
): ParsedForgeRemoteUrl | null {
  const trimmed = rawUrl.trim();
  if (
    !trimmed
    || trimmed.length > MAX_FORGE_REMOTE_URL_LENGTH
    || trimmed.startsWith('-')
    || /[\x00-\x20\x7f]/.test(trimmed)
  ) {
    return null;
  }
  if (/^[A-Za-z0-9+.-]+::/i.test(trimmed)) {
    return null;
  }
  const isPermittedHost = (host: string): boolean => {
    const cleanHost = canonicalizeGitHubHost(host);
    if (!cleanHost) return false;
    if (allowedCustomHost !== undefined && cleanHost === allowedCustomHost) {
      return true;
    }
    return !isRestrictedHost(cleanHost);
  };
  if (!/^https:\/\//i.test(trimmed)) {
    return null;
  }
  // Reject characters that create JS WHATWG URL vs libcurl parser differentials
  // (backslashes rewritten to `/`, userinfo `@`, query `?`, fragment `#`).
  if (/[\\@?#]/.test(trimmed)) {
    return null;
  }
  const afterScheme = trimmed.slice('https://'.length);
  const slashIdx = afterScheme.indexOf('/');
  const rawAuthority = slashIdx === -1 ? afterScheme : afterScheme.slice(0, slashIdx);
  if (!rawAuthority || rawAuthority.includes('%')) {
    return null;
  }
  let rawHost: string;
  let rawPort: string | undefined;
  if (rawAuthority.startsWith('[')) {
    const closeIdx = rawAuthority.indexOf(']');
    if (closeIdx === -1) return null;
    rawHost = rawAuthority.slice(0, closeIdx + 1);
    const rest = rawAuthority.slice(closeIdx + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(':')) return null;
      rawPort = rest.slice(1);
    }
  } else {
    const firstColon = rawAuthority.indexOf(':');
    if (firstColon === -1) {
      rawHost = rawAuthority;
    } else {
      if (rawAuthority.indexOf(':', firstColon + 1) !== -1) return null;
      rawHost = rawAuthority.slice(0, firstColon);
      rawPort = rawAuthority.slice(firstColon + 1);
    }
  }
  if (!rawHost) {
    return null;
  }
  if (rawPort !== undefined) {
    if (!/^[1-9]\d{0,4}$/.test(rawPort)) {
      return null;
    }
    const portNum = Number.parseInt(rawPort, 10);
    if (portNum < 1 || portNum > 65535) {
      return null;
    }
  }
  try {
    const parsed = new URL(trimmed);
    const expectedPort = parsed.port || '443';
    if (
      parsed.protocol !== 'https:'
      || !parsed.hostname
      || parsed.hostname.endsWith('.')
      || parsed.username.length > 0
      || parsed.password.length > 0
      || parsed.search.length > 0
      || parsed.hash.length > 0
      || rawHost.toLowerCase() !== parsed.hostname.toLowerCase()
      || (rawPort !== undefined && rawPort !== expectedPort)
      || !isPermittedHost(parsed.hostname)
    ) {
      return null;
    }
    return {
      kind: 'https',
      host: parsed.hostname,
      port: expectedPort,
      origin: `${parsed.protocol}//${parsed.host}`,
    };
  } catch {
    return null;
  }
}

/**
 * Format verified DNS resolution results into a libcurl `CURLOPT_RESOLVE` entry
 * (`<host>:<port>:<ip1>[,<ip2>...]`) so `git-remote-https` connects strictly to the
 * pre-validated IP addresses instead of performing a second unpinned DNS lookup.
 * Returns `null` when `host` is already an IP literal (no DNS resolution occurs).
 */
function formatPinnedCurloptResolve(
  host: string,
  port: string,
  addresses: readonly string[],
): string | null {
  const cleanHost = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(cleanHost) !== 0) {
    return null;
  }
  const formattedAddrs: string[] = [];
  const seen = new Set<string>();
  for (const rawAddr of addresses) {
    const cleanAddr = rawAddr.replace(/^\[|\]$/g, '').trim();
    const family = isIP(cleanAddr);
    if (family === 4) {
      if (!seen.has(cleanAddr)) {
        seen.add(cleanAddr);
        formattedAddrs.push(cleanAddr);
      }
    } else if (family === 6) {
      const bracketed = `[${cleanAddr}]`;
      if (!seen.has(bracketed)) {
        seen.add(bracketed);
        formattedAddrs.push(bracketed);
      }
    } else {
      throw new Error(`Refused invalid resolved IP address "${rawAddr}" for git remote host "${cleanHost}"`);
    }
  }
  if (formattedAddrs.length === 0) {
    throw new Error(`DNS resolution returned no valid IP addresses for git remote host "${cleanHost}"`);
  }
  return `${cleanHost}:${port}:${formattedAddrs.join(',')}`;
}

/** GitHub hides or refuses this; asking less often would not help. */
class GitHubForbiddenError extends SignInNeededError {}

const isHourSpent = (headers: Headers): boolean => headers.get('x-ratelimit-remaining') === '0';

/**
 * GitHub counts what it is asked in an hour, 60 times without a token and several thousand with one, and how much it is
 * asked at once. Over either limit it answers with 429, or with 403 as for what a token may not do. Any other number is
 * about the request itself, also when that was the last one of the hour.
 */
const isOverLimit = ({ headers }: Response, said: string | undefined): boolean =>
  isHourSpent(headers) || headers.has('retry-after') || /\brate limit\b/i.test(said ?? '');

function overLimitError(headers: Headers, hasToken: boolean): AskedTooOftenError {
  const isForToken = !hasToken && isHourSpent(headers);
  return new AskedTooOftenError(`${askedTooOften('GitHub')}${isForToken ? ': without a token it answers only 60 times an hour' : ''}`, waitSaid(headers), isForToken);
}

/** Where the number alone doesn't say it: what the token lacks, an empty repository, issues that are switched off, or a branch without new commits. */
const SAYS_WHY: ReadonlySet<number> = new Set([403, 409, 410, 422]);

async function refusalOf(resp: Response, token: string | undefined): Promise<RefusedError> {
  const { status } = resp;
  const hasToken = token !== undefined;
  const said = SAYS_WHY.has(status) ? await reasonGiven('GitHub', resp, (text) => redactKnownValues(text, [token])) : undefined;
  if (!resp.bodyUsed) await resp.body?.cancel().catch(() => {});
  const refused = new ServiceRefusedError('GitHub', status, said);
  // A repository can do without issues, and a comment or an issue can be deleted.
  if (status === 410) return new RefusedError('NOT_ON_THIS_SERVER', refused.message);
  if (status === 429 || (status === 403 && isOverLimit(resp, said))) return overLimitError(resp.headers, hasToken);
  const waitMs = status >= 500 && resp.headers.has('retry-after') ? waitSaid(resp.headers) : undefined;
  if (waitMs !== undefined) return new RefusedError(refused.code, `${refused.message} It expects to answer again in ${inMinutes(waitMs)}.`);
  // A server of one's own can ask for a token before it shows anything.
  if (status !== 403 && status !== 404 && !(status === 401 && !hasToken)) return refused;
  if (hasToken) return new GitHubForbiddenError(refused.message);
  return new GitHubForbiddenError(status === 404
    ? `GitHub finds nothing there, or shows it only with a token, as for a private repository (HTTP ${status}).`
    : `GitHub does this only with a token (HTTP ${status}).`);
}

function assertPositiveInt(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid ${label}: ${String(value)}`);
  }
  return value;
}

/**
 * Constant-time HMAC-SHA256 verification of GitHub's `X-Hub-Signature-256` webhook header.
 */
export function verifyGitHubWebhookSignature(
  rawBody: string | Uint8Array,
  signatureHeader: string | null | undefined,
  secret: string,
): boolean {
  if (!secret || !signatureHeader) return false;
  const trimmed = signatureHeader.trim();
  if (!trimmed.startsWith('sha256=')) return false;
  const providedHex = trimmed.slice('sha256='.length);
  if (!/^[0-9a-f]{64}$/i.test(providedHex)) return false;
  const expectedHex = createHmac('sha256', secret).update(rawBody).digest('hex');
  const providedBuf = Buffer.from(providedHex.toLowerCase(), 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}

function readHeaderCaseInsensitive(headers: Readonly<Record<string, string | undefined>> | Headers, name: string): string | undefined {
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

/**
 * Parse and optionally HMAC-verify an inbound GitHub webhook payload.
 */
export function parseGitHubWebhookEvent(
  headers: Readonly<Record<string, string | undefined>> | Headers,
  rawBody: string,
  options?: { readonly secret?: string | undefined },
): GitHubWebhookEvent {
  if (options?.secret !== undefined) {
    const sig = readHeaderCaseInsensitive(headers, 'x-hub-signature-256');
    if (!verifyGitHubWebhookSignature(rawBody, sig, options.secret)) {
      throw new Error('Invalid GitHub webhook HMAC-SHA256 signature');
    }
  }
  const event = readHeaderCaseInsensitive(headers, 'x-github-event')?.trim() ?? '';
  const deliveryId = readHeaderCaseInsensitive(headers, 'x-github-delivery')?.trim() ?? '';
  if (!event) throw new Error('Missing X-GitHub-Event header');
  if (!deliveryId) throw new Error('Missing X-GitHub-Delivery header');
  const parsed = JSON.parse(rawBody) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('GitHub webhook payload must be a JSON object');
  }
  const obj = parsed as Record<string, unknown>;
  const repoObj = obj['repository'] && typeof obj['repository'] === 'object' ? (obj['repository'] as Record<string, unknown>) : undefined;
  const ownerObj = repoObj?.['owner'] && typeof repoObj['owner'] === 'object' ? (repoObj['owner'] as Record<string, unknown>) : undefined;
  const ownerLogin = typeof ownerObj?.['login'] === 'string' ? ownerObj['login'] : undefined;
  const repoName = typeof repoObj?.['name'] === 'string' ? repoObj['name'] : undefined;
  const fullName = typeof repoObj?.['full_name'] === 'string'
    ? repoObj['full_name']
    : ownerLogin && repoName
      ? `${ownerLogin}/${repoName}`
      : undefined;
  const senderObj = obj['sender'] && typeof obj['sender'] === 'object' ? (obj['sender'] as Record<string, unknown>) : undefined;
  const prObj = obj['pull_request'] && typeof obj['pull_request'] === 'object' ? (obj['pull_request'] as Record<string, unknown>) : undefined;
  const issueObj = obj['issue'] && typeof obj['issue'] === 'object' ? (obj['issue'] as Record<string, unknown>) : undefined;
  const commentObj = obj['comment'] && typeof obj['comment'] === 'object' ? (obj['comment'] as Record<string, unknown>) : undefined;
  const reviewObj = obj['review'] && typeof obj['review'] === 'object' ? (obj['review'] as Record<string, unknown>) : undefined;

  const num = typeof prObj?.['number'] === 'number'
    ? prObj['number']
    : typeof issueObj?.['number'] === 'number'
      ? issueObj['number']
      : typeof obj['number'] === 'number'
        ? obj['number']
        : undefined;
  const body = typeof commentObj?.['body'] === 'string'
    ? commentObj['body']
    : typeof reviewObj?.['body'] === 'string'
      ? reviewObj['body']
      : typeof prObj?.['body'] === 'string'
        ? prObj['body']
        : typeof issueObj?.['body'] === 'string'
          ? issueObj['body']
          : undefined;

  return {
    event,
    deliveryId,
    ...(typeof obj['action'] === 'string' ? { action: obj['action'] } : {}),
    ...(ownerLogin && repoName && fullName ? { repository: { owner: ownerLogin, name: repoName, fullName } } : {}),
    ...(typeof senderObj?.['login'] === 'string' ? { sender: senderObj['login'] } : {}),
    ...(num !== undefined ? { number: num } : {}),
    ...(body !== undefined ? { body } : {}),
    payload: obj,
  };
}

/** Bounded delivery-ID deduplicator for inbound GitHub webhooks. */
export class GitHubWebhookDeduplicator {
  private readonly seen = new Map<string, number>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  constructor(options?: { readonly maxEntries?: number | undefined; readonly ttlMs?: number | undefined }) {
    this.maxEntries = Math.max(16, options?.maxEntries ?? 1024);
    this.ttlMs = Math.max(1_000, options?.ttlMs ?? 10 * 60_000);
  }

  /** Returns `true` if `deliveryId` is new (and records it), `false` if already seen within TTL. */
  record(deliveryId: string, now = Date.now()): boolean {
    const key = deliveryId.trim();
    if (!key) return false;
    const prev = this.seen.get(key);
    if (prev !== undefined && now - prev <= this.ttlMs) {
      return false;
    }
    this.seen.delete(key);
    this.seen.set(key, now);
    if (this.seen.size > this.maxEntries) {
      for (const [k, ts] of this.seen) {
        if (now - ts > this.ttlMs || this.seen.size > this.maxEntries) {
          this.seen.delete(k);
        }
        if (this.seen.size <= this.maxEntries) break;
      }
    }
    return true;
  }
}

const UNRESOLVED_SECRET_REF_RE = /^(?:(?:Bearer|Basic|Token)\s+)?(?:op|secret|goodvibes):\/\//i;

function isUnresolvedSecretRef(value: string): boolean {
  return UNRESOLVED_SECRET_REF_RE.test(value.trim());
}

export class GitHubForgeService {
  /** The one that `options` name, without looking at what the user has entered. */
  private readonly given: GitHubServer | undefined;
  private readonly fetchImpl: GitHubFetchLike;
  private readonly dnsLookupFn?: DnsLookupFn | undefined;
  private readonly tokenOverride?: string | undefined;
  private readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  private readonly savedKeys?: SavedKeys | undefined;
  private readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  private readonly useBubblewrap: boolean;
  private readonly workflows = new Map<string, string>();
  /** The repositories, each with the token, that GitHub tells no marks of. */
  private readonly withoutMarks = new Set<string>();

  constructor(private readonly options: GitHubForgeOptions = {}) {
    this.given = options.apiBaseUrl !== undefined ? readGitHubAddress(options.apiBaseUrl) : options.token !== undefined ? GITHUB_COM : undefined;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.dnsLookupFn = options.dnsLookupFn;
    this.tokenOverride = options.token;
    this.secretResolver = options.secretResolver;
    this.savedKeys = options.savedKeys;
    this.requireOsContainment = options.requireOsContainment;
    this.useBubblewrap = Boolean(options.useBubblewrap);
  }

  /** The same service for one call, whose requests end with `stop`. Both remember the same workflows. */
  until(stop: AbortSignal | undefined): GitHubForgeService {
    return stop ? Object.create(this, { options: { value: { ...this.options, stop } } }) : this;
  }

  private resolveSafeTokenCandidate(raw: string | undefined): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (isUnresolvedSecretRef(trimmed)) {
      if (this.secretResolver) {
        try {
          const resolved = this.secretResolver(trimmed)?.trim();
          if (resolved && !isUnresolvedSecretRef(resolved)) {
            return resolved;
          }
        } catch {
          // Fail closed when an external secret ref cannot be resolved synchronously
        }
      }
      return undefined;
    }
    return trimmed;
  }

  private getToken(): string | undefined {
    const fromOverride = this.resolveSafeTokenCandidate(this.tokenOverride);
    if (fromOverride !== undefined) return fromOverride;
    if (this.tokenOverride !== undefined && this.tokenOverride.trim().length > 0) {
      // Explicit token override was an unresolved secret reference: fail closed instead of falling back to ambient env
      return undefined;
    }
    return this.enteredTokens()[0];
  }

  private enteredTokens(): string[] {
    const tokens = [
      ...TOKEN_KEYS.map((key) => this.savedToken(key)),
      ...TOKEN_KEYS.map((key) => this.resolveSafeTokenCandidate(process.env[key])),
    ];
    return tokens.filter((token) => token !== undefined);
  }

  /** Without `savedKeys` it can also be the one of the environment. */
  private savedToken(key: string): string | undefined {
    try {
      return this.resolveSafeTokenCandidate(this.savedKeys ? this.savedKeys.get(key) : this.secretResolver?.(key));
    } catch {
      return undefined;
    }
  }

  /** The name of the variable whose token is used. Undefined when it is a stored one, or none. */
  variableInUse(): string | undefined {
    try {
      return this.access().variable;
    } catch {
      return undefined;
    }
  }

  /** Which GitHub is asked, and with which token: the first one that was entered for this server. */
  private access(): GitHubAccess {
    if (this.given !== undefined) return { ...this.given, token: this.getToken() };
    const { server, address } = serverInForce(this.savedKeys, process.env);
    let refusal: string | undefined;
    for (const key of TOKEN_KEYS) {
      for (const isSaved of [false, true]) {
        const token = isSaved ? this.savedToken(key) : this.resolveSafeTokenCandidate(process.env[key]);
        const why = token !== undefined
          ? whyNotSent(key, { value: token, isSaved }, address, { env: process.env, savedFor: this.savedKeys?.savedFor })
          : server.ownHost !== undefined && this.savedKeys?.isSaved(key) ? cantBeRead(key) : undefined;
        if (token !== undefined && why === undefined) return { ...server, token, variable: isSaved ? undefined : key };
        if (isSaved) refusal ??= why;
      }
    }
    if (refusal !== undefined) throw new SignInNeededError(refusal);
    return { ...server, token: undefined };
  }

  private secretValues(): string[] {
    const token = this.getToken();
    return [...new Set([...(token === undefined ? [] : [token]), ...this.enteredTokens()])];
  }

  private async destinationOf({ apiBaseUrl, ownHost, token }: GitHubAccess): Promise<ResolvedDestination> {
    const { stop } = this.options;
    if (ownHost === undefined) return resolveSafePublicDestination(apiBaseUrl, this.dnsLookupFn, { requireHttps: true, signal: stop });
    const to = await resolveSafeServiceDestination(apiBaseUrl, 'GitHub address', { dnsLookupFn: this.dnsLookupFn, signal: stop });
    if (token !== undefined && to.url.protocol === 'http:' && !to.addresses.every(isRestrictedHost)) {
      throw new SignInNeededError(notEncrypted('GITHUB_TOKEN', ownHost));
    }
    return to;
  }

  private headers(token: string | undefined): Record<string, string> {
    const h: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      'user-agent': `GoodVibes/${GOODVIBES_VERSION}`,
      'x-github-api-version': '2022-11-28',
    };
    if (token) h['authorization'] = `Bearer ${token}`;
    return h;
  }

  private async requestJsonWithHeaders<T>(
    path: string | ((access: GitHubAccess) => string),
    init: { readonly method?: string | undefined; readonly body?: string | undefined },
    label: string,
    maxBytes = MAX_GITHUB_RESPONSE_BYTES,
  ): Promise<{ readonly data: T; readonly headers: Headers }> {
    const access = this.access();
    const { token } = access;
    const to = this.fetchImpl === fetch || this.dnsLookupFn !== undefined ? await this.destinationOf(access) : undefined;
    try {
      const resp = await requestFromService('GitHub', new URL(typeof path === 'string' ? `${access.apiBaseUrl}${path}` : path(access)), {
        method: init.method ?? 'GET',
        headers: this.headers(token),
        body: init.body,
        addresses: to?.addresses ?? [],
        fetchImpl: this.fetchImpl,
        stop: this.options.stop,
      });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(serviceMoved('GitHub', resp.status));
      }
      if (!resp.ok) throw await refusalOf(resp, token);
      const data = (await readBoundedJsonStrict(resp, maxBytes, label)) as T;
      return { data, headers: resp.headers };
    } catch (err) {
      if (init.method !== 'POST' || err instanceof RefusedError) throw err;
      throw new Error(whyServiceFailed(err, true), { cause: err });
    }
  }

  private async requestJson<T>(
    path: string,
    init: { readonly method?: string | undefined; readonly body?: string | undefined },
    label: string,
  ): Promise<T> {
    const res = await this.requestJsonWithHeaders<T>(path, init, label);
    return res.data;
  }

  private get containment(): VcsContainmentOptions {
    return { requireOsContainment: this.requireOsContainment, useBubblewrap: this.useBubblewrap };
  }

  /** Commit the folder `cwd`: all of its changes, or only those that are staged. What is staged elsewhere stays staged. */
  async commit(cwd: string, message: string, stageAll = true): Promise<{ sha: string; leftOut?: string }> {
    const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
    if (!message.trim()) {
      throw new Error('Commit message cannot be empty');
    }
    try {
      const leftOut = stageAll ? await stageFiles(safeCwd, ['.'], this.containment) : undefined;
      const { sha } = await commitStaged(safeCwd, message, this.containment);
      return { sha, ...(leftOut !== undefined ? { leftOut } : {}) };
    } catch (err) {
      throw new Error(redactKnownValues(err instanceof Error ? err.message : String(err), this.secretValues()));
    }
  }

  async push(cwd: string, remote = 'origin', branch?: string): Promise<{ ok: true; output: string }> {
    const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
    const safeRemote = safeGitRemoteName(remote);
    const safeBranch = branch !== undefined ? safeGitBranchName(branch) : undefined;
    // Verify ALL effective push URLs (`--push --all`) for `safeRemote` so repo-local `pushurl`
    // overrides cannot redirect `git push` to local paths, `file://`, `ext::`, `fd::`, SSH,
    // embedded-credential URLs, or internal/metadata hosts. Fail closed on output truncation.
    const remoteUrlRes = await execHardenedGit(
      safeCwd,
      ['remote', 'get-url', '--push', '--all', '--', safeRemote],
      // As for the push, so that settings of the repository that can't count are named before a name is looked up.
      { ...this.containment, maxOutputBytes: MAX_REMOTE_URL_LIST_BYTES, allowHttps: true },
    );
    if (remoteUrlRes.truncated) {
      throw new Error(`Refused git push: remote URL listing for "${safeRemote}" exceeded output limit and was truncated`);
    }
    if (remoteUrlRes.exitCode !== 0 || !remoteUrlRes.stdout.trim()) {
      throw new Error(`Unknown git remote "${safeRemote}"`);
    }
    const configuredUrls = remoteUrlRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (configuredUrls.length === 0) {
      throw new Error(`Unknown git remote "${safeRemote}"`);
    }
    if (configuredUrls.length > MAX_FORGE_PUSH_URLS) {
      throw new Error(`Refused git push: remote "${safeRemote}" has too many push URLs (${configuredUrls.length} > ${MAX_FORGE_PUSH_URLS})`);
    }
    const { ownHost } = this.given ?? serverInForce(this.savedKeys, process.env).server;
    const pinnedByHostPort = new Map<string, string>();
    // A proxy looks the names up itself, and behind one they may not be known here.
    const allowUnresolvedDns = everyGitSetting(safeCwd).some(({ key, value }) => /^(?:http|remote)\.(?:[^]*\.)?proxy$/.test(key) && value);
    for (const configuredUrl of configuredUrls) {
      const parsedRemote = parseAllowedForgeRemoteUrl(configuredUrl, ownHost);
      if (!parsedRemote) {
        throw new Error(`Refused unsafe git remote protocol or host for "${safeRemote}"`);
      }
      const canonicalRemoteHost = canonicalizeGitHubHost(parsedRemote.host);
      const hostPortKey = `${canonicalRemoteHost}:${parsedRemote.port}`;
      if (pinnedByHostPort.has(hostPortKey)) {
        continue;
      }
      const dest =
        ownHost !== undefined && canonicalRemoteHost === ownHost
          ? await resolveSafeServiceDestination(parsedRemote.origin, `git remote "${safeRemote}"`, {
              dnsLookupFn: this.dnsLookupFn, allowUnresolvedDns,
            })
          : await resolveSafePublicDestination(parsedRemote.origin, this.dnsLookupFn, { requireHttps: true, allowUnresolvedDns });
      const pin = dest.addresses.length > 0 ? formatPinnedCurloptResolve(parsedRemote.host, parsedRemote.port, dest.addresses) : null;
      if (pin !== null) {
        pinnedByHostPort.set(hostPortKey, pin);
      }
    }
    let targetBranch = safeBranch;
    if (targetBranch === undefined) {
      const headRefRes = await execHardenedGit(safeCwd, ['symbolic-ref', '--quiet', 'HEAD'], this.containment);
      if (headRefRes.exitCode !== 0 || headRefRes.truncated || !headRefRes.stdout.trim()) {
        throw new Error('Cannot push detached HEAD without an explicit branch name');
      }
      targetBranch = safeGitBranchName(headRefRes.stdout.trim().replace(/^refs\/heads\//, ''));
    }
    const secrets = this.secretValues();
    const commit = await sendLfsFiles(safeCwd, { remote: safeRemote, branch: targetBranch, addresses: configuredUrls }, this.containment).catch((err: unknown) => {
      throw new Error(`git push failed: ${redactKnownValues(err instanceof Error ? err.message : String(err), secrets)}`);
    });
    const refspec = `${commit ?? `refs/heads/${targetBranch}`}:refs/heads/${targetBranch}`;
    const args = [...pinnedAddresses(pinnedByHostPort.values()), 'push', '--no-verify', '--no-force', '--no-mirror', '--no-follow-tags', '--no-signed', '--', safeRemote, refspec];
    const res = await execHardenedGit(safeCwd, args, { ...this.containment, allowHttps: true, signInTo: configuredUrls });
    if (res.exitCode !== 0) {
      throw new Error(`git push failed: ${redactKnownValues(res.stderr || res.stdout, secrets)}`);
    }
    return { ok: true, output: redactKnownValues(res.stdout || res.stderr, secrets) };
  }

  async createPullRequest(input: {
    readonly owner: string;
    readonly repo: string;
    readonly title: string;
    readonly head: string;
    readonly base: string;
    readonly body?: string | undefined;
    readonly draft?: boolean | undefined;
  }): Promise<GitHubPullRequest> {
    const owner = safeSlug(input.owner, 'owner');
    const repo = safeSlug(input.repo, 'repo');
    const pr = await this.requestJson<{
      number: number;
      title: string;
      state: string;
      html_url: string;
      head?: { ref?: string };
      base?: { ref?: string };
    }>(
      `/repos/${owner}/${repo}/pulls`,
      {
        method: 'POST',
        body: JSON.stringify({
          title: input.title,
          head: input.head,
          base: input.base,
          body: input.body ?? '',
          draft: input.draft ?? false,
        }),
      },
      'GitHub PR create',
    );
    return {
      number: pr.number,
      title: pr.title,
      state: pr.state,
      url: pr.html_url,
      headBranch: pr.head?.ref ?? input.head,
      baseBranch: pr.base?.ref ?? input.base,
    };
  }

  async listPullRequests(owner: string, repo: string, state: GitHubListState = 'open'): Promise<GitHubPullRequest[]> {
    return [...(await this.pageOfPullRequests(owner, repo, state)).items];
  }

  /** One page of the pull requests, or without a cursor all of them. */
  pageOfPullRequests(owner: string, repo: string, state: GitHubListState = 'open', cursor?: string): Promise<ListPage<GitHubPullRequest>> {
    return this.pageOfList<{
      number: number;
      title: string;
      state: string;
      html_url: string;
      head?: { ref?: string };
      base?: { ref?: string };
    }, GitHubPullRequest>('pulls', 'GitHub PR list', { owner, repo, state, cursor }, (list) => list.map((pr) => ({
      number: pr.number,
      title: pr.title,
      state: pr.state,
      url: pr.html_url,
      headBranch: pr.head?.ref ?? '',
      baseBranch: pr.base?.ref ?? '',
    })));
  }

  private async pageOfList<TRow, TItem extends { readonly number: number }>(
    what: 'pulls' | 'issues',
    label: string,
    list: { readonly owner: string; readonly repo: string; readonly state: GitHubListState; readonly cursor: string | undefined },
    read: (rows: readonly TRow[]) => readonly TItem[],
  ): Promise<ListPage<TItem>> {
    const path = `/repos/${safeSlug(list.owner, 'owner')}/${safeSlug(list.repo, 'repo')}/${what}`;
    const query = { state: safeGitHubState(list.state), per_page: '100' };
    return readListPage(list.cursor, async (cursor) => {
      const { data: rows, headers } = await this.requestJsonWithHeaders<TRow[]>(`${path}?${pageQuery(query, cursor)}`, {}, label, MAX_LIST_PAGE_BYTES);
      return { items: Array.isArray(rows) ? read(rows) : [], nextCursor: nextPageQuery(headers) };
    }, (item) => item.number);
  }

  /**
   * What a failed job of GitHub Actions means, and in which try of its run it failed, asked by the check suite it
   * belongs to. Without a right to read the workflow the meaning stays open until the suite is over.
   */
  async judgeFailedJob(owner: string, repo: string, suiteId: number, listed?: WorkflowRun): Promise<GitHubJobVerdict> {
    const repository = `/repos/${safeSlug(owner, 'owner')}/${safeSlug(repo, 'repo')}`;
    const run = listed ?? (await this.unlessForbidden(() => this.requestJson<{ workflow_runs?: WorkflowRun[] }>(
      `${repository}/actions/runs?check_suite_id=${suiteId}&per_page=1`, {}, 'GitHub workflow run')))?.workflow_runs?.[0];
    const { status, conclusion } = run?.status !== undefined ? run : await this.requestJson<{ status?: string | null; conclusion?: string | null }>(
      `${repository}/check-suites/${suiteId}`, {}, 'GitHub check-suite');
    const means = await meaningOfFailedJob({
      ...(status === 'completed' ? { passed: conclusion === 'success' || conclusion === 'neutral' } : {}),
      workflow: async () => run && this.unlessForbidden(() => this.workflowOfRun(repository, run)),
    });
    return {
      means,
      runOf: (check, endedAt) => {
        if (run?.id === undefined || run.run_attempt === undefined) return check;
        const isOfOneBefore = Date.parse(endedAt ?? '') < Date.parse(run.run_started_at ?? '');
        return { ...check, ...runOfWorkflow(run.id, isOfOneBefore ? run.run_attempt - 1 : run.run_attempt) };
      },
    };
  }

  /** `judgeFailedJob` for all suites of a commit. A few are asked for one by one; of many, a request tells of a hundred. */
  private async judgeSuites(owner: string, repo: string, suiteIds: readonly number[], commit: string | undefined): Promise<ReadonlyMap<number, GitHubJobVerdict>> {
    const runs = suiteIds.length <= SUITES_AT_ONCE || commit === undefined ? [] : await this.unlessForbidden(() => this.everyRow(
      `/repos/${safeSlug(owner, 'owner')}/${safeSlug(repo, 'repo')}/actions/runs`,
      'GitHub workflow runs',
      (body: { readonly workflow_runs?: readonly WorkflowRun[] }) => body.workflow_runs,
      { head_sha: commit, exclude_pull_requests: 'true' },
    ));
    const runOfSuite = new Map((runs ?? []).map((run) => [run.check_suite_id, run] as const));
    const verdicts = new Map<number, GitHubJobVerdict>();
    for (let at = 0; at < suiteIds.length; at += SUITES_AT_ONCE) {
      await Promise.all(suiteIds.slice(at, at + SUITES_AT_ONCE).map(async (id) => {
        verdicts.set(id, await this.judgeFailedJob(owner, repo, id, runOfSuite.get(id)));
      }));
    }
    return verdicts;
  }

  /** The commit that a branch or tag is at, or a pull request. */
  async newestCommit(owner: string, repo: string, ref: string, prNumber?: number): Promise<string | undefined> {
    const repository = `/repos/${safeSlug(owner, 'owner')}/${safeSlug(repo, 'repo')}`;
    if (prNumber !== undefined) {
      const pull = await this.unlessForbidden(() => this.requestJson<{ head?: { sha?: string } }>(
        `${repository}/pulls/${assertPositiveInt(prNumber, 'GitHub PR number')}`, {}, 'GitHub PR'));
      if (pull?.head?.sha) return pull.head.sha;
    }
    const commits = await this.unlessForbidden(() => this.requestJson<Array<{ sha?: string }>>(
      `${repository}/commits?sha=${encodeURIComponent(ref)}&per_page=1`, {}, 'GitHub commits'));
    return commits?.[0]?.sha;
  }

  asker(): string {
    const { apiBaseUrl, token } = this.access();
    return askerAt(apiBaseUrl, token);
  }

  /**
   * A mark for each of these branches, all of them asked for at once: it is another one as soon as the branch or
   * anything about its checks has changed. For a name that is no branch there it is undefined, and one that is missing
   * has to be asked for by itself: GitHub doesn't tell, as without a token.
   */
  async marksOfBranches(owner: string, repo: string, branches: readonly string[]): Promise<ReadonlyMap<string, string | undefined>> {
    const { token } = this.access();
    if (token === undefined) return new Map();
    const asker = Bun.hash(`${token} ${owner}/${repo}`).toString(36);
    if (this.withoutMarks.has(asker)) return new Map();
    const parts = Array.from({ length: Math.ceil(branches.length / BRANCHES_AT_ONCE) }, (_, at) => branches.slice(at * BRANCHES_AT_ONCE, (at + 1) * BRANCHES_AT_ONCE));
    const found = await Promise.all(parts.map(async (part) => {
      const body = questionForMarks(safeSlug(owner, 'owner'), safeSlug(repo, 'repo'), part);
      const { data: answer, headers } = await this.requestJsonWithHeaders<AnswerForMarks>(questionAddress, { method: 'POST', body }, 'GitHub branches')
        .catch((err: unknown) => {
          if (err instanceof GitHubForbiddenError) this.withoutMarks.add(asker);
          throw err;
        });
      if (isOverPoints(answer)) throw overLimitError(headers, true);
      if (isNeverAnswered(answer)) this.withoutMarks.add(asker);
      return marksIn(answer, part);
    }));
    return new Map(found.flat().map(([branch, mark]) => [branch, mark && `${asker} ${mark}`]));
  }

  /** The workflow file as it was for the commit of the run, which never changes. */
  private async workflowOfRun(repository: string, run: WorkflowRun): Promise<string | undefined> {
    const path = run.path?.split('@')[0];
    if (!path || !run.head_sha) return undefined;
    const key = `${repository} ${run.head_sha} ${path}`;
    const known = this.workflows.get(key);
    if (known !== undefined) return known;
    const file = await this.requestJson<{ content?: string }>(
      `${repository}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(run.head_sha)}`, {}, 'GitHub workflow file');
    if (typeof file.content !== 'string') return undefined;
    const text = Buffer.from(file.content, 'base64').toString('utf8');
    const [oldest] = this.workflows.keys();
    if (oldest !== undefined && this.workflows.size >= MAX_KNOWN_WORKFLOWS) this.workflows.delete(oldest);
    this.workflows.set(key, text);
    return text;
  }

  /**
   * Everything that checks a commit: check runs, commit statuses, and suites with jobs still to come. With `verdict`, a
   * job that is allowed to fail comes back as `neutral` when it has, and as still running until that is known.
   */
  async getChecks(
    owner: string,
    repo: string,
    ref: string,
    options?: { readonly sparing?: boolean | undefined; readonly verdict?: boolean | undefined },
  ): Promise<GitHubCheckRun[]> {
    const trimmedRef = ref.trim();
    if (!trimmedRef || trimmedRef === '.' || trimmedRef === '..' || trimmedRef.split('/').some((seg) => seg === '.' || seg === '..')) {
      throw new Error(`Invalid git ref: "${ref}"`);
    }
    const commit = `/repos/${safeSlug(owner, 'owner')}/${safeSlug(repo, 'repo')}/commits/${encodeURIComponent(trimmedRef)}`;
    const jobs = await this.everyRow(`${commit}/check-runs`, 'GitHub check-runs', (body: { readonly check_runs?: readonly ListedCheckRun[] }) => body.check_runs)
      .catch((err: unknown) => {
        throw err instanceof ServiceRefusedError && err.status === 422 ? new BranchNotThereError('GitHub', trimmedRef) : err;
      });
    const failedJobs = new Map<GitHubCheckRun, RawGitHubCheckRun>();
    let out: GitHubCheckRun[] = jobs.map((c) => {
      const check = {
        name: c.name,
        status: c.status,
        conclusion: c.conclusion,
        detailsUrl: c.details_url ?? undefined,
        ...(options?.verdict ? { run: runOfCheckRun(c), commit: c.head_sha } : {}),
      };
      const hasFailed = c.conclusion !== null && !PASSING_CONCLUSIONS.has(c.conclusion);
      if (hasFailed && c.app?.slug === GITHUB_ACTIONS_APP && c.check_suite?.id !== undefined) failedJobs.set(check, c);
      return check;
    });
    if (options?.verdict && failedJobs.size > 0) {
      const suiteIds = [...new Set([...failedJobs.values()].map((c) => c.check_suite?.id ?? 0))];
      const verdicts = await this.judgeSuites(owner, repo, suiteIds, jobs[0]?.head_sha);
      out = out.map((check) => {
        const job = failedJobs.get(check);
        const verdict = job && verdicts.get(job.check_suite?.id ?? 0);
        return verdict ? asItCounts({ ...check, run: verdict.runOf(check.run, job.completed_at) }, verdict.means) : check;
      });
    }
    const isOver = (c: GitHubCheckRun): boolean => c.status === 'completed';
    // Without a token GitHub answers 60 times an hour: what still runs is enough to know.
    if (options?.sparing && !this.access().token && !out.every(isOver)) return out;
    const statuses = await this.unlessForbidden(() => this.everyRow(
      `${commit}/status`, 'GitHub commit statuses', (body: { readonly sha?: string; readonly statuses?: readonly CommitStatus[] }) =>
        body.statuses?.map((s) => ({ ...s, commit: body.sha }))));
    if (statuses) {
      out.push(...statuses.map((s) => ({
        name: s.context,
        status: s.state === 'pending' ? 'in_progress' : 'completed',
        conclusion: s.state === 'pending' ? null : s.state === 'success' ? 'success' : 'failure',
        detailsUrl: s.target_url ?? undefined,
        ...(options?.verdict ? { run: runOfCommitStatus(s), commit: s.commit } : {}),
      })));
    } else if (out.length > 0) {
      // Alone it would read as everything having passed, while nothing has checked the commit yet.
      out.push({ name: 'commit statuses (this token may not read them)', status: 'completed', conclusion: 'neutral' });
    }
    const hasPassed = out.length > 0 && out.every((c) => isOver(c) && c.conclusion !== 'failure');
    if (hasPassed || (!options?.sparing && jobs.length >= SUITES_WITH_LISTED_JOBS)) {
      const suites = await this.unlessForbidden(() => this.everyRow(
        `${commit}/check-suites`, 'GitHub check-suites', (body: { readonly check_suites?: readonly CheckSuite[] }) => body.check_suites)) ?? [];
      const listed = new Set(jobs.map((job) => job.check_suite?.id));
      for (const { id, status, conclusion, app, latest_check_runs_count: count = 0 } of suites) {
        const isUnlisted = suites.length > SUITES_WITH_LISTED_JOBS && !listed.has(id);
        const name = app?.name ?? 'check suite';
        if (status === 'completed') {
          if (isUnlisted && count > 0) out.push({ name: `${name}, an older run`, status, conclusion: conclusion ?? 'neutral' });
          // A job that waits for another one is not listed until that one is over; its suite is not over then. GitHub opens
          // a suite for every installed app, also for one that never checks anything.
        } else if ((hasPassed || isUnlisted) && (count > 0 || app?.slug === GITHUB_ACTIONS_APP)) {
          out.push({ name, status: 'in_progress', conclusion: null });
        }
      }
    }
    return out;
  }

  /** The whole of a list that GitHub hands out in pages. */
  private async everyRow<TBody, TRow extends { readonly id?: number | undefined }>(
    path: string,
    label: string,
    rowsOf: (body: TBody) => readonly TRow[] | undefined,
    query: Readonly<Record<string, string>> = {},
  ): Promise<readonly TRow[]> {
    const { items } = await readListPage<TRow>(undefined, async (cursor) => {
      // A check run can bring a report of its own along.
      const { data, headers } = await this.requestJsonWithHeaders<TBody>(`${path}?${pageQuery({ ...query, per_page: '100' }, cursor)}`, {}, label, MAX_LIST_PAGE_BYTES);
      return { items: rowsOf(data) ?? [], nextCursor: nextPageQuery(headers) };
    }, (row) => row.id ?? JSON.stringify(row));
    return items;
  }

  /** Nothing when the token has no right to what is asked. */
  private async unlessForbidden<T>(read: () => Promise<T>): Promise<T | undefined> {
    try {
      return await read();
    } catch (err) {
      if (err instanceof GitHubForbiddenError) return undefined;
      throw err;
    }
  }

  async listIssues(owner: string, repo: string, state: GitHubListState = 'open'): Promise<GitHubIssue[]> {
    return [...(await this.pageOfIssues(owner, repo, state)).items];
  }

  /** One page of the issues, or without a cursor all of them. GitHub counts pull requests as issues, so a page can be short. */
  pageOfIssues(owner: string, repo: string, state: GitHubListState = 'open', cursor?: string): Promise<ListPage<GitHubIssue>> {
    return this.pageOfList<{ number: number; title: string; state: string; html_url: string; pull_request?: unknown }, GitHubIssue>(
      'issues',
      'GitHub issues list',
      { owner, repo, state, cursor },
      (list) => list.filter((i) => !i.pull_request).map((i) => ({ number: i.number, title: i.title, state: i.state, url: i.html_url })),
    );
  }

  async createIssue(input: { readonly owner: string; readonly repo: string; readonly title: string; readonly body?: string | undefined; readonly labels?: readonly string[] | undefined }): Promise<{ readonly number: number; readonly title: string; readonly url: string }> {
    const data = await this.requestJson<{ number: number; title: string; html_url: string }>(
      `/repos/${safeSlug(input.owner, 'owner')}/${safeSlug(input.repo, 'repo')}/issues`,
      {
        method: 'POST',
        body: JSON.stringify({
          title: input.title,
          body: input.body ?? '',
          ...(input.labels && input.labels.length > 0 ? { labels: input.labels } : {}),
        }),
      },
      'GitHub issue creation',
    );
    return { number: data.number, title: data.title, url: data.html_url };
  }

  async commentOnPullRequest(input: { readonly owner: string; readonly repo: string; readonly number: number; readonly body: string }): Promise<{ readonly id: number; readonly url: string }> {
    const num = assertPositiveInt(input.number, 'GitHub PR/issue number');
    const data = await this.requestJson<{ id: number; html_url: string }>(
      `/repos/${safeSlug(input.owner, 'owner')}/${safeSlug(input.repo, 'repo')}/issues/${num}/comments`,
      {
        method: 'POST',
        body: JSON.stringify({ body: input.body }),
      },
      'GitHub PR comment',
    );
    return { id: data.id, url: data.html_url };
  }

  async postPRReview(input: {
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
    readonly body: string;
    readonly event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
  }): Promise<{ readonly id: number; readonly state: string; readonly url: string }> {
    const num = assertPositiveInt(input.number, 'GitHub PR number');
    const data = await this.requestJson<{ id: number; state?: string; html_url?: string }>(
      `/repos/${safeSlug(input.owner, 'owner')}/${safeSlug(input.repo, 'repo')}/pulls/${num}/reviews`,
      {
        method: 'POST',
        body: JSON.stringify({ body: input.body, event: input.event }),
      },
      'GitHub PR review',
    );
    return { id: data.id, state: data.state ?? input.event, url: data.html_url ?? '' };
  }

  /**
   * Check whether a comment or review carrying `marker` (e.g. `<!-- goodvibes:op=<id> -->`)
   * already exists on the target issue/PR to prevent duplicate replies across restarts.
   */
  async hasReplyWithMarker(input: {
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
    readonly kind: 'issue-comment' | 'pr-review';
    readonly marker: string;
    readonly sinceMs?: number | undefined;
  }): Promise<boolean> {
    if (!input.marker) {
      throw new Error('Invalid GitHub reply marker: marker cannot be empty');
    }
    let sinceIso: string | undefined;
    if (input.sinceMs !== undefined) {
      if (typeof input.sinceMs !== 'number' || !Number.isFinite(input.sinceMs)) {
        throw new Error(`Invalid sinceMs timestamp: ${String(input.sinceMs)}`);
      }
      const d = new Date(input.sinceMs);
      if (Number.isNaN(d.getTime())) {
        throw new Error(`Invalid sinceMs timestamp: ${String(input.sinceMs)}`);
      }
      sinceIso = d.toISOString();
    }
    const num = assertPositiveInt(input.number, 'GitHub PR/issue number');
    const owner = safeSlug(input.owner, 'owner');
    const repo = safeSlug(input.repo, 'repo');
    const isReview = input.kind === 'pr-review';
    const path = isReview ? `/repos/${owner}/${repo}/pulls/${num}/reviews` : `/repos/${owner}/${repo}/issues/${num}/comments`;
    const query = { per_page: '100', ...(!isReview && sinceIso !== undefined ? { since: sinceIso } : {}) };
    const pages = eachListPage(async (cursor) => {
      const { data, headers } = await this.requestJsonWithHeaders<unknown>(`${path}?${pageQuery(query, cursor)}`, {}, 'GitHub marker check', MAX_LIST_PAGE_BYTES);
      return { items: Array.isArray(data) ? data as readonly ({ readonly body?: unknown } | null)[] : [], nextCursor: nextPageQuery(headers) };
    }, (row) => JSON.stringify(row));
    for await (const { items } of pages) {
      if (items.some((item) => typeof item?.body === 'string' && item.body.includes(input.marker))) return true;
    }
    return false;
  }
}

export function createForgeGitHubModule(service = new GitHubForgeService()): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'forge-github',
      name: 'GitHub Forge',
      version: '4.4.0',
      kind: 'forge',
      description: 'Commit, push, open pull requests, comment, manage issues, and inspect CI checks on GitHub',
      capabilities: ['github.commit', 'github.push', 'github.pr', 'github.issues', 'github.checks'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'github.commit',
        riskClass: 'write',
        description: 'Stage and commit working tree changes',
        inputSchema: z.object({ cwd: z.string().min(1), message: z.string().min(1), stageAll: z.boolean().optional() }),
        handler: async (p) => service.commit(p.cwd, p.message, p.stageAll ?? true),
      });
      ctx.registerRpc({
        method: 'github.push',
        riskClass: 'network',
        description: 'Push a local Git branch to a remote',
        inputSchema: z.object({ cwd: z.string().min(1), remote: z.string().min(1).optional(), branch: z.string().min(1).optional() }),
        handler: async (p) => {
          await service.push(p.cwd, p.remote ?? 'origin', p.branch);
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'github.pr.list',
        riskClass: 'network',
        description: 'List GitHub pull requests: all of them, or page by page with cursor (empty for the first page, then nextCursor)',
        inputSchema: z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          state: z.enum(['open', 'closed', 'all']).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
        }),
        handler: async (p, call) => {
          const { items: pullRequests, nextCursor } = await service.until(call?.signal).pageOfPullRequests(p.owner, p.repo, p.state ?? 'open', p.cursor);
          return { pullRequests, nextCursor };
        },
      });
      ctx.registerRpc({
        method: 'github.pr.create',
        riskClass: 'network',
        description: 'Create a GitHub pull request',
        inputSchema: z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          title: z.string().min(1),
          head: z.string().min(1),
          base: z.string().min(1),
          body: z.string().optional(),
          draft: z.boolean().optional(),
        }),
        handler: async (p) => service.createPullRequest(p),
      });
      ctx.registerRpc({
        method: 'github.pr.comment',
        riskClass: 'network',
        description: 'Post a comment on a GitHub pull request or issue',
        inputSchema: z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive(),
          body: z.string().min(1),
        }),
        handler: async (p) => service.commentOnPullRequest(p),
      });
      ctx.registerRpc({
        method: 'github.pr.review',
        riskClass: 'network',
        description: 'Post a review on a GitHub pull request',
        inputSchema: z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive(),
          body: z.string(),
          event: z.enum(['APPROVE', 'REQUEST_CHANGES', 'COMMENT']),
        }),
        handler: async (p) => service.postPRReview(p),
      });
      ctx.registerRpc({
        method: 'github.issues.list',
        riskClass: 'network',
        description: 'List GitHub issues: all of them, or page by page with cursor (empty for the first page, then nextCursor)',
        inputSchema: z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          state: z.enum(['open', 'closed', 'all']).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
        }),
        handler: async (p, call) => {
          const { items: issues, nextCursor } = await service.until(call?.signal).pageOfIssues(p.owner, p.repo, p.state ?? 'open', p.cursor);
          return { issues, nextCursor };
        },
      });
      ctx.registerRpc({
        method: 'github.issues.create',
        riskClass: 'network',
        description: 'Create a GitHub issue',
        inputSchema: z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          title: z.string().min(1),
          body: z.string().optional(),
          labels: z.array(z.string()).optional(),
        }),
        handler: async (p) => service.createIssue(p),
      });
      ctx.registerRpc({
        method: 'github.checks',
        riskClass: 'network',
        description: 'Fetch GitHub CI check runs for a ref',
        inputSchema: z.object({ owner: z.string().min(1), repo: z.string().min(1), ref: z.string().min(1) }),
        handler: async (p, call) => ({ checks: await service.until(call?.signal).getChecks(p.owner, p.repo, p.ref) }),
      });
    },
  });
}
