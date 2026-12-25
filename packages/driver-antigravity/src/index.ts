/** Antigravity's `agy acp`, each account in a profile of its own. */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
  foldersIn,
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
  type ProgramRecordFolders,
} from '@goodvibes/driver-core';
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
import {
  ANTIGRAVITY_APP_DATA_NAME,
  bringProfileUpToDate,
  userConfigReadBinds,
  type AntigravityProfilePaths,
} from './profile.ts';
import { AntigravityReports } from './reports.ts';
import { AntigravityRunFolder, removeLeftRuns } from './run-folder.ts';
import { antigravitySessionIsElsewhere, removeAntigravitySession } from './session-files.ts';
import { AntigravityAuthFlowManager, type AntigravityAccountCheck } from './sign-in.ts';
import { antigravitySignInLine, checkAntigravityBrowserHelper } from './sign-in-link.ts';
import { antigravityDiskFull, watchAntigravityPrompt } from './turn-outcome.ts';
import { AntigravityUsage } from './usage.ts';
import { isAntigravityAtLeast, MIN_ANTIGRAVITY_ACP_VERSION, parseAntigravityVersion, type AntigravityVersion } from './version.ts';

export { isAntigravityAuthMethod } from './auth.ts';

export const ANTIGRAVITY_TESTING_NOTE =
  'Antigravity (agy) runtime is enabled; automated unit tests remain isolated behind local spawnImpl stubs.';

/** It unpacks itself when it starts, which takes some machines more than a minute. */
const START_LIMIT_MS = 90_000;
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
  if (id && /[/:]/.test(id)) throw new Error(`Refused to route "${wanted}" to Antigravity: it is a model of another service.`);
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
  readonly profileId?: string | undefined;
  readonly baseHome?: string | undefined;
  /** A managed policy that requires OS containment: the program is contained, or it does not start. */
  readonly requireOsContainment?: AcpDriverOptions['requireOsContainment'];
  readonly stateDir?: string | undefined;
  readonly spawnContainedImpl?: AcpDriverOptions['spawnContainedImpl'];
  readonly spawnImpl?: AcpSpawnFn | undefined;
  readonly readKey?: AntigravityKeyReader | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** What the user entered for the account. It counts before the machine's variables and the stored keys. */
  readonly account?: Partial<AntigravityAuthConfig> | undefined;
  /** The profile was signed in or out, or it turned out that it is not signed in. */
  readonly onAuthChanged?: ((profileId: string) => void) | undefined;
  readonly onModels?: ((list: DriverModelList, profileId: string) => void) | undefined;
}

/** The folder of an account, outside `~/.goodvibes`, which a contained program may not see. */
export function antigravityProfileFolder(baseHome: string, profileId: string): string {
  return resolveIsolatedHarnessProfileDir('antigravity', baseHome, profileId === 'default'
    ? 'default'
    : `p-${createHash('sha256').update(profileId).digest('hex').slice(0, 16)}`);
}

export class AntigravityAgentDriver implements AgentDriver {
  readonly id = 'antigravity' as const;
  readonly displayName = 'Antigravity (agy)';
  readonly e2eTestingPaused = false;
  readonly testingNote = ANTIGRAVITY_TESTING_NOTE;
  readonly capabilities = { streaming: true, tools: true, steer: true, rollback: false, usageProbe: true } as const;
  /** Absent with a stand-in, and where nothing may look for a real one. */
  readonly installer: ProgramInstaller | undefined;

  private readonly baseHome: string;
  private readonly flows: AntigravityAuthFlowManager;
  private readonly usages = new Map<string, AntigravityUsage>();
  /** The `agy` found last, for the runs that belong to a start. */
  private program: FoundProgram;
  private lastVersion: AntigravityVersion | undefined;

  constructor(private readonly options: AntigravityDriverOptions = {}) {
    this.baseHome = options.baseHome ?? process.env['GOODVIBES_HOME'] ?? join(homedir(), '.goodvibes', 'v4');
    this.program = { path: options.binaryPath ?? 'agy' };
    if (!options.spawnImpl && process.env['GOODVIBES_TEST_ISOLATED'] !== '1') {
      this.installer = new AntigravityInstaller({
        binary: this.program.path,
        copyDir: this.copyDir(),
        start: (argv, { cwd, env }) => this.run(argv, cwd, env),
      });
    }
    this.flows = new AntigravityAuthFlowManager({
      prepare: (profileId, auth) => this.prepare(profileId, auth),
      paths: (profileId) => this.paths(profileId),
      readKey: this.readKey,
      authFor: (method) => resolveAntigravityAuth(method, this.readKey, this.place({})),
      spawn: (paths, auth, cwd, isLogin) => {
        const env = { ...antigravityEnvironment(this.env, paths, auth), ...temporaryFolder(cwd) };
        // With a display it opens a browser instead of asking for the code.
        if (isLogin) {
          delete env['DISPLAY'];
          delete env['WAYLAND_DISPLAY'];
        }
        return this.run([this.program.path, ...this.acpArgs(paths), ...(isLogin ? ['--login'] : [])], cwd, env, [paths.geminiDir]);
      },
      readAccount: (check) => this.readAccount(check),
      onChanged: (profileId) => options.onAuthChanged?.(profileId),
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

  private profileId(given: string | undefined): string {
    return given?.trim() || this.options.profileId?.trim() || 'default';
  }

  private copyDir(): string {
    return resolveIsolatedHarnessProfileDir('antigravity', this.baseHome, 'program');
  }

  private paths(profileId: string): AntigravityProfilePaths {
    const profileDir = antigravityProfileFolder(this.baseHome, profileId);
    const geminiDir = join(profileDir, 'gemini');
    return { profileDir, geminiDir, appDataDir: join(geminiDir, ANTIGRAVITY_APP_DATA_NAME) };
  }

  recordFolders(opts?: { readonly profileId?: string | undefined }): ProgramRecordFolders {
    const home = homedir();
    const chosen = (this.env['ANTIGRAVITY_DATA_DIR'] ?? '').split(',').map((folder) => folder.trim()).filter(Boolean);
    const usual = ['antigravity', 'antigravity-cli', 'antigravity-ide', 'antigravity-backup'].map((name) => join(home, '.gemini', name));
    return {
      account: this.paths(this.profileId(opts?.profileId)).appDataDir,
      others: [
        ...foldersIn(dirname(antigravityProfileFolder(this.baseHome, 'default'))).map((profile) => join(profile, 'gemini', ANTIGRAVITY_APP_DATA_NAME)),
        ...(chosen.length > 0 ? chosen : [...usual, join(home, '.config', 'antigravity')]),
      ],
    };
  }

  private acpArgs(paths: AntigravityProfilePaths): readonly string[] {
    return ['acp', '--gemini-dir', paths.geminiDir, '--app-data-dir', ANTIGRAVITY_APP_DATA_NAME];
  }

  private readableFolders(): readonly string[] {
    return [...userConfigReadBinds(join(homedir(), '.gemini')), ...(this.program.isOwnCopy ? [this.copyDir()] : [])];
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
      extraRoBinds: this.readableFolders(),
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
  private async prepare(profileId: string, auth: AntigravityAuthConfig): Promise<AntigravityProfilePaths> {
    const found = await this.findProgram();
    if (!found) {
      throw new AntigravityError('Antigravity is not installed. Install it in the web app under Settings → Harnesses & Routing, or with /drivers in the terminal.');
    }
    if (found.problem) throw new AntigravityError(`The Antigravity at ${found.path} cannot be used. ${found.problem}`);
    const paths = this.paths(profileId);
    bringProfileUpToDate(paths, join(homedir(), '.gemini'));
    writeAntigravitySettings(paths, auth);
    removeLeftRuns(paths);
    if (!this.options.spawnImpl) await checkAntigravityBrowserHelper(antigravitySetupEnvironment(this.env), paths.profileDir);
    return paths;
  }

  /** The method the profile is set to, with the key or project it needs now. */
  private authOf(paths: AntigravityProfilePaths): Promise<AntigravityAuthConfig> {
    const { method = 'oauth-personal', ...place } = readAntigravitySettings(paths) ?? {};
    return resolveAntigravityAuth(this.options.account?.method ?? method, this.readKey, this.place(place));
  }

  private traits(paths: AntigravityProfilePaths): AcpAgentTraits {
    return {
      readsFilesThroughUs: true,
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
  private async start(
    paths: AntigravityProfilePaths,
    auth: AntigravityAuthConfig,
    session: DriverSessionOptions,
    extra: AcpDriverOptions,
  ): Promise<DriverSession> {
    const { requireOsContainment, stateDir, spawnImpl, spawnContainedImpl } = this.options;
    const logs = join(paths.appDataDir, 'log');
    const logFile = join(logs, `acp-server-goodvibes-${randomUUID()}.log`);
    mkdirSync(logs, { recursive: true, mode: 0o700 });
    const isContained = typeof requireOsContainment === 'function' ? requireOsContainment() : requireOsContainment === true;
    // A contained program has a temporary folder that goes with its container.
    const folder = spawnImpl || isContained ? undefined : new AntigravityRunFolder(paths);
    const removeFiles = (): void => {
      folder?.end();
      rmSync(logFile, { force: true });
    };
    const acp = new AcpAgentDriver({
      id: this.id,
      displayName: this.displayName,
      e2eTestingPaused: false,
      testingNote: ANTIGRAVITY_TESTING_NOTE,
      env: this.options.env,
      command: [this.program.path, ...this.acpArgs(paths), '--log-file', logFile],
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
      handshakeTimeoutMs: START_LIMIT_MS,
      signInFirst: auth.method,
      beforeFirstPrompt: (stopped) => profileMcpServersSettled(paths.geminiDir, logFile, stopped),
      exitError: (code) => antigravityDiskFull(code, logFile),
      ...extra,
      traits: this.traits(paths),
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
            removeFiles();
          }
        },
      };
    } catch (err) {
      removeFiles();
      throw err;
    }
  }

  /** What an error of `agy` means for the profile, and what the user is told. */
  private explain(err: unknown, profileId: string): unknown {
    if (isSignInNeeded(err)) {
      removeAntigravityState(this.paths(profileId));
      this.options.onAuthChanged?.(profileId);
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
    const paths = this.paths(check.profileId);
    const cwd = await mkdtemp(join(tmpdir(), 'gv-agy-account-'));
    // What the account's conversations have shown of the models stays known.
    let models = readAntigravityState(paths)?.models ?? [];
    let defaultModel: string | undefined;
    let conversation: string | undefined;
    try {
      const session = await this.start(paths, check.auth, { sessionId: 'account', cwd, startSignal: check.signal }, {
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
      removeAntigravitySession(paths, conversation, cwd);
      await rm(cwd, { recursive: true, force: true });
    }
  }

  private usage(profileId: string): AntigravityUsage {
    let usage = this.usages.get(profileId);
    if (!usage) {
      usage = new AntigravityUsage(this.paths(profileId), (args, { cwd, env }) => this.run([this.program.path, ...args], cwd, env), this.env);
      this.usages.set(profileId, usage);
    }
    return usage;
  }

  /** A sign-in that has worked, unless the user wants the account signed in by another method now. */
  private stateOf(paths: AntigravityProfilePaths): AntigravityState | undefined {
    const wanted = this.options.account?.method;
    const state = readAntigravityState(paths);
    return wanted === undefined || state?.method === wanted ? state : undefined;
  }

  private methodOf(profileId: string): AntigravityAuthMethod {
    const paths = this.paths(profileId);
    return this.options.account?.method ?? readAntigravitySettings(paths)?.method ?? readAntigravityState(paths)?.method ?? 'oauth-personal';
  }

  private emailOf(profileId: string): string | undefined {
    return usesGoogleAccount(this.methodOf(profileId)) ? this.usage(profileId).accountEmail() : undefined;
  }

  async authStatus(options?: { readonly profileId?: string | undefined }): Promise<DriverAuthStatus> {
    const profileId = this.profileId(options?.profileId);
    const loggedIn = this.stateOf(this.paths(profileId)) !== undefined;
    const email = loggedIn ? this.emailOf(profileId) : undefined;
    return { driverId: this.id, supported: true, loggedIn, ...(email ? { email } : {}) };
  }

  startAuthLogin(options?: Parameters<NonNullable<AgentDriver['startAuthLogin']>>[0]): Promise<DriverAuthFlowSnapshot> {
    return this.flows.startLogin({
      method: options?.method,
      profileId: this.profileId(options?.profileId),
      stopSessions: options?.stopSessions,
    });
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
      await this.flows.logout(this.profileId(options?.profileId), options?.stopSessions);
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
    const state = this.stateOf(this.paths(this.profileId(undefined)));
    return {
      id: this.id,
      displayName: this.displayName,
      installed: found !== undefined,
      authenticated: found !== undefined && state !== undefined,
      ...(found ? { binaryPath: found.path } : {}),
      ...(found?.version ? { version: found.version } : {}),
      e2eTestingPaused: false,
      testingNote: ANTIGRAVITY_TESTING_NOTE,
      models: state?.models.map(({ id }) => id) ?? [],
      capabilities: this.capabilities,
    };
  }

  async probeUsage(options?: { readonly profileId?: string | undefined }): Promise<DriverUsageLimits> {
    const profileId = this.profileId(options?.profileId);
    const found = await this.findProgram();
    if (!found) return { driverId: this.id, available: false, summary: 'Antigravity is not installed.', windows: [] };
    return this.usage(profileId).read(this.methodOf(profileId), parseAntigravityVersion(found.version) ?? this.lastVersion);
  }

  /** The models of the account. Only a wish to refresh starts the program for them. */
  async probeModels(options?: { readonly profileId?: string | undefined; readonly forceRefresh?: boolean | undefined }): Promise<DriverModelList> {
    const profileId = this.profileId(options?.profileId);
    const paths = this.paths(profileId);
    if (options?.forceRefresh) {
      const late = AbortSignal.timeout(START_LIMIT_MS);
      try {
        await this.flows.withProfile(profileId, async (signal) => {
          const auth = await this.authOf(paths);
          await this.prepare(profileId, auth);
          const account = await this.readAccount({ profileId, auth, signal: AbortSignal.any([signal, late]) });
          writeAntigravityState(paths, { signedIn: true, method: auth.method, ...account });
        });
      } catch (err) {
        if (late.aborted) throw new AntigravityError(`Antigravity did not list its models within ${START_LIMIT_MS / 1_000} seconds.`);
        const inner = innerError(err);
        if (inner instanceof AcpRequestError && inner.details && !isSignInNeeded(err)) throw new AntigravityError(inner.details);
        throw this.explain(err, profileId);
      }
    }
    const state = this.stateOf(paths);
    if (!state) {
      if (!await this.findProgram()) throw new AntigravityError('Antigravity is not installed.');
      throw new ProgramSignInNeededError(ANTIGRAVITY_SIGN_IN_FIRST);
    }
    return { ...antigravityList(state.models, state.defaultModel), account: this.emailOf(profileId) };
  }

  async startSession(options: DriverSessionOptions): Promise<DriverSession> {
    const profileId = this.profileId(options.profileId);
    const paths = this.paths(profileId);
    let models = readAntigravityState(paths)?.models ?? [];
    /** What this session itself lists. */
    let listed: readonly string[] = [];
    const defaultModel = (): string | undefined => defaultAmong(listed, readAntigravityState(paths)?.defaultModel);
    const chosen = modelName(options.model, models.map(({ id }) => id));

    const start = async (signal: AbortSignal): Promise<DriverSession> => {
      const auth = await this.authOf(paths);
      await this.prepare(profileId, auth);
      const ownServers = profileMcpServerNames(paths.geminiDir);
      const started = await this.start(paths, auth, {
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
          this.options.onModels?.(antigravityList(models, defaultModel()), profileId);
        },
      });
      if (signal.aborted) {
        await started.stop();
        throw signal.reason;
      }
      if (!this.stateOf(paths)) {
        writeAntigravityState(paths, { signedIn: true, method: auth.method, models });
        this.options.onAuthChanged?.(profileId);
      }
      return started;
    };

    let session: DriverSession;
    try {
      session = await this.flows.withProfile(profileId, start);
    } catch (err) {
      throw this.explain(err, profileId);
    }
    return {
      ...session,
      sendTurn: async (...turn) => {
        try {
          return await session.sendTurn(...turn);
        } catch (err) {
          throw this.explain(err, profileId);
        }
      },
      setModel: async (model, choice) => {
        const name = modelName(model, listed) ?? defaultModel();
        if (name) await session.setModel?.(name, choice);
      },
    };
  }
}
