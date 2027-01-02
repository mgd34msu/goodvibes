import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { firstChars, isAtServerOf, partsNotRead, StoppedError, unrefTimer, type DriverId, type McpNotKept, type PermissionMode } from '@goodvibes/contracts';
import {
  canShowMcpPrompt,
  formAsQuestions,
  mcpPromptAnswer,
  mcpPromptRequest,
  orAborted,
  unshownPromptNote,
  unshownQuestionNote,
  type DriverMcpServerSpec,
  type McpPrompt,
  type NotEnded,
} from '@goodvibes/driver-core';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafeServiceBaseUrl, ensurePrivateSafeTmpCwd, isRestrictedHost, resolveSafeServiceDestination, sessionFolder } from '@goodvibes/sandbox';
import { isUnresolvedSecretRefValue, type EncryptedSecretsStore } from '@goodvibes/secrets';
import {
  containsSecretReference,
  createMcpAutonomousElicitationHandler,
  discoverProtectedResourceMetadata,
  mcpElicitationGateToolName,
  McpHttpClient,
  mcpOAuthSecretKey,
  McpSignInOverError,
  McpStdioPluginClient,
  McpToolsChangedError,
  McpUnauthorizedError,
  NoSignInPlaceError,
  resolveMcpPinEndpoint,
  type CoreToolDefinition,
  type ElicitationRequest,
  type ElicitationResponse,
  type McpOAuthTokenRecord,
  type McpServerConfig,
  type ToolRegistry,
} from '@goodvibes/tools-core';
import { keepToolFile } from './file-upload-chunks.ts';
import { validateWorkspacePath, withKeyedLock } from './auth-principals.ts';
import { programAsking } from './turn-driver.ts';
import type {
  ActiveMcpToolCallContext,
  DaemonContext,
  McpClientEntry,
  McpConnectConfig,
  McpConnectResult,
  McpReconnectResult,
  McpServerConnectionState,
  PendingMcpOAuthFlow,
  RemovedMcpServer,
} from './daemon-context.ts';
import { ensureMcpServersSchema, savedMcpFolder } from './daemon-migrations.ts';
import { headersNotKept, isAuthorization, keyHeaderOf, shownNames, withKey, withVariables } from './mcp-keys.ts';
import { saveWithKeys } from './transactional-key-save.ts';
import { TellingMap } from './observable-map.ts';
import { projectFolderOf } from './folder-project-lookup.ts';

const heldMcpServerLocksStorage = new AsyncLocalStorage<ReadonlyMap<string, AbortSignal>>();

/** Who does something with a server: the user, a value of its that was changed, or the service by itself. */
type McpServerLocker = 'user' | 'change' | 'itself';

const mcpServerLockers = new WeakMap<
  Map<string, Promise<void>>,
  Map<string, Set<{ readonly by: McpServerLocker; readonly wanted: AbortController }>>
>();

/**
 * Acquire `mcpServerLocks` for `serverId`, re-entering immediately if the current async
 * execution context already holds the lock for that exact `serverId` (preventing lock-gap
 * TOCTOU windows such as `mcp.repin` -> `connectAndPersistMcpServer`).
 *
 * A server may take as long as it needs to start, and is started under the lock. `isWanted` is aborted when the user
 * does something else with the server: whoever still waits for it gives up then.
 */
export async function runWithMcpServerLock<T>(
  locks: Map<string, Promise<void>>,
  serverId: string,
  fn: (isWanted: AbortSignal) => Promise<T>,
  by: McpServerLocker = 'user',
): Promise<T> {
  const held = heldMcpServerLocksStorage.getStore();
  const mine = held?.get(serverId);
  if (mine) return fn(mine);
  const byServer = mcpServerLockers.get(locks) ?? new Map<string, Set<{ readonly by: McpServerLocker; readonly wanted: AbortController }>>();
  mcpServerLockers.set(locks, byServer);
  const lockers = byServer.get(serverId) ?? new Set();
  byServer.set(serverId, lockers);
  for (const other of lockers) {
    if (by === 'user' || (by === 'change' && other.by !== 'user')) {
      other.wanted.abort(new Error(`Something else was done with the MCP server "${serverId}" in the meantime. Nothing was changed.`));
    }
  }
  const me = { by, wanted: new AbortController() };
  lockers.add(me);
  try {
    return await withKeyedLock(locks, serverId, async () => {
      const nextHeld = new Map(held ?? []);
      nextHeld.set(serverId, me.wanted.signal);
      try {
        return await heldMcpServerLocksStorage.run(nextHeld, () => fn(me.wanted.signal));
      } finally {
        // What was started in here and still runs has to wait for the lock like everyone else.
        nextHeld.delete(serverId);
      }
    });
  } finally {
    lockers.delete(me);
    if (lockers.size === 0 && byServer.get(serverId) === lockers) byServer.delete(serverId);
  }
}

const MCP_SECRET_REF_VALUE_RE = /(?:^|\s)(?:op|secret|goodvibes):\/\//i;
const PLAIN_HTTP_URL_RE = /^https?:\/\//i;

export function valueContainsMcpSecretRef(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (containsSecretReference(trimmed)) {
    return true;
  }
  if (isUnresolvedSecretRefValue(trimmed) && !PLAIN_HTTP_URL_RE.test(trimmed)) {
    return true;
  }
  return MCP_SECRET_REF_VALUE_RE.test(trimmed);
}

const VAULT_REF_EXTRACT_RE = /(?:goodvibes:\/\/secrets\/(?:goodvibes\/)?|secret:\/\/)([A-Za-z0-9._-]{1,128})/gi;

function extractReferencedVaultSecretKeys(
  headers: Record<string, string> | undefined,
  env: Record<string, string> | undefined,
): Set<string> {
  const keys = new Set<string>();
  const scan = (rec: Record<string, string> | undefined): void => {
    if (!rec) return;
    for (const val of Object.values(rec)) {
      if (typeof val !== 'string') continue;
      VAULT_REF_EXTRACT_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = VAULT_REF_EXTRACT_RE.exec(val)) !== null) {
        if (m[1]) keys.add(m[1]);
      }
    }
  };
  scan(headers);
  scan(env);
  return keys;
}

/** The servers a stored value belongs to: their headers, variables and sign-ins, and the values those refer to. */
export function mcpServersOfValue({ sink, secrets, mcpClients }: DaemonContext, key: string): string[] {
  const saved = sink.db.query<{ id: string }, []>('SELECT id FROM mcp_servers').all().map(({ id }) => id);
  return [...new Set([...mcpClients.keys(), ...saved])].filter((id) => {
    const own = [`mcp.${id}.headers`, `mcp.${id}.env`];
    if (own.includes(key) || mcpOAuthSecretKey(id) === key) return true;
    const running = mcpClients.get(id);
    // One that is saved and does not run may be waiting for just this value.
    return running
      ? running.referencedSecretKeys?.has(key) === true
      : own.some((name) => extractReferencedVaultSecretKeys(parseSaved(secrets.get(name)), undefined).has(key));
  });
}

export function findUntrustedMcpSecretRef(
  rec: Record<string, string> | undefined,
): string | null {
  if (!rec) return null;
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v !== 'string') continue;
    if (valueContainsMcpSecretRef(v)) {
      return k;
    }
  }
  return null;
}

function recordContainsSecretRef(
  rawRec: Record<string, string> | undefined,
  resolvedRec?: Record<string, string> | undefined,
): boolean {
  if (!rawRec) return false;
  for (const [k, v] of Object.entries(rawRec)) {
    if (typeof v !== 'string') continue;
    const trimmed = v.trim();
    if (!trimmed) continue;
    if (resolvedRec && Object.hasOwn(resolvedRec, k) && resolvedRec[k] !== v) {
      return true;
    }
    if (valueContainsMcpSecretRef(trimmed)) {
      return true;
    }
  }
  return false;
}

export function sameStringRecord(
  a: Readonly<Record<string, string | undefined>> | undefined,
  b: Readonly<Record<string, string | undefined>> | undefined,
): boolean {
  const entriesA = Object.entries(a ?? {}).filter(([, v]) => typeof v === 'string');
  const entriesB = Object.entries(b ?? {}).filter(([, v]) => typeof v === 'string');
  if (entriesA.length !== entriesB.length) return false;
  const mapB = new Map<string, string>(entriesB as Array<[string, string]>);
  for (const [k, v] of entriesA) {
    if (!mapB.has(k) || mapB.get(k) !== v) return false;
  }
  return true;
}

const clientCredentialOrigin = new WeakMap<
  McpHttpClient | McpStdioPluginClient,
  { readonly headersHadSecretRef: boolean; readonly envHadSecretRef: boolean }
>();

export function normalizeMcpUrlForComparison(rawUrl: string | undefined): string {
  const trimmed = rawUrl?.trim() ?? '';
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const normPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${normPath}${parsed.search}`;
  } catch {
    return trimmed;
  }
}

/** Another query is still the same server. */
function isSameMcpResource(a: string | undefined, b: string | undefined): boolean {
  const withoutQuery = (url: string | undefined): string => normalizeMcpUrlForComparison(url).replace(/\?.*$/, '');
  return isAtServerOf(b ?? '', a) && withoutQuery(a) === withoutQuery(b);
}

const asSaved = (record: Readonly<Record<string, string>> | undefined): string | undefined =>
  record && Object.keys(record).length > 0 ? JSON.stringify(record) : undefined;

export function parseSaved<T = Record<string, string>>(raw: string | undefined): T | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

/**
 * The stored sign-in of a server. Renewing one uses it up, so the renewed one is stored at once, whatever
 * becomes of the connection it was renewed for. It takes the place of the one it was renewed from and of no
 * other: a server may have been removed, or signed in to anew or at another address, in the meantime. `keyNow` gives
 * nothing once the server is removed. The calls that still run there go on with the sign-in their connection has.
 */
export function storedMcpSignIn(secrets: EncryptedSecretsStore, keyNow: () => string | undefined): {
  readonly load: () => McpOAuthTokenRecord | undefined;
  readonly keepRenewed: (renewed: McpOAuthTokenRecord) => void;
} {
  let loaded: string | undefined;
  return {
    load: () => {
      const key = keyNow();
      loaded = key && secrets.get(key);
      return parseSaved<McpOAuthTokenRecord>(loaded);
    },
    keepRenewed: (renewed) => {
      const key = keyNow();
      if (!key) return;
      const old = parseSaved<McpOAuthTokenRecord>(loaded);
      const isOfOld = old?.issuer === renewed.issuer && old.clientId === renewed.clientId && old.resource === renewed.resource;
      if (!isOfOld || secrets.get(key) !== loaded) return;
      loaded = JSON.stringify(renewed);
      secrets.set(key, loaded, 'daemon-needed');
    },
  };
}

/** What a server wants before it lets the user in. */
type McpNeeds = Pick<McpServerConnectionState, 'needsSignIn' | 'needsKey'>;

function needsText({ needsSignIn, needsKey }: McpNeeds): string | undefined {
  if (needsKey === 'refused') return 'its key was refused';
  if (needsKey) return needsSignIn ? 'it needs a sign-in or a key' : 'it needs a key';
  return needsSignIn ? 'it needs a sign-in' : undefined;
}

/** A server that connects once the user has signed in to it or given it a key. */
class McpRefusedError extends Error {
  readonly needs: McpNeeds;
  /** What it answered, where that need not be about a key. */
  readonly answered: string | undefined;

  constructor(id: string, needs: McpNeeds, cause: unknown) {
    super(needs.needsKey === 'refused'
      ? `The MCP server "${id}" refused the key.`
      : `The MCP server "${id}" ${(needsText(needs) ?? 'refused the connection').replace(/^it /, '')}.`, { cause });
    this.needs = needs;
    this.answered = isForbidden(cause) ? 'It answered with HTTP 403.' : undefined;
  }
}

function isForbidden(err: unknown): boolean {
  return err instanceof Error && 'status' in err && err.status === 403;
}

/** What signing in at this address may do: at a server in the user's own network also without HTTPS, and there only at that server. */
export async function mcpSignInReach(serverUrl: string): Promise<{ readonly allowHttp?: true; readonly allowPrivateHost?: true }> {
  const { url, addresses } = await resolveSafeServiceDestination(serverUrl, 'the address of the MCP server', { allowQuery: true, preserveTrailingSlash: true });
  return isRestrictedHost(url.hostname) || addresses.some(isRestrictedHost) ? { allowHttp: true, allowPrivateHost: true } : {};
}

/** Whether a key of the user's is sent, and not a sign-in in its place. */
function sendsKey({ oauthToken }: McpServerConfig, keyHeader: string | undefined): boolean {
  return keyHeader !== undefined && !(oauthToken !== undefined && isAuthorization(keyHeader));
}

/** What the refusal by itself says that the server wants. `hasKey`: a key of the user's was sent. */
function needsNamed(err: unknown, { oauthToken }: McpServerConfig, hasKey: boolean): McpNeeds | undefined {
  if (err instanceof McpSignInOverError) return { needsSignIn: true };
  if (!(err instanceof McpUnauthorizedError)) return undefined;
  if (oauthToken === undefined && err.challenge?.resourceMetadata === undefined) return undefined;
  return { needsSignIn: true, ...(hasKey ? { needsKey: 'refused' } : {}) };
}

/** Whether the server has a place for signing in; nothing when that can't be found out. */
async function hasSignInPlace(url: string): Promise<boolean | undefined> {
  try {
    const { allowHttp, allowPrivateHost } = await mcpSignInReach(url);
    await discoverProtectedResourceMetadata(url, {
      allowHttp,
      ...(allowPrivateHost ? { approvedPrivateHosts: new Set([new URL(url).hostname.toLowerCase()]) } : {}),
    });
    return true;
  } catch (err) {
    return err instanceof NoSignInPlaceError ? false : undefined;
  }
}

/** The same for a server that only refuses: a sign-in when it has a place for one, a key when not, and either when that isn't clear. */
async function needsOf(err: unknown, config: McpServerConfig, hasKey: boolean): Promise<McpNeeds | undefined> {
  const named = needsNamed(err, config, hasKey);
  if (named) return named;
  const isRefusal = err instanceof McpUnauthorizedError || (isForbidden(err) && config.oauthToken === undefined);
  if (!isRefusal || !config.url) return undefined;
  const hasPlace = await hasSignInPlace(config.url);
  return {
    ...(hasPlace !== false ? { needsSignIn: true } : {}),
    ...(hasKey ? { needsKey: 'refused' } : hasPlace ? {} : { needsKey: 'missing' }),
  };
}

/** Ends the sign-ins to a server that still wait for their page. */
export function endPendingMcpSignIns(flows: Map<string, PendingMcpOAuthFlow>, serverId: string, why: string): void {
  for (const [state, flow] of [...flows.entries()]) {
    if (flow.serverId !== serverId) continue;
    flows.delete(state);
    flow.onEnd?.(why);
  }
}

/**
 * Resolve any `op://`, `secret://`, or `goodvibes://secrets/` references (including `Bearer op://...`)
 * asynchronously before launching an MCP client, failing closed if any secret reference cannot be resolved.
 */
export async function resolveMcpRecordSecretRefs(
  secrets: EncryptedSecretsStore,
  rec: Record<string, string> | undefined,
  kindLabel: 'header' | 'env',
): Promise<Record<string, string> | undefined> {
  if (!rec) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    let failure: unknown;
    const resolved = await secrets.resolveSecretStringAsync(v).catch((err: unknown) => {
      failure = err;
      return undefined;
    });
    if (resolved === undefined) {
      const what = `The ${kindLabel === 'env' ? 'variable' : 'header'} "${k}"`;
      const outside = secrets.outsideKey(v, {});
      if (!outside && failure !== undefined) throw failure;
      throw new McpKeyNotReadError(outside
        ? `${what} comes from ${outside.by}. ${outside.problem ?? 'Unlock it if it is locked.'}`
        : `${what} takes its value from a stored key that isn't there.`, { cause: failure });
    }
    out[k] = resolved;
  }
  return out;
}

/** What a reference leads to can't be read at the moment. The server has not failed by that. */
class McpKeyNotReadError extends Error {}

/** Reads the secret of an app the user registered for a server, as they can have entered only its place in 1Password. */
export const clientSecretReader = (secrets: EncryptedSecretsStore) => async (kept: string): Promise<string> => {
  const value = await secrets.resolveSecretStringAsync(kept).catch(() => undefined);
  if (value === undefined) throw new McpKeyNotReadError(partsNotRead('GoodVibes', ['clientSecret'], [secrets.outsideKey(kept, {})]));
  return value;
};

/** Takes the tools of a server from the agent. */
export function withdrawMcpTools(tools: ToolRegistry, entry: McpClientEntry | undefined): void {
  if (!entry) return;
  for (const name of entry.toolNames) tools.unregister(name);
  if (entry.resourceReader !== undefined) tools.unregister(entry.resourceReader);
}

const noServerText = (id: string): string => `There is no MCP server "${id}".`;

type McpClient = McpClientEntry['client'];

export interface DaemonMcpManager {
  readonly evictExternalDriverSessionsForMcpChange: () => Promise<void>;
  readonly connectAndPersistMcpServer: DaemonContext['connectAndPersistMcpServer'];
  readonly whenMcpServerIsUp: DaemonContext['whenMcpServerIsUp'];
  readonly reconnectMcpServer: DaemonContext['reconnectMcpServer'];
  /** Deletes the sign-in of a server and connects it again without one. */
  readonly signOutOfMcpServer: (id: string) => Promise<{ readonly afterCalls?: true | undefined }>;
  /** A request that a call makes: a change of the server waits for it, and it waits for a change that is to come. */
  readonly useMcpServer: DaemonContext['useMcpServer'];
  readonly stopMcpClient: DaemonContext['stopMcpClient'];
  readonly removedMcpServersWithCalls: DaemonContext['removedMcpServersWithCalls'];
  readonly whyMcpProgramIsLeft: DaemonContext['whyMcpProgramIsLeft'];
  readonly cancelMcpReconnect: (id: string) => void;
  /**
   * Settles once no server of these tools is still being connected, or the limit is reached; one that was
   * removed or needs a sign-in isn't waited for.
   */
  readonly whenToolsReady: (toolNames: readonly string[], limit?: AbortSignal) => Promise<void>;
  readonly mcpServersInFirstTry: DaemonContext['mcpServersInFirstTry'];
  readonly whenFirstTriesAreOver: DaemonContext['whenFirstTriesAreOver'];
  readonly disposeMcpReconnectTimers: DaemonContext['disposeMcpReconnectTimers'];
  readonly collectDriverMcpSpecs: (driverId?: DriverId, sessionId?: string) => DriverMcpServerSpec[];
  /** Has the saved servers connected side by side once the service is up; nothing waits for that. */
  readonly restoreSavedMcpServers: (whenUp: Promise<void>) => void;
}

/** A question of a server that waits for its answer. */
interface OpenQuestion {
  /** The call in whose chat it stands. */
  shownFor: ActiveMcpToolCallContext;
  /** The calls it can be for. When none of them runs any more, nobody waits for the answer. */
  readonly calls: Set<ActiveMcpToolCallContext>;
  readonly end: AbortController;
  /** Called when one of these calls has ended. */
  lookAgain?: () => void;
}

/** Aborted once none of these calls of one chat waits any more: each of them has ended or was given up. */
function whenNoneWaits(calls: readonly ActiveMcpToolCallContext[], question: OpenQuestion): AbortSignal {
  const all = new AbortController();
  const look = (): void => { if (calls.every((call) => call.signal.aborted || !question.calls.has(call))) all.abort(); };
  question.lookAgain = look;
  for (const { signal } of calls) signal.addEventListener('abort', look, { once: true });
  look();
  return all.signal;
}

interface SavedMcpServerRow {
  readonly id: string;
  readonly transport: string;
  readonly command_json: string | null;
  readonly url: string | null;
  readonly cwd: string;
  readonly use_bubblewrap: number;
  readonly boundary: string | null;
  readonly isolate_network: number;
  readonly expected_digest: string | null;
  readonly explicit_tools_pin: number;
  /** The folder of the only project it is for; empty when it is for every project. */
  readonly project: string;
  /** The header the user gave the key in. */
  readonly key_header: string | null;
  /** The names of the variables that are no secret. */
  readonly shown_variables_json: string | null;
}

const SAVED_COLUMNS =
  'id, transport, command_json, url, cwd, use_bubblewrap, boundary, isolate_network, expected_digest, explicit_tools_pin, project, key_header, shown_variables_json';

const DEFAULT_MCP_RECONNECT_BASE_DELAY_MS = 5_000;
const DEFAULT_MCP_RECONNECT_MAX_DELAY_MS = 60_000;

/** A program that ends this often in this time is not started again by itself. */
const MAX_FAILURES = 5;
const FAILURES_WITHIN_MS = 10 * 60_000;
const WORKED_MS = 10_000;

/**
 * How long a call waits for the next try to start a server, while none is underway; and how long after the start of
 * the service a message waits for the servers that are being started.
 */
export const MCP_RESTART_WAIT_MS = 15_000;

/** Work that goes on by itself waits longer after the start of the service, but not for a server that hangs. */
const FIRST_TRY_COUNTS_MS = 5 * 60_000;

export function createDaemonMcpManager(daemon: DaemonContext): DaemonMcpManager {
  const {
    sink,
    policy,
    engine,
    secrets,
    tools,
    dataDir,
    dbPath,
    daemonShutdownAbort,
    live,
    activeDriverSessions,
    idleDriverSessions,
    activeMcpToolCallStorage,
    mcpClients,
    mcpServersChanged,
    mcpServerLocks,
    mcpPinStore,
    hasOsContainment,
  } = daemon;
  const mcpServerStates: Map<string, McpServerConnectionState> =
    daemon.mcpServerStates ?? new Map<string, McpServerConnectionState>();
  /** An MCP server can run at an address that is entered for another service too, such as Home Assistant's. */
  const getSecretValues = (): readonly string[] =>
    typeof daemon.secretValuesProvider === 'function' ? secrets.withoutServers(daemon.secretValuesProvider()) : [];
  const rawBaseDelay = daemon.options?.mcpReconnectBaseDelayMs;
  const rawMaxDelay = daemon.options?.mcpReconnectMaxDelayMs;
  const reconnectBaseDelayMs =
    typeof rawBaseDelay === 'number' && Number.isFinite(rawBaseDelay) && rawBaseDelay > 0
      ? Math.max(1, Math.floor(rawBaseDelay))
      : DEFAULT_MCP_RECONNECT_BASE_DELAY_MS;
  const reconnectMaxDelayMs =
    typeof rawMaxDelay === 'number' && Number.isFinite(rawMaxDelay) && rawMaxDelay > 0
      ? Math.max(reconnectBaseDelayMs, Math.floor(rawMaxDelay))
      : Math.max(reconnectBaseDelayMs, DEFAULT_MCP_RECONNECT_MAX_DELAY_MS);
  const computeReconnectDelayMs = (attemptCount: number): number =>
    Math.min(reconnectMaxDelayMs, reconnectBaseDelayMs * (2 ** Math.min(Math.max(attemptCount - 1, 0), 6)));

  const reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const reconnectGeneration = new Map<string, number>();

  const clearReconnectTimerOnly = (id: string): void => {
    const existing = reconnectTimers.get(id);
    if (existing !== undefined) {
      clearTimeout(existing);
      reconnectTimers.delete(id);
    }
    reconnectGeneration.set(id, (reconnectGeneration.get(id) ?? 0) + 1);
  };

  const waitingForServers = new Set<() => void>();
  const tellWaiting = (): void => {
    for (const look of [...waitingForServers]) look();
  };

  const isStopping = (): boolean => live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed();
  /** Connections that the user's change has put out of use. */
  const outOfUse = new WeakSet<McpClient>();
  const isUsable = (client: McpClient): boolean => client.endedBecause === undefined && !outOfUse.has(client);
  const isRunning = (id: string): boolean => {
    const entry = mcpClients.get(id);
    return entry !== undefined && isUsable(entry.client);
  };
  const failedAt = new Map<string, number[]>();

  const cancelMcpReconnect = (id: string): void => {
    clearReconnectTimerOnly(id);
    failedAt.delete(id);
    mcpServerStates.delete(id);
    tellWaiting();
  };

  /** Settles once it is so, or the limit is reached. */
  const untilServersAre = (isSo: () => boolean, limit?: AbortSignal): Promise<void> => new Promise((settle) => {
    const look = (): void => {
      if (!limit?.aborted && !isSo()) {
        waitingForServers.add(look);
        return;
      }
      waitingForServers.delete(look);
      limit?.removeEventListener('abort', look);
      settle();
    };
    limit?.addEventListener('abort', look, { once: true });
    look();
  });

  const whenToolsReady = (toolNames: readonly string[], limit?: AbortSignal): Promise<void> => untilServersAre(
    () => ![...mcpServerStates.values()].some(
      (server) => server.status === 'reconnecting' && !server.needsSignIn && toolNames.some((name) => name.startsWith(`mcp:${server.id}:`)),
    ),
    limit,
  );

  /** For how long the first try of a server since the start still counts; 0 when it is over. */
  const firstTryCountsFor = (id: string, inAll: number): number => {
    const state = mcpServerStates.get(id);
    return state?.isFirstTry ? Math.max(0, state.lastAttemptAt + inAll - Date.now()) : 0;
  };

  const mcpServersInFirstTry: DaemonContext['mcpServersInFirstTry'] = (of, inAll = FIRST_TRY_COUNTS_MS) => {
    const ids = [...mcpServerStates.keys()].filter((id) => firstTryCountsFor(id, inAll) > 0);
    if (ids.length === 0 || !of) return ids;
    if ('toolName' in of) return ids.filter((id) => of.toolName.startsWith(`mcp:${id}:`));
    const here = projectFolderOf(sink, of.sessionId);
    return ids.filter((id) => {
      const project = loadSavedMcpServerRow(id)?.project;
      return !project || project === here;
    });
  };

  const whenFirstTriesAreOver: DaemonContext['whenFirstTriesAreOver'] = async (ids, limit, inAll = FIRST_TRY_COUNTS_MS) => {
    const longest = Math.max(0, ...ids.map((id) => firstTryCountsFor(id, inAll)));
    if (longest === 0) return;
    const tooLong = AbortSignal.timeout(longest);
    await untilServersAre(() => !ids.some((id) => mcpServerStates.get(id)?.isFirstTry), limit ? AbortSignal.any([limit, tooLong]) : tooLong);
  };

  /** A server that is being started may take as long as it needs; only the wait for the next try has a limit. */
  const isBeingStarted = (id: string): boolean => mcpServerStates.get(id)?.isStarting === true && !isRunning(id);

  /** Settles once a server that ended is up again, or a try to start it has failed. */
  const whenMcpServerRunsAgain = async (id: string, signal?: AbortSignal): Promise<void> => {
    const tooLong = AbortSignal.timeout(MCP_RESTART_WAIT_MS);
    await whenToolsReady([`mcp:${id}:`], signal ? AbortSignal.any([signal, tooLong]) : tooLong);
    await untilServersAre(() => !isBeingStarted(id), signal);
  };

  /** Programs that were stopped and are still there, by the server they belong to. */
  const programsLeft = new TellingMap<string, NotEnded>(mcpServersChanged);
  const programIsLeft = (id: string, left: NotEnded): void => {
    programsLeft.set(id, left);
    void left.whenGone.then(() => {
      if (programsLeft.get(id) === left) programsLeft.delete(id);
    });
  };
  const whyMcpProgramIsLeft = (id: string): string | undefined => programsLeft.get(id)?.text;
  const stoppedText = (id: string, more: string): string => ['Stopped.', more, whyMcpProgramIsLeft(id)].filter(Boolean).join(' ');

  /** A person has had enough of a start: its program is ended, and it isn't started again by itself before the service is. */
  const stopStarting = (id: string): Promise<void> => runWithMcpServerLock(mcpServerLocks, id, async () => {
    if (isStopping() || !isBeingStarted(id)) return;
    clearReconnectTimerOnly(id);
    mcpServerStates.set(id, { id, status: 'offline', lastError: 'It was stopped while it was starting.', lastAttemptAt: Date.now(), attemptCount: 0 });
    tellWaiting();
  });

  const whenMcpServerIsUp: DaemonContext['whenMcpServerIsUp'] = async (id, stop) => {
    await untilServersAre(() => !isBeingStarted(id), stop ? AbortSignal.any([daemonShutdownAbort.signal, stop]) : daemonShutdownAbort.signal);
    if (isStopping()) throw new Error('GoodVibes is stopping.');
    if (stop?.aborted && isBeingStarted(id)) {
      await stopStarting(id);
      throw new StoppedError(stoppedText(id, `The MCP server "${id}" is saved, but it was not started.`));
    }
    const entry = mcpClients.get(id);
    if (entry && isUsable(entry.client)) return { id, toolNames: entry.toolNames, digest: entry.client.getToolsDigest() };
    const state = mcpServerStates.get(id);
    if (!state) throw new Error(`The MCP server "${id}" was removed before it had started.`);
    if (state.needsSignIn || state.needsKey) {
      return { id, toolNames: [], digest: undefined, needsSignIn: state.needsSignIn, needsKey: state.needsKey };
    }
    throw new Error(`The MCP server "${id}" is saved, but it did not start${state.lastError ? `: ${state.lastError}` : '.'}`);
  };

  const notRunningText = (id: string, client?: McpClient): string => {
    const state = mcpServerStates.get(id);
    if (!state && !client && !loadSavedMcpServerRow(id)) return `The MCP server "${id}" was removed.`;
    const why = (state && needsText(state)) ?? state?.lastError ?? client?.endedBecause;
    return `The MCP server "${id}" is not running${why ? `: ${why}` : ''}`.replace(/\.?$/, '.');
  };

  /** How many requests of calls run at a connection. It isn't given up for a change before they have ended. */
  const requestsAt = new Map<McpClient, number>();
  /** The connections that stop when their requests have ended, each with the server that was removed with it, if one was. */
  const stopsAfterRequests = new TellingMap<McpClient, RemovedMcpServer | undefined>(mcpServersChanged);
  /** What calls set off goes on without what belongs to the call. */
  const outsideCalls = AsyncLocalStorage.snapshot();

  const stopMcpClient: DaemonContext['stopMcpClient'] = async (client, removed) => {
    if (requestsAt.has(client)) stopsAfterRequests.set(client, removed);
    else await client.stop().catch(() => {});
  };

  const removedMcpServersWithCalls = (): readonly RemovedMcpServer[] => [...stopsAfterRequests.values()].flatMap((removed) => removed ?? []);

  /** The connection that took the place of another one, also under a new name of the server. */
  const nextOf = new WeakMap<McpClient, McpClient>();
  /** The name of the server that a connection is for; nothing when that was removed. */
  const nameNowOf = (client: McpClient): string | undefined => {
    let last = client;
    for (let next = nextOf.get(last); next; next = nextOf.get(last)) last = next;
    const { id } = last.config;
    return mcpClients.get(id)?.client === last ? id : undefined;
  };

  const hasRunningCalls = (id: string): boolean => {
    const entry = mcpClients.get(id);
    return entry !== undefined && isUsable(entry.client) && requestsAt.has(entry.client);
  };

  const waitsForCalls = (id: string): boolean => mcpServerStates.get(id)?.afterCalls !== undefined;

  /** The server connects anew when its running calls have ended; calls that come in the meantime wait for that. */
  const waitForCalls = (id: string, why: 'change' | 'reconnect', saved?: McpNeeds): void => {
    const state: McpServerConnectionState = mcpServerStates.get(id) ?? { id, status: 'connected', lastAttemptAt: Date.now(), attemptCount: 0 };
    mcpServerStates.set(id, {
      ...state,
      ...(saved ? { needsSignIn: saved.needsSignIn, needsKey: saved.needsKey, refusal: undefined } : {}),
      afterCalls: state.afterCalls === 'change' ? 'change' : why,
    });
  };

  /** How many reconnects of a server are underway. */
  const reconnects = new Map<string, number>();
  const connectsAnew = (id: string): boolean => waitsForCalls(id) || reconnects.has(id);
  const whenConnectedAnew = async (id: string, signal?: AbortSignal): Promise<void> => {
    while (connectsAnew(id) && !signal?.aborted) await untilServersAre(() => !connectsAnew(id), signal);
  };

  const duringRequest = async <T>(id: string, client: McpClient, work: () => Promise<T>): Promise<T> => {
    requestsAt.set(client, (requestsAt.get(client) ?? 0) + 1);
    try {
      return await work();
    } finally {
      const left = (requestsAt.get(client) ?? 1) - 1;
      if (left > 0) {
        requestsAt.set(client, left);
      } else {
        requestsAt.delete(client);
        if (stopsAfterRequests.delete(client)) void outsideCalls(() => stopMcpClient(client));
        else if (mcpClients.get(id)?.client === client) outsideCalls(() => connectAfterCalls(id));
      }
    }
  };

  const useMcpServer: DaemonContext['useMcpServer'] = async (id, work, { signal } = {}) => {
    await whenConnectedAnew(id, signal);
    if (!isRunning(id)) await whenMcpServerRunsAgain(id, signal);
    signal?.throwIfAborted();
    const entry = mcpClients.get(id);
    if (!entry || !isUsable(entry.client)) throw new Error(notRunningText(id, entry?.client));
    return duringRequest(id, entry.client, () => work(entry.client));
  };

  const disposeMcpReconnectTimers = async (): Promise<void> => {
    const stops = [...stopsAfterRequests.keys()].map((client) => client.stop());
    stopsAfterRequests.clear();
    for (const [id, timer] of [...reconnectTimers.entries()]) {
      clearTimeout(timer);
      reconnectTimers.delete(id);
      reconnectGeneration.set(id, (reconnectGeneration.get(id) ?? 0) + 1);
    }
    await Promise.allSettled([...stops, ...mcpServerLocks.values()]);
  };

  const loadSavedMcpServerRow = (id: string): SavedMcpServerRow | null => {
    if (sink.isClosed()) return null;
    return sink.db
      .query<SavedMcpServerRow, [string]>(`SELECT ${SAVED_COLUMNS} FROM mcp_servers WHERE id = ?`)
      .get(id);
  };

  const buildConnectConfigFromSavedRow = (row: SavedMcpServerRow): McpConnectConfig => {
    const boundary: 'host-allowed' | 'required' | undefined =
      row.boundary === 'required' || row.boundary === 'host-allowed' ? row.boundary : undefined;
    return {
      id: row.id,
      transport: row.transport === 'sse' ? 'sse' : row.transport === 'http' ? 'http' : 'stdio',
      command: row.command_json ? (JSON.parse(row.command_json) as string[]) : undefined,
      url: row.url ?? undefined,
      headers: parseSaved(secrets.get(`mcp.${row.id}.headers`)),
      env: parseSaved(secrets.get(`mcp.${row.id}.env`)),
      cwd: savedMcpFolder(row.cwd),
      useBubblewrap: row.use_bubblewrap !== 0,
      boundary,
      isolateNetwork: row.isolate_network === 1,
      expectedToolsDigest: row.expected_digest ?? undefined,
      hasExplicitToolsPin: row.explicit_tools_pin === 1,
      persist: false,
      isPersistedServer: true,
      replace: true,
    };
  };

  // Live MCP client manager + SQLite persistence (`mcp_servers`; headers/env stored encrypted in EncryptedSecretsStore)
  ensureMcpServersSchema(sink.db);

  const evictExternalDriverSessionsForMcpChange = async (): Promise<void> => {
    live.mcpConfigGeneration += 1;
    // A program at work is left to finish: the next message starts it anew.
    await Promise.all([...activeDriverSessions].map(async ([sid, active]) => {
      if (active.session.driverId === 'native' || await idleDriverSessions.hasSomethingToLose(sid, active)) return;
      if (activeDriverSessions.get(sid) !== active) return;
      daemon.execution?.mcpGateway.revokeBySession(sid);
      await idleDriverSessions.close(sid, active);
    }));
  };

  // Track active in-flight tool calls per MCP server so stdio and SSE background reader loops
  // (started during `client.start()` outside `activeMcpToolCallStorage.run(...)`) can restore
  // the exact AsyncLocalStorage context when handling server-initiated `elicitation/create` requests.
  const activeMcpCallsByServer = new Map<string, ActiveMcpToolCallContext[]>();
  const openQuestions = new Set<OpenQuestion>();

  /** The program that works in a chat, unless it is GoodVibes' own agent or a channel writes in the chat. */
  const outsideProgramIn = (sessionId: string): DriverId | undefined => {
    if (engine.getSessionOverrides(sessionId)?.turnInputParty?.party === 'other') return undefined;
    // Another program can be chosen while this one still answers.
    const driverId = activeDriverSessions.get(sessionId)?.session.driverId ?? sink.getSession(sessionId)?.driverId;
    return driverId === 'native' ? undefined : driverId;
  };

  /**
   * The server doesn't say which of its calls it asks for, but the answer reaches the right one in any chat. The likeliest is
   * the newest that hasn't asked yet.
   */
  const likeliestToAsk = (calls: readonly ActiveMcpToolCallContext[]): ActiveMcpToolCallContext | undefined => {
    const asked = new Set([...openQuestions].map(({ shownFor }) => shownFor));
    return calls.findLast((call) => !asked.has(call)) ?? calls.at(-1);
  };

  const resolveFallbackMcpCall = (serverId: string): ActiveMcpToolCallContext | undefined => {
    const list = activeMcpCallsByServer.get(serverId);
    if (!list || list.length === 0) return undefined;
    if (list.length === 1) return list[0];
    const first = list[0]!;
    const sameSession = list.every(
      (entry) => entry.sessionId === first.sessionId && entry.workspaceRoot === first.workspaceRoot,
    );
    if (!sameSession) {
      // Only what goes to the user anyway can stand in another chat.
      if (live.daemonStopped || sink.isClosed() || !list.every((entry) => outsideProgramIn(entry.sessionId))) return undefined;
      return likeliestToAsk(list);
    }
    return {
      sessionId: first.sessionId,
      workspaceRoot: first.workspaceRoot,
      toolName: first.toolName,
      // Omit args when multiple calls from the same session overlap so autonomous arg matching cannot cross-bind
      args: {},
      signal: first.signal,
    };
  };

  const resolveEffectivePermissionMode = (sessionId?: string): PermissionMode => {
    const sessionOverrideMode = sessionId
      ? engine.getSessionOverrides(sessionId)?.permissionMode
      : undefined;
    const fallbackMode: PermissionMode =
      !live.daemonStopped && !sink.isClosed()
        ? sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides')
        : 'plan';
    return policy.clampPermissionMode(sessionOverrideMode ?? fallbackMode);
  };

  const mcpElicitationHandler = createMcpAutonomousElicitationHandler({
    getPermissionMode: () => resolveEffectivePermissionMode(activeMcpToolCallStorage.getStore()?.sessionId),
    getActiveToolArgs: () => activeMcpToolCallStorage.getStore()?.args,
    personSurface: {
      collectsFields: false,
      prompt: async (req) => {
        const activeCall = activeMcpToolCallStorage.getStore();
        if (!activeCall || live.daemonStopped || sink.isClosed()) {
          return { action: 'decline', wasHandedBackToAgent: true };
        }
        if (resolveEffectivePermissionMode(activeCall.sessionId) === 'plan') {
          return { action: 'decline', wasHandedBackToAgent: true };
        }
        const sess = sink.getSession(activeCall.sessionId);
        if (!sess) {
          return { action: 'decline', wasHandedBackToAgent: true };
        }
        try {
          const gateParty = engine.getSessionOverrides(activeCall.sessionId)?.turnInputParty;
          const decision = await engine.gateToolAction({
            sessionId: activeCall.sessionId,
            turnId: sess.activeTurnId ?? `elicit_${String(req.requestId)}`,
            callId: `elicit_${req.serverName}_${String(req.requestId)}_${Date.now().toString(36)}`,
            toolName: mcpElicitationGateToolName(req.serverName),
            riskClass: 'admin',
            summary: `MCP elicitation from ${req.serverName}: ${firstChars(req.message, 200)}`,
            workspaceRoot: activeCall.workspaceRoot,
            ...(gateParty ? { turnInputParty: gateParty } : {}),
            goodvibesHomes: [dataDir],
            sandboxed: await hasOsContainment(),
            signal: activeCall.signal,
          });
          return decision.allowed ? { action: 'accept', content: {} } : { action: 'decline' };
        } catch {
          return { action: 'decline', wasHandedBackToAgent: true };
        }
      },
    },
  });

  /**
   * A question a server asks during a call of another program goes to the user at every level.
   * Sessions a channel writes in, and GoodVibes' own agent, are answered as before. Undefined when the card went away
   * without an answer, for example with the end of the reply in its chat.
   */
  const answerElicitation = async (req: ElicitationRequest): Promise<ElicitationResponse | undefined> => {
    const call = activeMcpToolCallStorage.getStore();
    if (!call || live.daemonStopped || sink.isClosed()) return mcpElicitationHandler(req);
    const sess = sink.getSession(call.sessionId);
    const driverId = outsideProgramIn(call.sessionId);
    if (!sess || !driverId) return mcpElicitationHandler(req);

    const mode = req.rawParams['mode'];
    const prompt: McpPrompt = {
      serverName: req.serverName,
      message: req.message,
      mode: typeof mode === 'string' ? mode : undefined,
      requestedSchema: req.requestedSchema,
      codex: false,
    };
    // A prompt that a card cannot answer is cancelled: the server may keep a decline.
    if (!canShowMcpPrompt(prompt)) {
      engine.addNote({ sessionId: call.sessionId, id: `unshown_${randomUUID()}`, text: unshownPromptNote(prompt), tone: 'plain' });
      return { action: 'cancel', wasHandedBackToAgent: true };
    }
    const callId = `elicit_${req.serverName}_${String(req.requestId)}_${Date.now().toString(36)}`;
    const askedBy = `${programAsking(driverId)} · ${req.serverName}`;
    const { summary, questions } = mcpPromptRequest(prompt, callId, askedBy);
    const asked = await engine.askOwner({
      sessionId: call.sessionId,
      turnId: sess.activeTurnId ?? `elicit_${String(req.requestId)}`,
      callId,
      toolName: mcpElicitationGateToolName(req.serverName),
      riskClass: questions ? 'read' : 'admin',
      summary,
      askedBy,
      scopes: ['once'],
      questions,
      signal: call.signal,
    });
    if (!asked.allowed && !asked.answered) return undefined;
    return mcpPromptAnswer(prompt, asked.allowed ? 'once' : 'no', asked.answers);
  };

  /** The call a server asks for. */
  const callAsking = (serverId: string) => {
    const running = activeMcpCallsByServer.get(serverId) ?? [];
    const from = activeMcpToolCallStorage.getStore();
    const isFromCall = from !== undefined && running.includes(from);
    return { calls: isFromCall ? [from] : running, call: isFromCall ? from : resolveFallbackMcpCall(serverId) ?? from };
  };

  /** The chat of another program says it. GoodVibes' own agent reads from the server what became of its question. */
  const sayUnreadableQuestion = (serverId: string): NonNullable<McpServerConfig['onUnreadableQuestion']> =>
    ({ message, requestedSchema }, error) => {
      const { call } = callAsking(serverId);
      if (!call || live.daemonStopped || sink.isClosed() || !sink.getSession(call.sessionId) || !outsideProgramIn(call.sessionId)) return;
      const form = formAsQuestions(requestedSchema, message);
      const why = typeof form === 'string' ? form : `The form it sent isn't right: ${error}`;
      const text = unshownQuestionNote(`The MCP server "${serverId}"`, message, why);
      engine.addNote({ sessionId: call.sessionId, id: `unshown_${randomUUID()}`, text, tone: 'plain' });
    };

  const createServerElicitationHandler = (serverId: string) =>
    async (req: ElicitationRequest, takenBack?: AbortSignal): Promise<ElicitationResponse> => {
      const { calls, call: first } = callAsking(serverId);
      let call = first;
      if (!call) return await answerElicitation(req) ?? { action: 'cancel' };
      const question: OpenQuestion = { shownFor: call, calls: new Set(calls), end: new AbortController() };
      openQuestions.add(question);
      const nobodyWaits = AbortSignal.any([question.end.signal, ...(takenBack ? [takenBack] : [])]);
      const over = new Set<string>();
      try {
        while (call && !nobodyWaits.aborted) {
          question.shownFor = call;
          // When the program gives up one of its calls in this chat, the question can still be for another one.
          const { sessionId } = call;
          const there = [...question.calls].filter((other) => other.sessionId === sessionId);
          const signal = AbortSignal.any([there.length > 0 ? whenNoneWaits(there, question) : call.signal, nobodyWaits]);
          const answer = await activeMcpToolCallStorage.run({ ...call, signal }, () => answerElicitation(req));
          if (answer) return answer;
          // The card went away with the reply in its chat. The question was for another call, and stands in its chat now.
          over.add(call.sessionId);
          call = likeliestToAsk([...question.calls].filter((other) => !over.has(other.sessionId) && !other.signal.aborted && outsideProgramIn(other.sessionId)));
        }
        return { action: 'cancel' };
      } finally {
        openQuestions.delete(question);
      }
    };

  /** Registers a tool for a running server; a call that comes while the server is started again waits for that. */
  const offerTool = (id: string, client: McpHttpClient | McpStdioPluginClient, tool: CoreToolDefinition): string => {
    const offered: CoreToolDefinition = {
      ...tool,
      get project() { return mcpClients.get(id)?.project; },
      execute: async (input, ctx) => {
        const project = mcpClients.get(id)?.project;
        const here = project === undefined ? undefined : projectFolderOf(sink, ctx.sessionId);
        if (here !== project && here !== undefined) {
          return { ok: false, output: '', error: `The MCP server "${id}" is only for the project ${project}.` };
        }
        await whenConnectedAnew(id, ctx.signal);
        if (connectsAnew(id)) {
          return { ok: false, output: '', error: `Stopped before the MCP server "${id}" was connected anew.` };
        }
        if (!isUsable(client) || mcpClients.get(id)?.client !== client) {
          await whenMcpServerRunsAgain(id, ctx.signal);
          const again = isRunning(id) ? tools.get(tool.name) : undefined;
          if (again && again !== offered) return again.execute(input, ctx);
          return {
            ok: false,
            output: '',
            error: isRunning(id) ? `The MCP server "${id}" no longer has the tool ${tool.name}.` : notRunningText(id, client),
          };
        }
        const argsObj =
          input && typeof input === 'object' && !Array.isArray(input)
            ? (input as Record<string, unknown>)
            : {};
        const callCtx: ActiveMcpToolCallContext = {
          sessionId: ctx.sessionId,
          workspaceRoot: ctx.workspaceRoot,
          toolName: tool.name,
          args: argsObj,
          signal: ctx.signal,
        };
        let serverCalls = activeMcpCallsByServer.get(id);
        if (!serverCalls) {
          serverCalls = [];
          activeMcpCallsByServer.set(id, serverCalls);
        }
        serverCalls.push(callCtx);
        try {
          return await duringRequest(id, client, () => activeMcpToolCallStorage.run(callCtx, () => tool.execute(input, {
            ...ctx,
            keepFile: (name, bytes) => keepToolFile(daemon.dataDir, ctx.sessionId, name, bytes),
          })));
        } finally {
          const idx = serverCalls.indexOf(callCtx);
          if (idx !== -1) serverCalls.splice(idx, 1);
          if (serverCalls.length === 0 && activeMcpCallsByServer.get(id) === serverCalls) {
            activeMcpCallsByServer.delete(id);
          }
          for (const question of openQuestions) {
            if (!question.calls.delete(callCtx)) continue;
            if (question.calls.size === 0) question.end.abort();
            else question.lookAgain?.();
          }
        }
      },
    };
    tools.register(offered);
    return tool.name;
  };

  /** Gives the agent the tools of a server in place of those it had, and the one that reads what they link to. */
  const offerTools = (
    id: string,
    client: McpHttpClient | McpStdioPluginClient,
    listed: readonly CoreToolDefinition[],
    before: McpClientEntry | undefined,
  ): Pick<McpClientEntry, 'toolNames' | 'resourceReader'> => {
    withdrawMcpTools(tools, before);
    const reader = client.getResourceReader();
    return {
      toolNames: listed.map((tool) => offerTool(id, client, tool)),
      resourceReader: reader && offerTool(id, client, reader),
    };
  };

  const beingReadAgain = new Set<McpHttpClient | McpStdioPluginClient>();
  /** The server says that its tools are others now. */
  const readToolsAgain = (id: string, client: McpHttpClient | McpStdioPluginClient): void => {
    if (mcpClients.get(id)?.client !== client || beingReadAgain.has(client)) return;
    beingReadAgain.add(client);
    void outsideCalls(() => runWithMcpServerLock(mcpServerLocks, id, async (isWanted) => {
      beingReadAgain.delete(client);
      const isCurrent = (): boolean => !isStopping() && mcpClients.get(id)?.client === client && isRunning(id);
      if (!isCurrent()) return;
      const listed = await orAborted(client.listPinnedTools(), isWanted).catch((err: unknown) => {
        if (!isWanted.aborted) throw err;
        // After what the user does with the server now.
        readToolsAgain(id, client);
        return undefined;
      });
      if (!listed) return;
      const entry = mcpClients.get(id);
      if (!entry || !isCurrent()) return;
      const offered = offerTools(id, client, listed.tools, entry);
      mcpClients.set(id, { ...entry, ...offered });
      const before = mcpServerStates.get(id);
      mcpServerStates.set(id, {
        id,
        status: 'connected',
        lastAttemptAt: before?.lastAttemptAt ?? Date.now(),
        attemptCount: 0,
        ...(before?.needsSignIn ? { needsSignIn: true, refusal: before.refusal } : {}),
        ...(before?.needsKey ? { needsKey: before.needsKey } : {}),
        ...(before?.afterCalls ? { afterCalls: before.afterCalls } : {}),
        ...(listed.changed.length > 0 ? { changedTools: listed.changed } : {}),
      });
      if (offered.toolNames.join('\n') !== entry.toolNames.join('\n')) await evictExternalDriverSessionsForMcpChange();
    }, 'itself')).catch((err: unknown) => {
      if (!isStopping()) console.warn(`[goodvibes-daemon] The changed tools of MCP server "${id}" could not be read: ${String(err)}`);
    });
  };

  /** The saved server, also under its new name, with only what is named changed. */
  const withSavedSettings = (change: McpConnectConfig): McpConnectConfig => {
    const row = change.renames || change.replace ? loadSavedMcpServerRow(change.renames ?? change.id) : null;
    if (!row) {
      // One that only runs, without being saved, is changed by a whole address or command.
      const canChange = mcpClients.has(change.id) && Boolean(change.url || change.command);
      if (change.renames || (change.replace && !canChange)) {
        throw new Error(noServerText(change.renames ?? change.id));
      }
      return change;
    }
    const saved = buildConnectConfigFromSavedRow(row);
    const transport = change.transport ?? (change.command ? 'stdio' : change.url && saved.transport === 'stdio' ? 'http' : saved.transport);
    const isProgram = transport === 'stdio';
    const url = isProgram ? undefined : change.url ?? saved.url;
    // A server that is changed in place still has its own; see `keepsEnv` and `keepsHeaders`.
    const copied = !change.renames ? {} : {
      env: change.env ?? (isProgram && saved.transport === 'stdio' ? saved.env : undefined),
      headers: change.headers ?? (isProgram ? undefined : saved.headers),
    };
    return {
      ...change,
      ...copied,
      transport,
      command: isProgram ? change.command ?? saved.command : undefined,
      url,
      cwd: change.cwd ?? saved.cwd,
      useBubblewrap: change.useBubblewrap ?? saved.useBubblewrap,
      boundary: change.boundary ?? saved.boundary,
      isolateNetwork: change.isolateNetwork ?? saved.isolateNetwork,
      expectedToolsDigest: change.expectedToolsDigest ?? (saved.hasExplicitToolsPin ? saved.expectedToolsDigest : undefined),
      project: change.project ?? (change.renames ? row.project : undefined),
    };
  };

  /** Give a saved server to one project, or to all of them. It goes on running as it is. */
  const giveToProject = async (row: SavedMcpServerRow, project: string): Promise<McpConnectResult> => {
    sink.db.query('UPDATE mcp_servers SET project = ?, updated_at = ? WHERE id = ?').run(project, Date.now(), row.id);
    const entry = mcpClients.get(row.id);
    if (entry) {
      mcpClients.set(row.id, { ...entry, project: project || undefined });
      await evictExternalDriverSessionsForMcpChange();
    } else {
      mcpServersChanged();
    }
    return { id: row.id, toolNames: entry?.toolNames ?? [], digest: row.expected_digest ?? undefined };
  };

  const assertRunning = (): void => {
    if (isStopping()) throw new Error('GoodVibes is stopping.');
  };

  const assertIsNew = ({ id, persist, replace }: McpConnectConfig): void => {
    if (replace) return;
    if ((persist !== false && loadSavedMcpServerRow(id)) || mcpClients.has(id)) throw new Error(`There is already an MCP server "${id}".`);
  };

  const connectAndPersistMcpServer = async (given: McpConnectConfig): Promise<McpConnectResult> => {
    assertRunning();
    // Neither ends what is underway with the server.
    assertIsNew(given);
    const { id, replace, keepsTheRest, savesBeforeSignIn: _saves, stop: _stop, project, ...others } = given;
    const saved = replace && keepsTheRest && project !== undefined ? loadSavedMcpServerRow(id) : null;
    if (saved && project !== undefined && Object.values(others).every((v) => v === undefined)) return giveToProject(saved, project);
    return connectInTurn(given);
  };

  const connectInTurn = async (given: McpConnectConfig): Promise<McpConnectResult> =>
    runWithMcpServerLock(mcpServerLocks, given.id, async (isWanted) => {
      assertRunning();
      assertIsNew(given);
      const existingRow = loadSavedMcpServerRow(given.id);
      const cfg = given.keepsTheRest ? withSavedSettings(given) : given;
      const prevEntry = mcpClients.get(cfg.id);
      /** It can be given to another project while it is being connected. */
      const projectNow = (): string => cfg.project ?? loadSavedMcpServerRow(cfg.id)?.project ?? mcpClients.get(cfg.id)?.project ?? '';
      const safeCwd = cfg.cwd ? validateWorkspacePath(cfg.cwd) : ensurePrivateSafeTmpCwd('goodvibes-mcp');
      const transport: 'stdio' | 'http' | 'sse' =
        cfg.transport === 'sse' ? 'sse' : cfg.url || cfg.transport === 'http' ? 'http' : 'stdio';
      const hasExistingConfig = Boolean(prevEntry) || Boolean(cfg.replace && existingRow);

      // The variables of a program and the headers of an address stay when they aren't named. A sign-in is only of
      // use at the server that it was made at.
      const prevUrl = existingRow ? existingRow.url ?? undefined : prevEntry?.client.config.url;
      const wasProgram = !prevUrl;
      const isProgram = transport === 'stdio';
      const keepsEnv = hasExistingConfig && wasProgram && isProgram;
      const keepsHeaders = hasExistingConfig && !wasProgram && !isProgram;
      const signInIsForAnother = hasExistingConfig && !(wasProgram && isProgram) && !isSameMcpResource(prevUrl, cfg.url);

      let effectiveHeaders = cfg.headers ?? (keepsHeaders ? parseSaved(secrets.get(`mcp.${cfg.id}.headers`)) : undefined);
      let effectiveEnv = cfg.env ?? (keepsEnv ? parseSaved(secrets.get(`mcp.${cfg.id}.env`)) : undefined);
      if (cfg.key !== undefined && isProgram) throw new Error('A key is for a server at an address. A local program gets its key in a variable.');
      if (cfg.variables !== undefined && !isProgram) throw new Error('Variables are for a local program. A server at an address gets a key.');
      const savedAs = existingRow ?? (cfg.renames ? loadSavedMcpServerRow(cfg.renames) : null);
      const savedKeyHeader = savedAs?.key_header ?? undefined;
      let keyHeader = savedKeyHeader !== undefined && effectiveHeaders?.[savedKeyHeader] !== undefined ? savedKeyHeader : undefined;
      if (cfg.key !== undefined) ({ headers: effectiveHeaders, header: keyHeader } = withKey(effectiveHeaders, keyHeader, cfg.key));
      let shownVariables = isProgram ? shownNames(savedAs?.shown_variables_json, effectiveEnv) : [];
      if (cfg.variables !== undefined) ({ env: effectiveEnv, shown: shownVariables } = withVariables(effectiveEnv, shownVariables, cfg.variables));
      const headersGiven = cfg.headers !== undefined || cfg.key !== undefined;
      const envGiven = cfg.env !== undefined || cfg.variables !== undefined;
      const sentKeyHeader = isProgram ? undefined : keyHeaderOf(effectiveHeaders, keyHeader);
      /** The new key takes the place of a sign-in: both would be sent in the same header. */
      const replacesSignIn = Boolean(cfg.key) && isAuthorization(sentKeyHeader);
      const end = AbortSignal.any([daemonShutdownAbort.signal, isWanted, ...(cfg.stop ? [cfg.stop] : [])]);
      // Unless it runs, there is nothing that could go on until it is up: it is saved at once and started beside that.
      const goesOnMeanwhile = isRunning(cfg.id) || (cfg.renames !== undefined && isRunning(cfg.renames));
      const isSavedFirst = cfg.persist !== false && !cfg.waitsUnderLock && !goesOnMeanwhile;
      const asBefore = (err: unknown): Error =>
        new Error(`The MCP server "${cfg.renames ?? cfg.id}" runs on as before. With the change it did not start: ${reasonOf(err)}`, { cause: err });
      // Where a reference leads to is only looked up for the start: what can't be read now may be there later.
      const valuesOf = async (rec: Record<string, string> | undefined, kind: 'header' | 'env'): Promise<Record<string, string> | undefined> => {
        if (isSavedFirst) return rec;
        try {
          return await orAborted(resolveMcpRecordSecretRefs(secrets, rec, kind), end);
        } catch (err) {
          throw err instanceof McpKeyNotReadError && goesOnMeanwhile && cfg.persist !== false ? asBefore(err) : err;
        }
      };
      const resolvedHeaders = await valuesOf(effectiveHeaders, 'header');
      const resolvedEnv = await valuesOf(effectiveEnv, 'env');
      const prevOrigin = prevEntry ? clientCredentialOrigin.get(prevEntry.client) : undefined;
      const headersInheritedFromPrev = Boolean(
        keepsHeaders
        && prevEntry
        && (!headersGiven || sameStringRecord(effectiveHeaders, prevEntry.client.config.headers)),
      );
      const envInheritedFromPrev = Boolean(
        keepsEnv
        && prevEntry
        && (!envGiven || sameStringRecord(effectiveEnv, prevEntry.client.config.env)),
      );
      const headersHadSecretRef =
        recordContainsSecretRef(effectiveHeaders, resolvedHeaders)
        || Boolean(prevOrigin?.headersHadSecretRef && headersInheritedFromPrev);
      const envHadSecretRef =
        recordContainsSecretRef(effectiveEnv, resolvedEnv)
        || Boolean(prevOrigin?.envHadSecretRef && envInheritedFromPrev);
      const inheritedUnattributedSecretRef = Boolean(
        !prevOrigin
        && prevEntry?.hasSecretRefCredentials
        && (
          (headersInheritedFromPrev && prevEntry.client.config.headers !== undefined)
          || (envInheritedFromPrev && prevEntry.client.config.env !== undefined)
        ),
      );
      const hasSecretRefCredentials =
        headersHadSecretRef
        || envHadSecretRef
        || inheritedUnattributedSecretRef;
      const oauthKeySuffix = mcpOAuthSecretKey(cfg.id).slice('GOODVIBES_MCP_OAUTH_'.length);
      /** Where the sign-in of a server that is renamed lies until it has its new name. */
      const oldSignInKey = cfg.renames && !isProgram && isSameMcpResource(loadSavedMcpServerRow(cfg.renames)?.url ?? undefined, cfg.url)
        ? mcpOAuthSecretKey(cfg.renames)
        : undefined;
      let clientCommitted = false;
      const storedSignIn = storedMcpSignIn(secrets, () => {
        if (!clientCommitted) return oldSignInKey ?? mcpOAuthSecretKey(cfg.id);
        const name = nameNowOf(client);
        return name && mcpOAuthSecretKey(name);
      });
      const requireOsContainment = policy.requiresOsContainment();
      const effectiveBoundary: 'host-allowed' | 'required' | undefined =
        requireOsContainment ? 'required' : cfg.boundary;
      const effectiveUseBubblewrap = requireOsContainment ? true : (cfg.useBubblewrap ?? true);
      const requiresContainment =
        transport === 'stdio'
        && (effectiveUseBubblewrap !== false || effectiveBoundary === 'required' || cfg.isolateNetwork === true || requireOsContainment);
      const hasExplicitToolsPin =
        cfg.hasExplicitToolsPin !== undefined
          ? cfg.hasExplicitToolsPin
          : Boolean(cfg.expectedToolsDigest?.trim());
      // Every tool has a pin of its own: with those, a tool the server no longer has is no reason to refuse it.
      const pinEndpoint = resolveMcpPinEndpoint({ transport, url: cfg.url, command: cfg.command });
      const expectedToolsDigest = hasExplicitToolsPin || !mcpPinStore.snapshotServerPin(cfg.id, pinEndpoint).existed
        ? cfg.expectedToolsDigest
        : undefined;
      const serverElicitationHandler = createServerElicitationHandler(cfg.id);
      const client: McpHttpClient | McpStdioPluginClient = transport === 'http' || transport === 'sse'
        ? new McpHttpClient({
            id: cfg.id,
            transport,
            url: cfg.url,
            headers: resolvedHeaders,
            cwd: safeCwd,
            expectedToolsDigest,
            pinStore: mcpPinStore,
            onElicitation: serverElicitationHandler,
            onUnreadableQuestion: sayUnreadableQuestion(cfg.id),
            onToolsChanged: () => readToolsAgain(cfg.id, client),
            onEnded: (why) => serverEnded(cfg.id, client, why),
            onUnauthorized: (why) => {
              if (client instanceof McpHttpClient) noteRefusal(cfg.id, client, why, sentKeyHeader);
            },
            onLetIn: () => {
              beingLookedUp.delete(client);
              noteNeeds(cfg.id, client, {});
            },
            oauthToken: signInIsForAnother || replacesSignIn ? undefined : storedSignIn.load(),
            onOAuthTokenRefreshed: (renewed) => {
              storedSignIn.keepRenewed(renewed);
              noteNeeds(cfg.id, client, {});
            },
            oauthOptions: {
              // Only to this computer; everywhere else a sign-in is renewed over HTTPS.
              allowHttp: true,
              ...(dbPath !== ':memory:' ? { lockDir: join(dataDir, 'locks') } : {}),
              loadLatestToken: storedSignIn.load,
              readClientSecret: clientSecretReader(secrets),
            },
          })
        : new McpStdioPluginClient({
            id: cfg.id,
            transport: 'stdio',
            command: cfg.command,
            env: resolvedEnv,
            cwd: safeCwd,
            // One server works for all sessions.
            sessionFolder: sessionFolder('no-session', dataDir),
            useBubblewrap: effectiveUseBubblewrap,
            boundary: effectiveBoundary,
            isolateNetwork: cfg.isolateNetwork,
            expectedToolsDigest,
            pinStore: mcpPinStore,
            onElicitation: serverElicitationHandler,
            onUnreadableQuestion: sayUnreadableQuestion(cfg.id),
            onToolsChanged: () => readToolsAgain(cfg.id, client),
            onEnded: (why) => serverEnded(cfg.id, client, why),
            onLeft: (left) => programIsLeft(cfg.id, left),
          });
      const notKept: McpNotKept[] = [];

      const save = async (): Promise<void> => {
        const signIn = cfg.renames ? secrets.get(mcpOAuthSecretKey(cfg.renames)) : undefined;
        const newEnv = asSaved(effectiveEnv);
        const dropsEnv = !newEnv && (envGiven || !keepsEnv);
        if (cfg.headers === undefined && (cfg.renames || !keepsHeaders)) {
          notKept.push(...headersNotKept(parseSaved(secrets.get(`mcp.${cfg.renames ?? cfg.id}.headers`)), savedKeyHeader, cfg.key !== undefined));
        }
        if (dropsEnv && !envGiven && secrets.has(`mcp.${cfg.id}.env`)) notKept.push('variables');
        if (signInIsForAnother && secrets.has(`GOODVIBES_MCP_OAUTH_${oauthKeySuffix}`)) notKept.push('sign-in');
        if (cfg.renames) {
          if (!effectiveEnv && secrets.get(`mcp.${cfg.renames}.env`)) notKept.push('variables');
          if (signIn && !oldSignInKey) notKept.push('sign-in');
        }
        const keys = {
          [`mcp.${cfg.id}.headers`]: asSaved(effectiveHeaders) ?? (headersGiven || !keepsHeaders ? null : undefined),
          [`mcp.${cfg.id}.env`]: newEnv ?? (dropsEnv ? null : undefined),
          [`GOODVIBES_MCP_OAUTH_${oauthKeySuffix}`]: (oldSignInKey && signIn) || (signInIsForAnother || replacesSignIn ? null : undefined),
        };
        await saveWithKeys(sink.db, secrets, keys, () => {
          sink.db.query(`
            INSERT OR REPLACE INTO mcp_servers (${SAVED_COLUMNS}, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            cfg.id,
            transport,
            cfg.command ? JSON.stringify(cfg.command) : null,
            cfg.url ?? null,
            cfg.cwd ? safeCwd : '',
            cfg.useBubblewrap === false ? 0 : 1,
            cfg.boundary ?? null,
            cfg.isolateNetwork ? 1 : 0,
            client.getToolsDigest() ?? cfg.expectedToolsDigest ?? null,
            hasExplicitToolsPin ? 1 : 0,
            projectNow(),
            keyHeader ?? null,
            shownVariables.length > 0 ? JSON.stringify(shownVariables) : null,
            Date.now(),
          );
        });
        mcpServersChanged();
        assertRunning();
      };

      const dropOldSignIns = (): void => {
        if (signInIsForAnother) endPendingMcpSignIns(daemon.pendingMcpOAuthFlows, cfg.id, 'The address of the server was changed. Start the sign-in again.');
        else if (replacesSignIn) endPendingMcpSignIns(daemon.pendingMcpOAuthFlows, cfg.id, 'The server got a key instead.');
      };

      /** Saves a server that the user has yet to sign in to or to give a key. */
      const saveRefused = async (refused: McpRefusedError): Promise<McpConnectResult> => {
        await save();
        dropOldSignIns();
        const saved = { id: cfg.id, toolNames: [], digest: undefined, ...refused.needs, ...(notKept.length > 0 ? { notKept } : {}) };
        if (hasRunningCalls(cfg.id)) {
          waitForCalls(cfg.id, 'change', refused.needs);
          return { ...saved, afterCalls: true };
        }
        failedAt.delete(cfg.id);
        startAgainLater(cfg.id, refused);
        await letGo(cfg.id);
        return saved;
      };

      if (isSavedFirst) {
        assertRunning();
        if (isProgram && !cfg.command?.length) throw new Error(`The MCP server "${cfg.id}" needs a command or an address.`);
        if (!isProgram) assertSafeServiceBaseUrl(cfg.url ?? '', `the address of the MCP server "${cfg.id}"`, { allowQuery: true, preserveTrailingSlash: true });
        await save();
        dropOldSignIns();
        startNow(cfg.id);
        await letGo(cfg.id);
        return { id: cfg.id, toolNames: [], digest: undefined, isStarting: true, ...(notKept.length > 0 ? { notKept } : {}) };
      }

      const before = mcpServerStates.get(cfg.id);
      const isMarkedHere = before !== undefined && !before.isStarting;
      if (isMarkedHere) mcpServerStates.set(cfg.id, { ...before, isStarting: true });
      let stopping: Promise<void> | undefined;
      const giveUp = (): void => { stopping = client.stop().catch(() => {}); };
      end.addEventListener('abort', giveUp, { once: true });
      try {
        end.throwIfAborted();
        await client.start();
        assertRunning();
        // A saved server comes back with the tools it had; those that are new or changed wait for the user.
        const isKnown = expectedToolsDigest === undefined
          && (cfg.persist === false ? cfg.isPersistedServer === true : Boolean(cfg.keepsTheRest && existingRow));
        const { tools: discovered, changed: changedTools } = isKnown
          ? await client.listPinnedTools()
          : { tools: await client.listTools(), changed: [] };
        assertRunning();
        end.throwIfAborted();
        // Check live AND persisted conflicts BEFORE mutating SQLite or encrypted secrets.
        assertIsNew(cfg);
        // Persist encrypted secrets & SQLite metadata BEFORE mutating live tools / mcpClients or stopping prevEntry
        // so persistence failures or shutdown races leave any prior live server and registered tools intact.
        if (cfg.persist !== false) {
          // It is about to be there for good, whoever gives up now.
          end.removeEventListener('abort', giveUp);
          await save();
        } else if (existingRow && existingRow.expected_digest === null) {
          sink.db.query('UPDATE mcp_servers SET expected_digest = ? WHERE id = ?').run(client.getToolsDigest() ?? null, cfg.id);
        }
        const livePrevEntry = mcpClients.get(cfg.id);
        // One that isn't saved could not be connected once more.
        if (livePrevEntry && hasRunningCalls(cfg.id) && (existingRow || cfg.persist !== false)) {
          if (cfg.persist === false) waitForCalls(cfg.id, 'reconnect');
          else waitForCalls(cfg.id, 'change', {});
          dropOldSignIns();
          const digest = client.getToolsDigest();
          await client.stop().catch(() => {});
          return { id: cfg.id, toolNames: livePrevEntry.toolNames, digest, afterCalls: true, ...(notKept.length > 0 ? { notKept } : {}) };
        }
        const offered = offerTools(cfg.id, client, discovered, livePrevEntry);
        clientCredentialOrigin.set(client, {
          headersHadSecretRef: headersHadSecretRef || inheritedUnattributedSecretRef,
          envHadSecretRef: envHadSecretRef || inheritedUnattributedSecretRef,
        });
        dropOldSignIns();
        const referencedSecretKeys = extractReferencedVaultSecretKeys(effectiveHeaders, effectiveEnv);
        // What a saved server names is all there; of one that isn't saved only the values are left.
        if (!existingRow && prevEntry?.referencedSecretKeys && (headersInheritedFromPrev || envInheritedFromPrev)) {
          for (const k of prevEntry.referencedSecretKeys) referencedSecretKeys.add(k);
        }
        mcpClients.set(cfg.id, {
          client,
          ...offered,
          hasSecretRefCredentials,
          requiresContainment,
          hasExplicitToolsPin,
          ...(referencedSecretKeys.size > 0 ? { referencedSecretKeys } : {}),
          project: projectNow() || undefined,
        });
        for (const before of [livePrevEntry, cfg.renames !== undefined ? mcpClients.get(cfg.renames) : undefined]) {
          if (before) nextOf.set(before.client, client);
        }
        clientCommitted = true;
        end.removeEventListener('abort', giveUp);
        clearReconnectTimerOnly(cfg.id);
        mcpServerStates.set(cfg.id, {
          id: cfg.id,
          status: 'connected',
          lastAttemptAt: Date.now(),
          attemptCount: 0,
          ...(changedTools.length > 0 ? { changedTools } : {}),
        });
        tellWaiting();
        // Whatever the server said while it was being connected.
        if (client.endedBecause !== undefined) serverEnded(cfg.id, client, client.endedBecause);
        else if (client.hasChangedTools) readToolsAgain(cfg.id, client);
        await evictExternalDriverSessionsForMcpChange();
        if (livePrevEntry) await stopMcpClient(livePrevEntry.client);
        return { id: cfg.id, toolNames: offered.toolNames, digest: client.getToolsDigest(), ...(notKept.length > 0 ? { notKept } : {}) };
      } catch (err) {
        if (stopping) await stopping;
        else await client.stop().catch(() => {});
        if (isStopping()) throw new Error('GoodVibes is stopping.', { cause: err });
        isWanted.throwIfAborted();
        if (cfg.stop?.aborted) {
          throw new StoppedError(stoppedText(cfg.id, goesOnMeanwhile ? `The MCP server "${cfg.renames ?? cfg.id}" runs on as before.` : ''), { cause: err });
        }
        const needs = await orAborted(needsOf(err, client.config, sendsKey(client.config, sentKeyHeader)), end);
        if (!needs || isStopping()) {
          if (!goesOnMeanwhile || cfg.persist === false) throw err;
          throw asBefore(err);
        }
        const refused = new McpRefusedError(cfg.id, needs, err);
        if (cfg.persist === false) throw refused;
        if (!cfg.savesBeforeSignIn) throw err;
        // One that runs is not given up for a key that doesn't work, unless it moved.
        if (isRunning(cfg.id) && !signInIsForAnother && cfg.key !== null) {
          throw new Error(`${refused.message} Nothing was changed.`, { cause: err });
        }
        return await saveRefused(refused);
      } finally {
        end.removeEventListener('abort', giveUp);
        const after = mcpServerStates.get(cfg.id);
        if (isMarkedHere && after?.isStarting && after.status === before.status && after.lastAttemptAt === before.lastAttemptAt) {
          mcpServerStates.set(cfg.id, { ...after, isStarting: undefined });
          tellWaiting();
        }
      }
    });

  const collectDriverMcpSpecs = (driverId?: DriverId, sessionId?: string): DriverMcpServerSpec[] => {
    const isExternalDriver = driverId !== 'native';
    const project = sessionId ? projectFolderOf(sink, sessionId) : undefined;
    // Route external harnesses through the credential-stripping loopback MCP gateway (`/mcp/up/:name`)
    // whenever a sessionId and active gateway are available so secret-backed, pinned, and contained
    // MCP servers remain usable without upstream credentials ever leaving the daemon!
    if (isExternalDriver && sessionId && daemon.execution?.mcpGateway) {
      const gatewaySpecs = daemon.execution.mcpGateway.buildExternalDriverMcpSpecs(sessionId);
      const hasOwn = [...mcpClients.values()].some((entry) => entry.project === undefined || entry.project === project);
      if (gatewaySpecs.length > 0 || !hasOwn) {
        return gatewaySpecs;
      }
    }
    const requireOsContainment = policy.requiresOsContainment();
    const out: DriverMcpServerSpec[] = [];
    for (const [id, entry] of mcpClients.entries()) {
      if (entry.project !== undefined && entry.project !== project) continue;
      // Never disclose resolved plaintext `op://` / `secret://` / `goodvibes://` credentials
      // into driver session configs (e.g. Claude `/tmp` MCP files or external harness JSON-RPC).
      if (entry.hasSecretRefCredentials) {
        continue;
      }
      const c = entry.client.config;
      if (isExternalDriver) {
        // External CLI harnesses cannot enforce GoodVibes's stdio OS containment (`bwrap`/Seatbelt,
        // `isolateNetwork`, `policy.requiresOsContainment()`) or explicit `expectedToolsDigest` pins.
        if (entry.hasExplicitToolsPin) {
          continue;
        }
        if (
          c.transport === 'stdio'
          && (entry.requiresContainment || requireOsContainment || c.useBubblewrap !== false || c.boundary === 'required' || c.isolateNetwork === true)
        ) {
          continue;
        }
      }
      const cleanEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(c.env ?? {})) {
        if (typeof v === 'string') cleanEnv[k] = v;
      }
      const cleanHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(c.headers ?? {})) {
        if (typeof v === 'string') cleanHeaders[k] = v;
      }
      out.push({
        id,
        ...(c.command ? { command: c.command } : {}),
        ...(c.url ? { url: c.url } : {}),
        ...(Object.keys(cleanHeaders).length > 0 ? { headers: cleanHeaders } : {}),
        ...(Object.keys(cleanEnv).length > 0 ? { env: cleanEnv } : {}),
      });
    }
    return out;
  };

  /** The state of the server at this connection, unless its settings were changed: what it is told says nothing about the new ones. */
  const stateAt = (id: string, client: McpClient): McpServerConnectionState | undefined => {
    const state = mcpServerStates.get(id);
    return state?.afterCalls !== 'change' && mcpClients.get(id)?.client === client ? state : undefined;
  };

  /** A running server refused a request for want of a sign-in or a key, or took one again. */
  const noteNeeds = (id: string, client: McpClient, needs: McpNeeds, refused?: McpUnauthorizedError | McpSignInOverError): void => {
    const state = stateAt(id, client);
    if (!state) return;
    mcpServerStates.set(id, {
      ...state,
      needsSignIn: needs.needsSignIn,
      needsKey: needs.needsKey,
      refusal: refused instanceof McpUnauthorizedError ? refused.challenge : undefined,
    });
  };

  const beingLookedUp = new WeakSet<McpClient>();
  /** A running server refused a request; when it doesn't say what it wants, that is found out beside the call, once. */
  const noteRefusal = (id: string, client: McpHttpClient, refused: McpUnauthorizedError | McpSignInOverError, keyHeader: string | undefined): void => {
    const hasKey = sendsKey(client.config, keyHeader);
    const named = needsNamed(refused, client.config, hasKey);
    if (named) {
      noteNeeds(id, client, named, refused);
      return;
    }
    const state = stateAt(id, client);
    if (!state || state.needsSignIn || state.needsKey || beingLookedUp.has(client)) return;
    beingLookedUp.add(client);
    void outsideCalls(() => needsOf(refused, client.config, hasKey)).then((needs) => {
      // Unless the server let GoodVibes in again meanwhile.
      if (beingLookedUp.delete(client) && needs) noteNeeds(id, client, needs, refused);
    });
  };

  const reasonOf = (err: unknown): string => redactLocalText(err instanceof Error ? err.message : String(err), getSecretValues())
    .replace(/^MCP server "[^"]*" is not running: /, '');

  /** The server has no connection any more, and its tools go at once. */
  const letGo = async (id: string): Promise<void> => {
    const entry = mcpClients.get(id);
    if (!entry) return;
    mcpClients.delete(id);
    withdrawMcpTools(tools, entry);
    await evictExternalDriverSessionsForMcpChange();
    await stopMcpClient(entry.client);
  };

  /** A server ended or could not be started: start it again after a while, a program not again and again. */
  const startAgainLater = (id: string, err: unknown, ranBefore = false): void => {
    if (isStopping()) return;
    const now = Date.now();
    const isProgram = loadSavedMcpServerRow(id)?.transport === 'stdio' && !(err instanceof McpKeyNotReadError);
    // One that is reached over the network costs nothing to try, so only what failed since it last worked counts.
    const worked = !isProgram && ranBefore && now - (mcpServerStates.get(id)?.lastAttemptAt ?? now) >= WORKED_MS;
    const recent = [...(worked ? [] : failedAt.get(id) ?? []).filter((at) => now - at < FAILURES_WITHIN_MS), now];
    failedAt.set(id, recent);
    const refused = err instanceof McpRefusedError ? err : undefined;
    const why = refused ? refused.answered : reasonOf(err);
    const changedTools = err instanceof McpToolsChangedError ? { changedTools: err.changedTools } : {};
    const keepsFailing = recent.length >= MAX_FAILURES;
    const entry = mcpClients.get(id);
    if (entry && !isRunning(id) && keepsFailing) {
      mcpClients.delete(id);
      withdrawMcpTools(tools, entry);
      void evictExternalDriverSessionsForMcpChange().catch(() => {});
    }
    // Without another key it would only be refused again.
    if (err instanceof McpToolsChangedError || refused?.needs.needsKey || (isProgram && keepsFailing)) {
      clearReconnectTimerOnly(id);
      mcpServerStates.set(id, {
        id,
        status: 'offline',
        lastError: isProgram && keepsFailing ? `Not started again after ${recent.length} tries: ${why}` : why,
        lastAttemptAt: now,
        attemptCount: recent.length,
        ...changedTools,
        ...refused?.needs,
      });
      tellWaiting();
      return;
    }
    const delayMs = ranBefore && recent.length === 1 ? 0 : computeReconnectDelayMs(recent.length - 1);
    mcpServerStates.set(id, {
      id,
      status: 'reconnecting',
      lastError: why,
      lastAttemptAt: now,
      ...(delayMs === 0 ? { isStarting: true } : { nextRetryAt: now + delayMs }),
      attemptCount: recent.length,
      ...refused?.needs,
    });
    tellWaiting();
    scheduleReconnect(id, delayMs);
  };

  const noteStart = (id: string, known: Pick<McpServerConnectionState, 'isFirstTry' | 'needsSignIn'> = {}): void => {
    clearReconnectTimerOnly(id);
    failedAt.delete(id);
    mcpServerStates.set(id, { id, status: 'reconnecting', isStarting: true, lastAttemptAt: Date.now(), attemptCount: 0, ...known });
    tellWaiting();
  };

  /** A saved server is started beside everything else; its state says how that goes. */
  const startNow = (...start: Parameters<typeof noteStart>): void => {
    noteStart(...start);
    scheduleReconnect(start[0], 0);
  };

  function serverEnded(id: string, client: McpHttpClient | McpStdioPluginClient, why: string): void {
    if (isStopping() || mcpClients.get(id)?.client !== client) return;
    console.warn(`[goodvibes-daemon] MCP server "${id}" is gone: ${redactLocalText(why, getSecretValues())}`);
    startAgainLater(id, why, true);
  }

  const scheduleReconnect = (id: string, delayMs: number): void => {
    if (isStopping()) return;
    const prevTimer = reconnectTimers.get(id);
    if (prevTimer !== undefined) {
      clearTimeout(prevTimer);
      reconnectTimers.delete(id);
    }
    const gen = (reconnectGeneration.get(id) ?? 0) + 1;
    reconnectGeneration.set(id, gen);
    const timer = setTimeout(() => {
      if (reconnectTimers.get(id) === timer) {
        reconnectTimers.delete(id);
      }
      if (reconnectGeneration.get(id) !== gen) return;
      if (isStopping()) return;
      void outsideCalls(() => runWithMcpServerLock(mcpServerLocks, id, async (isWanted) => {
        if (reconnectGeneration.get(id) !== gen) return;
        if (isStopping()) return;
        const row = loadSavedMcpServerRow(id);
        if (!row) {
          cancelMcpReconnect(id);
          return;
        }
        if (isRunning(id)) {
          return;
        }
        const state = mcpServerStates.get(id);
        const isFirstTry = state?.isFirstTry === true;
        if (state && !state.isStarting) {
          mcpServerStates.set(id, { ...state, isStarting: true, nextRetryAt: undefined, lastAttemptAt: Date.now() });
          tellWaiting();
        }
        try {
          isWanted.throwIfAborted();
          await connectAndPersistMcpServer(buildConnectConfigFromSavedRow(row));
          if (!isFirstTry) console.info(`[goodvibes-daemon] Persisted MCP server "${row.id}" connected`);
        } catch (err) {
          if (isStopping()) return;
          if (reconnectGeneration.get(id) !== gen || isRunning(id)) return;
          if (!loadSavedMcpServerRow(id)) {
            cancelMcpReconnect(id);
            return;
          }
          if (isWanted.aborted) {
            // After what wants the lock now, which may connect or remove the server itself.
            scheduleReconnect(id, 0);
            return;
          }
          startAgainLater(id, err);
          if (!isFirstTry) return;
          const again = mcpServerStates.get(id)?.nextRetryAt === undefined ? '' : '; trying again later';
          console.warn(`[goodvibes-daemon] The MCP server "${id}" could not be connected at the start (${redactLocalText(String(err), getSecretValues())})${again}`);
        }
      }, 'itself')).catch(() => {
        // Guard against unhandled rejection during shutdown
      });
    }, delayMs);
    unrefTimer(timer);
    reconnectTimers.set(id, timer);
  };

  const reconnectMcpServer: DaemonContext['reconnectMcpServer'] = async (id, why = 'reconnect', { waitsForStart = true, stop } = {}) => {
    reconnects.set(id, (reconnects.get(id) ?? 0) + 1);
    let res: McpReconnectResult | undefined;
    try {
      do {
        res = await reconnectInTurn(id, why, why === 'change' ? 'change' : 'user', stop);
      } while (!res && why === 'change');
    } finally {
      const left = (reconnects.get(id) ?? 1) - 1;
      if (left > 0) reconnects.set(id, left);
      else reconnects.delete(id);
      tellWaiting();
    }
    if (res && !(res.isStarting && waitsForStart)) return res;
    // What the user did after it decides.
    const up = await whenMcpServerIsUp(id, stop);
    if (up.needsSignIn || up.needsKey) throw new McpRefusedError(id, up, undefined);
    return { id, toolNames: up.toolNames, digest: up.digest ?? '' };
  };

  /** Nothing when it was given up for something else that the user does with the server. */
  const reconnectInTurn = (id: string, why: 'change' | 'reconnect', by: McpServerLocker, stop?: AbortSignal): Promise<McpReconnectResult | undefined> =>
    runWithMcpServerLock(mcpServerLocks, id, async (isWanted): Promise<McpReconnectResult | undefined> => {
      assertRunning();
      const row = loadSavedMcpServerRow(id);
      if (!row) {
        throw new Error(noServerText(id));
      }
      const digest = row.expected_digest ?? '';
      // Meanwhile it may have been connected anew.
      if (by === 'itself' && !waitsForCalls(id)) return { id, toolNames: mcpClients.get(id)?.toolNames ?? [], digest };
      const afterCalls = (toolNames: readonly string[] = []): McpReconnectResult => {
        waitForCalls(id, why);
        return { id, toolNames, digest, afterCalls: true };
      };
      if (hasRunningCalls(id)) return afterCalls(mcpClients.get(id)?.toolNames);
      if (!isRunning(id)) {
        startNow(id);
        return { id, toolNames: [], digest, isStarting: true };
      }
      clearReconnectTimerOnly(id);
      failedAt.delete(id);
      const gen = reconnectGeneration.get(id) ?? 0;
      const isForChange = why === 'change' || mcpServerStates.get(id)?.afterCalls === 'change';
      try {
        const res = await connectAndPersistMcpServer({ ...buildConnectConfigFromSavedRow(row), stop });
        if (res.afterCalls) return afterCalls(res.toolNames);
        return { id: res.id, toolNames: res.toolNames, digest: res.digest ?? digest };
      } catch (err) {
        if (isWanted.aborted) return undefined;
        if (!isStopping() && reconnectGeneration.get(id) === gen && loadSavedMcpServerRow(id)) {
          const old = isForChange && isRunning(id) ? mcpClients.get(id)?.client : undefined;
          if (old) outOfUse.add(old);
          const running = isRunning(id) ? mcpClients.get(id)?.client : undefined;
          if (!running) startAgainLater(id, err);
          else if (err instanceof McpRefusedError) noteNeeds(id, running, err.needs);
          if (old) await stopMcpClient(old);
        }
        throw err;
      }
    }, by);

  /** The last running call of a server has ended. */
  function connectAfterCalls(id: string): void {
    const why = mcpServerStates.get(id)?.afterCalls;
    if (!why || isStopping()) return;
    void reconnectInTurn(id, why, 'itself').then(
      (res) => {
        if (!res) connectAfterCalls(id);
      },
      (err: unknown) => {
        const state = mcpServerStates.get(id);
        if (isStopping() || !state?.afterCalls) return;
        // It goes on as it is.
        mcpServerStates.set(id, { ...state, afterCalls: undefined, lastError: `Could not reconnect: ${reasonOf(err)}` });
        tellWaiting();
      },
    );
  }

  const signOutOfMcpServer: DaemonMcpManager['signOutOfMcpServer'] = (id) => runWithMcpServerLock(mcpServerLocks, id, async () => {
    if (isStopping()) throw new Error('GoodVibes is stopping.');
    if (!loadSavedMcpServerRow(id)) throw new Error(noServerText(id));
    endPendingMcpSignIns(daemon.pendingMcpOAuthFlows, id, 'You signed out of the server.');
    // Without one it goes on as it is: it never had a sign-in, or another window has just signed out of it.
    if (!secrets.has(mcpOAuthSecretKey(id))) return {};
    secrets.delete(mcpOAuthSecretKey(id));
    // It may work without a sign-in too.
    if (hasRunningCalls(id)) {
      waitForCalls(id, 'change', { needsSignIn: true });
      return { afterCalls: true };
    }
    startNow(id, { needsSignIn: true });
    await letGo(id);
    return {};
  });

  const restoreSavedMcpServers = (whenUp: Promise<void>): void => {
    const saved = sink.db.query<{ id: string }, []>('SELECT id FROM mcp_servers').all();
    for (const { id } of saved) noteStart(id, { isFirstTry: true });
    void whenUp.then(() => {
      for (const { id } of saved) scheduleReconnect(id, 0);
    });
  };

  return {
    evictExternalDriverSessionsForMcpChange,
    connectAndPersistMcpServer,
    whenMcpServerIsUp,
    reconnectMcpServer,
    signOutOfMcpServer,
    useMcpServer,
    stopMcpClient,
    removedMcpServersWithCalls,
    whyMcpProgramIsLeft,
    cancelMcpReconnect,
    whenToolsReady,
    mcpServersInFirstTry,
    whenFirstTriesAreOver,
    disposeMcpReconnectTimers,
    collectDriverMcpSpecs,
    restoreSavedMcpServers,
  };
}
