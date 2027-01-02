import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { unrefTimer, type DriverStatusRecord, type SignInAnswer, type SignInMethod } from '@goodvibes/contracts';
import {
  assertDriverModelCompatible,
  buildCodexHarnessEnv,
  buildNonOwnerPartyEnv,
  codexHomeDir,
  firstStart,
  isNonOwnerTurn,
  orAborted,
  partitionWorkspaceBinds,
  ProgramNotInstalledError,
  programToStart,
  ProgramSignInNeededError,
  resolveEffectiveTurnInputParty,
  resolveHarnessBinary,
  resolveSafeProbeCwd,
  sessionAutonomyLevel,
  SharedQuestion,
  SignInFlows,
  spawnExternalProgram,
  type AddedMessagesQuestion,
  type AgentDriver,
  type DriverAuthFlowSnapshot,
  type DriverAuthStatus,
  type DriverModelList,
  type DriverSession,
  type DriverSessionOptions,
  type DriverSignInOptions,
  type DriverUsageLimits,
  type ProgramQuestion,
  type ProgramRecordFolders,
  type SignInRun,
  type StoredConversations,
} from '@goodvibes/driver-core';
import { stopChildGracefully, type spawnContainedProcess } from '@goodvibes/sandbox';
import { hasGoneOn } from './external-turns.ts';
import { CodexAppServer, CodexRefusalError, type CodexSubprocessLike } from './app-server.ts';
import { CodexConversation } from './conversation.ts';
import { record, type Fields } from './fields.ts';
import { readCodexModels, type CodexRequest } from './models.ts';
import { codexPermissionsForLevel } from './permissions.ts';
import { ServerSignInEnds, signInToCodexServer } from './server-sign-in.ts';
import { CODEX_SIGN_IN_METHODS, CODEX_TOO_OLD, codexAuthStatus, codexSignIn, isTooOld, withOwnServer } from './sign-in.ts';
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
  readonly spawnImpl?: CodexSpawnFn | undefined;
  readonly spawnContainedImpl?: typeof spawnContainedProcess | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
  /** After `app-server`. */
  readonly arguments?: readonly string[] | undefined;
  /** The folder for its sign-in, conversations and settings; without it Codex uses the one of its environment. */
  readonly home?: string | undefined;
  /** Another account is signed in now. */
  readonly onAuthChanged?: (() => void) | undefined;
}

const SIGN_OUT_TIMEOUT_MS = 5 * 60_000;
/** How long the list of programs waits for this one, and who looks at the limits for those. */
const ACCOUNT_WAIT_MS = 8_000;
const USAGE_WAIT_MS = 25_000;
const FRESH_MODELS_WAIT_MS = 3_000;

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
  /** For the list of programs, which waits only a little for it. */
  private readonly accountCheck = new SharedQuestion((signal) => this.authStatus({ signal }));

  constructor(private readonly options: CodexDriverOptions = {}) {}

  private get env(): Record<string, string | undefined> {
    return this.options.env ?? process.env;
  }

  private async spawnAppServer(
    cwd: string,
    signal?: AbortSignal,
    party?: DriverSessionOptions['turnInputParty'],
    folders?: {
      readonly sessionId: string;
      readonly workspace: ReturnType<typeof partitionWorkspaceBinds>;
      readonly attachments: string | undefined;
      readonly workingCopies: string | undefined;
    },
  ): Promise<CodexSubprocessLike> {
    const { home, spawnImpl, spawnContainedImpl } = this.options;
    const program = programToStart('codex', 'codex', { ...this.options, isStandIn: Boolean(spawnImpl ?? spawnContainedImpl) });
    // Codex does not start with a folder that is not there.
    if (home !== undefined) await mkdir(home, { recursive: true, mode: 0o700 });
    const command = [
      program,
      'app-server',
      ...(this.options.arguments ?? []),
    ];
    const env = {
      ...buildCodexHarnessEnv(this.env, buildNonOwnerPartyEnv(resolveEffectiveTurnInputParty(party, this.env), this.env)),
      ...(home === undefined ? {} : { CODEX_HOME: home }),
    };
    if (spawnImpl) return connected(spawnImpl(command, { cwd, env }));
    const first = spawnContainedImpl ? undefined : await firstStart({ program, folder: this.folder, isDatabase: (name) => /^state.*\.sqlite/.test(name) }, signal);
    try {
      const handle = spawnExternalProgram(command, {
        cwd,
        env,
        driverId: 'codex',
        requireOsContainment: this.options.requireOsContainment,
        sessionId: folders?.sessionId,
        workspaceRoots: folders?.workspace,
        extraRoBinds: folders?.attachments ? [folders.attachments] : undefined,
        extraRwBinds: folders?.workingCopies ? [folders.workingCopies] : undefined,
        stateDir: this.options.stateDir,
        spawnContainedImpl,
      });
      if (first) void handle.exited.catch(() => {}).then(() => { first(false); });
      return connected({
        pid: handle.pid,
        stdin: handle.stdin,
        stdout: handle.stdout,
        stderr: handle.stderr,
        exited: handle.exited,
        kill: (sent) => { handle.kill(sent); },
        onStarted: () => first?.(true),
      });
    } catch (err) {
      first?.(false);
      throw err;
    }
  }

  private get folder(): string {
    return this.options.home ?? codexHomeDir(this.env);
  }

  /** Starts Codex, asks it, and ends it again. Throws when it ends without an answer, or `signal` ends it. */
  private async askAppServer<T>(signal: AbortSignal | undefined, ask: (request: CodexRequest) => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    const program = await this.spawnAppServer(resolveSafeProbeCwd(), signal);
    const server = new CodexAppServer(program);
    const request: CodexRequest = (method, params) => server.request(method, params);
    const work = (async () => {
      await server.initialize();
      return ask(request);
    })();
    try {
      return await orAborted(work, signal);
    } finally {
      await server.close();
      await stopChildGracefully(program, { graceMs: 250, forcedExitMs: 2_000 });
    }
  }

  async authStatus({ signal }: ProgramQuestion = {}): Promise<DriverAuthStatus> {
    const answer = await this.askAppServer(signal, async (request) => record(await request('account/read', { refreshToken: false })))
      .catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))));
    if (answer && !(answer instanceof Error)) return this.noteAccount(answer);
    const detail = `Codex did not say which account it has${answer ? `: ${answer.message}` : '.'}`;
    return { driverId: 'codex', loggedIn: false, supported: false, isUnknown: true, detail };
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
    await this.accountCheck.within(ACCOUNT_WAIT_MS);
  }

  private accountChanged(): void {
    this.accountCheck.stop();
    this.options.onAuthChanged?.();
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
    });
    return this.signIns.start(method.id, 'Starting Codex…', async (stage) => {
      await signIn(stage);
      this.isSignedIn = true;
      this.accountChanged();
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
    this.accountCheck.stop();
    await options.stopSessions?.();
    const limit = AbortSignal.timeout(SIGN_OUT_TIMEOUT_MS);
    try {
      await this.askAppServer(limit, (request) => request('account/logout', {}));
      this.isSignedIn = false;
      return { ok: true };
    } catch (err) {
      if (limit.aborted) return { ok: false, detail: `Codex did not finish signing out within ${SIGN_OUT_TIMEOUT_MS / 60_000} minutes.` };
      return { ok: false, detail: isTooOld(err) ? CODEX_TOO_OLD : err instanceof Error ? err.message : String(err) };
    }
  }

  /** The folder counts, because a project can have servers of its own. */
  signInToServer(name: string, { remote, cwd }: { readonly remote: boolean; readonly cwd: string }): SignInRun {
    return async (stage) => {
      const ends = new ServerSignInEnds();
      await withOwnServer(
        () => this.spawnAppServer(cwd, stage.signal),
        stage.signal,
        (method, params) => { if (method === 'mcpServer/oauthLogin/completed') ends.note(params); },
        (server) => signInToCodexServer({ server, ends, name, remote }, stage),
      );
    };
  }

  dispose(): void {
    this.accountCheck.stop();
    void this.signIns.dispose();
  }

  recordFolders(): ProgramRecordFolders {
    return { account: this.folder, others: [] };
  }

  private hasSignInFile(): boolean {
    return existsSync(join(this.folder, 'auth.json'));
  }

  private installedBinary(): string | null {
    const program = this.options.binaryPath ?? 'codex';
    return this.options.spawnImpl ? program : resolveHarnessBinary(program, { env: this.options.env });
  }

  async probeModels({ signal }: ProgramQuestion = {}): Promise<DriverModelList> {
    const startedAt = Date.now();
    return this.askAppServer(signal, async (request) => {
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
    });
  }

  private async hasReadModelsSince(startedAt: number): Promise<boolean> {
    const file = join(this.folder, 'models_cache.json');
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
    const without = (summary: string, more: Pick<DriverUsageLimits, 'unauthenticated'> = {}): DriverUsageLimits =>
      ({ driverId: 'codex', available: false, summary, windows: [], ...more });
    return this.askAppServer(AbortSignal.timeout(USAGE_WAIT_MS), async (request) => {
      try {
        const answer = record(await request('account/rateLimits/read', {})) ?? {};
        return codexUsageLimits(record(answer['rateLimits']) ?? answer);
      } catch (err) {
        if (!(err instanceof CodexRefusalError)) throw err;
        const { loggedIn, isNotNeeded, planLabel } = codexAuthStatus(record(await request('account/read', { refreshToken: false })) ?? {});
        if (!loggedIn && !isNotNeeded) return without('Codex is not signed in. Sign in under Providers.', { unauthenticated: true });
        return without(planLabel ? 'Codex could not read its limits' : 'Codex names limits only for a ChatGPT account');
      }
    }).catch(() => without('Codex did not answer when asked for its limits'));
  }

  async openConversations({ signal }: ProgramQuestion = {}): Promise<StoredConversations> {
    if (!this.installedBinary()) throw new ProgramNotInstalledError('Codex is not installed.');
    signal?.throwIfAborted();
    const program = await this.spawnAppServer(resolveSafeProbeCwd(), signal);
    const server = new CodexAppServer(program);
    const end = async (): Promise<void> => {
      await server.close();
      await stopChildGracefully(program, { graceMs: 250, forcedExitMs: 2_000 });
    };
    try {
      await orAborted(server.initialize(), signal);
    } catch (err) {
      await end();
      throw err;
    }
    return new CodexStoredConversations(server, end);
  }

  async mayHaveAdded({ left, known }: AddedMessagesQuestion): Promise<boolean> {
    return left.openCalls?.length ? true : hasGoneOn(this.folder, left.sessionId, known);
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
    const { cwd, additionalWorkspaceRoots, readOnlyWorkspaceRoots, attachmentsDir, workingCopiesDir, turnInputParty } = sessionOpts;
    const isNonOwner = isNonOwnerTurn(resolveEffectiveTurnInputParty(turnInputParty, this.env), this.env);
    const level = sessionAutonomyLevel(sessionOpts);
    const marked = partitionWorkspaceBinds(cwd, additionalWorkspaceRoots, readOnlyWorkspaceRoots);
    return CodexConversation.open({
      program: await this.spawnAppServer(cwd, sessionOpts.startSignal, turnInputParty, {
        sessionId: sessionOpts.sessionId,
        workspace: partitionWorkspaceBinds(cwd, additionalWorkspaceRoots, readOnlyWorkspaceRoots, level === 'off' || isNonOwner),
        attachments: attachmentsDir,
        workingCopies: workingCopiesDir,
      }),
      sessionOpts,
      level,
      isNonOwner,
      home: this.folder,
      // A turn from a channel keeps the strictest settings, whatever the level.
      permissions: codexPermissionsForLevel(isNonOwner ? 'low' : level, {
        writableRoots: [...marked.rwRoots, ...(workingCopiesDir ? [workingCopiesDir] : [])],
        cwdReadOnly: marked.primaryReadOnly,
      }),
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
