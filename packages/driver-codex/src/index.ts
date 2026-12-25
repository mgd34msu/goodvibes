import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { unrefTimer, type DriverStatusRecord } from '@goodvibes/contracts';
import {
  assertDriverModelCompatible,
  buildCodexHarnessEnv,
  buildNonOwnerPartyEnv,
  codexHomeDir,
  isNonOwnerTurn,
  partitionWorkspaceBinds,
  ProgramNotInstalledError,
  ProgramSignInNeededError,
  resolveEffectiveTurnInputParty,
  resolveHarnessBinary,
  resolveSafeProbeCwd,
  sessionAutonomyLevel,
  spawnExternalProgram,
  type AgentDriver,
  type DriverAuthStatus,
  type DriverModelList,
  type DriverSession,
  type DriverSessionOptions,
  type DriverUsageLimits,
  type StoredConversations,
} from '@goodvibes/driver-core';
import { stopChildGracefully, type spawnContainedProcess } from '@goodvibes/sandbox';
import { CodexAppServer, type CodexSubprocessLike } from './app-server.ts';
import { CodexConversation } from './conversation.ts';
import { record, type Fields } from './fields.ts';
import { listCodexModels } from './models.ts';
import { codexPermissionsForLevel } from './permissions.ts';
import { CodexStoredConversations } from './stored-conversations.ts';
import { codexUsageLimits } from './usage-limits.ts';

export type { CodexSubprocessLike } from './app-server.ts';
export { normalizeCodexModelId } from './models.ts';

export type CodexSpawnFn = (
  cmd: readonly string[],
  opts: { readonly cwd: string; readonly env: Record<string, string> },
) => CodexSubprocessLike;

export interface CodexDriverOptions {
  readonly binaryPath?: string | undefined;
  /** A managed policy that requires OS containment: the program is contained, or it does not start. */
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  /** Where running programs are recorded, so that the next daemon start can stop ones left behind. */
  readonly stateDir?: string | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly spawnImpl?: CodexSpawnFn | undefined;
  readonly spawnContainedImpl?: typeof spawnContainedProcess | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
}

const START_TIMEOUT_MS = 15_000;
const QUESTION_TIMEOUT_MS = 8_000;
const MODELS_TIMEOUT_MS = 20_000;
const FRESH_MODELS_WAIT_MS = 3_000;
/** Stored turns come many in one line, with the output of their commands. */
const MAX_STORED_LINE_CHARS = 128 * 1024 * 1024;

/** Runs Codex through its own `codex app-server`, which signs in, keeps threads and runs the tools itself. */
export class CodexAgentDriver implements AgentDriver {
  readonly id = 'codex' as const;
  readonly displayName = 'Codex CLI';
  readonly capabilities = {
    streaming: true,
    tools: true,
    steer: true,
    rollback: true,
    usageProbe: true,
  } as const;

  constructor(private readonly options: CodexDriverOptions = {}) {}

  private get env(): Record<string, string | undefined> {
    return this.options.env ?? process.env;
  }

  private spawnAppServer(
    cwd: string,
    party?: DriverSessionOptions['turnInputParty'],
    folders?: {
      readonly workspace: ReturnType<typeof partitionWorkspaceBinds>;
      readonly attachments: string | undefined;
    },
  ): CodexSubprocessLike {
    const command = [this.options.binaryPath ?? resolveHarnessBinary('codex', { env: this.options.env }) ?? 'codex', 'app-server'];
    const env = buildCodexHarnessEnv(this.env, buildNonOwnerPartyEnv(resolveEffectiveTurnInputParty(party, this.env), this.env));
    if (this.options.spawnImpl) return connected(this.options.spawnImpl(command, { cwd, env }));
    const handle = spawnExternalProgram(command, {
      cwd,
      env,
      driverId: 'codex',
      requireOsContainment: this.options.requireOsContainment,
      workspaceRoots: folders?.workspace,
      extraRoBinds: folders?.attachments ? [folders.attachments] : undefined,
      stateDir: this.options.stateDir,
      spawnContainedImpl: this.options.spawnContainedImpl,
    });
    return connected({
      pid: handle.pid,
      stdin: handle.stdin,
      stdout: handle.stdout,
      stderr: handle.stderr,
      exited: handle.exited,
      kill: (signal) => { handle.kill(signal); },
    });
  }

  /** Starts Codex, asks it, and ends it again. Throws when it does not start or answer. */
  private async askAppServer<T>(
    ask: (request: (method: string, params: Fields) => Promise<unknown>) => Promise<T>,
    timeoutMs = QUESTION_TIMEOUT_MS,
  ): Promise<T> {
    const program = this.spawnAppServer(resolveSafeProbeCwd());
    const server = new CodexAppServer(program);
    try {
      await server.initialize(timeoutMs);
      return await ask((method, params) => server.request(method, params, { timeoutMs }));
    } finally {
      await server.close();
      await stopChildGracefully(program, { graceMs: 250, forcedExitMs: 2_000 });
    }
  }

  async authStatus(): Promise<DriverAuthStatus> {
    const answer = await this.askAppServer(async (request) => record(await request('account/read', {}))).catch(() => undefined);
    if (!answer) return { driverId: 'codex', loggedIn: this.hasSignInFile(), supported: false };
    const { loggedIn, email, planType } = record(answer['account']) ?? answer;
    return {
      driverId: 'codex',
      loggedIn: typeof loggedIn === 'boolean' ? loggedIn : typeof email === 'string' && email.trim() !== '',
      supported: true,
      ...(typeof email === 'string' ? { email } : {}),
      ...(typeof planType === 'string' ? { subscriptionType: planType } : {}),
    };
  }

  private hasSignInFile(): boolean {
    return existsSync(join(codexHomeDir(this.env), 'auth.json'));
  }

  async probeModels(): Promise<DriverModelList> {
    const startedAt = Date.now();
    return this.askAppServer(async (request) => {
      const answer = record(await request('account/read', {}));
      const account = record(answer?.['account']);
      if (!account && answer?.['requiresOpenaiAuth'] === true) {
        throw new ProgramSignInNeededError('Codex is not signed in.');
      }
      let models = await listCodexModels(request);
      // Codex reads its account's list online while it starts; until then it answers with an earlier one.
      if (account?.['type'] === 'chatgpt' && await this.hasReadModelsSince(startedAt)) {
        models = await listCodexModels(request);
      }
      return { models, ...(typeof account?.['email'] === 'string' ? { account: account['email'] } : {}) };
    }, MODELS_TIMEOUT_MS);
  }

  private async hasReadModelsSince(startedAt: number): Promise<boolean> {
    const file = join(codexHomeDir(this.env), 'models_cache.json');
    const deadline = Date.now() + FRESH_MODELS_WAIT_MS;
    while (Date.now() < deadline) {
      try {
        const readAt = record(JSON.parse(await readFile(file, 'utf8')))?.['fetched_at'];
        if (typeof readAt === 'string' && Date.parse(readAt) >= startedAt) return true;
      } catch {
        // Not written yet, or being written.
      }
      await new Promise<void>((done) => { unrefTimer(setTimeout(done, 100)); });
    }
    return false;
  }

  async probeUsage(): Promise<DriverUsageLimits> {
    const answer = await this.askAppServer(async (request) => record(await request('account/rateLimits/read', {}))).catch(() => undefined);
    if (!answer) return { driverId: 'codex', available: false, summary: 'Codex did not answer when asked for its limits', windows: [] };
    return codexUsageLimits(record(answer['rateLimits']) ?? answer);
  }

  async openConversations(): Promise<StoredConversations> {
    if (!this.installedBinary()) throw new ProgramNotInstalledError('Codex is not installed.');
    const program = this.spawnAppServer(resolveSafeProbeCwd());
    const server = new CodexAppServer(program, undefined, MAX_STORED_LINE_CHARS);
    const end = async (): Promise<void> => {
      await server.close();
      await stopChildGracefully(program, { graceMs: 250, forcedExitMs: 2_000 });
    };
    try {
      await server.initialize(Math.max(500, this.options.handshakeTimeoutMs ?? START_TIMEOUT_MS));
    } catch (err) {
      await end();
      throw err;
    }
    return new CodexStoredConversations(server, end);
  }

  private installedBinary(): string | null {
    const program = this.options.binaryPath ?? 'codex';
    return this.options.spawnImpl ? program : resolveHarnessBinary(program, { env: this.options.env });
  }

  async probeStatus(): Promise<DriverStatusRecord> {
    const binaryPath = this.installedBinary();
    return {
      id: 'codex',
      displayName: this.displayName,
      installed: Boolean(binaryPath),
      authenticated: Boolean(binaryPath) && (Boolean(this.options.spawnImpl) || this.hasSignInFile()),
      ...(binaryPath ? { binaryPath } : {}),
      models: [],
      capabilities: this.capabilities,
    };
  }

  async startSession(sessionOpts: DriverSessionOptions): Promise<DriverSession> {
    assertDriverModelCompatible('codex', sessionOpts.model);
    const { cwd, additionalWorkspaceRoots, readOnlyWorkspaceRoots, attachmentsDir, turnInputParty } = sessionOpts;
    const isNonOwner = isNonOwnerTurn(resolveEffectiveTurnInputParty(turnInputParty, this.env), this.env);
    const level = sessionAutonomyLevel(sessionOpts);
    const marked = partitionWorkspaceBinds(cwd, additionalWorkspaceRoots, readOnlyWorkspaceRoots);
    return CodexConversation.open({
      program: this.spawnAppServer(cwd, turnInputParty, {
        workspace: partitionWorkspaceBinds(cwd, additionalWorkspaceRoots, readOnlyWorkspaceRoots, level === 'off' || isNonOwner),
        attachments: attachmentsDir,
      }),
      sessionOpts,
      level,
      isNonOwner,
      // A turn from a channel keeps the strictest settings, whatever the level.
      permissions: codexPermissionsForLevel(isNonOwner ? 'low' : level, {
        writableRoots: marked.rwRoots,
        cwdReadOnly: marked.primaryReadOnly,
      }),
      startTimeoutMs: Math.max(500, this.options.handshakeTimeoutMs ?? START_TIMEOUT_MS),
    });
  }
}

type StartedProgram = Omit<CodexSubprocessLike, 'stdin' | 'stdout'> & {
  readonly stdin?: CodexSubprocessLike['stdin'] | null | undefined;
  readonly stdout?: CodexSubprocessLike['stdout'] | null | undefined;
};

const hasPipes = (program: StartedProgram): program is CodexSubprocessLike => Boolean(program.stdin && program.stdout);

/** Codex is spoken to over its pipes: without them it is of no use. */
function connected(program: StartedProgram): CodexSubprocessLike {
  if (hasPipes(program)) return program;
  try {
    program.kill();
  } catch {
    // Gone already.
  }
  throw new Error('Codex started, but GoodVibes has no connection to it.');
}
