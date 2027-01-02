import { Database } from 'bun:sqlite';
import { spawn as spawnChildProcess } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { nameOfProgram, type ClientAccess, type GoodVibesClient, type GoodVibesRpcCallOptions } from '@goodvibes/client-runtime';
import {
  AUTONOMY_LEVELS,
  isThisComputer,
  PERMISSION_MODES,
  type AutonomyLevel,
  type PermissionMode,
  type RiskClass,
} from '@goodvibes/contracts';
import {
  howToSignIn,
  isDaemonSupervised,
  isStartCheck,
  KEEPS_COPY,
  NewerDataError,
  notStartedAgain,
  ownCheckout,
  relaunchUntilItRuns,
  relaunchWhenUnwatched,
  setUpAsInTerminal,
  START_AGAIN,
  startArgs,
  startDaemon,
  startWhenThereIsRoom,
  stripInheritedSupervisorEnv,
  untilDataMayBeReadable,
  type DaemonOptions,
  type RunningDaemon,
  type ServiceStart,
} from '@goodvibes/daemon';
import type { AgentDriver } from '@goodvibes/driver-core';
import { readConnectionFile } from '@goodvibes/driver-native';
import { claimIn, EventSink, homeHolder, HomeLockBusyError, whyItWaits, type HomeOwnerClaim } from '@goodvibes/kernel';
import {
  loadManagedPolicy,
  notInManagedPolicy,
  parseManagedPolicyObject,
  PolicyGate,
  type ManagedPolicy,
  type PolicyDecision,
  type PolicyRequest,
} from '@goodvibes/policy';
import { createContainedKeychainRunner, endSignals, keepLauncher, launchDetachedCommand } from '@goodvibes/sandbox';
import { emitUsageError, formatHostForUrl, type ParsedCliArgs } from './cli-args.ts';
import { CommandClient } from './command-client.ts';
import { withWayOut } from './host-keys.ts';
import { clearKilledServices, newPassingFolder, notePassingService, removePassingFolder } from './ephemeral-services.ts';
import { savedAtHome } from './ssh-credential-store.ts';
import { webUiUrl } from './web-ui-url.ts';

export interface DiscoveryFile {
  readonly pid?: number | undefined;
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  /** The address it was started with, when that is one in the network. It is reached at `host` beside it. */
  readonly listensAt?: string | undefined;
  readonly url?: string | undefined;
  readonly wsUrl: string;
  readonly token: string;
  /** The version it says it is. */
  readonly version?: string | undefined;
}

const MAX_HEALTH_BODY_BYTES = 64 * 1024;

const bareHost = (host: string): string => host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');

const isEveryAddress = (host: string): boolean => ['0.0.0.0', '::'].includes(bareHost(host));

/** Where a service is reached that listens at this host: one that listens at every address, at 127.0.0.1 or ::1. */
function plainHost(rawHost: string): string {
  const host = bareHost(rawHost);
  if (host === '0.0.0.0') return '127.0.0.1';
  return host === '::' ? '::1' : host;
}

/**
 * Whether what goes to this host stays on this computer, also when it is an address of it in the network. A service up to 4.4.0
 * that was started with --hostname has only that one.
 */
async function isHere(host: string): Promise<boolean> {
  if (isThisComputer(host)) return true;
  const own = new Set(Object.values(networkInterfaces()).flatMap((all) => all?.map(({ address }) => address) ?? []));
  const named = await lookup(host, { all: true }).catch(() => []);
  return named.length > 0 && named.every(({ address }) => own.has(address) || isThisComputer(address));
}

function parseExplicitUrlPort(u: URL): number | null {
  if (u.port) {
    if (!/^\d+$/.test(u.port)) return null;
    const p = Number.parseInt(u.port, 10);
    return p >= 1 && p <= 65535 ? p : null;
  }
  if (u.protocol === 'http:' || u.protocol === 'ws:') return 80;
  if (u.protocol === 'https:' || u.protocol === 'wss:') return 443;
  return null;
}

function isLoopbackHttpUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return isThisComputer(plainHost(u.hostname));
  } catch {
    return false;
  }
}

function isDaemonPidAliveAndOwned(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    // ESRCH (dead process) or EPERM (different UID — not our daemon)
    return false;
  }
  if (process.platform === 'linux') {
    try {
      const statusText = readFileSync(`/proc/${pid}/status`, 'utf8');
      const stateMatch = /^State:\s*(\S)/m.exec(statusText);
      if (stateMatch?.[1] === 'Z' || stateMatch?.[1] === 'X') return false;
      if (typeof process.getuid === 'function') {
        const uidMatch = /^Uid:\s*(\d+)/m.exec(statusText);
        if (uidMatch && Number.parseInt(uidMatch[1]!, 10) !== process.getuid()) return false;
      }
      const cmdlineBuf = readFileSync(`/proc/${pid}/cmdline`);
      if (cmdlineBuf.length > 0) {
        const cmdline = cmdlineBuf.toString('utf8').replace(/\0+/g, ' ').toLowerCase();
        if (!cmdline.includes('bun') && !cmdline.includes('goodvibes') && !cmdline.includes('node')) {
          return false;
        }
      }
    } catch {
      // If /proc is restricted/hidden (hidepid), rely on process.kill(pid, 0) liveness+UID check above
    }
  }
  return true;
}

async function readBoundedResponseText(resp: Response, maxBytes: number): Promise<string | null> {
  const contentLen = resp.headers.get('content-length');
  if (contentLen && Number.parseInt(contentLen, 10) > maxBytes) {
    await resp.body?.cancel().catch(() => {});
    return null;
  }
  if (!resp.body) {
    const text = await resp.text();
    return Buffer.byteLength(text, 'utf8') > maxBytes ? null : text;
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function readLiveDiscovery(dataDir: string): Promise<DiscoveryFile | null> {
  const path = join(dataDir, 'daemon.json');
  if (!existsSync(path)) return null;
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 64 * 1024) return null;
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<DiscoveryFile>;
    if (typeof parsed.wsUrl !== 'string' || typeof parsed.token !== 'string') return null;
    if (!parsed.wsUrl.trim() || !parsed.token.trim()) return null;
    if (/[\x00-\x1f\x7f]/.test(parsed.token)) return null;
    if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return null;
    if (!isDaemonPidAliveAndOwned(parsed.pid)) return null;
    // It still answers while another machine takes over its chats, and is gone a moment later.
    const claim = claimIn(dataDir);
    if (claim?.pid === parsed.pid && claim.service === 'ending') return null;

    const wsParsed = new URL(parsed.wsUrl);
    if (wsParsed.protocol !== 'ws:' && wsParsed.protocol !== 'wss:') return null;
    if (wsParsed.username || wsParsed.password || wsParsed.search || wsParsed.hash) return null;
    if (wsParsed.pathname !== '/ws' && wsParsed.pathname !== '/' && wsParsed.pathname !== '') return null;
    const wsHost = plainHost(wsParsed.hostname);
    const wsPort = parseExplicitUrlPort(wsParsed);
    if (!wsHost || wsPort === null) return null;

    if (parsed.host !== undefined) {
      if (typeof parsed.host !== 'string') return null;
      if (plainHost(parsed.host) !== wsHost) return null;
    }
    if (parsed.listensAt !== undefined && typeof parsed.listensAt !== 'string') return null;
    if (parsed.port !== undefined) {
      if (typeof parsed.port !== 'number' || !Number.isInteger(parsed.port) || parsed.port < 1 || parsed.port > 65535) {
        return null;
      }
      if (parsed.port !== wsPort) return null;
    }

    const expectedHttpProto = wsParsed.protocol === 'wss:' ? 'https:' : 'http:';
    let canonicalHttpOrigin = `${expectedHttpProto}//${wsHost.includes(':') ? `[${wsHost}]` : wsHost}:${wsPort}`;
    if (parsed.url !== undefined) {
      if (typeof parsed.url !== 'string' || !parsed.url.trim()) return null;
      const httpParsed = new URL(parsed.url);
      if (httpParsed.protocol !== expectedHttpProto) return null;
      if (httpParsed.username || httpParsed.password || httpParsed.search || httpParsed.hash) return null;
      if (httpParsed.pathname !== '' && httpParsed.pathname !== '/') return null;
      const httpPort = parseExplicitUrlPort(httpParsed);
      if (plainHost(httpParsed.hostname) !== wsHost || httpPort !== wsPort) return null;
      canonicalHttpOrigin = httpParsed.origin;
    }
    if (!await isHere(wsHost)) return null;

    const healthUrl = `${canonicalHttpOrigin}/health`;
    const resp = await fetch(healthUrl, {
      signal: AbortSignal.timeout(1_500),
      redirect: 'manual',
    });
    if (resp.status !== 200) {
      await resp.body?.cancel().catch(() => {});
      return null;
    }
    const rawBody = await readBoundedResponseText(resp, MAX_HEALTH_BODY_BYTES);
    if (rawBody === null) return null;
    const json = JSON.parse(rawBody) as unknown;
    if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
    const rec = json as Record<string, unknown>;
    if (rec['ok'] !== true) return null;
    if (typeof rec['version'] !== 'string' || rec['version'].trim().length === 0) {
      return null;
    }
    if (typeof rec['cursor'] !== 'number' || !Number.isFinite(rec['cursor'])) {
      return null;
    }
    return {
      pid: parsed.pid,
      ...(parsed.host !== undefined ? { host: parsed.host } : {}),
      ...(parsed.port !== undefined ? { port: parsed.port } : {}),
      ...(parsed.listensAt !== undefined ? { listensAt: parsed.listensAt } : {}),
      url: parsed.url ?? canonicalHttpOrigin,
      wsUrl: parsed.wsUrl,
      token: parsed.token,
      version: rec['version'],
    };
  } catch {
    // Stale or invalid discovery file from dead/untrusted daemon
  }
  return null;
}

export type SayWaiting = (line: string) => void;

const LOOK_MS = 50;
/** Whoever waits for less than this needs no explanation. */
const SAY_AFTER_MS = 1_000;

/** Says why nothing happens yet, and says it again only when there is another reason. */
export function waitingLines(say: SayWaiting = (line) => { process.stderr.write(`${line}\n`); }): (why: string) => void {
  const since = Date.now();
  let said: string | undefined;
  return (why) => {
    if (why === said || Date.now() - since < SAY_AFTER_MS) return;
    said = why;
    say(why);
  };
}

const isStarting = (pid: number | undefined): string => `GoodVibes is starting${pid ? ` (process ${pid})` : ''}…`;
export const isEnding = (pid: number, why = 'Waiting until it has stored everything…'): string => `GoodVibes${pid > 0 ? ` (process ${pid})` : ''} is ending. ${why}`;

/**
 * Brings a service the key to the saved passwords when that waits for a keychain it can't reach, as one does that was started
 * without the desktop. Gets told what has the data folder now, and is ended by its signal. The answer says for what that waits.
 */
export function keyBringer(dataDir: string, signal: AbortSignal): (holder: HomeOwnerClaim) => string {
  let broughtTo: string | undefined;
  let problem: string | undefined;
  return (holder) => {
    const wait = `${holder.pid} ${holder.why}`;
    if (holder.service !== 'waiting') return whyWaiting(dataDir, holder);
    if (wait !== broughtTo) {
      broughtTo = wait;
      problem = undefined;
      void import('@goodvibes/secrets').then(async ({ bringKeyWithinReach, VaultShutError }) => {
        try {
          await bringKeyWithinReach(dataDir, createContainedKeychainRunner(), signal);
        } catch (err) {
          // The keychain can be reached from here, and the key isn't in it. For anything else the service says for what it still waits.
          if (err instanceof VaultShutError) problem = whyItWaits(dataDir, { why: err.whileWaiting, wayOut: 'without-secrets' });
        }
      });
    }
    return problem ?? whyWaiting(dataDir, holder);
  };
}

export function whyWaiting(dataDir: string, holder: HomeOwnerClaim): string {
  const { pid, service } = holder;
  const why = whyItWaits(dataDir, holder);
  const which = pid > 0 ? ` (process ${pid})` : '';
  if (service === 'waiting' && why !== undefined) return why;
  if (service === 'starting' || service === 'waiting') return isStarting(pid);
  if (service === 'copying') return KEEPS_COPY;
  if (service === 'ending') return isEnding(pid, why);
  if (service === 'running') return `GoodVibes${which} is running, but has not answered yet. Waiting for it…`;
  return `Another GoodVibes program${which} is at work on the data. Waiting until it is done…`;
}

function hasSaidWhereItIs(dataDir: string, pid: number): boolean {
  try {
    return (JSON.parse(readFileSync(join(dataDir, 'daemon.json'), 'utf8')) as Partial<DiscoveryFile>).pid === pid;
  } catch {
    return false;
  }
}

/**
 * The service that runs. One that is only starting is waited for as long as it lives, as its database may be large, and
 * so is one that is ending, or a command that works on the data. Undefined when nothing has the home folder. Throws when
 * a running service has it and has not said where it can be reached.
 */
export async function runningService(dataDir: string, say?: SayWaiting): Promise<DiscoveryFile | undefined> {
  const tell = waitingLines(say);
  const isOver = new AbortController();
  const bringKey = keyBringer(dataDir, isOver.signal);
  try {
    while (true) {
      const service = await readLiveDiscovery(dataDir);
      if (service) return service;
      const holder = homeHolder(dataDir);
      if (!holder) return undefined;
      if (holder.service === 'running' && !hasSaidWhereItIs(dataDir, holder.pid)) {
        throw new HomeLockBusyError(dataDir, holder.pid, holder.claimedAt);
      }
      tell(bringKey(holder));
      await pause(LOOK_MS);
    }
  } finally {
    isOver.abort();
  }
}

export interface PersistedPolicyState {
  readonly savedMode: PermissionMode;
  readonly neverRunPatterns: Array<{ readonly id: string; readonly pattern: string; readonly label: string }>;
  readonly rules: ReturnType<EventSink['listPermissionRules']>;
}

const VALID_RULE_SCOPES: ReadonlySet<string> = new Set(['once', 'session', 'workspace', 'always']);

interface RawPermissionRuleRow {
  readonly id: unknown;
  readonly scope: unknown;
  readonly session_id: unknown;
  readonly workspace_root: unknown;
  readonly tool_name: unknown;
  readonly command_prefix: unknown;
  readonly path_prefix: unknown;
  readonly match_key: unknown;
  readonly covers: unknown;
  readonly host: unknown;
  readonly in_advance: unknown;
  readonly action: unknown;
  readonly created_at: unknown;
}

function validatePersistedPermissionMode(rawMode: unknown): PermissionMode {
  if (typeof rawMode !== 'string' || !(PERMISSION_MODES as readonly string[]).includes(rawMode)) {
    throw new Error(`Malformed permissions.mode setting (expected one of ${PERMISSION_MODES.join(', ')})`);
  }
  return rawMode as PermissionMode;
}

function validatePersistedAutonomyLevel(rawLevel: unknown): AutonomyLevel {
  if (typeof rawLevel !== 'string' || !(AUTONOMY_LEVELS as readonly string[]).includes(rawLevel)) {
    throw new Error(`Malformed autonomy.level setting (expected one of ${AUTONOMY_LEVELS.join(', ')})`);
  }
  return rawLevel as AutonomyLevel;
}

/**
 * Strictly validate persisted `permissions.neverRun` rows against the exact shape
 * enforced by `startDaemon()` (`apps/daemon/src/server.ts`) so malformed items fail
 * closed instead of being silently filtered out or defaulted to `[]`.
 */
function validateStrictPersistedNeverRun(
  rawNeverRun: unknown,
): Array<{ readonly id: string; readonly pattern: string; readonly label: string }> {
  if (!Array.isArray(rawNeverRun)) {
    throw new Error('Malformed permissions.neverRun setting (expected array)');
  }
  const validated: Array<{ readonly id: string; readonly pattern: string; readonly label: string }> = [];
  for (const item of rawNeverRun) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Malformed permissions.neverRun entry (expected object)');
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec['id'] !== 'string' || rec['id'].trim().length === 0) {
      throw new Error('Malformed permissions.neverRun entry: missing non-empty string id');
    }
    if (typeof rec['pattern'] !== 'string' || rec['pattern'].trim().length === 0) {
      throw new Error('Malformed permissions.neverRun entry: missing non-empty string pattern');
    }
    if (typeof rec['label'] !== 'string' || rec['label'].trim().length === 0) {
      throw new Error('Malformed permissions.neverRun entry: missing non-empty string label');
    }
    validated.push({
      id: rec['id'],
      pattern: rec['pattern'],
      label: rec['label'],
    });
  }
  return validated;
}

function parsePersistedPermissionRuleRow(
  r: RawPermissionRuleRow,
): ReturnType<EventSink['listPermissionRules']>[number] {
  if (typeof r.id !== 'string' || r.id.trim().length === 0) {
    throw new Error('Malformed permission_rules row: invalid id');
  }
  if (typeof r.scope !== 'string' || !VALID_RULE_SCOPES.has(r.scope)) {
    throw new Error(`Malformed permission_rules row "${r.id}": invalid scope`);
  }
  if (typeof r.tool_name !== 'string' || r.tool_name.trim().length === 0) {
    throw new Error(`Malformed permission_rules row "${r.id}": invalid tool_name`);
  }
  if (r.action !== 'allow' && r.action !== 'deny') {
    throw new Error(`Malformed permission_rules row "${r.id}": invalid action`);
  }
  if (typeof r.created_at !== 'number' || !Number.isFinite(r.created_at)) {
    throw new Error(`Malformed permission_rules row "${r.id}": invalid created_at`);
  }
  if (r.session_id !== null && typeof r.session_id !== 'string') {
    throw new Error(`Malformed permission_rules row "${r.id}": invalid session_id`);
  }
  if (r.workspace_root !== null && typeof r.workspace_root !== 'string') {
    throw new Error(`Malformed permission_rules row "${r.id}": invalid workspace_root`);
  }
  if (r.command_prefix !== null && typeof r.command_prefix !== 'string') {
    throw new Error(`Malformed permission_rules row "${r.id}": invalid command_prefix`);
  }
  if (r.path_prefix !== null && typeof r.path_prefix !== 'string') {
    throw new Error(`Malformed permission_rules row "${r.id}": invalid path_prefix`);
  }
  if (r.match_key !== null && typeof r.match_key !== 'string') {
    throw new Error(`Malformed permission_rules row "${r.id}": invalid match_key`);
  }
  if (r.host !== null && typeof r.host !== 'string') {
    throw new Error(`Malformed permission_rules row "${r.id}": invalid host`);
  }
  return {
    id: r.id,
    scope: r.scope as 'once' | 'session' | 'workspace' | 'always',
    ...(r.session_id !== null ? { sessionId: r.session_id } : {}),
    ...(r.workspace_root !== null ? { workspaceRoot: r.workspace_root } : {}),
    toolName: r.tool_name,
    ...(r.command_prefix !== null ? { commandPrefix: r.command_prefix } : {}),
    ...(r.path_prefix !== null ? { pathPrefix: r.path_prefix } : {}),
    ...(r.match_key !== null ? { matchKey: r.match_key } : {}),
    ...(typeof r.covers === 'string' ? { covers: r.covers } : {}),
    ...(r.host !== null ? { host: r.host } : {}),
    ...(r.in_advance ? { inAdvance: true } : {}),
    action: r.action,
    createdAt: r.created_at,
  };
}

/** The saved rules of a database that may be older than this version. */
function readPermissionRules(db: Database): ReturnType<EventSink['listPermissionRules']> {
  const columns = new Set(
    db.query<{ name: string }, []>('PRAGMA table_info(permission_rules)').all().map((c) => c.name),
  );
  if (columns.size === 0) return [];
  const added = ['command_prefix', 'path_prefix', 'match_key', 'covers', 'host', 'in_advance']
    .map((name) => (columns.has(name) ? name : `NULL AS ${name}`))
    .join(', ');
  return db.query<RawPermissionRuleRow, []>(
    `SELECT id, scope, session_id, workspace_root, tool_name, ${added}, action, created_at FROM permission_rules ORDER BY created_at ASC`,
  ).all().map(parsePersistedPermissionRuleRow);
}

export function validatePolicyLists(
  rawNeverRun: unknown,
  rawRules: unknown,
  idPrefix = 'nr_persisted',
): {
  readonly neverRunPatterns: Array<{ readonly id: string; readonly pattern: string; readonly label: string }>;
  readonly rules: ReturnType<EventSink['listPermissionRules']>;
} {
  if (!Array.isArray(rawNeverRun)) {
    throw new Error('Malformed permissions.neverRun setting');
  }
  const neverRunPatterns: Array<{ readonly id: string; readonly pattern: string; readonly label: string }> = [];
  for (const item of rawNeverRun) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Malformed permissions.neverRun entry');
    }
    const rec = item as Record<string, unknown>;
    if (typeof rec['pattern'] !== 'string' || rec['pattern'].trim().length === 0) {
      throw new Error('Malformed permissions.neverRun pattern');
    }
    if (rec['id'] !== undefined && typeof rec['id'] !== 'string') {
      throw new Error('Malformed permissions.neverRun id');
    }
    if (rec['label'] !== undefined && typeof rec['label'] !== 'string') {
      throw new Error('Malformed permissions.neverRun label');
    }
    const id = typeof rec['id'] === 'string' && rec['id'].trim().length > 0
      ? rec['id']
      : `${idPrefix}_${neverRunPatterns.length}`;
    const label = typeof rec['label'] === 'string' && rec['label'].trim().length > 0
      ? rec['label']
      : `your never-run rule "${rec['pattern']}"`;
    neverRunPatterns.push({ id, pattern: rec['pattern'], label });
  }

  if (!Array.isArray(rawRules)) {
    throw new Error('Malformed permission rules list');
  }
  const rules: ReturnType<EventSink['listPermissionRules']> = [];
  for (const item of rawRules) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Malformed permission rule entry');
    }
    const rec = item as Record<string, unknown>;
    if (
      typeof rec['toolName'] !== 'string'
      || rec['toolName'].trim().length === 0
      || (rec['action'] !== 'allow' && rec['action'] !== 'deny')
      || typeof rec['scope'] !== 'string'
      || !VALID_RULE_SCOPES.has(rec['scope'])
    ) {
      throw new Error('Malformed permission rule');
    }
    rules.push(item as ReturnType<EventSink['listPermissionRules']>[number]);
  }

  return { neverRunPatterns, rules };
}

/**
 * Load persisted `permissions.mode`, `permissions.neverRun`, and `permission_rules` from
 * `join(dataDir, 'goodvibes.db')` strictly read-only (`new Database(dbPath, { readonly: true })`)
 * so offline CLI commands (`goodvibes doctor explain`, `goodvibes mcp serve`) NEVER bump
 * `runtime_epoch` or mutate the WAL under a running daemon.
 * Throws if `goodvibes.db` exists but cannot be opened/parsed or contains malformed policy entries
 * so security-sensitive callers (`goodvibes mcp serve`) can fail closed.
 */
export function loadPersistedPolicyState(dataDir: string): PersistedPolicyState {
  const dbPath = join(dataDir, 'goodvibes.db');
  let savedMode: PermissionMode = 'jev-decides';
  if (!existsSync(dbPath)) {
    return { savedMode, neverRunPatterns: [], rules: [] };
  }
  const db = new Database(dbPath, { readonly: true });
  try {
    db.exec('PRAGMA busy_timeout = 2000;');
    db.exec('PRAGMA query_only = ON;');
    const hasSettings = Boolean(
      db.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'settings'",
      ).get(),
    );
    let rawNever: unknown = [];
    if (hasSettings) {
      const modeRow = db.query<{ value_json: string }, [string]>(
        'SELECT value_json FROM settings WHERE key = ?',
      ).get('permissions.mode');
      if (modeRow) {
        const rawMode = JSON.parse(modeRow.value_json) as unknown;
        savedMode = validatePersistedPermissionMode(rawMode);
      }
      const neverRow = db.query<{ value_json: string }, [string]>(
        'SELECT value_json FROM settings WHERE key = ?',
      ).get('permissions.neverRun');
      if (neverRow) {
        rawNever = JSON.parse(neverRow.value_json) as unknown;
      }
    }

    const { neverRunPatterns, rules } = validatePolicyLists(rawNever, readPermissionRules(db), 'nr_persisted');
    return { savedMode, neverRunPatterns, rules };
  } finally {
    db.close();
  }
}

export function extractTargetPathsFromParams(params: Readonly<Record<string, unknown>>): string[] {
  const targetPaths: string[] = [];
  for (const k of ['path', 'dir', 'cwd']) {
    const v = params[k];
    if (typeof v === 'string' && v.trim()) targetPaths.push(v);
  }
  return targetPaths;
}

export function extractCommandFromParams(params: Readonly<Record<string, unknown>>): string | undefined {
  if (typeof params['command'] === 'string' && params['command'].trim()) {
    return params['command'];
  }
  const rawArgv = params['argv'];
  if (Array.isArray(rawArgv)) {
    const parts = rawArgv.filter((el): el is string => typeof el === 'string' && el.trim().length > 0);
    if (parts.length > 0) return parts.join(' ');
  }
  return undefined;
}

export function createSshToolAuthorizer(opts: {
  readonly evaluateSshPolicy: (req: PolicyRequest) => Promise<PolicyDecision>;
  readonly getSessionId: () => string;
  readonly getMode: () => PermissionMode;
  readonly workspaceRoot: string;
  readonly destination: string;
}): (tool: string, params: Record<string, unknown>) => Promise<{ readonly allowed: boolean; readonly reason?: string }> {
  return async (tool, params) => {
    const risk: RiskClass =
      tool === 'read' || tool === 'find' || tool === 'grep'
        ? 'read'
        : tool === 'write' || tool === 'edit' || tool === 'multi_edit'
          ? 'write'
          : 'exec';
    const targetPaths = extractTargetPathsFromParams(params);
    const cmd = extractCommandFromParams(params);
    const curMode = opts.getMode();
    const dec = await opts.evaluateSshPolicy({
      sessionId: opts.getSessionId(),
      toolName: `ssh.${tool}`,
      riskClass: risk,
      summary: `SSH remote ${tool} on ${opts.destination}`,
      workspaceRoot: opts.workspaceRoot,
      mode: curMode,
      rawInput: params,
      ...(risk === 'exec' ? { sandboxed: false } : {}),
      ...(targetPaths.length > 0 ? { targetPaths } : {}),
      ...(cmd ? { command: cmd } : {}),
    });
    if (dec.action === 'allow') return { allowed: true };
    if (dec.action === 'deny') return { allowed: false, reason: dec.reason };
    // `ask` decision: refuse in read-only `plan` mode; daemon-gated agent tools already
    // ran PolicyGate + owner approval via SessionEngine.gateToolAction before tool.execute(),
    // and direct `!cmd` shell calls explicitly evaluate `evaluateSshPolicy` + `confirmDirectSshExec`
    // per-call before invoking `sshClient.invokeTool`.
    if (curMode === 'plan' && risk !== 'read') {
      return { allowed: false, reason: 'Blocked in read-only plan mode' };
    }
    return { allowed: true };
  };
}

export interface LiveSshPolicyEvaluatorOptions {
  readonly managedPolicy?: ManagedPolicy | null | undefined;
  readonly managedPolicyPath?: string | undefined;
}

/**
 * Live fail-closed SSH policy evaluator.
 * Fetches current `permissions.neverRun.list` and `permissions.rules.list` from the daemon on every evaluation
 * AND enforces enterprise `managed-policy.json` ceilings (`maxPermissionMode`, `requireOsContainment`, etc.)
 * so mid-session `/permissions never-run add`, `/rules add deny`, and managed-policy ceilings take effect
 * immediately. Fails closed if the daemon RPC or managed-policy load fails or returns malformed policy state.
 */
export function createLiveSshPolicyEvaluator(
  client: Pick<GoodVibesClient, 'call'>,
  options?: LiveSshPolicyEvaluatorOptions,
): (req: PolicyRequest) => Promise<PolicyDecision> {
  const failClosed = (reason = 'Failed to refresh SSH policy state'): PolicyDecision => ({
    action: 'deny',
    reason,
    decidedBy: 'rule',
  });

  return async (req: PolicyRequest): Promise<PolicyDecision> => {
    let managedPolicy: ManagedPolicy | null;
    try {
      managedPolicy =
        options?.managedPolicy !== undefined
          ? (options.managedPolicy === null ? null : parseManagedPolicyObject(options.managedPolicy))
          : options?.managedPolicyPath !== undefined
            ? loadManagedPolicy({ policyPath: options.managedPolicyPath })
            : loadManagedPolicy();
    } catch {
      return failClosed('Failed to load enterprise managed policy');
    }

    let neverRunRes: { patterns?: unknown } | null;
    let rulesRes: { rules?: unknown } | null;
    try {
      [neverRunRes, rulesRes] = await Promise.all([
        client.call<{ patterns?: unknown }>('permissions.neverRun.list', {}),
        client.call<{ rules?: unknown }>('permissions.rules.list', {}),
      ]);
    } catch {
      return failClosed();
    }
    if (!neverRunRes || !rulesRes) {
      return failClosed();
    }

    let loadedNeverRun: Array<{ readonly id: string; readonly pattern: string; readonly label: string }>;
    let loadedRules: ReturnType<EventSink['listPermissionRules']>;
    try {
      const validated = validatePolicyLists(neverRunRes.patterns, rulesRes.rules, 'nr_live');
      loadedNeverRun = validated.neverRunPatterns;
      loadedRules = validated.rules;
    } catch {
      return failClosed();
    }

    try {
      const liveGate = new PolicyGate({
        neverRunPatterns: loadedNeverRun,
        ...(managedPolicy ? { managedPolicy } : {}),
        ruleStore: { load: () => loadedRules, save: () => {} },
      });
      // Remote SSH execution runs outside local OS sandbox containment; ensure `requireOsContainment` enforces cleanly.
      const effectiveReq: PolicyRequest =
        req.sandboxed === undefined && (req.riskClass === 'exec' || req.toolName === 'ssh.exec')
          ? { ...req, sandboxed: false }
          : req;
      const dec = await liveGate.evaluate(effectiveReq);
      if (dec.action === 'deny') {
        return dec;
      }
      if (effectiveReq.toolName.startsWith('ssh.')) {
        const baseTool = effectiveReq.toolName.slice(4);
        const baseDec = await liveGate.evaluate({
          ...effectiveReq,
          toolName: baseTool === 'find' ? 'glob' : baseTool,
        });
        if (baseDec.action === 'deny') {
          return baseDec;
        }
        // A rule that allows the tool allows it on the remote machine too.
        if (dec.action === 'ask' && baseDec.action === 'allow' && baseDec.decidedBy === 'memory') {
          return baseDec;
        }
      }
      return dec;
    } catch {
      return failClosed();
    }
  };
}

export interface ResolveCliWebDistDirOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly execPath?: string | undefined;
  readonly moduleDir?: string | undefined;
  readonly exists?: ((candidate: string) => boolean) | undefined;
  readonly realpath?: ((path: string) => string) | undefined;
}

/**
 * Resolve the static WebUI bundle directory containing `index.html` in strict precedence order:
 * 1. `GOODVIBES_WEB_DIST_DIR`
 * 2. `<dirname(process.execPath)>/web-dist`
 * 3. `<dirname(process.execPath)>/../web-dist`
 * 4. Realpath equivalents when `process.execPath` is a symlink (e.g. `~/.local/bin/goodvibes` -> `~/.goodvibes/v4/runtime/goodvibes`)
 * 5. Repo checkout `../../web/dist` relative to `apps/cli/src`
 */
export function resolveCliWebDistDir(opts?: ResolveCliWebDistDirOptions): string | undefined {
  const env = opts?.env ?? process.env;
  const execPath = opts?.execPath ?? process.execPath;
  const moduleDir = opts?.moduleDir ?? import.meta.dir;
  const exists = opts?.exists ?? existsSync;
  const realpath = opts?.realpath ?? realpathSync;

  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (dir: string): void => {
    const resolved = resolve(dir);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      candidates.push(resolved);
    }
  };

  const envDir = env['GOODVIBES_WEB_DIST_DIR']?.trim();
  if (envDir) {
    addCandidate(envDir);
  }
  if (execPath && execPath.trim().length > 0) {
    const resolvedExecPath = resolve(execPath);
    const execDir = dirname(resolvedExecPath);
    addCandidate(resolve(execDir, 'web-dist'));
    addCandidate(resolve(execDir, '..', 'web-dist'));
    try {
      const realExecPath = realpath(resolvedExecPath);
      if (realExecPath && realExecPath !== resolvedExecPath) {
        const realExecDir = dirname(realExecPath);
        addCandidate(resolve(realExecDir, 'web-dist'));
        addCandidate(resolve(realExecDir, '..', 'web-dist'));
      }
    } catch {
      // Ignore realpath failures (e.g. synthetic test paths or virtual filesystems)
    }
  }
  addCandidate(resolve(moduleDir, '../../web/dist'));

  for (const candidate of candidates) {
    if (exists(join(candidate, 'index.html'))) {
      return candidate;
    }
  }
  return undefined;
}

function isHomeLockBusyError(err: unknown): boolean {
  return err instanceof HomeLockBusyError || (err instanceof Error && err.name === 'HomeLockBusyError');
}

export async function handleDaemonOrWebCommand(input: {
  readonly parsed: ParsedCliArgs;
  readonly cwd: string;
  readonly dataDir: string;
  /** The start this program has begun already. It has the data folder then, and no other service runs. */
  readonly start?: ServiceStart | undefined;
  readonly standaloneDaemonOptions?: DaemonOptions | undefined;
  readonly out: (s: string) => void;
  readonly webDistDirResolver?: ((opts?: ResolveCliWebDistDirOptions) => string | undefined) | undefined;
  readonly startDaemonImpl?: typeof startDaemon | undefined;
  readonly isSupervisedImpl?: (() => boolean) | undefined;
  readonly relaunchDaemonImpl?: typeof relaunchUntilItRuns | undefined;
  readonly onStarted?: ((running: RunningDaemon) => void) | undefined;
}): Promise<number> {
  const { parsed, cwd, dataDir, standaloneDaemonOptions, out } = input;
  const startDaemonFn = input.startDaemonImpl ?? startDaemon;
  const isSupervisedFn = input.isSupervisedImpl ?? isDaemonSupervised;
  const relaunchDaemonFn = input.relaunchDaemonImpl ?? relaunchUntilItRuns;
  const openCleanWebUrl = (baseUrl: string): void => {
    const cleanUrl = `${webUiUrl(baseUrl)}/`;
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
    if (Bun.which(opener)) {
      try { launchDetachedCommand([opener, cleanUrl], { cwd }); } catch { /* best effort */ }
    }
  };
  if (parsed.command === 'web' && !parsed.standalone && !isStartCheck() && !input.start) {
    const existing = await runningService(dataDir);
    if (existing?.url) {
      const at = new URL(existing.url);
      if (existing.listensAt !== undefined) at.hostname = formatHostForUrl(existing.listensAt);
      out(`GoodVibes runs already, at ${at.origin}\n`);
      const listensAt = existing.listensAt ?? existing.host ?? at.hostname;
      const isElsewhere = parsed.hostname !== undefined && !isThisComputer(parsed.hostname)
        && bareHost(parsed.hostname) !== bareHost(listensAt) && !isEveryAddress(listensAt);
      if (isElsewhere || (parsed.port && parsed.port !== parseExplicitUrlPort(at))) {
        out('It keeps this address. To use the one you named, end GoodVibes first, then run this again.\n');
      }
      out(`The web app: ${webUiUrl(existing.url)}\n`);
      if (isEveryAddress(listensAt) || !isLoopbackHttpUrl(at.origin)) out(`${howToSignIn(dataDir)}\n`);
      if (parsed.openBrowser) {
        openCleanWebUrl(existing.url);
      }
      return 0;
    }
  }
  setUpAsInTerminal();
  const explicitWebDist = standaloneDaemonOptions?.webDistDir;
  const resolvedWebDistDir = explicitWebDist !== undefined
    ? (existsSync(join(explicitWebDist, 'index.html')) ? explicitWebDist : undefined)
    : (input.webDistDirResolver ?? resolveCliWebDistDir)();
  let ephemeralDaemonDir: string | null = null;
  let effectiveDataDir = dataDir;
  if (parsed.standalone && !standaloneDaemonOptions?.dataDir) {
    ephemeralDaemonDir = newPassingFolder(dataDir, 'standalone-daemon');
    effectiveDataDir = ephemeralDaemonDir;
  }
  let running: RunningDaemon | null = null;
  let exitCode = 0;
  let resolveRunWait: (() => void) | null = null;
  let restartHandoverRequested = false;
  try {
    const mergedAutoUpdate: NonNullable<DaemonOptions['autoUpdate']> = {
      requestRestart: async () => {
        if (isSupervisedFn()) {
          // Exit with EX_TEMPFAIL (75) so systemd (`Restart=on-failure`) / launchd relaunches the swapped binary.
          restartHandoverRequested = true;
          exitCode = START_AGAIN;
          resolveRunWait?.();
          return { ok: true };
        }
        // Unsupervised `goodvibes daemon`: release port & SQLite lock first, then spawn the swapped binary detached.
        if (running) {
          await running.stop();
        }
        const { ok, reason = 'the new version could not be started', whenItRuns } = relaunchDaemonFn(effectiveDataDir);
        if (!ok) return { ok, reason };
        restartHandoverRequested = true;
        exitCode = 0;
        void Promise.resolve(whenItRuns).finally(() => resolveRunWait?.());
        return { ok };
      },
      onIncompleteHandover: (reason, stopStarted) => {
        console.error(`[goodvibes-daemon] ${notStartedAgain(reason)}`);
        if (stopStarted) {
          restartHandoverRequested = true;
          exitCode = START_AGAIN;
          resolveRunWait?.();
        }
      },
      ...standaloneDaemonOptions?.autoUpdate,
    };
    const { webDistDir: _ignoredExplicitWebDist, autoUpdate: _ignoredAutoUpdate, ...restStandaloneOpts } = standaloneDaemonOptions ?? {};
    if (parsed.command === 'web' && parsed.openBrowser) keepLauncher();
    try {
      const startService = (serviceOptions: DaemonOptions): Promise<RunningDaemon> => (
        parsed.standalone ? startDaemonFn(serviceOptions) : startWhenThereIsRoom(serviceOptions, startDaemonFn)
      );
      running = await startService({
        host: parsed.hostname ?? '127.0.0.1',
        port: parsed.port ?? (parsed.standalone ? 0 : 4878),
        dataDir: effectiveDataDir,
        start: input.start,
        ...(parsed.standalone ? { writeDiscoveryFile: false } : { checkout: ownCheckout() }),
        checkStartOnly: isStartCheck(),
        ...(resolvedWebDistDir ? { webDistDir: resolvedWebDistDir } : {}),
        ...restStandaloneOpts,
        autoUpdate: mergedAutoUpdate,
      });
    } catch (startErr) {
      // Up to there the new version starts, and the service will wait for the key or the file that is missing.
      if (isStartCheck() && startErr instanceof (await import('@goodvibes/secrets')).SecretStoreUnreadableError) return 0;
      if (startErr instanceof Error && startErr.name === 'BootRollbackTriggeredError') {
        console.error(`[goodvibes-daemon] ${startErr.message}`);
        relaunchWhenUnwatched();
        return START_AGAIN;
      }
      // Another one was faster. The next start waits for it.
      if (isHomeLockBusyError(startErr) && isSupervisedFn()) return START_AGAIN;
      if (startErr instanceof NewerDataError && isSupervisedFn()) {
        console.error(`[goodvibes-daemon] ${startErr.message}`);
        await untilDataMayBeReadable(effectiveDataDir);
        return START_AGAIN;
      }
      throw startErr;
    }
    const activeRunning = running;
    if (isStartCheck()) {
      await activeRunning.stop();
      return 0;
    }
    const cleanRunningUrl = activeRunning.url.replace(/\/$/, '');
    const isAtEveryAddress = isEveryAddress(activeRunning.host);
    out(`GoodVibes runs at ${cleanRunningUrl}${isAtEveryAddress ? ' and at the other addresses of this computer' : ''}\n`);
    if (resolvedWebDistDir) {
      // Never emit the raw owner bearer token on stdout (persisted to systemd/launchd logs)
      // or pass `?token=...` in browser launcher argv (`/proc/<pid>/cmdline`).
      // Local loopback browsers bootstrap an HttpOnly session automatically via POST /api/local-session.
      out(`The web app: ${webUiUrl(activeRunning.localUrl)}\n`);
      if (parsed.command === 'web' && !activeRunning.signsInByItself) out(`${howToSignIn(effectiveDataDir)}\n`);
      if (parsed.command === 'web' && parsed.openBrowser) {
        openCleanWebUrl(activeRunning.localUrl);
      }
    } else if (parsed.command === 'web') {
      out(
        'Warning: the files of the web app are not there. They belong into the folder web-dist beside the program goodvibes, '
        + 'or into the one GOODVIBES_WEB_DIST_DIR names. In a source checkout, `bun run build:web` makes them.\n',
      );
    }
    if (!restartHandoverRequested) {
      await new Promise<void>((resolveStop) => {
        let stopping = false;
        const finish = (): void => {
          if (stopping) return;
          stopping = true;
          resolveRunWait = null;
          for (const signal of endSignals()) process.off(signal, stop);
          resolveStop();
        };
        const stop = (): void => {
          if (stopping) return;
          stopping = true;
          resolveRunWait = null;
          process.off('SIGINT', stop);
          // A window that is closed sends its signal more than once, and that must not cut off what is still being stored.
          void activeRunning.stop().catch(() => {}).finally(() => {
            for (const signal of endSignals()) process.off(signal, stop);
            resolveStop();
          });
        };
        resolveRunWait = finish;
        for (const signal of endSignals()) process.on(signal, stop);
        input.onStarted?.(activeRunning);
      });
    } else {
      input.onStarted?.(activeRunning);
    }
    return exitCode;
  } finally {
    if (ephemeralDaemonDir) {
      removePassingFolder(ephemeralDaemonDir);
    }
  }
}

export interface RelayServerHostHandle {
  readonly url: string;
  readonly healthUrl?: string | undefined;
  readonly port?: number | undefined;
  stop(): void | Promise<void>;
}

export async function handleRelayCommand(input: {
  readonly parsed: ParsedCliArgs;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
  readonly abortSignal?: AbortSignal | undefined;
  readonly onStarted?: ((handle: RelayServerHostHandle) => void) | undefined;
  readonly managedPolicy?: ManagedPolicy | null | undefined;
  readonly managedPolicyPath?: string | undefined;
  readonly startRelayHostImpl?: ((opts?: {
    readonly hostname?: string | undefined;
    readonly port?: number | undefined;
  }) => Promise<RelayServerHostHandle> | RelayServerHostHandle) | undefined;
}): Promise<number> {
  const { parsed, out, errOut, abortSignal, onStarted, startRelayHostImpl } = input;
  const action = parsed.subArgs[0]?.toLowerCase();
  if (action !== 'serve') {
    return emitUsageError(
      'Usage: goodvibes relay serve [--hostname <host>] [--port <port>]',
      parsed.output,
      out,
      errOut,
    );
  }
  let managedPolicy: ManagedPolicy | null = null;
  try {
    managedPolicy = input.managedPolicy !== undefined
      ? input.managedPolicy
      : loadManagedPolicy(input.managedPolicyPath ? { policyPath: input.managedPolicyPath } : undefined);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (parsed.output === 'json' || parsed.output === 'stream-json') {
      out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'error', error: msg })}\n`);
    } else {
      errOut(`Error: ${msg}\n`);
    }
    return 1;
  }
  if (managedPolicy?.limits?.allowRemoteAccess === false) {
    const msg = `${notInManagedPolicy(managedPolicy, 'remote access')} No relay runs here.`;
    if (parsed.output === 'json' || parsed.output === 'stream-json') {
      out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'error', error: msg })}\n`);
    } else {
      errOut(`Error: ${msg}\n`);
    }
    return 1;
  }
  const hostname = parsed.hostname ?? '127.0.0.1';
  const port = parsed.port ?? 4880;
  let handle: RelayServerHostHandle;
  try {
    const starter = startRelayHostImpl ?? (await import('@goodvibes/mod-remote-access')).startRelayServerHost;
    handle = await starter({ hostname, port });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (parsed.output === 'json' || parsed.output === 'stream-json') {
      out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'error', error: msg })}\n`);
    } else {
      errOut(`Error: ${msg}\n`);
    }
    return 1;
  }

  onStarted?.(handle);
  if (parsed.output === 'json' || parsed.output === 'stream-json') {
    out(`${JSON.stringify({
      ok: true,
      url: handle.url,
      ...(handle.healthUrl ? { healthUrl: handle.healthUrl } : {}),
      ...(handle.port !== undefined ? { port: handle.port } : {}),
    })}\n`);
  } else {
    out(`The relay runs at ${handle.url}\n`);
    if (handle.healthUrl) {
      out(`Whether it is well: ${handle.healthUrl}\n`);
    }
    out('GoodVibes connects only to relays on the internet at wss://. Have a web server with a public name and a certificate pass connections on to this address, and enter that name as the address of the relay, such as wss://relay.example.com/ws.\n');
  }

  if (abortSignal?.aborted) {
    await Promise.resolve(handle.stop());
    return 0;
  }

  await new Promise<void>((resolveStop) => {
    let settled = false;
    const stop = (): void => {
      if (settled) return;
      settled = true;
      for (const signal of endSignals()) process.off(signal, stop);
      abortSignal?.removeEventListener('abort', stop);
      void Promise.resolve(handle.stop()).catch(() => {}).finally(resolveStop);
    };
    for (const signal of endSignals()) process.on(signal, stop);
    abortSignal?.addEventListener('abort', stop, { once: true });
  });
  return 0;
}

const SSH_CLIENT_READONLY_FILES = [
  'secrets.enc',
  'secrets.key',
  'secrets.key.meta',
  'secrets.key.dpapi',
  'mcp-tool-pins.json',
  'managed-policy.json',
  'calibration.json',
  'gate-calibration.json',
] as const;

const CONNECTIONS_FILE = 'providers.json';
/** What the person wrote about models: connections, and how much a model takes. These may be links to another place. */
const SSH_CLIENT_MODEL_FILES = [CONNECTIONS_FILE, 'context-window-overrides.json'] as const;

/** Those files, and why some can't be read. */
function readModelFiles(dataDir: string): { readonly found: ReadonlyMap<string, Uint8Array>; readonly problems: readonly string[] } {
  const found = new Map<string, Uint8Array>();
  const problems: string[] = [];
  for (const filename of SSH_CLIENT_MODEL_FILES) {
    const path = join(dataDir, filename);
    if (!existsSync(path)) continue;
    try {
      const problem = filename === CONNECTIONS_FILE ? readConnectionFile(path).problem : undefined;
      if (problem === undefined) found.set(filename, readFileSync(path));
      else problems.push(problem);
    } catch (err) {
      problems.push(`${path} can't be read: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { found, problems };
}

/** What a session with `--ssh` goes without, as it can't be read on this computer. */
export const modelFilesProblems = (dataDir: string): readonly string[] => readModelFiles(dataDir).problems;

interface ReadOnlyBootstrapSnapshot {
  readonly settings: ReadonlyArray<{ readonly key: string; readonly value: unknown }>;
  readonly rules: ReturnType<EventSink['listPermissionRules']>;
}

function readPersistedSnapshotReadOnly(
  sourceDataDir: string,
  explicitDbPath?: string | undefined,
): ReadOnlyBootstrapSnapshot {
  const dbPath = explicitDbPath && explicitDbPath !== ':memory:'
    ? explicitDbPath
    : join(sourceDataDir, 'goodvibes.db');
  if (!existsSync(dbPath)) {
    return { settings: [], rules: [] };
  }
  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    db.exec('PRAGMA busy_timeout = 2000;');
    db.exec('PRAGMA query_only = ON;');
    const settings: Array<{ readonly key: string; readonly value: unknown }> = [];
    const hasSettings = Boolean(
      db.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'settings'",
      ).get(),
    );
    let rawNeverRunForParity: unknown = [];
    if (hasSettings) {
      const rows = db.query<{ key: string; value_json: string }, []>('SELECT key, value_json FROM settings').all();
      for (const row of rows) {
        const lowerKey = row.key.toLowerCase();
        // Never auto-load local opt-in modules or external CLI driver mappings inside an isolated
        // --ssh embedded daemon (remote SSH tool overrides only wrap NativeAgentDriver).
        if (
          lowerKey === 'modules.enabled'
          || lowerKey.startsWith('modules.')
          || lowerKey === 'drivers.default'
          || lowerKey === 'drivers.providers'
          || lowerKey.startsWith('drivers.')
        ) {
          continue;
        }
        const isPolicySetting =
          row.key === 'permissions.neverRun'
          || row.key.startsWith('permissions.')
          || row.key === 'autonomy.level';
        let parsedValue: unknown;
        try {
          parsedValue = JSON.parse(row.value_json) as unknown;
        } catch (parseErr) {
          if (isPolicySetting) {
            throw new Error(
              `Corrupt policy setting "${row.key}" in "${dbPath}": ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
            );
          }
          continue;
        }
        if (row.key === 'permissions.neverRun') {
          const validatedNeverRun = validateStrictPersistedNeverRun(parsedValue);
          rawNeverRunForParity = validatedNeverRun;
          settings.push({ key: row.key, value: validatedNeverRun });
        } else if (row.key === 'permissions.mode') {
          settings.push({ key: row.key, value: validatePersistedPermissionMode(parsedValue) });
        } else if (row.key === 'autonomy.level') {
          settings.push({ key: row.key, value: validatePersistedAutonomyLevel(parsedValue) });
        } else {
          settings.push({ key: row.key, value: parsedValue });
        }
      }
    }
    const rules = readPermissionRules(db);
    validatePolicyLists(rawNeverRunForParity, rules, 'nr_persisted');
    return { settings, rules };
  } catch (err) {
    throw new Error(
      `Failed to read persisted policy/settings from "${dbPath}" during SSH fallback: ${err instanceof Error ? err.message : String(err)}. Refusing to start ephemeral SSH daemon with empty policy.`,
    );
  } finally {
    db?.close();
  }
}

function copyReadOnlySshClientFiles(sourceDataDir: string, targetDataDir: string): void {
  const failClosedFiles = new Set<string>(['managed-policy.json', 'mcp-tool-pins.json']);
  for (const filename of SSH_CLIENT_READONLY_FILES) {
    const src = join(sourceDataDir, filename);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(src);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      if (failClosedFiles.has(filename)) {
        throw new Error(
          `Failed to inspect "${filename}" for ephemeral SSH daemon: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      if (failClosedFiles.has(filename)) {
        throw new Error(
          `Refused symlinked or non-regular "${filename}" when initializing ephemeral SSH daemon.`,
        );
      }
      continue;
    }
    try {
      const dst = join(targetDataDir, filename);
      copyFileSync(src, dst);
      chmodSync(dst, 0o600);
    } catch (err) {
      if (failClosedFiles.has(filename)) {
        throw new Error(
          `Failed to copy "${filename}" for ephemeral SSH daemon: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      // Best-effort copy for non-policy files
    }
  }
  for (const [filename, bytes] of readModelFiles(sourceDataDir).found) writeFileSync(join(targetDataDir, filename), bytes, { mode: 0o600 });
}

/**
 * Return true when setting `key` to `value` would violate `--ssh` native-only driver isolation.
 * Only `drivers.default = "native"` and `drivers.providers = { [provider]: "native", ... }`
 * (including empty `{}`) are permitted while `--ssh` is active.
 */
export function isDisallowedSshDriverSetting(key: string, value: unknown): boolean {
  const lower = key.trim().toLowerCase();
  if (!lower.startsWith('drivers.')) return false;
  if (lower === 'drivers.default') {
    return value !== 'native';
  }
  if (lower === 'drivers.providers') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return true;
    return Object.values(value as Record<string, unknown>).some((v) => v !== 'native');
  }
  return true;
}

/**
 * Lock an ephemeral `--ssh` embedded daemon's `DriverRegistry` to `'native'`-only by replacing
 * every non-native driver with a fail-closed stub so external local CLI harnesses can NEVER be
 * spawned even if provider/driver settings are mutated later.
 */
function enforceSshNativeOnlyDrivers(daemon: RunningDaemon): void {
  for (const drv of daemon.drivers.list()) {
    if (drv.id === 'native') continue;
    const blockedId = drv.id;
    const blockedName = drv.displayName;
    const blockedDriver: AgentDriver = {
      id: blockedId,
      displayName: blockedName,
      capabilities: drv.capabilities,
      async probeStatus() {
        return {
          id: blockedId,
          displayName: blockedName,
          installed: false,
          authenticated: false,
          models: [],
          capabilities: drv.capabilities,
        };
      },
      async startSession() {
        throw new Error(
          `--ssh works only with GoodVibes' own agent. ${nameOfProgram(blockedId)} would work on this computer.`,
        );
      },
    };
    daemon.drivers.register(blockedDriver);
  }
  daemon.sink.setSetting('drivers.default', 'native');
  daemon.sink.setSetting('drivers.providers', {});
}

export interface ResolveDetachedDaemonCommandOptions {
  readonly execPath?: string | undefined;
  readonly moduleDir?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly exists?: ((candidate: string) => boolean) | undefined;
  readonly realpath?: ((path: string) => string) | undefined;
  readonly which?: ((cmd: string) => string | null) | undefined;
}

/**
 * Resolve the command vector used to spawn a detached shared daemon process when a non-standalone
 * CLI starts and no daemon is currently running on the target `dataDir`.
 *
 * Precedence:
 * 1. Sibling `goodvibes-daemon` next to `process.execPath` (or its symlink realpath)
 * 2. Compiled `goodvibes` / `goodvibes-agent` binary invoked as `<execPath> daemon`
 * 3. Repo checkout `apps/daemon/src/index.ts` executed by the current Bun runtime
 * 4. `goodvibes-daemon` or `goodvibes` discovered in `PATH`
 */
export function resolveDetachedDaemonCommand(
  opts?: ResolveDetachedDaemonCommandOptions,
): readonly string[] | null {
  const env = opts?.env ?? process.env;
  const execPath = opts?.execPath ?? process.execPath;
  const moduleDir = opts?.moduleDir ?? import.meta.dir;
  const exists = opts?.exists ?? existsSync;
  const realpath = opts?.realpath ?? realpathSync;
  const which = opts?.which ?? ((cmd: string) => Bun.which(cmd));

  const rawPort = env['GOODVIBES_PORT']?.trim();
  const portArgs = rawPort && /^\d+$/.test(rawPort) ? ['--port', rawPort] : [];

  const isDaemonLauncherBinary = (p: string): boolean => {
    const b = basename(p).toLowerCase();
    return b === 'goodvibes' || b === 'goodvibes.exe' || b === 'goodvibes-agent' || b === 'goodvibes-agent.exe';
  };
  const isDedicatedDaemonBin = (p: string): boolean => {
    const b = basename(p).toLowerCase();
    return b === 'goodvibes-daemon' || b === 'goodvibes-daemon.exe';
  };

  if (execPath && execPath.trim().length > 0) {
    const resolvedExec = resolve(execPath);
    if (isDedicatedDaemonBin(resolvedExec) && exists(resolvedExec)) {
      return [resolvedExec];
    }
    const execDir = dirname(resolvedExec);
    const siblingDaemon = join(execDir, 'goodvibes-daemon');
    if (exists(siblingDaemon)) {
      return [siblingDaemon];
    }
    let realExec: string | null = null;
    try {
      const candidate = realpath(resolvedExec);
      if (candidate && candidate !== resolvedExec) {
        realExec = candidate;
      }
    } catch {
      // Ignore realpath failures on synthetic/virtual paths
    }
    if (realExec) {
      if (isDedicatedDaemonBin(realExec) && exists(realExec)) {
        return [realExec];
      }
      const realSiblingDaemon = join(dirname(realExec), 'goodvibes-daemon');
      if (exists(realSiblingDaemon)) {
        return [realSiblingDaemon];
      }
    }
    if (isDaemonLauncherBinary(resolvedExec) || (realExec !== null && isDaemonLauncherBinary(realExec))) {
      return [resolvedExec, 'daemon', ...portArgs];
    }
    const repoDaemonEntry = resolve(moduleDir, '../../daemon/src/index.ts');
    if (exists(repoDaemonEntry)) return [resolvedExec, ...startArgs([repoDaemonEntry])];
  }

  const pathDaemon = which('goodvibes-daemon');
  if (pathDaemon && pathDaemon.trim().length > 0) {
    return [pathDaemon];
  }
  const pathCli = which('goodvibes');
  if (pathCli && pathCli.trim().length > 0) {
    return [pathCli, 'daemon', ...portArgs];
  }
  return null;
}

export interface DetachedDaemonSpawnResult {
  readonly pid?: number | undefined;
  readonly isAlive?: (() => boolean) | undefined;
  /** It has ended to be started again, as a service manager would: it went back to the version before. */
  readonly wantsRestart?: (() => boolean) | undefined;
}

/** Check whether a spawned process PID is still alive (treating Linux zombies as exited). */
export function isSpawnedPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === 'linux') {
    try {
      const statusText = readFileSync(`/proc/${pid}/status`, 'utf8');
      const stateMatch = /^State:\s*(\S)/m.exec(statusText);
      if (stateMatch?.[1] === 'Z' || stateMatch?.[1] === 'X') return false;
    } catch {
      // If /proc is restricted/hidden, fall back to process.kill(pid, 0) liveness above
    }
  }
  return true;
}

/**
 * Spawn the shared GoodVibes daemon in its own POSIX session (`detached: true` -> `setsid`)
 * with ignored stdio and `unref()` so terminal `SIGHUP` / `Ctrl+C` (`SIGINT`) in the launching
 * CLI never kills the shared daemon or interrupts other attached clients.
 */
export function spawnDetachedSharedDaemon(
  cmd: readonly string[],
  options?: {
    readonly cwd?: string | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  },
): DetachedDaemonSpawnResult {
  const executable = cmd[0]?.trim();
  if (!executable) {
    throw new Error('Detached daemon command is empty');
  }
  const args = cmd.slice(1);
  let exited = false;
  let wantsRestart = false;
  const child = spawnChildProcess(executable, args, {
    cwd: options?.cwd ?? process.cwd(),
    env: stripInheritedSupervisorEnv(options?.env ?? process.env),
    detached: true,
    stdio: 'ignore',
  });
  child.once('exit', (code) => {
    exited = true;
    wantsRestart = code === START_AGAIN;
  });
  child.once('error', () => { exited = true; });
  child.unref();
  const pid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : undefined;
  return {
    ...(pid !== undefined ? { pid } : {}),
    isAlive: () => !exited && pid !== undefined && isSpawnedPidAlive(pid),
    wantsRestart: () => wantsRestart,
  };
}

/** Starts the service, and waits for as long as what was started lives. Undefined when it ended without having answered. */
async function untilStartedAnswers(
  dataDir: string,
  start: () => DetachedDaemonSpawnResult | Promise<DetachedDaemonSpawnResult>,
  say: SayWaiting | undefined,
  lookMs = LOOK_MS,
): Promise<DiscoveryFile | undefined> {
  const tell = waitingLines(say);
  let started: DetachedDaemonSpawnResult;
  try {
    started = await start();
    while (true) {
      const hasEnded = started.isAlive?.() !== true;
      const service = await readLiveDiscovery(dataDir);
      if (service) return service;
      await pause(lookMs);
      if (hasEnded && !started.wantsRestart?.()) return undefined;
      if (hasEnded) started = await start();
      const holder = homeHolder(dataDir);
      tell(holder?.service ? whyWaiting(dataDir, holder) : isStarting(started.pid));
    }
  } catch {
    // The one who asked for it starts it in this process then, and gets the reason there.
    return undefined;
  }
}

export interface BootstrappedDaemonConnection {
  readonly wsUrl: string;
  readonly token: string;
  readonly embeddedDaemon: RunningDaemon | null;
  readonly ephemeralStandaloneDir: string | null;
}

export async function bootstrapDaemonConnection(input: {
  readonly standalone: boolean;
  readonly sshTarget?: string | undefined;
  readonly dataDir: string;
  readonly standaloneDaemonOptions?: DaemonOptions | undefined;
  readonly startDaemonImpl?: typeof startDaemon | undefined;
  readonly allowDetachedDaemonSpawn?: boolean | undefined;
  readonly detachedDaemonCommand?: readonly string[] | undefined;
  /** Discovery polling interval (ms) while waiting for spawned daemon readiness (default 50). */
  readonly detachedPollIntervalMs?: number | undefined;
  readonly spawnDetachedDaemonImpl?: ((
    cmd: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
  ) => DetachedDaemonSpawnResult | Promise<DetachedDaemonSpawnResult>) | undefined;
  /** Gets a line when connecting takes a moment. Without it, the line goes to stderr. */
  readonly say?: SayWaiting | undefined;
  /** It is open for as long as someone works with it, so a service of its own goes on after an error like any other. */
  readonly staysOpen?: boolean | undefined;
}): Promise<BootstrappedDaemonConnection> {
  const { standalone, sshTarget, dataDir, standaloneDaemonOptions } = input;
  const isInCommand = input.staysOpen !== true;
  const startDaemonFn = input.startDaemonImpl ?? startDaemon;
  let embeddedDaemon: RunningDaemon | null = null;
  let ephemeralStandaloneDir: string | null = null;
  let wsUrl: string;
  let token: string;
  if ((sshTarget || standalone) && process.stdout.isTTY) keepLauncher();
  await clearKilledServices(dataDir);

  if (sshTarget) {
    // ALWAYS isolate --ssh inside a fresh ephemeral dataDir seeded read-only with credentials and
    // policy/settings (never copying `ecosystem/` local plugins, `mcp-servers.json`, `mcp_servers`
    // rows, or `modules.enabled`), EVEN when `--standalone` is also passed. This guarantees an
    // --ssh embedded daemon NEVER auto-spawns persisted local stdio MCP servers, NEVER loads local
    // plugins, NEVER auto-loads local opt-in modules, NEVER spawns non-native external CLI drivers,
    // and never contends for a local daemon's dataDir. Only the keys, sign-ins and connections that
    // the person enters are saved there too, by `savedAtHome`.
    const sshSourceDir = standaloneDaemonOptions?.dataDir ?? dataDir;
    ephemeralStandaloneDir = newPassingFolder(dataDir, 'ssh-client');
    // The folder that stands for the project lies beside it. Inside, each call would work in GoodVibes' own folder, and be asked about.
    const passingDataDir = join(ephemeralStandaloneDir, 'data');
    try {
      mkdirSync(passingDataDir, { mode: 0o700 });
      copyReadOnlySshClientFiles(sshSourceDir, passingDataDir);
      const snapshot = readPersistedSnapshotReadOnly(sshSourceDir, standaloneDaemonOptions?.dbPath);
      const ephemeralDbPath = join(passingDataDir, 'goodvibes.db');
      if (snapshot.settings.length > 0 || snapshot.rules.length > 0) {
        const seedSink = new EventSink(ephemeralDbPath);
        try {
          for (const s of snapshot.settings) {
            seedSink.setSetting(s.key, s.value);
          }
          for (const r of snapshot.rules) {
            seedSink.savePermissionRule(r);
          }
        } finally {
          seedSink.close();
        }
        try { chmodSync(ephemeralDbPath, 0o600); } catch { /* ignore */ }
      }
      embeddedDaemon = await startDaemon({
        isInCommand,
        port: 0,
        writeDiscoveryFile: false,
        ...standaloneDaemonOptions,
        dataDir: passingDataDir,
        dbPath: ephemeralDbPath,
        lasting: savedAtHome(sshSourceDir, () => runningService(sshSourceDir, () => {})),
      });
      enforceSshNativeOnlyDrivers(embeddedDaemon);
    } catch (startErr) {
      removePassingFolder(ephemeralStandaloneDir);
      throw await withWayOut(startErr, sshSourceDir, passingDataDir);
    }
    wsUrl = embeddedDaemon.wsUrl;
    token = embeddedDaemon.token;
  } else if (standalone) {
    if (!standaloneDaemonOptions?.dataDir) ephemeralStandaloneDir = newPassingFolder(dataDir, 'standalone');
    try {
      embeddedDaemon = await startDaemon({
        isInCommand,
        port: 0,
        writeDiscoveryFile: false,
        ...(ephemeralStandaloneDir ? { dataDir: ephemeralStandaloneDir } : {}),
        ...standaloneDaemonOptions,
      });
    } catch (startErr) {
      if (ephemeralStandaloneDir) {
        removePassingFolder(ephemeralStandaloneDir);
      }
      throw startErr;
    }
    wsUrl = embeddedDaemon.wsUrl;
    token = embeddedDaemon.token;
  } else {
    const effectiveDataDir = standaloneDaemonOptions?.dataDir ?? dataDir;
    let service = await runningService(effectiveDataDir, input.say);
    if (!service) {
      // Spawn a detached shared daemon process by default for non-standalone CLI invocations so
      // quitting the first terminal never tears down the daemon that other CLIs or WebUI clients
      // attached to. Keep isolated test runs (`GOODVIBES_TEST_ISOLATED=1`) and explicit embedded
      // overrides (`standaloneDaemonOptions` / `startDaemonImpl`) in-process unless detached spawn
      // is explicitly requested.
      const shouldTryDetached =
        input.spawnDetachedDaemonImpl !== undefined
        || (
          input.allowDetachedDaemonSpawn !== undefined
            ? input.allowDetachedDaemonSpawn
            : (!standaloneDaemonOptions && !input.startDaemonImpl && process.env['GOODVIBES_TEST_ISOLATED'] !== '1')
        );
      if (shouldTryDetached) {
        const detachedCmd = input.detachedDaemonCommand ?? resolveDetachedDaemonCommand();
        if (detachedCmd && detachedCmd.length > 0) {
          const spawnEnv: Record<string, string | undefined> = {
            ...process.env,
            GOODVIBES_HOME: effectiveDataDir,
          };
          const start = input.spawnDetachedDaemonImpl ?? ((cmd, env) => spawnDetachedSharedDaemon(cmd, { env }));
          service = await untilStartedAnswers(effectiveDataDir, () => start(detachedCmd, spawnEnv), input.say, input.detachedPollIntervalMs);
        }
      }
      if (!service && process.stdout.isTTY) keepLauncher();
      while (!service && !embeddedDaemon) {
        try {
          embeddedDaemon = await startDaemonFn({
            isInCommand,
            port: 0,
            dataDir: effectiveDataDir,
            writeDiscoveryFile: true,
            ...standaloneDaemonOptions,
          });
        } catch (startErr) {
          if (!isHomeLockBusyError(startErr)) throw startErr;
          // Another program was faster. When it ends without having become the service, this one starts it.
          service = await runningService(effectiveDataDir, input.say);
        }
      }
    }
    ({ wsUrl, token } = (service ?? embeddedDaemon)!);
  }

  if (ephemeralStandaloneDir && embeddedDaemon) notePassingService(dataDir, ephemeralStandaloneDir, embeddedDaemon.sink.serviceId);
  return { wsUrl, token, embeddedDaemon, ephemeralStandaloneDir };
}

/** Every start of the service has its own key: whoever has lost the connection reads it again with this. */
export const accessNow = (dataDir: string) => async (): Promise<ClientAccess | null> => {
  const live = await readLiveDiscovery(dataDir);
  return live ? { wsUrl: live.wsUrl, token: live.token } : null;
};

export type CallRpc =<R>(method: string, params: Record<string, unknown>, options?: Pick<GoodVibesRpcCallOptions, 'signal' | 'isRepeatable'>) => Promise<R>;

/**
 * Connect to the running daemon (or an embedded daemon when configured), execute one or more RPCs within a single shared session, and disconnect cleanly.
 * Ctrl+C stops what is asked for. `errOut` gets a line when that takes long.
 */
export async function withDaemonRpcSession<T>(
  input: {
    readonly standalone: boolean;
    readonly dataDir: string;
    readonly errOut: (text: string) => void;
    readonly standaloneDaemonOptions?: DaemonOptions | undefined;
    readonly requireLiveDaemon?: boolean | undefined;
    readonly reconnect?: boolean | undefined;
  },
  fn: (callRpc: CallRpc) => Promise<T>,
): Promise<T> {
  const { standalone, dataDir, errOut, standaloneDaemonOptions, requireLiveDaemon, reconnect } = input;
  if (requireLiveDaemon && !standalone && !standaloneDaemonOptions) {
    if (!await runningService(dataDir)) {
      throw new Error('GoodVibes is not running. Start it with `goodvibes serve`, or add --standalone.');
    }
  }
  const conn = await bootstrapDaemonConnection({
    standalone,
    dataDir,
    standaloneDaemonOptions,
  });
  const client = new CommandClient({
    wsUrl: conn.wsUrl,
    token: conn.token,
    ...(conn.embeddedDaemon ? {} : { renewAccess: accessNow(standaloneDaemonOptions?.dataDir ?? dataDir) }),
    reconnect: reconnect ?? false,
    compact: true,
  }, errOut);
  try {
    await client.connect();
    return await fn((method, params, options) => client.call(method, params, options));
  } finally {
    client.disconnect();
    try {
      if (conn.embeddedDaemon) await conn.embeddedDaemon.stop();
    } finally {
      if (conn.ephemeralStandaloneDir) removePassingFolder(conn.ephemeralStandaloneDir);
    }
  }
}

/** Connect to the running daemon (or an embedded daemon when configured), execute one RPC, and disconnect cleanly. */
export async function invokeOneShotDaemonRpc<T>(input: {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly standalone: boolean;
  readonly dataDir: string;
  readonly errOut: (text: string) => void;
  readonly standaloneDaemonOptions?: DaemonOptions | undefined;
  readonly requireLiveDaemon?: boolean | undefined;
  readonly reconnect?: boolean | undefined;
}): Promise<T> {
  return withDaemonRpcSession(input, (callRpc) => callRpc<T>(input.method, input.params));
}
