import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import type { DriverStatusRecord, SignInAnswer, SignInMethod } from '@goodvibes/contracts';
import {
  assertDriverModelCompatible,
  buildNonOwnerPartyEnv,
  isNonOwnerTurn,
  partitionWorkspaceBinds,
  ProgramNotInstalledError,
  ProgramSignInNeededError,
  programToStart,
  resolveEffectiveTurnInputParty,
  resolveHarnessBinary,
  sessionAutonomyLevel,
  SharedQuestion,
  spawnExternalProgram,
  type AddedMessagesQuestion,
  type AgentDriver,
  type DriverAuthFlowSnapshot,
  type DriverAuthStatus,
  type DriverBackgroundWork,
  type DriverModelList,
  type DriverSession,
  type DriverSessionOptions,
  type DriverUsageLimits,
  type DriverUsageWindow,
  type ProgramInstaller,
  type ProgramQuestion,
  type ProgramRecordFolders,
  type StoredConversations,
} from '@goodvibes/driver-core';
import type { spawnContainedProcess } from '@goodvibes/sandbox';
import {
  checkClaudeAuthStatus,
  CLAUDE_SIGN_IN_METHODS,
  ClaudeAuthFlowManager,
  logoutClaudeAuth,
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
import { claudeStoredConversations, hasGoneOn } from './history.ts';
import { SlowMcpServers } from './launch.ts';
import { claudeLaunch, type ClaudeLaunch } from './launch-arguments.ts';
import type { CountPdfPages } from './prompt-content.ts';
import { claudeProjectsDir, findClaudeTranscript } from './memory-notes.ts';
import { claudeInstaller } from './updates.ts';

export {
  checkClaudeAuthStatus,
  CLAUDE_AUTH_METHODS,
  ClaudeAuthFlowManager,
  claudeSignInLink,
  logoutClaudeAuth,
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
  readonly onAuthChanged?: (() => void) | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
  /** Launch arguments of an account, and at how many tokens it shortens a conversation. */
  readonly arguments?: readonly string[] | undefined;
  readonly compactAt?: number | undefined;
  /** `false` where a managed policy sets a highest level, which no launch argument may pass. */
  readonly mayLeaveLevel?: (() => boolean) | undefined;
  /** Without it, a PDF that has to be opened to count its pages goes only by its path. */
  readonly countPdfPages?: CountPdfPages | undefined;
}

const SIGNED_IN_KEPT_MS = 5 * 60_000;
/** How long the list of programs waits for one of them. */
const SIGN_IN_WAIT_MS = 8_000;
/** How long the limits are waited for before what the replies said of them is shown. */
const USAGE_WAIT_MS = 25_000;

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

  private lastLimits: readonly DriverUsageWindow[] = [];
  /** The model a streamed "overage included" limit is about, as the last full check named it. */
  private overageModel: string | undefined;
  /** What Claude Code says about its account. Models and limits asked for at once come from one start of it. */
  private readonly capabilityCheck = new SharedQuestion((signal) => this.askForCapabilities(signal));
  private readonly slowServers = new SlowMcpServers();
  private readonly toldAboutServers = new Set<string>();
  private readonly stoppedWork = new Map<string, readonly DriverBackgroundWork[]>();
  private readonly staying = new Set<() => Promise<void>>();
  private readonly authFlows: ClaudeAuthFlowManager;
  private signedInUntil = 0;
  private readonly signInCheck = new SharedQuestion((signal) => this.askWhetherSignedIn(signal));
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
      onChanged: () => {
        this.lastLimits = [];
        this.forgetSignedIn();
        this.options.onAuthChanged?.();
      },
    });
  }

  private forgetSignedIn(): void {
    this.signedInUntil = 0;
    this.signInCheck.stop();
    this.capabilityCheck.stop();
  }

  private installedBinary(): string | null | undefined {
    const bin = this.options.binaryPath ?? 'claude';
    return this.options.spawnImpl ? bin : resolveHarnessBinary(bin, { env: this.options.env });
  }

  private async askForCapabilities(signal: AbortSignal): Promise<ClaudeCapabilitiesSnapshot> {
    const snapshot = await probeClaudeCapabilities({
      signal,
      binaryPath: this.installedBinary() ?? 'claude',
      claudeConfigDir: this.options.configDir,
      requireOsContainment: this.options.requireOsContainment,
      env: this.options.env,
      stateDir: this.options.stateDir,
      spawnImpl: this.options.spawnImpl,
      spawnContainedImpl: this.options.spawnContainedImpl,
    });
    if (snapshot.overageModel || snapshot.usage) this.overageModel = snapshot.overageModel;
    return snapshot;
  }

  /**
   * Whether Claude Code says it is signed in. A signed-in answer is kept for 5 minutes; a signed-out one
   * is not, so signing in shows at the next look. Undefined while Claude Code is still starting.
   */
  private async isSignedIn(): Promise<boolean | undefined> {
    if (Date.now() < this.signedInUntil) return true;
    return (await this.signInCheck.within(SIGN_IN_WAIT_MS))?.answer;
  }

  private async askWhetherSignedIn(signal: AbortSignal): Promise<boolean> {
    const { loggedIn } = await this.authStatus({ signal });
    // A sign-in or sign-out since the check began makes its answer stale.
    if (loggedIn && !signal.aborted) this.signedInUntil = Date.now() + SIGNED_IN_KEPT_MS;
    return loggedIn;
  }

  recordFolders(): ProgramRecordFolders {
    const { configDir, env = process.env } = this.options;
    const own = claudeConfigDir(env, env['HOME'] ?? homedir());
    return { account: configDir ?? own, others: [own] };
  }

  async authStatus({ signal }: ProgramQuestion = {}): Promise<DriverAuthStatus> {
    return checkClaudeAuthStatus({
      signal,
      binaryPath: this.options.binaryPath,
      claudeConfigDir: this.options.configDir,
      env: this.options.env,
      runImpl: this.options.authRunImpl,
    });
  }

  async startAuthLogin(opts?: Parameters<NonNullable<AgentDriver['startAuthLogin']>>[0]): Promise<DriverAuthFlowSnapshot> {
    this.forgetSignedIn();
    return this.authFlows.startLogin({
      method: opts?.method,
      claudeConfigDir: this.options.configDir,
      remote: opts?.remote,
      stopSessions: async () => {
        await opts?.stopSessions?.();
        await this.endStaying();
      },
    });
  }

  private async endStaying(): Promise<void> {
    await Promise.all([...this.staying].map((end) => end()));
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
    this.lastLimits = [];
    this.forgetSignedIn();
    await opts?.stopSessions?.();
    await this.endStaying();
    try {
      return await logoutClaudeAuth({
        binaryPath: this.options.binaryPath,
        claudeConfigDir: this.options.configDir,
        env: this.options.env,
        runImpl: this.options.authRunImpl,
      });
    } finally {
      // A check that ran while signing out may have answered "signed in".
      this.forgetSignedIn();
    }
  }

  dispose(): void {
    this.forgetSignedIn();
    void this.endStaying();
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
      authenticated: authenticated === true,
      ...(authenticated === undefined ? { signInUnknown: true } : {}),
      ...(found ? { binaryPath: found } : {}),
      models: [],
      capabilities: this.capabilities,
    };
  }

  async probeModels({ signal }: ProgramQuestion = {}): Promise<DriverModelList> {
    if (!this.installedBinary()) throw new Error('Claude Code is not installed.');
    const answer = await this.capabilityCheck.answered(signal);
    if (!answer.signedIn) throw new ProgramSignInNeededError('Claude Code is not signed in.');
    return { models: answer.models, options: answer.options, account: answer.account.email };
  }

  /** Read from Claude Code's own files, so Claude Code is not started for them. */
  async openConversations(): Promise<StoredConversations> {
    const env = buildClaudeCodeEnv(this.options.env ?? process.env, this.options.configDir);
    if (!this.installedBinary() && !existsSync(claudeProjectsDir(env, process.cwd()))) {
      throw new ProgramNotInstalledError('Claude Code is not installed.');
    }
    return claudeStoredConversations(env);
  }

  async mayHaveAdded({ cwd, left: { sessionId, headId }, known }: AddedMessagesQuestion): Promise<boolean> {
    // Behind a place the conversation has gone back to, nothing is part of it any more.
    if (headId !== undefined) return false;
    const env = buildClaudeCodeEnv(this.options.env ?? process.env, this.options.configDir);
    const transcript = await findClaudeTranscript(claudeProjectsDir(env, cwd), sessionId);
    return transcript !== undefined && hasGoneOn(transcript, known);
  }

  async probeUsage(): Promise<DriverUsageLimits> {
    const found = this.installedBinary();
    if (found) {
      try {
        const { usage } = await this.capabilityCheck.answered(AbortSignal.timeout(USAGE_WAIT_MS));
        if (usage?.available) return usage;
      } catch {
        // Fall through to cached partial windows if available
      }
    }
    if (this.lastLimits.length > 0) return claudeUsageLimits(this.lastLimits, { partial: true });
    return {
      driverId: 'claude-code',
      available: false,
      summary: found
        ? 'Quota updates stream automatically during Claude Code turns'
        : 'Claude Code CLI is not installed',
      windows: [],
    };
  }

  private noteLimit(info: Readonly<Record<string, unknown>>): DriverUsageLimits | undefined {
    const entry = claudeStreamedLimit(info, this.overageModel);
    if (!entry) return undefined;
    const known = this.lastLimits;
    this.lastLimits = known.some((window) => window.label === entry.label)
      ? known.map((window) => (window.label === entry.label ? entry : window))
      : [...known, entry];
    return claudeUsageLimits(this.lastLimits, { partial: true });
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
    const { spawnImpl, spawnContainedImpl } = this.options;
    const configDir = session.claudeConfigDir ?? this.options.configDir;
    const sourceEnv = this.options.env ?? process.env;
    const party = resolveEffectiveTurnInputParty(session.turnInputParty, sourceEnv);
    const env = buildClaudeCodeEnv(sourceEnv, configDir, buildNonOwnerPartyEnv(party, sourceEnv));
    const isNonOwnerSession = isNonOwnerTurn(party, env);
    const isReadOnlySession = isNonOwnerSession || sessionAutonomyLevel(session) === 'off';
    const spawnProgram: ClaudeSpawnFn = (cmd, opts) => claudeSubprocess(spawnExternalProgram([...cmd], {
      ...opts,
      driverId: 'claude-code',
      requireOsContainment: this.options.requireOsContainment,
      sessionId: session.sessionId,
      claudeConfigDir: configDir,
      workspaceRoots: partitionWorkspaceBinds(
        session.cwd,
        session.additionalWorkspaceRoots,
        session.readOnlyWorkspaceRoots,
        isReadOnlySession,
      ),
      extraRoBinds: session.attachmentsDir ? [session.attachmentsDir] : [],
      extraRwBinds: session.workingCopiesDir ? [session.workingCopiesDir] : [],
      stateDir: this.options.stateDir,
      spawnContainedImpl,
    }));
    return new ClaudeConversation({
      sdk: await loadClaudeSdk(),
      bin: () => programToStart('claude-code', 'claude', { ...this.options, isStandIn: Boolean(spawnImpl ?? spawnContainedImpl) }),
      env,
      spawn: spawnImpl ?? spawnProgram,
      session,
      resumeSessionId,
      isNonOwnerSession,
      launch: isNonOwnerSession ? undefined : this.launch(),
      extraRoots: partitionWorkspaceBinds(session.cwd, session.additionalWorkspaceRoots, session.readOnlyWorkspaceRoots).allAdditionalRoots,
      slowServers: this.slowServers,
      toldAboutServers: this.toldAboutServers,
      stoppedWork: this.stoppedWork,
      staying: this.staying,
      countPdfPages: this.options.countPdfPages,
      noteLimit: (info) => this.noteLimit(info),
    });
  }
}
