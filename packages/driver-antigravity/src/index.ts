/** Antigravity's `agy acp`, in a profile of its own. */
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DriverStatusRecord, SignInAnswer, SignInMethod } from '@goodvibes/contracts';
import {
  AcpAgentDriver,
  AcpRequestError,
  type AcpAgentTraits,
  type AcpDriverOptions,
  type AcpSpawnFn,
  type AcpSubprocessLike,
} from '@goodvibes/driver-acp';
import {
  containedTmpFolder,
  isListedModel,
  mergeSessionList,
  ProgramSignInNeededError,
  resolveIsolatedHarnessProfileDir,
  spawnExternalProgram,
  type AgentDriver,
  type DriverAuthFlowSnapshot,
  type DriverAuthStatus,
  type DriverModelInfo,
  type DriverModelList,
  type DriverSession,
  type DriverSessionOptions,
  type DriverUsageLimits,
  type FoundProgram,
  type ProgramInstaller,
  type ProgramQuestion,
  type ProgramRecordFolders,
} from '@goodvibes/driver-core';
import { isPathAtOrInside, removeTree } from '@goodvibes/sandbox';
import {
  ANTIGRAVITY_SIGN_IN_FIRST,
  ANTIGRAVITY_SIGN_IN_METHODS,
  readAntigravitySettings,
  readAntigravityState,
  removeAntigravityState,
  resolveAntigravityAuth,
  usesGoogleAccount,
  writeAntigravitySettings,
  writeAntigravityState,
  type AntigravityAccount,
  type AntigravityAuthConfig,
  type AntigravityAuthMethod,
  type AntigravityKeyReader,
  type AntigravityState,
} from './auth.ts';
import { antigravityEnvironment, antigravitySetupEnvironment, temporaryFolder } from './environment.ts';
import { AntigravityError, innerError } from './error.ts';
import { AntigravityHelpers } from './helpers.ts';
import { AntigravityInstaller } from './installer.ts';
import { profileMcpServerNames, profileMcpServersSettled } from './mcp-servers.ts';
import { openOwnFolder, removeOwnFile } from './managed-folders.ts';
import {
  ANTIGRAVITY_APP_DATA_NAME,
  bringProfileUpToDate,
  takeOverFormerData,
  userConfigReadBinds,
  type AntigravityProfilePaths,
} from './profile.ts';
import { AntigravityReports } from './reports.ts';
import { AntigravityRunFolder, antigravityRunsFolder, removeLeftRuns } from './run-folder.ts';
import { antigravitySessionIsElsewhere, removeAntigravitySession } from './session-files.ts';
import { AntigravityAuthFlowManager, type AntigravityAccountCheck } from './sign-in.ts';
import { antigravitySignInLine, checkAntigravityBrowserHelper } from './sign-in-link.ts';
import { antigravityDiskFull, watchAntigravityPrompt } from './turn-outcome.ts';
import { AntigravityUsage } from './usage.ts';
import { isAntigravityAtLeast, MIN_ANTIGRAVITY_ACP_VERSION, parseAntigravityVersion, type AntigravityVersion } from './version.ts';

export { isAntigravityAuthMethod } from './auth.ts';

const SILENCE_LIMIT_MS = 15 * 60_000;
/** `agy` can need this long to end a reply it was told to stop, and is stuck in it after that. */
const STOP_LIMIT_MS = 15_000;
const FIRST_WITH_EAGER_SERVERS: AntigravityVersion = [1, 5, 26];

/** The model's id without the names of Google in front; nothing for "default". */
export function normalizeAntigravityModelSlug(modelId: string): string | undefined {
  const id = modelId.trim().replace(/^(?:google-gemini|google-ai|google|gemini|antigravity)[/:]/i, '').trim();
  return !id || id.toLowerCase() === 'default' ? undefined : id;
}

/** The model a session is to be told, or nothing for the account's default. An id `agy` listed goes back as it is. */
function modelName(model: string | undefined, listed: readonly string[]): string | undefined {
  const wanted = model?.trim();
  if (!wanted) return undefined;
  if (listed.includes(wanted) || isListedModel('antigravity', wanted)) return wanted;
  const id = normalizeAntigravityModelSlug(wanted);
  if (id && /[/:]/.test(id)) throw new Error(`Antigravity can't use the model "${wanted}". Choose one of its own models, or another program for this one.`);
  return id;
}

/** The account's default among the models a session lists, where it may have something more at its end. */
function defaultAmong(listed: readonly string[], defaultModel: string | undefined): string | undefined {
  if (!defaultModel || listed.includes(defaultModel)) return defaultModel;
  return listed.filter((id) => id.startsWith(`${defaultModel}-`)).sort((a, b) => b.length - a.length)[0];
}

/** The models with what can be set for the account's default one, which runs when none is picked. */
function antigravityList(models: readonly DriverModelInfo[], defaultModel: string | undefined): DriverModelList {
  return { models, options: models.find(({ id }) => id === defaultModel)?.options };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function versionOf(answer: Readonly<Record<string, unknown>>): AntigravityVersion | undefined {
  return parseAntigravityVersion(asRecord(answer['agentInfo'])?.['version']);
}

function isSignInNeeded(err: unknown): boolean {
  const inner = innerError(err);
  if (inner instanceof ProgramSignInNeededError) return true;
  return inner instanceof AcpRequestError
    && (inner.code === -32000 || (inner.code === -32603 && inner.message.startsWith('No browser is available here')));
}

export interface AntigravityDriverOptions {
  readonly binaryPath?: string | undefined;
  readonly baseHome?: string | undefined;
  /** The profile that a setting named up to 4.3, in place of the usual one. */
  readonly profile?: string | undefined;
  /** A managed policy that requires OS containment: the program is contained, or it does not start. */
  readonly requireOsContainment?: AcpDriverOptions['requireOsContainment'];
  readonly stateDir?: string | undefined;
  readonly spawnContainedImpl?: AcpDriverOptions['spawnContainedImpl'];
  readonly spawnImpl?: AcpSpawnFn | undefined;
  readonly readKey?: AntigravityKeyReader | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** What the user entered for the account. It counts before the machine's variables and the stored keys. */
  readonly account?: Partial<AntigravityAuthConfig> | undefined;
  /** It was signed in or out, or it turned out that it is not signed in. */
  readonly onAuthChanged?: (() => void) | undefined;
  readonly onModels?: ((list: DriverModelList) => void) | undefined;
}

/** In a folder that is closed to commands. An Antigravity that is contained itself gets only its own part of it. */
export function antigravityProfilePaths(baseHome: string, profile?: string): AntigravityProfilePaths {
  const profileDir = resolveIsolatedHarnessProfileDir('antigravity', baseHome, profile === undefined
    ? 'default'
    : `p-${createHash('sha256').update(profile).digest('hex').slice(0, 16)}`);
  const geminiDir = join(profileDir, 'gemini');
  return { profileDir, geminiDir, appDataDir: join(geminiDir, ANTIGRAVITY_APP_DATA_NAME) };
}

export class AntigravityAgentDriver implements AgentDriver {
  readonly id = 'antigravity' as const;
  readonly displayName = 'Antigravity (agy)';
  readonly capabilities = { streaming: true, tools: true, steer: true, rollback: false, usageProbe: true } as const;
  /** Absent with a stand-in, and where nothing may look for a real one. */
  readonly installer: ProgramInstaller | undefined;

  private readonly baseHome: string;
  private readonly paths: AntigravityProfilePaths;
  private readonly flows: AntigravityAuthFlowManager;
  private readonly usage: AntigravityUsage;
  /** The `agy` found last, for the runs that belong to a start. */
  private program: FoundProgram;
  private lastVersion: AntigravityVersion | undefined;

  constructor(private readonly options: AntigravityDriverOptions = {}) {
    this.baseHome = options.baseHome ?? process.env['GOODVIBES_HOME'] ?? join(homedir(), '.goodvibes', 'v4');
    this.paths = antigravityProfilePaths(this.baseHome, options.profile);
    this.program = { path: options.binaryPath ?? 'agy' };
    this.usage = new AntigravityUsage(this.paths, (args, { cwd, env }) => this.run([this.program.path, ...args], cwd, env), this.env);
    if (!options.spawnImpl && process.env['GOODVIBES_TEST_ISOLATED'] !== '1') {
      this.installer = new AntigravityInstaller({
        binary: this.program.path,
        copyDir: this.copyDir(),
        start: (argv, { cwd, env }) => this.run(argv, cwd, env),
      });
    }
    this.flows = new AntigravityAuthFlowManager({
      paths: this.paths,
      prepare: (auth) => this.prepare(auth),
      readKey: this.readKey,
      authFor: (method) => resolveAntigravityAuth(method, this.readKey, this.place({})),
      spawn: (auth, cwd, isLogin) => {
        const env = { ...antigravityEnvironment(this.env, this.paths, auth), ...temporaryFolder(cwd) };
        // With a display it opens a browser instead of asking for the code.
        if (isLogin) {
          delete env['DISPLAY'];
          delete env['WAYLAND_DISPLAY'];
        }
        return this.run([this.program.path, ...this.acpArgs(), ...(isLogin ? ['--login'] : [])], cwd, env, [this.paths.geminiDir]);
      },
      readAccount: (check) => this.readAccount(check),
      onChanged: () => options.onAuthChanged?.(),
    });
  }

  private get env(): Readonly<Record<string, string | undefined>> {
    return this.options.env ?? process.env;
  }

  private readonly readKey: AntigravityKeyReader = async (name) => this.options.account?.apiKey ?? this.options.readKey?.(name);

  /** Where Google Cloud work is billed: `last` where neither the account nor the machine says it. */
  private place(last: { readonly project?: string | undefined; readonly location?: string | undefined }): Record<string, string | undefined> {
    const { project, location } = this.options.account ?? {};
    return {
      GOOGLE_CLOUD_PROJECT: project || this.env['GOOGLE_CLOUD_PROJECT'] || last.project,
      GOOGLE_CLOUD_LOCATION: location || this.env['GOOGLE_CLOUD_LOCATION'] || last.location,
    };
  }

  private get runs(): string {
    return antigravityRunsFolder(this.options.stateDir ?? this.baseHome);
  }

  private copyDir(): string {
    return resolveIsolatedHarnessProfileDir('antigravity', this.baseHome, 'program');
  }

  recordFolders(): ProgramRecordFolders {
    const home = homedir();
    const chosen = (this.env['ANTIGRAVITY_DATA_DIR'] ?? '').split(',').map((folder) => folder.trim()).filter(Boolean);
    const usual = ['antigravity', 'antigravity-cli', 'antigravity-ide', 'antigravity-backup'].map((name) => join(home, '.gemini', name));
    return {
      account: this.paths.appDataDir,
      others: [
        antigravityProfilePaths(this.baseHome).appDataDir,
        ...(chosen.length > 0 ? chosen : [...usual, join(home, '.config', 'antigravity')]),
      ],
    };
  }

  private acpArgs(): readonly string[] {
    return ['acp', '--gemini-dir', this.paths.geminiDir, '--app-data-dir', ANTIGRAVITY_APP_DATA_NAME];
  }

  /** What a contained `program` has to read besides its profile. Nothing else shows it the copy that it is itself. */
  private readableFolders(program = this.program.path): readonly string[] {
    return [...userConfigReadBinds(join(homedir(), '.gemini')), ...(isPathAtOrInside(program, this.copyDir()) ? [this.copyDir()] : [])];
  }

  /** One run of `agy` beside the conversations. */
  private run(argv: readonly string[], cwd: string, env: Record<string, string>, writable: readonly string[] = []): AcpSubprocessLike {
    const { spawnImpl, requireOsContainment, stateDir, spawnContainedImpl } = this.options;
    if (spawnImpl) return spawnImpl(argv, { cwd, env });
    const handle = spawnExternalProgram(argv, {
      cwd,
      env,
      driverId: this.id,
      requireOsContainment,
      stateDir,
      spawnContainedImpl,
      stdin: 'pipe',
      extraRoBinds: this.readableFolders(argv[0]),
      extraRwBinds: writable,
    });
    const { pid, stdin, stdout, stderr, exited } = handle;
    if (!stdin || !stdout) {
      handle.kill();
      throw new Error('Antigravity was started without its input or output.');
    }
    return { pid, stdin, stdout, stderr, exited, kill: (signal) => handle.kill(signal) };
  }

  private async findProgram(): Promise<FoundProgram | undefined> {
    const found = this.installer ? await this.installer.find() : this.program;
    if (found) this.program = found;
    return found;
  }

  /** Before each start: the program, the user's rules, skills and servers in the profile, and its method. */
  private async prepare(auth: AntigravityAuthConfig): Promise<void> {
    const found = await this.findProgram();
    if (!found) {
      throw new AntigravityError('Antigravity is not installed. Install it under Programs, in the settings of the web app or in the menu of the terminal app.');
    }
    if (found.problem) throw new AntigravityError(`The Antigravity at ${found.path} cannot be used. ${found.problem}`);
    const { paths } = this;
    bringProfileUpToDate(paths, join(homedir(), '.gemini'));
    writeAntigravitySettings(paths, auth);
    await removeLeftRuns(this.runs);
    if (!this.options.spawnImpl) await checkAntigravityBrowserHelper(antigravitySetupEnvironment(this.env), paths.profileDir);
  }

  /** The method the profile is set to, with the key or project it needs now. */
  private wantedAuth(): Promise<AntigravityAuthConfig> {
    const { method = 'oauth-personal', ...place } = readAntigravitySettings(this.paths) ?? {};
    return resolveAntigravityAuth(this.options.account?.method ?? method, this.readKey, this.place(place));
  }

  private traits(): AcpAgentTraits {
    const { paths } = this;
    return {
      readsFilesThroughUs: true,
      takesHttpServers: true,
      decidesOnModels: true,
      onlyResumes: true,
      countsCachedApart: true,
      stopLimitMs: STOP_LIMIT_MS,
      signInLink: antigravitySignInLine,
      program: () => {
        const reports = new AntigravityReports();
        const helpers = new AntigravityHelpers(paths);
        return {
          reports,
          longWork: {
            watchPrompt: (sessionId, turnStart) => watchAntigravityPrompt(paths, sessionId, turnStart),
            outlivesPrompt: ({ title, kind, rawInput }) => {
              if (/^Run(?:ning)? schedule$/.test(title ?? '')) return 'wake';
              if (kind !== 'execute') return undefined;
              return asRecord(rawInput)?.['IsDaemon'] === true ? 'daemon' : 'command';
            },
            helperCall: (callId) => reports.helperCall(callId),
            helpers: (sessionId, calls) => helpers.helpers(sessionId, calls),
            hasPendingReply: (sessionId) => helpers.hasPendingReply(sessionId),
            unseenWork: (sessionId, startedAt) => helpers.unseenWork(sessionId, startedAt),
            usedModel: (sessionId) => helpers.usedModel(sessionId),
          },
        };
      },
      sessionExtras: (answer, { instructions, mcpServers }) => {
        const own = asRecord(asRecord(asRecord(answer['agentCapabilities'])?.['_meta'])?.['antigravity']);
        const takesInstructions = asRecord(own?.['systemPrompt'])?.['append'] === true;
        const antigravity = {
          ...(takesInstructions && instructions ? { systemPrompt: { append: instructions } } : {}),
          // Otherwise the model has to search for a server's tools before it knows them.
          ...(mcpServers.length > 0 && isAntigravityAtLeast(versionOf(answer), FIRST_WITH_EAGER_SERVERS) ? { eagerMcpServers: mcpServers } : {}),
        };
        return { takesInstructions, ...(Object.keys(antigravity).length > 0 ? { meta: { antigravity } } : {}) };
      },
    };
  }

  /** Starts `agy acp` with a log file and a temporary folder of its own, which go when it does. */
  private async start(auth: AntigravityAuthConfig, session: DriverSessionOptions, extra: AcpDriverOptions): Promise<DriverSession> {
    const { paths } = this;
    const { requireOsContainment, stateDir, spawnImpl, spawnContainedImpl } = this.options;
    const logs = join(paths.appDataDir, 'log');
    const logFile = join(logs, `acp-server-goodvibes-${randomUUID()}.log`);
    openOwnFolder(paths.profileDir, logs, 'make').close();
    const isContained = typeof requireOsContainment === 'function' ? requireOsContainment() : requireOsContainment === true;
    // A contained program sees no other temporary folder than that of its session.
    const tmp = isContained ? containedTmpFolder(session.sessionId, stateDir) : tmpdir();
    const folder = spawnImpl || !tmp ? undefined : new AntigravityRunFolder(this.runs, tmp);
    const removeFiles = async (): Promise<void> => {
      await folder?.end();
      try {
        removeOwnFile(paths.profileDir, logFile);
      } catch (err) {
        console.warn(`[goodvibes] Could not delete the log of Antigravity: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    const acp = new AcpAgentDriver({
      id: this.id,
      displayName: this.displayName,
      env: this.options.env,
      command: [this.program.path, ...this.acpArgs(), '--log-file', logFile],
      buildEnv: (env, sessionEnv) => ({
        ...antigravityEnvironment(env, paths, auth, sessionEnv),
        ...(folder ? temporaryFolder(folder.path) : {}),
      }),
      requireOsContainment,
      stateDir,
      spawnImpl,
      spawnContainedImpl,
      extraRoBinds: this.readableFolders(),
      extraRwBinds: [paths.geminiDir],
      signInFirst: auth.method,
      beforeFirstPrompt: (stopped) => profileMcpServersSettled(paths, logFile, stopped),
      exitError: (code) => antigravityDiskFull(code, paths, logFile),
      ...extra,
      traits: this.traits(),
      onStarted: (program) => {
        folder?.programStarted(program);
        extra.onStarted?.(program);
      },
      onInitialized: (answer) => {
        folder?.programAnswered();
        const version = versionOf(answer);
        this.lastVersion = version ?? this.lastVersion;
        if (version && !isAntigravityAtLeast(version, MIN_ANTIGRAVITY_ACP_VERSION)) {
          throw new AntigravityError(`Antigravity ${version.join('.')} serves only the editors on Google's list. Update it to ${MIN_ANTIGRAVITY_ACP_VERSION.join('.')} or newer.`);
        }
        extra.onInitialized?.(answer);
      },
    });
    try {
      const started = await acp.startSession(session);
      return {
        ...started,
        stop: async () => {
          try {
            await started.stop();
          } finally {
            await removeFiles();
          }
        },
      };
    } catch (err) {
      await removeFiles();
      throw err;
    }
  }

  /** What an error of `agy` means for the profile, and what the user is told. */
  private explain(err: unknown): unknown {
    if (isSignInNeeded(err)) {
      removeAntigravityState(this.paths);
      this.options.onAuthChanged?.();
      return new ProgramSignInNeededError(ANTIGRAVITY_SIGN_IN_FIRST);
    }
    const inner = innerError(err);
    return inner instanceof AntigravityError ? inner : err;
  }

  /**
   * Opens a session in an empty folder. `agy` names only the thinking levels of the model in use; those of
   * the others become known when a conversation runs on them.
   */
  private async readAccount(check: AntigravityAccountCheck): Promise<AntigravityAccount> {
    const { paths } = this;
    const cwd = await mkdtemp(join(tmpdir(), 'gv-agy-account-'));
    // What the account's conversations have shown of the models stays known.
    let models = readAntigravityState(paths)?.models ?? [];
    let defaultModel: string | undefined;
    let conversation: string | undefined;
    try {
      const session = await this.start(check.auth, { sessionId: 'account', cwd, startSignal: check.signal }, {
        onlyListsModels: true,
        onSignInLink: check.onSignInLink,
        onStarted: () => check.onStarted?.(),
        onInitialized: () => check.onInitialized?.(),
        ...(check.exitError ? { exitError: check.exitError } : {}),
        onModels: (offered, current) => {
          defaultModel ??= current;
          ({ models } = mergeSessionList({ models }, offered));
        },
      });
      conversation = session.resumeState?.()?.sessionId;
      await session.stop();
      check.signal.throwIfAborted();
      return { models, ...(defaultModel ? { defaultModel } : {}) };
    } finally {
      await removeAntigravitySession(paths, conversation, cwd);
      await removeTree(cwd);
    }
  }

  /** A sign-in that has worked, unless the user wants the account signed in by another method now. */
  private state(): AntigravityState | undefined {
    try {
      // Up to 4.3 there was only the sign-in with Google, and nothing written down about it.
      if (takeOverFormerData(this.paths) && this.usage.hasSignIn()) {
        writeAntigravityState(this.paths, { signedIn: true, method: 'oauth-personal', models: [] });
      }
    } catch {
      // Said when it is started.
    }
    const wanted = this.options.account?.method;
    const state = readAntigravityState(this.paths);
    return wanted === undefined || state?.method === wanted ? state : undefined;
  }

  private method(): AntigravityAuthMethod {
    const { paths } = this;
    return this.options.account?.method ?? readAntigravitySettings(paths)?.method ?? readAntigravityState(paths)?.method ?? 'oauth-personal';
  }

  private email(): string | undefined {
    return usesGoogleAccount(this.method()) ? this.usage.accountEmail() : undefined;
  }

  async authStatus(): Promise<DriverAuthStatus> {
    const loggedIn = this.state() !== undefined;
    const email = loggedIn ? this.email() : undefined;
    return { driverId: this.id, supported: true, loggedIn, ...(email ? { email } : {}) };
  }

  startAuthLogin(options?: Parameters<NonNullable<AgentDriver['startAuthLogin']>>[0]): Promise<DriverAuthFlowSnapshot> {
    return this.flows.startLogin({ method: options?.method, stopSessions: options?.stopSessions });
  }

  getAuthFlow(flowId: string): DriverAuthFlowSnapshot | undefined {
    return this.flows.getFlow(flowId);
  }

  async signInMethods(): Promise<readonly SignInMethod[]> {
    const wanted = this.options.account?.method;
    if (wanted) return ANTIGRAVITY_SIGN_IN_METHODS.filter(({ id }) => id === wanted);
    const hasKey = Boolean(await this.readKey('GEMINI_API_KEY'));
    return ANTIGRAVITY_SIGN_IN_METHODS.filter(({ id }) => id !== 'gemini-api-key' || hasKey);
  }

  answerAuthLogin(flowId: string, answer: SignInAnswer): Promise<DriverAuthFlowSnapshot> {
    return this.flows.submitCode(flowId, answer.kind === 'text' ? answer.text : '');
  }

  cancelAuthLogin(flowId: string): Promise<boolean> {
    return this.flows.cancel(flowId);
  }

  async logoutAuth(options?: Parameters<NonNullable<AgentDriver['logoutAuth']>>[0]): Promise<{ readonly ok: boolean; readonly detail?: string | undefined }> {
    try {
      await this.flows.logout(options?.stopSessions);
      return { ok: true };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }

  dispose(): void {
    void this.flows.dispose();
  }

  async probeStatus(): Promise<DriverStatusRecord> {
    const found = await this.findProgram();
    const state = this.state();
    return {
      id: this.id,
      displayName: this.displayName,
      installed: found !== undefined,
      authenticated: found !== undefined && state !== undefined,
      ...(found ? { binaryPath: found.path } : {}),
      ...(found?.version ? { version: found.version } : {}),
      models: state?.models.map(({ id }) => id) ?? [],
      capabilities: this.capabilities,
    };
  }

  async probeUsage(): Promise<DriverUsageLimits> {
    const found = await this.findProgram();
    if (!found) return { driverId: this.id, available: false, summary: 'Antigravity is not installed.', windows: [] };
    return this.usage.read(this.method(), parseAntigravityVersion(found.version) ?? this.lastVersion);
  }

  /** The models of the account. Only a wish to refresh starts the program for them, and a sign-in that none are known of yet. */
  async probeModels(options: ProgramQuestion & { readonly forceRefresh?: boolean | undefined } = {}): Promise<DriverModelList> {
    if (options.forceRefresh || this.state()?.models.length === 0) {
      try {
        await this.flows.withAccount(async (signal) => {
          const auth = await this.wantedAuth();
          await this.prepare(auth);
          // It unpacks itself when it starts, which takes some machines more than a minute.
          const account = await this.readAccount({ auth, signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal });
          writeAntigravityState(this.paths, { signedIn: true, method: auth.method, ...account });
        });
      } catch (err) {
        const inner = innerError(err);
        if (inner instanceof AcpRequestError && inner.details && !isSignInNeeded(err)) throw new AntigravityError(inner.details);
        throw this.explain(err);
      }
    }
    const state = this.state();
    if (!state) {
      if (!await this.findProgram()) throw new AntigravityError('Antigravity is not installed.');
      throw new ProgramSignInNeededError(ANTIGRAVITY_SIGN_IN_FIRST);
    }
    return { ...antigravityList(state.models, state.defaultModel), account: this.email() };
  }

  async startSession(options: DriverSessionOptions): Promise<DriverSession> {
    const { paths } = this;
    let models = readAntigravityState(paths)?.models ?? [];
    /** What this session itself lists. */
    let listed: readonly string[] = [];
    const defaultModel = (): string | undefined => defaultAmong(listed, readAntigravityState(paths)?.defaultModel);
    const chosen = modelName(options.model, models.map(({ id }) => id));

    const start = async (signal: AbortSignal): Promise<DriverSession> => {
      const auth = await this.wantedAuth();
      await this.prepare(auth);
      const ownServers = profileMcpServerNames(paths.geminiDir);
      const started = await this.start(auth, {
        ...options,
        model: chosen,
        mcpServers: options.mcpServers?.filter(({ id }) => !ownServers.has(id)),
        startSignal: options.startSignal ? AbortSignal.any([options.startSignal, signal]) : signal,
      }, {
        autoMode: 'auto',
        cancelOtherSessions: true,
        lateRequests: true,
        silenceLimitMs: SILENCE_LIMIT_MS,
        canReopen: (sessionId) => !antigravitySessionIsElsewhere(paths, sessionId, options.cwd),
        // It does not reliably begin on the account's default, and a reopened conversation keeps its model.
        defaultModel: (isReopened) => (isReopened ? undefined : defaultModel()),
        onModels: (offered) => {
          listed = offered.models.map(({ id }) => id);
          ({ models } = mergeSessionList({ models }, offered));
          const state = readAntigravityState(paths);
          if (state && JSON.stringify(state.models) !== JSON.stringify(models)) writeAntigravityState(paths, { ...state, models });
          this.options.onModels?.(antigravityList(models, defaultModel()));
        },
      });
      if (signal.aborted) {
        await started.stop();
        throw signal.reason;
      }
      if (!this.state()) {
        writeAntigravityState(paths, { signedIn: true, method: auth.method, models });
        this.options.onAuthChanged?.();
      }
      return started;
    };

    let session: DriverSession;
    try {
      session = await this.flows.withAccount(start);
    } catch (err) {
      throw this.explain(err);
    }
    return {
      ...session,
      sendTurn: async (...turn) => {
        try {
          return await session.sendTurn(...turn);
        } catch (err) {
          throw this.explain(err);
        }
      },
      setModel: async (model, choice) => {
        const name = modelName(model, listed) ?? defaultModel();
        if (name) await session.setModel?.(name, choice);
      },
    };
  }
}
