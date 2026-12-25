import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { unrefTimer, type DriverStatusRecord, type SignInAnswer, type SignInMethod } from '@goodvibes/contracts';
import {
  AccountUnavailableError,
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
  SignInFlows,
  spawnExternalProgram,
  type AgentDriver,
  type DriverAuthFlowSnapshot,
  type DriverAuthStatus,
  type DriverModelList,
  type DriverSession,
  type DriverSessionOptions,
  type DriverSignInOptions,
  type DriverUsageLimits,
  type ProgramRecordFolders,
  type SignInRun,
  type StoredConversations,
} from '@goodvibes/driver-core';
import { stopChildGracefully, type spawnContainedProcess } from '@goodvibes/sandbox';
import { prepareCodexHome, refuseKeychain, type CodexHome } from './account-home.ts';
import { CodexAppServer, type CodexSubprocessLike } from './app-server.ts';
import { CodexConversation } from './conversation.ts';
import { record, type Fields } from './fields.ts';
import { readCodexConfig, readCodexModels, type CodexRequest } from './models.ts';
import { codexPermissionsForLevel } from './permissions.ts';
import { ServerSignInEnds, signInToCodexServer } from './server-sign-in.ts';
import { CODEX_SIGN_IN_METHODS, CODEX_TOO_OLD, codexAuthStatus, codexSignIn, isTooOld, withOwnServer } from './sign-in.ts';
import { CodexStoredConversations } from './stored-conversations.ts';
import { codexUsageLimits } from './usage-limits.ts';

export { type CodexHome } from './account-home.ts';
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
  /** After `app-server`. */
  readonly arguments?: readonly string[] | undefined;
  /** The folders of an account that has its own; without it Codex uses the one of its environment. */
  readonly home?: CodexHome | undefined;
  /** What the account does not share although it should be shared, each time Codex is started for it. */
  readonly onHomePrepared?: ((warnings: readonly string[]) => void) | undefined;
  /** Another account is signed in now. */
  readonly onAuthChanged?: (() => void) | undefined;
}

const START_TIMEOUT_MS = 15_000;
const SIGN_OUT_TIMEOUT_MS = 30_000;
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

  private readonly signIns = new SignInFlows();
  /** What Codex last said of its account. */
  private isSignedIn: boolean | undefined;
  private refreshing: Promise<unknown> | undefined;

  constructor(private readonly options: CodexDriverOptions = {}) {}

  private get env(): Record<string, string | undefined> {
    return this.options.env ?? process.env;
  }

  private async spawnAppServer(
    cwd: string,
    party?: DriverSessionOptions['turnInputParty'],
    folders?: {
      readonly workspace: ReturnType<typeof partitionWorkspaceBinds>;
      readonly attachments: string | undefined;
    },
  ): Promise<CodexSubprocessLike> {
    const { home } = this.options;
    const prepared = home && await prepareCodexHome(home, this.env);
    if (prepared) this.options.onHomePrepared?.(prepared.warnings);
    const command = [
      this.options.binaryPath ?? resolveHarnessBinary('codex', { env: this.options.env }) ?? 'codex',
      'app-server',
      ...(prepared?.arguments ?? []),
      ...(this.options.arguments ?? []),
    ];
    const env = {
      ...buildCodexHarnessEnv(this.env, buildNonOwnerPartyEnv(resolveEffectiveTurnInputParty(party, this.env), this.env)),
      ...prepared?.variables,
    };
    if (this.options.spawnImpl) return connected(this.options.spawnImpl(command, { cwd, env }));
    const handle = spawnExternalProgram(command, {
      cwd,
      env,
      driverId: 'codex',
      requireOsContainment: this.options.requireOsContainment,
      workspaceRoots: folders?.workspace,
      extraRoBinds: folders?.attachments ? [folders.attachments] : undefined,
      extraRwBinds: home?.shared === undefined ? undefined : [home.shared],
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

  /** Only an account that shares the settings of another one has to have its sign-in in a file. */
  private get checkSignInPlace(): ((request: CodexRequest) => Promise<void>) | undefined {
    return this.options.home?.shared === undefined ? undefined : async (request) => { refuseKeychain(await readCodexConfig(request)); };
  }

  private get signInFolder(): string {
    return this.options.home?.folder ?? codexHomeDir(this.env);
  }

  /** Starts Codex, asks it, and ends it again. Throws when it does not start or answer. */
  private async askAppServer<T>(
    ask: (request: CodexRequest) => Promise<T>,
    timeoutMs = QUESTION_TIMEOUT_MS,
  ): Promise<T> {
    const program = await this.spawnAppServer(resolveSafeProbeCwd());
    const server = new CodexAppServer(program);
    const request: CodexRequest = (method, params, limitMs = timeoutMs) => server.request(method, params, { timeoutMs: limitMs });
    try {
      await server.initialize(timeoutMs);
      await this.checkSignInPlace?.(request);
      return await ask(request);
    } finally {
      await server.close();
      await stopChildGracefully(program, { graceMs: 250, forcedExitMs: 2_000 });
    }
  }

  async authStatus(): Promise<DriverAuthStatus> {
    let why = 'Codex did not answer when asked for its account.';
    try {
      const answer = await this.askAppServer(async (request) => record(await request('account/read', { refreshToken: false })));
      if (answer) return this.noteAccount(answer);
    } catch (err) {
      if (err instanceof AccountUnavailableError) why = err.message;
    }
    return { driverId: 'codex', loggedIn: false, supported: false, isUnknown: true, detail: why };
  }

  private noteAccount(answer: Fields): DriverAuthStatus {
    const status = codexAuthStatus(answer);
    this.isSignedIn = status.loggedIn || status.isNotNeeded === true;
    return status;
  }

  /** Several clients can ask at once. */
  async refreshStatus(): Promise<void> {
    // Isolated tests never ask a real `codex`: only a given one answers there.
    const mayAsk = Boolean(this.options.spawnImpl) || process.env['GOODVIBES_TEST_ISOLATED'] !== '1';
    if (!mayAsk || !this.installedBinary()) return;
    this.refreshing ??= this.authStatus().finally(() => { this.refreshing = undefined; });
    await this.refreshing;
  }

  async signInMethods(): Promise<readonly SignInMethod[]> {
    return CODEX_SIGN_IN_METHODS;
  }

  async startAuthLogin(options: DriverSignInOptions = {}): Promise<DriverAuthFlowSnapshot> {
    const method = CODEX_SIGN_IN_METHODS.find(({ id }) => id === (options.method ?? 'chatgpt'));
    if (!method) throw new Error(`Codex has no sign-in "${options.method}".`);
    const signIn = codexSignIn({
      method: method.id,
      remote: options.remote === true,
      startProgram: () => this.spawnAppServer(resolveSafeProbeCwd()),
      stopSessions: async () => options.stopSessions?.(),
      check: this.checkSignInPlace,
    });
    return this.signIns.start(method.id, 'Starting Codex…', async (stage) => {
      await signIn(stage);
      this.isSignedIn = true;
      this.options.onAuthChanged?.();
    });
  }

  getAuthFlow(flowId: string): DriverAuthFlowSnapshot | undefined {
    return this.signIns.get(flowId);
  }

  answerAuthLogin(flowId: string, answer: SignInAnswer): Promise<DriverAuthFlowSnapshot> {
    return this.signIns.answer(flowId, answer);
  }

  cancelAuthLogin(flowId: string): Promise<boolean> {
    return this.signIns.cancel(flowId);
  }

  async logoutAuth(options: Pick<DriverSignInOptions, 'stopSessions'> = {}): Promise<{ readonly ok: boolean; readonly detail?: string | undefined }> {
    await options.stopSessions?.();
    try {
      await this.askAppServer((request) => request('account/logout', {}), SIGN_OUT_TIMEOUT_MS);
      this.isSignedIn = false;
      return { ok: true };
    } catch (err) {
      return { ok: false, detail: isTooOld(err) ? CODEX_TOO_OLD : err instanceof Error ? err.message : String(err) };
    }
  }

  /** The folder counts, because a project can have servers of its own. */
  signInToServer(name: string, { remote, cwd }: { readonly remote: boolean; readonly cwd: string }): SignInRun {
    return async (stage) => {
      const ends = new ServerSignInEnds();
      await withOwnServer(
        () => this.spawnAppServer(cwd),
        stage.signal,
        (method, params) => { if (method === 'mcpServer/oauthLogin/completed') ends.note(params); },
        (server) => signInToCodexServer({ server, ends, name, remote }, stage),
      );
    };
  }

  dispose(): void {
    void this.signIns.dispose();
  }

  recordFolders(): ProgramRecordFolders {
    return { account: this.options.home?.shared ?? this.signInFolder, others: [] };
  }

  private hasSignInFile(): boolean {
    return existsSync(join(this.signInFolder, 'auth.json'));
  }

  private installedBinary(): string | null {
    const program = this.options.binaryPath ?? 'codex';
    return this.options.spawnImpl ? program : resolveHarnessBinary(program, { env: this.options.env });
  }

  async probeModels(): Promise<DriverModelList> {
    const startedAt = Date.now();
    return this.askAppServer(async (request) => {
      const answer = record(await request('account/read', {}));
      if (answer) this.noteAccount(answer);
      const account = record(answer?.['account']);
      if (!account && answer?.['requiresOpenaiAuth'] === true) {
        throw new ProgramSignInNeededError('Codex is not signed in.');
      }
      let offer = await readCodexModels(request);
      // Codex reads its account's list online while it starts; until then it answers with an earlier one.
      if (account?.['type'] === 'chatgpt' && await this.hasReadModelsSince(startedAt)) {
        offer = await readCodexModels(request);
      }
      const { models, defaultModel } = offer;
      return {
        models,
        options: models.find(({ id }) => id === defaultModel)?.options,
        ...(typeof account?.['email'] === 'string' ? { account: account['email'] } : {}),
      };
    }, MODELS_TIMEOUT_MS);
  }

  private async hasReadModelsSince(startedAt: number): Promise<boolean> {
    const file = join(this.signInFolder, 'models_cache.json');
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
    const program = await this.spawnAppServer(resolveSafeProbeCwd());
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

  async probeStatus(): Promise<DriverStatusRecord> {
    const binaryPath = this.installedBinary();
    // Codex can keep a sign-in elsewhere than in its file, so a missing file says nothing.
    const isSignedIn = this.isSignedIn ?? (this.options.spawnImpl || this.hasSignInFile() ? true : undefined);
    return {
      id: 'codex',
      displayName: this.displayName,
      installed: Boolean(binaryPath),
      authenticated: Boolean(binaryPath) && isSignedIn === true,
      ...(binaryPath && isSignedIn === undefined ? { signInUnknown: true } : {}),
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
      program: await this.spawnAppServer(cwd, turnInputParty, {
        workspace: partitionWorkspaceBinds(cwd, additionalWorkspaceRoots, readOnlyWorkspaceRoots, level === 'off' || isNonOwner),
        attachments: attachmentsDir,
      }),
      ...(this.options.home?.shared === undefined ? {} : { checkConfig: refuseKeychain }),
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
