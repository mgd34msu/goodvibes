/** Starting Claude Code for a conversation, up to the point where it can take a message. */
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { McpServerConfig, McpServerStatus, Options } from '@anthropic-ai/claude-agent-sdk';
import { unrefTimer } from '@goodvibes/contracts';
import type { DriverMcpServerSpec } from '@goodvibes/driver-core';
import type { ClaudeQuery } from './claude-query.ts';
import { claudeConfigDir, type ClaudeEnv } from './claude-settings.ts';

/** Claude Code itself takes about a minute to start on a busy machine. */
const START_TIMEOUT_MS = 5 * 60_000;
const MCP_TIMEOUT_MS = 90_000;
const SLOW_SERVER_KEPT_MS = 15 * 60_000;
const EXIT_TIMEOUT_MS = 10_000;
/** With one of these set, how long Claude Code waits for its servers is the user's choice. */
const MCP_WAIT_VARIABLES = ['MCP_TIMEOUT', 'MCP_CONNECTION_NONBLOCKING', 'MCP_CONNECT_TIMEOUT_MS', 'CLAUDE_CODE_MCP_STARTUP_WAIT_MS'];

export type ClaudeMcpServers = Readonly<Record<string, McpServerConfig>>;

export function claudeMcpServers(specs: readonly DriverMcpServerSpec[]): ClaudeMcpServers {
  const servers: Record<string, McpServerConfig> = {};
  for (const { id, command, env, url, headers } of specs) {
    const [program, ...args] = command ?? [];
    if (program) servers[id] = { command: program, args, ...(env && Object.keys(env).length > 0 ? { env: { ...env } } : {}) };
    else if (url) servers[id] = { type: 'http', url, ...(headers && Object.keys(headers).length > 0 ? { headers: { ...headers } } : {}) };
  }
  return servers;
}

/** Whether an answer came in time, a failure included. */
export async function answeredWithin(ms: number, answer: Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
    unrefTimer(timer);
  });
  try {
    return await Promise.race([answer.then(() => true, () => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * MCP servers whose connection timed out. For a quarter of an hour the next start of Claude Code does
 * not wait for them again. Only a digest is kept: a command, address or variable can hold a secret.
 */
export class SlowMcpServers {
  private readonly until = new Map<string, number>();

  key(program: string | undefined, cwd: string, name: string, config: McpServerConfig | undefined): string {
    return createHash('sha256').update(JSON.stringify([program, cwd, name, config])).digest('hex');
  }

  has(key: string): boolean {
    const until = this.until.get(key);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    this.until.delete(key);
    return false;
  }

  timedOut(key: string): void {
    if (!this.has(key)) this.until.set(key, Date.now() + SLOW_SERVER_KEPT_MS);
  }

  connected(key: string): void {
    this.until.delete(key);
  }

  clear(): void {
    this.until.clear();
  }
}

export function waitsForMcpAsTheUserSays(...envs: readonly ClaudeEnv[]): boolean {
  return envs.some((env) => MCP_WAIT_VARIABLES.some((name) => env[name] !== undefined));
}

/** Claude Code from this version on takes servers without waiting for them. */
const TAKES_SERVERS_AT_START = '2.1.326';
/** Before this version every conversation that was opened again began to count its cost at zero. */
const KEEPS_TOTAL_COST = '2.1.277';

function isOlder(version: string, than: string): boolean | undefined {
  try {
    return Bun.semver.order(version, than) < 0;
  } catch {
    return undefined;
  }
}

export function takesServersAtStart(version: string | undefined): boolean {
  return version !== undefined && isOlder(version, TAKES_SERVERS_AT_START) === false;
}

export function forgetsTotalCost(version: string | undefined): boolean {
  return version !== undefined && isOlder(version, KEEPS_TOTAL_COST) === true;
}

/** Failed only for having taken too long: a refusal or a missing sign-in says nothing about that. */
export function timedOutConnecting(status: McpServerStatus): boolean {
  return status.status === 'failed' && status.error?.includes('connection timed out') === true;
}

/** The list the conversation's tasks are in: one the user has named, or one of its own. */
export function taskListOf(env: ClaudeEnv, sessionId: string): string {
  return env['CLAUDE_CODE_TASK_LIST_ID']?.trim() || sessionId;
}

export function claudeTaskListDir(env: ClaudeEnv, cwd: string, listId: string): string {
  // How Claude Code makes a folder's name of an id.
  const folder = listId.replace(/[^\w-]/g, '-');
  return join(claudeConfigDir(env, cwd), 'tasks', folder);
}

/** A conversation begun before its task list had GoodVibes' name keeps the tasks it has. */
export function adoptClaudeTaskList(env: ClaudeEnv, cwd: string, sessionId: string, claudeSessionId: string): void {
  if (env['CLAUDE_CODE_TASK_LIST_ID']?.trim()) return;
  try {
    const target = claudeTaskListDir(env, cwd, sessionId);
    const source = claudeTaskListDir(env, cwd, claudeSessionId);
    if (!existsSync(target) && existsSync(source)) cpSync(source, target, { recursive: true });
  } catch {
    // Without it Claude begins an empty list.
  }
}

export interface ClaudeStart {
  readonly claude: ClaudeQuery;
  /** Servers that kept Claude Code from starting and were left out of this process. */
  readonly leftOut: readonly string[];
  /** Servers Claude Code connects while it already works. */
  readonly inBackground: readonly string[];
}

type StartOptions = Pick<Options, 'resume' | 'sessionId' | 'mcpServers' | 'mcpServersDelivery'>;

export interface ClaudeStartInput {
  readonly resume: string | undefined;
  readonly servers: ClaudeMcpServers;
  readonly slow: { readonly isSlow: (name: string) => boolean; readonly forget: () => void } | undefined;
  readonly signal: AbortSignal;
  /** Starts the program; called again when it did not come up. */
  readonly open: (options: StartOptions, env: Readonly<Record<string, string>>) => ClaudeQuery;
}

const BACKGROUND_ENV = { MCP_CONNECTION_NONBLOCKING: '0', CLAUDE_CODE_MCP_STARTUP_WAIT_MS: '0' };

type StartFailure = 'initialize' | 'servers';

/** Ends a program that does not answer, and waits until it is gone: it holds the conversation. */
async function kill(claude: ClaudeQuery): Promise<void> {
  try { claude.child.kill('SIGKILL'); } catch { /* already gone */ }
  await answeredWithin(EXIT_TIMEOUT_MS, claude.child.exited);
  claude.close();
}

/** One start. Servers go to Claude Code over its input: on its command line anybody could read them. */
async function startOnce(input: ClaudeStartInput, servers: ClaudeMcpServers): Promise<ClaudeStart | StartFailure> {
  const inBackground = input.slow ? Object.keys(servers).filter(input.slow.isSlow) : [];
  // A new conversation has a new id each time: Claude Code may have begun to store the one before.
  const id = input.resume === undefined ? { sessionId: randomUUID() } : { resume: input.resume };
  const claude = inBackground.length === 0
    ? input.open(id, {})
    : input.open({
      ...id,
      mcpServersDelivery: 'initialize',
      mcpServers: Object.fromEntries(Object.entries(servers).filter(([name]) => inBackground.includes(name))),
    }, BACKGROUND_ENV);
  if (Object.keys(servers).length === 0) return { claude, leftOut: [], inBackground };
  const stopped = new Promise<void>((resolve) => { input.signal.addEventListener('abort', () => resolve(), { once: true }); });
  const answer = claude.query.initializationResult().catch(() => undefined);
  if (!(await answeredWithin(START_TIMEOUT_MS, Promise.race([answer, stopped])))) {
    await kill(claude);
    return 'initialize';
  }
  if (input.signal.aborted) return { claude, leftOut: [], inBackground };
  const now = { ...servers };
  if (inBackground.length > 0) {
    if ((await answer)?.mcp_servers_applied) for (const name of inBackground) delete now[name];
    // Another version took its place, which does not know this way.
    else input.slow?.forget();
  }
  if (!(await answeredWithin(MCP_TIMEOUT_MS, Promise.race([claude.query.setMcpServers(now), stopped])))) {
    await kill(claude);
    return 'servers';
  }
  return { claude, leftOut: [], inBackground };
}

/**
 * Starts Claude Code and gives it its MCP servers before anything else. While it tries to reach a
 * server it answers nothing, so which one held it up is not known: after two tries it runs without.
 */
export async function startClaude(input: ClaudeStartInput): Promise<ClaudeStart> {
  let failure: ClaudeStart | StartFailure = 'initialize';
  for (let attempt = 0; attempt < 2 && !input.signal.aborted; attempt += 1) {
    failure = await startOnce(input, input.servers);
    if (typeof failure === 'object') return failure;
  }
  if (failure === 'servers' && !input.signal.aborted) {
    const without = await startOnce({ ...input, slow: undefined }, {});
    if (typeof without === 'object') return { ...without, leftOut: Object.keys(input.servers) };
  }
  throw new Error('Claude Code did not answer while it started. Send the message again; if that keeps failing, see whether `claude` starts in a terminal.');
}
