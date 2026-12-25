import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import type { DriverStatusRecord, SignInAnswer, SignInMethod } from '@goodvibes/contracts';
import {
  assertDriverModelCompatible,
  buildNonOwnerPartyEnv,
  foldersIn,
  isNonOwnerTurn,
  partitionWorkspaceBinds,
  ProgramNotInstalledError,
  ProgramSignInNeededError,
  resolveEffectiveTurnInputParty,
  resolveHarnessBinary,
  sessionAutonomyLevel,
  spawnExternalProgram,
  type AgentDriver,
  type DriverAuthFlowSnapshot,
  type DriverAuthStatus,
  type DriverBackgroundWork,
  type DriverModelList,
  type DriverSession,
  type DriverSessionOptions,
  type DriverUsageLimits,
  type DriverUsageWindow,
  type ProgramAccount,
  type ProgramInstaller,
  type ProgramRecordFolders,
  type StoredConversations,
} from '@goodvibes/driver-core';
import type { spawnContainedProcess } from '@goodvibes/sandbox';
import {
  checkClaudeAuthStatus,
  CLAUDE_SIGN_IN_METHODS,
  ClaudeAuthFlowManager,
  logoutClaudeAuth,
  resolveClaudeProfileDir,
  type ClaudeCommandRunner,
} from './auth.ts';
import {
  claudeStreamedLimit,
  claudeUsageLimits,
  probeClaudeCapabilities,
  type ClaudeCapabilitiesSnapshot,
} from './capabilities.ts';
import { claudeSubprocess, loadClaudeSdk, type ClaudeSpawnFn } from './claude-query.ts';
import { buildClaudeCodeEnv, claudeConfigDir } from './claude-settings.ts';
import { ClaudeConversation, normalizeClaudeModelId } from './conversation.ts';
import { claudeStoredConversations } from './history.ts';
import { SlowMcpServers } from './launch.ts';
import { claudeLaunch, type ClaudeLaunch } from './launch-arguments.ts';
import { claudeProjectsDir } from './memory-notes.ts';
import { claudeInstaller } from './updates.ts';

export {
  checkClaudeAuthStatus,
  CLAUDE_AUTH_METHODS,
  ClaudeAuthFlowManager,
  claudeSignInLink,
  logoutClaudeAuth,
  resolveClaudeProfileDir,
  type ClaudeAuthMethod,
  type ClaudeAuthSpawnFn,
  type ClaudeCommandRunner,
} from './auth.ts';
export {
  normalizeClaudeUsageLimits,
  probeClaudeCapabilities,
  type ClaudeAccountInfo,
  type ClaudeCapabilitiesSnapshot,
} from './capabilities.ts';
export { type ClaudeSpawnFn, type ClaudeSubprocessLike } from './claude-query.ts';
export { buildClaudeCodeEnv, claudeConfigDir } from './claude-settings.ts';
export { claudeCompaction } from './compaction.ts';
export { normalizeClaudeModelId } from './conversation.ts';
export { claudeInstaller, claudeUpdateWay } from './updates.ts';

export interface ClaudeCodeDriverOptions {
  readonly binaryPath?: string | undefined;
  readonly configDir?: string | undefined;
  readonly stateDir?: string | undefined;
  /** A managed policy that requires OS containment: the program is contained, or it does not start. */
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  readonly spawnImpl?: ClaudeSpawnFn | undefined;
  readonly spawnContainedImpl?: typeof spawnContainedProcess | undefined;
  readonly authRunImpl?: ClaudeCommandRunner | undefined;
  readonly onAuthChanged?: ((profileId?: string) => void) | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
  /** Launch arguments of an account, and at how many tokens it shortens a conversation. */
  readonly arguments?: readonly string[] | undefined;
  readonly compactAt?: number | undefined;
  /** `false` where a managed policy sets a highest level, which no launch argument may pass. */
  readonly mayLeaveLevel?: (() => boolean) | undefined;
}

const SIGNED_IN_KEPT_MS = 5 * 60_000;

/** The id of a conversation to reopen, trimmed; one that starts like an option is refused. */
export function normalizeClaudeResumeSessionId(raw: string): string | undefined {
  const cleaned = raw.trim();
  if (cleaned.startsWith('-')) {
    throw new Error(`Invalid Claude resumeSessionId "${raw}": session ID must not start with "-"`);
  }
  return cleaned || undefined;
}

/**
 * Claude Code: the user's own installed `claude` with its own sign-in, run through Anthropic's Agent
 * SDK. It starts with the user's own environment, contained only when a managed policy requires it,
 * says it was started by GoodVibes, and does not get the variables that would make it act as part of
 * the session GoodVibes was started from.
 */
export class ClaudeCodeAgentDriver implements AgentDriver {
  readonly id = 'claude-code' as const;
  readonly displayName = 'Claude Code CLI';
  readonly capabilities = {
    streaming: true,
    tools: true,
    steer: true,
    rollback: true,
    usageProbe: true,
  } as const;

  private readonly lastRateLimitWindowsByProfile = new Map<string, DriverUsageWindow[]>();
  /** The model a streamed "overage included" limit is about, as the last full check named it. */
  private readonly overageModels = new Map<string, string>();
  private readonly checks = new Map<string, Promise<ClaudeCapabilitiesSnapshot>>();
  private readonly slowServers = new SlowMcpServers();
  private readonly toldAboutServers = new Set<string>();
  private readonly stoppedWork = new Map<string, readonly DriverBackgroundWork[]>();
  private readonly authFlows: ClaudeAuthFlowManager;
  private signedInUntil = 0;
  private signInCheck: Promise<boolean> | undefined;
  readonly installer: ProgramInstaller | undefined;

  constructor(private readonly options: ClaudeCodeDriverOptions = {}) {
    if (!options.spawnImpl && process.env['GOODVIBES_TEST_ISOLATED'] !== '1') {
      this.installer = claudeInstaller({
        find: () => this.installedBinary() ?? undefined,
        env: () => buildClaudeCodeEnv(this.options.env ?? process.env, this.options.configDir),
      });
    }
    this.authFlows = new ClaudeAuthFlowManager({
      binaryPath: options.binaryPath,
      stateDir: options.stateDir,
      env: options.env,
      runImpl: options.authRunImpl,
      spawnImpl: options.spawnImpl,
      onChanged: (profileId) => {
        const key = profileId?.trim() || 'default';
        this.lastRateLimitWindowsByProfile.delete(key);
        this.forgetSignedIn();
        this.options.onAuthChanged?.(profileId);
      },
    });
  }

  private forgetSignedIn(): void {
    this.signedInUntil = 0;
    this.signInCheck = undefined;
    this.checks.clear();
  }

  private installedBinary(): string | null | undefined {
    const bin = this.options.binaryPath ?? 'claude';
    return this.options.spawnImpl ? bin : resolveHarnessBinary(bin, { env: this.options.env });
  }

  /** What Claude Code says about an account. Models and limits asked for at once come from one start of it. */
  private check(binaryPath: string, profileId: string | undefined): Promise<ClaudeCapabilitiesSnapshot> {
    const key = profileId?.trim() || 'default';
    const running = this.checks.get(key);
    if (running) return running;
    const check = probeClaudeCapabilities({
      binaryPath,
      claudeConfigDir: this.configDirForProfile(profileId, { create: false }),
      requireOsContainment: this.options.requireOsContainment,
      env: this.options.env,
      stateDir: this.options.stateDir,
      spawnImpl: this.options.spawnImpl,
      spawnContainedImpl: this.options.spawnContainedImpl,
    }).then((answer) => {
      if (answer.overageModel) this.overageModels.set(key, answer.overageModel);
      else if (answer.usage) this.overageModels.delete(key);
      return answer;
    }).finally(() => {
      if (this.checks.get(key) === check) this.checks.delete(key);
    });
    this.checks.set(key, check);
    return check;
  }

  /**
   * Whether Claude Code says it is signed in (default profile, the one the status reports). A
   * signed-in answer is kept for 5 minutes and callers share a running check; a signed-out answer
   * is never kept, so signing in shows at the next look.
   */
  private isSignedIn(): Promise<boolean> {
    if (Date.now() < this.signedInUntil) return Promise.resolve(true);
    if (this.signInCheck) return this.signInCheck;
    const check = this.authStatus().then((status) => status.loggedIn, () => false);
    this.signInCheck = check;
    void check.then((loggedIn) => {
      // A sign-in or sign-out since the check began makes its answer stale.
      if (this.signInCheck !== check) return;
      this.signInCheck = undefined;
      if (loggedIn) this.signedInUntil = Date.now() + SIGNED_IN_KEPT_MS;
    });
    return check;
  }

  private configDirForProfile(
    profileId?: string,
    options?: { readonly create?: boolean | undefined },
  ): string | undefined {
    return this.options.configDir ?? resolveClaudeProfileDir(this.options.stateDir, profileId, options);
  }

  recordFolders(opts?: { readonly profileId?: string | undefined }): ProgramRecordFolders {
    const { stateDir, env = process.env } = this.options;
    const own = claudeConfigDir(env, env['HOME'] ?? homedir());
    const profile = resolveClaudeProfileDir(stateDir, opts?.profileId ?? 'any', { create: false });
    return {
      account: this.configDirForProfile(opts?.profileId, { create: false }) ?? own,
      others: [own, ...(profile ? foldersIn(dirname(profile)) : [])],
    };
  }

  async authStatus(opts?: { readonly profileId?: string | undefined }): Promise<DriverAuthStatus> {
    return checkClaudeAuthStatus({
      binaryPath: this.options.binaryPath,
      claudeConfigDir: this.configDirForProfile(opts?.profileId, { create: false }),
      env: this.options.env,
      runImpl: this.options.authRunImpl,
    });
  }

  async startAuthLogin(opts?: Parameters<NonNullable<AgentDriver['startAuthLogin']>>[0]): Promise<DriverAuthFlowSnapshot> {
    this.forgetSignedIn();
    return this.authFlows.startLogin({
      method: opts?.method,
      profileId: opts?.profileId,
      claudeConfigDir: this.configDirForProfile(opts?.profileId),
      remote: opts?.remote,
      stopSessions: opts?.stopSessions,
    });
  }

  getAuthFlow(flowId: string): DriverAuthFlowSnapshot | undefined {
    return this.authFlows.getFlow(flowId);
  }

  async signInMethods(): Promise<readonly SignInMethod[]> {
    return CLAUDE_SIGN_IN_METHODS;
  }

  async answerAuthLogin(flowId: string, answer: SignInAnswer): Promise<DriverAuthFlowSnapshot> {
    return this.authFlows.submitCode(flowId, answer.kind === 'text' ? answer.text : '');
  }

  async cancelAuthLogin(flowId: string): Promise<boolean> {
    return this.authFlows.cancel(flowId);
  }

  async logoutAuth(
    opts?: Parameters<NonNullable<AgentDriver['logoutAuth']>>[0],
  ): Promise<{ readonly ok: boolean; readonly detail?: string | undefined }> {
    const profileKey = opts?.profileId?.trim() || 'default';
    this.lastRateLimitWindowsByProfile.delete(profileKey);
    this.forgetSignedIn();
    await opts?.stopSessions?.();
    try {
      return await logoutClaudeAuth({
        binaryPath: this.options.binaryPath,
        claudeConfigDir: this.configDirForProfile(opts?.profileId, { create: false }),
        env: this.options.env,
        runImpl: this.options.authRunImpl,
      });
    } finally {
      // A check that ran while signing out may have answered "signed in".
      this.forgetSignedIn();
    }
  }

  dispose(): void {
    void this.authFlows.dispose();
  }

  async probeStatus(): Promise<DriverStatusRecord> {
    const found = this.installedBinary();
    // Isolated tests never ask a real `claude`: only a given runner answers there.
    const mayAsk = Boolean(this.options.authRunImpl) || process.env['GOODVIBES_TEST_ISOLATED'] !== '1';
    const authenticated = found && mayAsk ? await this.isSignedIn() : false;
    return {
      id: 'claude-code',
      displayName: this.displayName,
      installed: Boolean(found),
      authenticated,
      ...(found ? { binaryPath: found } : {}),
      models: [],
      capabilities: this.capabilities,
    };
  }

  async probeModels(opts?: ProgramAccount): Promise<DriverModelList> {
    const found = this.installedBinary();
    if (!found) throw new Error('Claude Code is not installed.');
    const answer = await this.check(found, opts?.profileId);
    if (!answer.signedIn) throw new ProgramSignInNeededError('Claude Code is not signed in.');
    return { models: answer.models, options: answer.options, account: answer.account.email };
  }

  /** Read from Claude Code's own files, so Claude Code is not started for them. */
  async openConversations(opts: ProgramAccount): Promise<StoredConversations> {
    const configDir = this.configDirForProfile(opts.profileId, { create: false });
    const env = buildClaudeCodeEnv(this.options.env ?? process.env, configDir);
    if (!this.installedBinary() && !existsSync(claudeProjectsDir(env, process.cwd()))) {
      throw new ProgramNotInstalledError('Claude Code is not installed.');
    }
    return claudeStoredConversations(env);
  }

  async probeUsage(opts?: { readonly profileId?: string | undefined }): Promise<DriverUsageLimits> {
    const profileKey = opts?.profileId?.trim() || 'default';
    const found = this.installedBinary();
    if (found) {
      try {
        const { usage } = await this.check(found, opts?.profileId);
        if (usage?.available) return usage;
      } catch {
        // Fall through to cached partial windows if available
      }
    }
    const cachedWindows = this.lastRateLimitWindowsByProfile.get(profileKey) ?? [];
    if (cachedWindows.length > 0) return claudeUsageLimits(cachedWindows, { partial: true });
    return {
      driverId: 'claude-code',
      available: false,
      summary: found
        ? 'Quota updates stream automatically during Claude Code turns'
        : 'Claude Code CLI is not installed',
      windows: [],
    };
  }

  private noteLimit(profileKey: string, info: Readonly<Record<string, unknown>>): DriverUsageLimits | undefined {
    const entry = claudeStreamedLimit(info, this.overageModels.get(profileKey));
    if (!entry) return undefined;
    const known = this.lastRateLimitWindowsByProfile.get(profileKey) ?? [];
    const windows = known.some((window) => window.label === entry.label)
      ? known.map((window) => (window.label === entry.label ? entry : window))
      : [...known, entry];
    this.lastRateLimitWindowsByProfile.set(profileKey, windows);
    return claudeUsageLimits(windows, { partial: true });
  }

  private launch(): ClaudeLaunch | undefined {
    const { arguments: words = [], compactAt, mayLeaveLevel } = this.options;
    if (words.length === 0 && compactAt === undefined) return undefined;
    const launch = claudeLaunch(words, compactAt);
    return mayLeaveLevel?.() === false ? { ...launch, level: undefined } : launch;
  }

  async startSession(session: DriverSessionOptions): Promise<DriverSession> {
    assertDriverModelCompatible('claude-code', session.model);
    if (session.model) normalizeClaudeModelId(session.model);
    const resumeSessionId = session.resumeSessionId ? normalizeClaudeResumeSessionId(session.resumeSessionId) : undefined;
    const bin = this.options.binaryPath ?? resolveHarnessBinary('claude', { env: this.options.env }) ?? 'claude';
    const configDir = session.claudeConfigDir ?? this.configDirForProfile(session.profileId);
    const sourceEnv = this.options.env ?? process.env;
    const party = resolveEffectiveTurnInputParty(session.turnInputParty, sourceEnv);
    const env = buildClaudeCodeEnv(sourceEnv, configDir, buildNonOwnerPartyEnv(party, sourceEnv));
    const isNonOwnerSession = isNonOwnerTurn(party, env);
    const isReadOnlySession = isNonOwnerSession || sessionAutonomyLevel(session) === 'off';
    const spawnProgram: ClaudeSpawnFn = (cmd, opts) => claudeSubprocess(spawnExternalProgram([...cmd], {
      ...opts,
      driverId: 'claude-code',
      requireOsContainment: this.options.requireOsContainment,
      claudeConfigDir: configDir,
      workspaceRoots: partitionWorkspaceBinds(
        session.cwd,
        session.additionalWorkspaceRoots,
        session.readOnlyWorkspaceRoots,
        isReadOnlySession,
      ),
      extraRoBinds: session.attachmentsDir ? [session.attachmentsDir] : [],
      stateDir: this.options.stateDir,
      spawnContainedImpl: this.options.spawnContainedImpl,
    }));
    const profileKey = session.profileId?.trim() || 'default';
    return new ClaudeConversation({
      sdk: await loadClaudeSdk(),
      bin,
      env,
      spawn: this.options.spawnImpl ?? spawnProgram,
      session,
      resumeSessionId,
      isNonOwnerSession,
      launch: isNonOwnerSession ? undefined : this.launch(),
      extraRoots: partitionWorkspaceBinds(session.cwd, session.additionalWorkspaceRoots, session.readOnlyWorkspaceRoots).allAdditionalRoots,
      slowServers: this.slowServers,
      toldAboutServers: this.toldAboutServers,
      stoppedWork: this.stoppedWork,
      noteLimit: (info) => this.noteLimit(profileKey, info),
    });
  }
}
