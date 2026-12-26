import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ApprovalAnswer, ApprovalQuestion, AttachmentRecord, DriverStatusRecord, RiskClass } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import {
  buildConciseHarnessAppendPrompt,
  buildNonOwnerPartyEnv,
  readOnlyFoldersNote,
  buildOpenCodeHarnessEnv,
  createStderrRingBuffer,
  drainStream,
  extractHarnessApprovalTargets,
  formatHandoffPrefix,
  hasHarnessWritePayload,
  isRateLimitOrQuotaError,
  openCodeDirs,
  partitionWorkspaceBinds,
  answerValues,
  askQuestions,
  questionRequest,
  resolveEffectiveHarnessRiskClass,
  resolveEffectiveTurnInputParty,
  resolveHarnessBinary,
  isFullAccessLevel,
  SteerNotPossibleError,
  SteerNotSentError,
  resolveSafeProbeCwd,
  ProgramNotInstalledError,
  readTaskList,
  sanitizeMcpServers,
  showTaskList,
  spawnExternalProgram,
  PROGRAM_STOP_GRACE_MS,
  isCompactCommand,
  backgroundWorkLabel,
  doneOrAborted,
  type AgentDriver,
  type DriverBackgroundWork,
  type DriverChoice,
  type DriverCommand,
  type DriverModelList,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnResult,
  type DriverTurnUsage,
  type DriverUsageLimits,
  type ProgramRecordFolders,
  type StoredConversations,
} from '@goodvibes/driver-core';
import {
  ContainmentUnavailableError,
  readBoundedJsonStrict,
  readBoundedTextStrict,
  stopChildGracefully,
  type spawnContainedProcess,
  type ContainedProcessHandle,
} from '@goodvibes/sandbox';
import { listOpenCodeCommands, openCodeCommandOf, openCodeLastModel } from './commands.ts';
import { joinGivenServer, type GivenServerConversation } from './given-mcp.ts';
import { checkGivenServer, givenServerBase, openCodeAuthorization, type GivenOpenCodeServer } from './given-server.ts';
import { OpenCodeChoices, readAgentOption, readOpenCodeOffer } from './model-options.ts';
import { openCodeToolOutput } from './tool-display.ts';
import { OpenCodeHelperSessions, openCodeSessionReader } from './helper-sessions.ts';
import { OpenCodeOwnReplies } from './own-replies.ts';
import { openCodeConversations, type RunningOpenCode } from './stored-conversations.ts';
import { watchReply } from './reply-watch.ts';
import { unrefTimer } from '@goodvibes/contracts';
import {
  addOpenCodeStepUsage,
  allocateLoopbackPort,
  answerOpenCodeRequest,
  assertLoopbackBaseUrl,
  buildOpenCodePermissionRules,
  discardBody,
  encodeOpenCodeDirectoryHeader,
  encodeSafePathSegment,
  extractOpenCodeRateLimitHeaders,
  forkOpenCodeSessionHttp,
  isOpenCodePortConflict,
  listOpenCodeModels,
  readOpenCodeCallInput,
  OPENCODE_STOP_CHECK_MS,
  OPENCODE_STOP_LIMIT_MS,
  openCodeParts,
  openCodeTurnFailure,
  pause,
  probeOpenCodeGeneration,
  requestOpenCode,
  sendOpenCodeReply,
  splitOpenCodeModel,
  steerOpenCodeSessionHttp,
  updateOpenCodePartTextState,
  type OpenCodeGeneration,
  type OpenCodePermissionRule,
  type OpenCodeServer,
  type OpenCodeSseStreamState,
} from './session-controls.ts';
import { giveSessionServers, withoutPlace } from './session-servers.ts';
import {
  createOpenCodeV2Session,
  listOpenCodeV2Models,
  openCodeV2Rules,
  openCodeV2Session,
  setOpenCodeV2Agent,
  type OpenCodeV2Rule,
} from './v2.ts';

export {
  allocateLoopbackPort,
  assertLoopbackBaseUrl,
  encodeOpenCodeDirectoryHeader,
  extractOpenCodeRateLimitHeaders,
  updateOpenCodePartTextState,
  type OpenCodeSseStreamState,
} from './session-controls.ts';

export { takeLeftServersAway } from './given-mcp.ts';

export type OpenCodeFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface OpenCodeDriverOptions {
  readonly binaryPath?: string | undefined;
  /** Optional already-running loopback HTTP server URL (for managed or test servers). */
  readonly baseUrl?: string | undefined;
  readonly password?: string | undefined;
  /** The user's own running server, which GoodVibes then uses in place of one it starts. */
  readonly server?: GivenOpenCodeServer | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** A managed policy that requires OS containment: the program is contained, or it does not start. */
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  /** Where running programs are recorded, so that the next daemon start can stop ones left behind. */
  readonly stateDir?: string | undefined;
  readonly fetchImpl?: OpenCodeFetchLike | undefined;
  readonly spawnContainedImpl?: typeof spawnContainedProcess | undefined;
}

const MAX_SSE_BUFFER_BYTES = 4 * 1024 * 1024;
/** Every program of this computer can reach a server GoodVibes starts. */
const MIN_PASSWORD_CHARS = 16;
/** A slow disk, or the first start after an update, can take this long. */
const OPENCODE_START_TIMEOUT_MS = 30_000;
/** A model probe has to be over, listing included, before the app that asked gives up after 30 seconds. */
const OPENCODE_PROBE_START_TIMEOUT_MS = 15_000;
/** A forced stop kills the server right after asking it to end. */
const FORCED_STOP_GRACE_MS = 10;
const EXIT_NOTICE_MS = 500;
/** OpenCode 1 says only when asked which helpers go on after a reply. */
const WORK_CHECK_MS = 5_000;
const MAX_HANDLED_PERMISSIONS = 2_048;
const MAX_OPENCODE_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_RESPONSE_JSON_BYTES = 8 * 1024 * 1024;
function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** The questions of a `question.asked` event; OpenCode takes a typed answer unless it says not to. */
function openCodeQuestions(request: Readonly<Record<string, unknown>>): ApprovalQuestion[] {
  const raw = Array.isArray(request['questions']) ? request['questions'] : [];
  return raw.map((entry, index) => {
    const item = asRecord(entry);
    const header = typeof item?.['header'] === 'string' && item['header'].trim() ? item['header'].trim() : undefined;
    const question = typeof item?.['question'] === 'string' && item['question'].trim()
      ? item['question'].trim()
      : header ?? `Question ${index + 1}`;
    const options = (Array.isArray(item?.['options']) ? item['options'] : []).map((value) => {
      const option = asRecord(value);
      const label = typeof option?.['label'] === 'string' ? option['label'] : '';
      const description = typeof option?.['description'] === 'string' ? option['description'] : undefined;
      return { label, ...(description ? { description } : {}) };
    });
    return {
      question,
      ...(header ? { header } : {}),
      options,
      multiSelect: item?.['multiple'] === true,
      allowText: item?.['custom'] !== false,
    };
  });
}

/** A new session takes its model as `{ id, providerID }`, and only with both. */
function createModel(model: string | undefined): { readonly model?: { readonly id: string; readonly providerID: string } } {
  if (!model) return {};
  const { providerID, modelID } = splitOpenCodeModel(model);
  return providerID ? { model: { id: modelID, providerID } } : {};
}

/** What one turn has been told about itself, by events and by the reply. */
interface OpenCodeTurnState {
  /** OpenCode's id of the message this turn started with; rewinding forks there. */
  userMessageId?: string;
  /** What the prompt was sent with; a steer is sent with the same. */
  promptedWith?: Readonly<Record<string, unknown>>;
  steered: boolean;
  readonly partTypes: Map<string, string>;
  readonly stepIds: Set<string>;
  usage?: DriverTurnUsage;
  error?: string;
  aborted: boolean;
}

export class OpenCodeAgentDriver implements AgentDriver {
  readonly id = 'opencode' as const;
  readonly displayName = 'OpenCode';
  readonly capabilities = {
    streaming: true,
    tools: true,
    steer: true,
    rollback: true,
    usageProbe: false,
  } as const;

  readonly signInHelp = 'Sign in to the model providers of OpenCode in a terminal: opencode auth login';

  private lastUsageLimits: DriverUsageLimits | undefined;

  constructor(private readonly options: OpenCodeDriverOptions = {}) {}

  /** OpenCode has nothing to ask; these are the limits its replies' headers last named. */
  async probeUsage(): Promise<DriverUsageLimits> {
    if (this.lastUsageLimits?.available) {
      return this.lastUsageLimits;
    }
    return {
      driverId: 'opencode',
      available: false,
      summary: 'OpenCode server did not advertise usage limits',
      windows: [],
    };
  }

  private get env(): Readonly<Record<string, string | undefined>> {
    return this.options.env ?? process.env;
  }

  /** For a server GoodVibes starts. One the user runs is never told the password of the machine's variable. */
  private ownPassword(): string {
    const { password } = this.options;
    if (password && password.length < MIN_PASSWORD_CHARS) {
      throw new Error(`OpenCode server password must be at least ${MIN_PASSWORD_CHARS} characters`);
    }
    const ofMachine = this.env['OPENCODE_SERVER_PASSWORD'];
    return password || (ofMachine && ofMachine.length >= MIN_PASSWORD_CHARS ? ofMachine : randomBytes(24).toString('base64url'));
  }

  recordFolders(): ProgramRecordFolders {
    const chosen = (this.env['OPENCODE_DATA_DIR'] ?? '').split(',').map((folder) => folder.trim()).filter(Boolean);
    const [account = openCodeDirs(this.env).data, ...others] = chosen;
    return { account, others };
  }

  async probeStatus(): Promise<DriverStatusRecord> {
    const bin = this.options.binaryPath ?? 'opencode';
    const isElsewhere = Boolean(this.options.server ?? this.options.baseUrl);
    const found = isElsewhere ? bin : resolveHarnessBinary(bin, { env: this.options.env });
    const hasLocalAuth = isElsewhere || existsSync(join(openCodeDirs(this.env).data, 'auth.json'));
    return {
      id: 'opencode',
      displayName: this.displayName,
      installed: Boolean(found),
      authenticated: Boolean(found) && hasLocalAuth,
      ...(found ? { binaryPath: found } : {}),
      models: [],
      capabilities: this.capabilities,
    };
  }

  async probeModels(): Promise<DriverModelList> {
    const { server, generation, close } = await this.openServer();
    try {
      return generation === 'v2'
        ? { models: await listOpenCodeV2Models(server, resolveSafeProbeCwd()), options: [] }
        : await readOpenCodeOffer(server);
    } finally {
      await close();
    }
  }

  async openConversations(): Promise<StoredConversations> {
    const { binaryPath, baseUrl, env, server } = this.options;
    if (!baseUrl && !server && !resolveHarnessBinary(binaryPath ?? 'opencode', { env })) {
      throw new ProgramNotInstalledError('OpenCode is not installed.');
    }
    return openCodeConversations(await this.openServer());
  }

  /** A server for requests that belong to no conversation: the user's own where there is one. */
  private async openServer(): Promise<RunningOpenCode> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    let baseClean: string;
    let password = this.options.password;
    let ephemeralProc: ContainedProcessHandle | null = null;
    let generation: OpenCodeGeneration | undefined;
    let childExited = false;
    const probeStreamAbort = new AbortController();
    const close = async (): Promise<void> => {
      probeStreamAbort.abort();
      if (ephemeralProc) {
        await stopChildGracefully(ephemeralProc, { graceMs: 250, forcedExitMs: 2_000 }).catch(() => {});
      }
    };
    try {
      if (this.options.server) {
        baseClean = givenServerBase(this.options.server.address);
        password = this.options.server.password;
      } else if (this.options.baseUrl) {
        baseClean = assertLoopbackBaseUrl(this.options.baseUrl);
      } else {
        const bin = this.options.binaryPath ?? resolveHarnessBinary('opencode', { env: this.options.env }) ?? 'opencode';
        const port = await allocateLoopbackPort();
        baseClean = `http://127.0.0.1:${port}`;
        password = this.ownPassword();
        const env = buildOpenCodeHarnessEnv(this.env, password);
        ephemeralProc = spawnExternalProgram([bin, 'serve', '--hostname', '127.0.0.1', '--port', String(port)], {
          cwd: resolveSafeProbeCwd(),
          env,
          driverId: 'opencode',
          requireOsContainment: this.options.requireOsContainment,
          stateDir: this.options.stateDir,
          spawnContainedImpl: this.options.spawnContainedImpl,
        });
        void drainStream(ephemeralProc.stdout, undefined, probeStreamAbort.signal);
        void drainStream(ephemeralProc.stderr, undefined, probeStreamAbort.signal);
        void ephemeralProc.exited.then(() => { childExited = true; }).catch(() => { childExited = true; });
        const deadline = Date.now() + OPENCODE_PROBE_START_TIMEOUT_MS;
        const probeAuth = openCodeAuthorization(password);
        while (Date.now() < deadline && !childExited) {
          try {
            generation = await probeOpenCodeGeneration({
              baseClean,
              fetchImpl,
              authorization: probeAuth,
              headers: {},
              timeoutMs: 500,
            });
          } catch (err) {
            if (isOpenCodePortConflict(err)) throw err;
          }
          if (generation) break;
          await new Promise<void>((r) => {
            const t = setTimeout(r, 100);
            unrefTimer(t);
          });
        }
        if (childExited) throw new Error('OpenCode ended while it was starting.');
        if (!generation) throw new Error('OpenCode did not answer.');
      }
      const headers: Record<string, string> = {
        accept: 'application/json',
        'user-agent': `GoodVibes/${GOODVIBES_VERSION}`,
        'x-goodvibes-client': 'goodvibes',
      };
      if (password) {
        headers['authorization'] = openCodeAuthorization(password);
      }
      const server = { baseClean, headers, fetchImpl };
      if (this.options.server) generation = await checkGivenServer(server);
      return { server, generation: generation ?? 'v1', hasEnded: () => childExited, close };
    } catch (err) {
      await close();
      throw err;
    }
  }

  async startSession(sessionOpts: DriverSessionOptions): Promise<DriverSession> {
    const effectiveParty = resolveEffectiveTurnInputParty(sessionOpts.turnInputParty, this.env);
    const effectiveSessionOpts: DriverSessionOptions =
      effectiveParty !== sessionOpts.turnInputParty
        ? { ...sessionOpts, turnInputParty: effectiveParty }
        : sessionOpts;
    const permPolicy = buildOpenCodePermissionRules(effectiveSessionOpts, this.env);
    const workspaceBinds = partitionWorkspaceBinds(
      sessionOpts.cwd,
      sessionOpts.additionalWorkspaceRoots,
      sessionOpts.readOnlyWorkspaceRoots,
      permPolicy.isReadOnly,
    );
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const { server: given } = this.options;
    const password = this.ownPassword();
    const authHeader = given ? given.password && openCodeAuthorization(given.password) : openCodeAuthorization(password);
    let proc: ContainedProcessHandle | null = null;
    /** GoodVibes has ended the server, or is about to. */
    let closed = false;
    let childExitedCode: number | null = null;
    const childExitAbort = new AbortController();
    const procStreamAbort = new AbortController();
    const stderrRing = createStderrRingBuffer();
    let baseUrl = given ? givenServerBase(given.address)
      : this.options.baseUrl ? assertLoopbackBaseUrl(this.options.baseUrl) : undefined;
    let baseClean = '';
    const encodedDirectoryHeader = encodeOpenCodeDirectoryHeader(sessionOpts.cwd);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(authHeader ? { authorization: authHeader } : {}),
      'x-opencode-directory': encodedDirectoryHeader,
      'user-agent': `GoodVibes/${GOODVIBES_VERSION}`,
      'x-goodvibes-client': 'goodvibes',
    };

    const assertChildAlive = (): void => {
      if (proc && childExitedCode !== null && !closed) {
        const tail = stderrRing.tail();
        throw new Error(`OpenCode server exited prematurely (code ${childExitedCode})${tail ? `: ${tail}` : ''}`);
      }
    };
    /** Ends the server with all it runs and waits until it is gone. A forced call shortens one that waits. */
    const endServer = async (isForced = false): Promise<void> => {
      closed = true;
      procStreamAbort.abort();
      if (proc) {
        await stopChildGracefully(proc, { graceMs: isForced ? FORCED_STOP_GRACE_MS : PROGRAM_STOP_GRACE_MS, forcedExitMs: 5_000 });
      }
      await inGiven?.leave();
      childExitAbort.abort();
    };

    let remoteSessionId: string;
    let encodedRemoteSessionId: string;
    let reopened = false;
    /** The MCP servers of GoodVibes that OpenCode has. */
    let serversTaken: readonly string[];
    let addingServers: Promise<readonly string[]> = Promise.resolve([]);
    /** A server given to us by URL is taken to be 1.x. */
    let generation: OpenCodeGeneration = 'v1';
    /** The conversation among the others in a server the user runs. */
    let inGiven: GivenServerConversation | undefined;
    const rules = (): readonly OpenCodePermissionRule[] => inGiven?.v1Rules() ?? permPolicy.permission;
    const v2Rules = (): readonly OpenCodeV2Rule[] => inGiven?.v2Rules() ?? openCodeV2Rules(permPolicy);
    try {
      if (!baseUrl) {
        const bin = this.options.binaryPath ?? resolveHarnessBinary('opencode', { env: this.options.env }) ?? 'opencode';
        const port = await allocateLoopbackPort();
        baseUrl = `http://127.0.0.1:${port}`;
        const partyEnv = buildNonOwnerPartyEnv(effectiveParty, {});
        // The user's own OpenCode configuration stays; the session's rules go with the session.
        const env = buildOpenCodeHarnessEnv(this.env, password, partyEnv);
        proc = spawnExternalProgram([bin, 'serve', '--hostname', '127.0.0.1', '--port', String(port)], {
          cwd: sessionOpts.cwd,
          env,
          driverId: 'opencode',
          requireOsContainment: this.options.requireOsContainment,
          sessionId: sessionOpts.sessionId,
          workspaceRoots: workspaceBinds,
          extraRoBinds: sessionOpts.attachmentsDir ? [sessionOpts.attachmentsDir] : undefined,
          extraRwBinds: sessionOpts.workingCopiesDir ? [sessionOpts.workingCopiesDir] : undefined,
          stdin: 'ignore',
          stateDir: this.options.stateDir,
          spawnContainedImpl: this.options.spawnContainedImpl,
        });
        void proc.exited.then(
          (code) => {
            childExitedCode = code;
            childExitAbort.abort();
          },
          () => {
            childExitedCode = -1;
            childExitAbort.abort();
          },
        );
        void drainStream(proc.stdout, stderrRing, procStreamAbort.signal);
        void drainStream(proc.stderr, stderrRing, procStreamAbort.signal);
      }

      baseClean = given ? baseUrl : assertLoopbackBaseUrl(baseUrl);
      // Stop ends a server that is still starting: every request made for the start gives up with it.
      const { startSignal } = sessionOpts;
      const startFetch: OpenCodeFetchLike = startSignal
        ? (url, init) => fetchImpl(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, startSignal]) : startSignal })
        : fetchImpl;

      if (given) generation = await checkGivenServer({ baseClean, headers, fetchImpl }, startSignal);
      // When we spawned `opencode serve`, wait until it names itself (with early child-exit detection)
      if (proc) {
        let ready: OpenCodeGeneration | undefined;
        let lastHealthErr: unknown;
        const deadline = Date.now() + OPENCODE_START_TIMEOUT_MS;
        while (Date.now() < deadline) {
          startSignal?.throwIfAborted();
          assertChildAlive();
          try {
            ready = await probeOpenCodeGeneration({
              baseClean,
              fetchImpl: startFetch,
              authorization: openCodeAuthorization(password),
              headers: { 'x-opencode-directory': encodedDirectoryHeader, 'user-agent': `GoodVibes/${GOODVIBES_VERSION}` },
              timeoutMs: 1_500,
            });
            if (ready) break;
          } catch (err) {
            lastHealthErr = err;
            if (isOpenCodePortConflict(err)) throw err;
          }
          await new Promise<void>((r) => {
            const t = setTimeout(r, 150);
            unrefTimer(t);
          });
        }
        assertChildAlive();
        if (!ready) {
          const last = lastHealthErr instanceof Error ? `: ${lastHealthErr.message}` : '';
          throw new Error(`OpenCode server did not start within ${OPENCODE_START_TIMEOUT_MS / 1000} seconds${last}`, {
            cause: lastHealthErr,
          });
        }
        generation = ready;
      }
      const servers = permPolicy.isNonOwner ? [] : sanitizeMcpServers(sessionOpts.mcpServers);
      const joinGiven = async (rulesBefore?: unknown): Promise<GivenServerConversation | undefined> => given && joinGivenServer({
        list: { server: { baseClean, headers, fetchImpl }, generation, directory: sessionOpts.cwd },
        conversationId: sessionOpts.sessionId,
        policy: permPolicy,
        stateDir: this.options.stateDir,
        servers,
        rulesBefore,
        signal: startSignal,
      });
      if (!given) {
        addingServers = giveSessionServers(
          { server: { baseClean, headers, fetchImpl: startFetch }, generation, directory: sessionOpts.cwd },
          servers,
          startSignal,
        );
        // A start that fails before it is waited for says why itself.
        addingServers.catch(() => {});
      }

      // Reopen the earlier conversation if the server still has it. It keeps the permission rules it
      // was made with, so this session's rules are put on it before it is used.
      const resumeId = sessionOpts.resumeSessionId;
      if (resumeId) {
        try {
          const route = generation === 'v2' ? '/api/session' : '/session';
          const resumeUrl = `${baseClean}${route}/${encodeSafePathSegment(resumeId, 'sessionId')}`;
          const found = await startFetch(resumeUrl, {
            method: 'GET',
            redirect: 'error',
            headers,
            signal: AbortSignal.timeout(15_000),
          });
          if (found.ok) {
            const foundRec = asRecord(await readBoundedJsonStrict(found, MAX_RESPONSE_JSON_BYTES, 'OpenCode session'));
            const session = asRecord(foundRec?.['data']) ?? foundRec;
            if (session?.['id'] === resumeId) {
              inGiven = await joinGiven(session[generation === 'v2' ? 'permissions' : 'permission']);
              const updated = await startFetch(resumeUrl, {
                method: 'PATCH',
                redirect: 'error',
                headers,
                body: JSON.stringify(generation === 'v2' ? { permissions: v2Rules() } : { permission: rules() }),
                signal: AbortSignal.timeout(15_000),
              });
              await updated.body?.cancel().catch(() => {});
              if (updated.ok && generation === 'v2' && (session['agent'] === 'plan') !== permPolicy.isReadOnly) {
                await setOpenCodeV2Agent({ baseClean, headers, fetchImpl: startFetch }, resumeId, permPolicy.isReadOnly ? 'plan' : 'build');
              }
              reopened = updated.ok;
            }
          } else {
            await found.body?.cancel().catch(() => {});
          }
        } catch {
          // Not reopened: a new conversation is made below, with the history as text.
        }
      }
      inGiven ??= await joinGiven();
      if (reopened && resumeId) {
        remoteSessionId = resumeId;
      } else if (generation === 'v2') {
        remoteSessionId = await createOpenCodeV2Session({ baseClean, headers, fetchImpl: startFetch }, {
          cwd: sessionOpts.cwd,
          title: `GoodVibes ${sessionOpts.sessionId}`,
          model: sessionOpts.model,
          isReadOnly: permPolicy.isReadOnly,
          rules: v2Rules(),
        });
      } else {
        const createResp = await startFetch(`${baseClean}/session`, {
          method: 'POST',
          redirect: 'error',
          headers,
          body: JSON.stringify({
            title: `GoodVibes ${sessionOpts.sessionId}`,
            permission: rules(),
            ...createModel(sessionOpts.model),
          }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!createResp.ok) {
          await createResp.body?.cancel().catch(() => {});
          throw new Error(`OpenCode session create failed: HTTP ${createResp.status}`);
        }
        const rawCreated = await readBoundedJsonStrict(createResp, MAX_RESPONSE_JSON_BYTES, 'OpenCode session create');
        const createdRec = asRecord(rawCreated);
        if (!createdRec) {
          throw new Error('OpenCode session create returned a non-object JSON response');
        }
        const createdDataRec = asRecord(createdRec['data']);
        const rawCreatedId = createdRec['id'];
        if (rawCreatedId !== undefined && typeof rawCreatedId !== 'string') {
          throw new Error('OpenCode session create returned a non-string session id');
        }
        const rawDataId = createdDataRec?.['id'];
        if (rawDataId !== undefined && typeof rawDataId !== 'string') {
          throw new Error('OpenCode session create returned a non-string session id');
        }
        remoteSessionId = rawCreatedId ?? rawDataId ?? sessionOpts.sessionId;
      }
      encodedRemoteSessionId = encodeSafePathSegment(remoteSessionId, 'sessionId');
      serversTaken = inGiven ? await inGiven.open(() => remoteSessionId, startSignal) : await addingServers;
    } catch (err) {
      void inGiven?.leave();
      if (proc) {
        await stopChildGracefully(proc, { graceMs: 250, forcedExitMs: 3_000 });
        proc = null;
      }
      procStreamAbort.abort();
      // NEVER swallow ContainmentUnavailableError or fail open past requireOsContainment!
      if (err instanceof ContainmentUnavailableError) {
        throw err;
      }
      const tail = stderrRing.tail();
      const message = err instanceof Error ? err.message : String(err);
      throw tail && !message.includes(tail) ? new Error(`${message}: ${tail}`, { cause: err }) : err;
    }

    const choices = new OpenCodeChoices(sessionOpts, {
      models: () => (generation === 'v2'
        ? listOpenCodeV2Models({ baseClean, headers, fetchImpl }, sessionOpts.cwd)
        : listOpenCodeModels({ baseClean, headers, fetchImpl })),
      agents: () => (generation === 'v2' ? Promise.resolve([]) : readAgentOption({ baseClean, headers, fetchImpl })),
    });
    let activeModel = sessionOpts.model;
    let completedTurns = 0;
    const helpers = new OpenCodeHelperSessions(
      () => remoteSessionId,
      openCodeSessionReader({ baseClean, headers, fetchImpl, route: generation === 'v2' ? '/api/session' : '/session' }),
    );
    const handledPermissions = new Set<string>();
    /** OpenCode's ids of the messages we sent; their parts are our own words. */
    const userMessageIds = new Set<string>();
    const ownReplies = new OpenCodeOwnReplies({
      server: { baseClean, headers, fetchImpl },
      sessionId: () => remoteSessionId,
      isShown: (id) => userMessageIds.has(id),
      stopReply: () => { void stopReply(); },
      session: sessionOpts,
    });
    /** Its replies that only sum up the conversation to shorten it, and whether each is finished. */
    const summaries = new Map<string, boolean>();
    let commands: readonly DriverCommand[] | undefined;
    const loadCommands = async (): Promise<readonly DriverCommand[]> => {
      commands = await listOpenCodeCommands({ baseClean, headers, fetchImpl }, generation, sessionOpts.cwd);
      return commands;
    };
    void loadCommands();
    const rewindPoints: Array<{ readonly messageId: string; nativeId: string; readonly completedBefore: number }> = reopened
      ? (sessionOpts.resumeTurns ?? []).map((turn) => ({ ...turn, completedBefore: 0 }))
      : [];
    let turnState: OpenCodeTurnState | null = null;
    let lastPromptedWith: OpenCodeTurnState['promptedWith'];
    /** What the next turn starts with: it has shown a reply OpenCode began by itself already. */
    let usedByOwnReply: DriverTurnUsage | undefined;
    /** Fails the running turn; set by each turn. */
    let abandonTurn: (error: Error) => void = () => {};

    const noteTurnError = (raw: unknown): void => {
      const rec = asRecord(raw);
      if (!rec || !turnState) return;
      const name = typeof rec['name'] === 'string' ? rec['name'] : 'UnknownError';
      if (name === 'MessageAbortedError') {
        turnState.aborted = true;
        return;
      }
      const message = asRecord(rec['data'])?.['message'];
      turnState.error = (typeof message === 'string' && message ? message : name).slice(0, 300);
    };
    /** One model request's numbers, counted once however often the part arrives. */
    const addStep = (partId: string, part: Record<string, unknown>, callbacks: DriverTurnCallbacks): void => {
      if (!turnState || turnState.stepIds.has(partId)) return;
      turnState.stepIds.add(partId);
      turnState.usage = addOpenCodeStepUsage(turnState.usage, part['tokens'], part['cost']);
      try { callbacks.onUsage?.(turnState.usage); } catch { /* isolate observer callback error */ }
    };

    /** Open questions by OpenCode's id, to close a card answered somewhere else. */
    const openQuestions = new Map<string, AbortController>();
    const handledQuestions = new Set<string>();
    /**
     * Puts the questions to the user as one card. `declined` when the user said no on it, undefined
     * when nobody could be asked, `closed` when there is nothing to send at all.
     */
    const askUser = async (
      requestId: string,
      questions: readonly ApprovalQuestion[],
      askingSessionId: string | undefined,
      callbacks: DriverTurnCallbacks,
      turnSignal: AbortSignal,
      /** Why the card is shown again. */
      reason?: string,
    ): Promise<readonly ApprovalAnswer[] | 'declined' | 'closed' | undefined> => {
      if (reason === undefined && handledQuestions.has(requestId)) return 'closed';
      handledQuestions.add(requestId);
      const elsewhere = new AbortController();
      openQuestions.set(requestId, elsewhere);
      const waiting = AbortSignal.any([turnSignal, elsewhere.signal]);
      const canAsk = !permPolicy.isNonOwner && !closed && Boolean(callbacks.onApprovalDetailed) && questions.length > 0;
      const answers = !canAsk
        ? undefined
        : await askQuestions(
          callbacks,
          questionRequest({
            callId: requestId,
            toolName: 'question',
            questions,
            ...helpers.askedBy(askingSessionId),
            reason,
          }),
          waiting,
        );
      openQuestions.delete(requestId);
      if (elsewhere.signal.aborted) return 'closed';
      if (turnSignal.aborted || closed) return undefined;
      return answers ?? (canAsk ? 'declined' : undefined);
    };
    const answerQuestion = async (
      request: Record<string, unknown>,
      callbacks: DriverTurnCallbacks,
      turnSignal: AbortSignal,
    ): Promise<void> => {
      const requestId = typeof request['id'] === 'string' ? request['id'] : '';
      if (!requestId) return;
      const encodedId = encodeSafePathSegment(requestId, 'questionId');
      const questions = openCodeQuestions(request);
      const askingSessionId = typeof request['sessionID'] === 'string' ? request['sessionID'] : undefined;
      await answerOpenCodeRequest({
        ask: (reason) => askUser(requestId, questions, askingSessionId, callbacks, turnSignal, reason),
        reply: async (answers) => {
          if (answers === 'closed') return undefined;
          const given = typeof answers === 'object' ? answers : undefined;
          return sendOpenCodeReply(
            fetchImpl,
            `${baseClean}/question/${encodedId}/${given ? 'reply' : 'reject'}`,
            'POST',
            headers,
            given && { answers: questions.map((q, i) => answerValues(q.options.map((o) => o.label), given[i])) },
          );
        },
        fromCard: (answers) => answers !== undefined,
        over: () => turnSignal.aborted || closed,
        abandon: (error) => abandonTurn(error),
      });
    };

    const parseOpenCodeSseStream = async (
      body: ReadableStream<Uint8Array>,
      callbacks: DriverTurnCallbacks,
      signal: AbortSignal,
      filterSessionId?: string,
      suppressDeltas?: () => boolean,
      approvalSignal?: AbortSignal,
      streamState?: OpenCodeSseStreamState,
      stopOnTerminal = true,
    ): Promise<{ readonly text: string; readonly sawTerminal: boolean; readonly truncated: boolean }> => {
      const reader = body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let droppingOversizedLine = false;
      let full = '';
      let sawTerminal = false;
      let outputTruncated = false;
      let shouldStop = false;
      const state: OpenCodeSseStreamState = streamState ?? {
        sawExplicitDelta: false,
        seenPartText: new Map<string, string>(),
        seenPartLen: new Map<string, number>(),
      };
      const seenPartLen = state.seenPartLen ?? new Map<string, number>();
      let cancelPromise: Promise<void> | null = null;
      const cancelReaderOnce = (): Promise<void> => {
        if (!cancelPromise) cancelPromise = reader.cancel().catch(() => {});
        return cancelPromise;
      };
      const onAbort = (): void => {
        void cancelReaderOnce();
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });

      const appendFull = (chunkText: string): void => {
        if (full.length + chunkText.length <= MAX_OPENCODE_OUTPUT_BYTES) {
          full += chunkText;
        } else if (!outputTruncated) {
          const rem = Math.max(0, MAX_OPENCODE_OUTPUT_BYTES - full.length);
          if (rem > 0) full += chunkText.slice(0, rem);
          outputTruncated = true;
        }
      };

      const asRec = (v: unknown): Record<string, unknown> | null =>
        v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
      const firstString = (...vals: readonly unknown[]): string | undefined => {
        for (const v of vals) {
          if (typeof v === 'string') return v;
        }
        return undefined;
      };
      const firstNonEmptyString = (...vals: readonly unknown[]): string | undefined => {
        for (const v of vals) {
          if (typeof v === 'string' && v.length > 0) return v;
        }
        return undefined;
      };
      const stringifySafeText = (v: unknown): string | undefined => {
        if (v === undefined || v === null) return undefined;
        if (typeof v === 'string') return v;
        if (typeof v === 'number' || typeof v === 'boolean') return String(v);
        try {
          return JSON.stringify(v);
        } catch {
          return String(v);
        }
      };

      const safeInvokeCallback = (fn: () => void): void => {
        try {
          fn();
        } catch {
          /* isolate observer callback errors from OpenCode SSE stream */
        }
      };

      const processSseLine = (rawLine: string): void => {
        const line = rawLine.replace(/\r$/, '');
        if (!line.startsWith('data:')) return;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') return;
        let parsedRaw: unknown;
        try {
          parsedRaw = JSON.parse(payload);
        } catch {
          return;
        }
        const parsedObj = asRec(parsedRaw);
        if (!parsedObj) return;
        // Support OpenCode `/global/event` `{ payload: { type, properties } }` wrapper as well as direct `/event` envelopes
        const unwrapped = asRec(parsedObj['payload']) ?? parsedObj;
        const evType = firstString(unwrapped['type']);
        const propsRec = asRec(unwrapped['properties']);
        const partRec = asRec(propsRec?.['part']);
        const infoRec = asRec(propsRec?.['info']);
        const stateRec = asRec(partRec?.['state']);
        const toolRec = asRec(unwrapped['tool']);
        const permRec = asRec(unwrapped['permission']);

        const evSession = firstString(
          unwrapped['sessionId'],
          unwrapped['sessionID'],
          propsRec?.['sessionID'],
          propsRec?.['sessionId'],
          partRec?.['sessionID'],
          infoRec?.['sessionID'],
        );
        // Fail closed on shared /event bus: only our session, and what its helpers ask.
        if (filterSessionId && evSession !== filterSessionId) {
          if (evType === 'question.replied' || evType === 'question.rejected') {
            const requestId = firstString(propsRec?.['requestID']);
            if (requestId) openQuestions.get(requestId)?.abort();
            return;
          }
          const asks = evType === 'permission.asked' || evType === 'permission.updated' || evType === 'question.asked';
          if (!asks || !evSession) return;
          if (!helpers.has(evSession)) {
            void helpers.isHelper(evSession).then((ours) => {
              if (ours) processSseLine(rawLine);
            }).catch(() => {});
            return;
          }
        }
        // Only `session.idle` signals session-level turn quiescence (never `message.completed`,
        // which fires mid-turn between assistant tool-call steps). On the background `/event`
        // bus (`stopOnTerminal === false`), keep listening until the POST completes so a stale
        // initial `session.idle` can never close the permission responder before the turn finishes.
        if (evType === 'session.idle') {
          sawTerminal = true;
          if (stopOnTerminal) {
            shouldStop = true;
          }
          return;
        }
        if (evType === 'session.error') {
          noteTurnError(propsRec?.['error']);
          return;
        }
        const sessionStatus = evType === 'session.status' ? asRec(propsRec?.['status']) : null;
        if (sessionStatus?.['type'] === 'retry') {
          const { attempt, message, next } = sessionStatus;
          try {
            callbacks.onRetry?.({
              attempt: typeof attempt === 'number' ? attempt : undefined,
              delayMs: typeof next === 'number' ? next - Date.now() : undefined,
              reason: typeof message === 'string' && message ? message : 'request failed',
            });
          } catch { /* isolate observer callback error */ }
          return;
        }
        // Parts carry no role; the message they belong to is announced before them.
        if (infoRec?.['role'] === 'user') {
          const id = firstNonEmptyString(infoRec['id']);
          if (id && !userMessageIds.has(id)) {
            userMessageIds.add(id);
            if (turnState && turnState.userMessageId === undefined) turnState.userMessageId = id;
          }
          return;
        }
        const summaryId = infoRec?.['summary'] === true ? firstNonEmptyString(infoRec['id']) : undefined;
        if (infoRec && summaryId) {
          const isFinished = asRec(infoRec['time'])?.['completed'] !== undefined;
          if (summaries.get(summaryId) === isFinished) return;
          summaries.set(summaryId, isFinished);
          safeInvokeCallback(() => { callbacks.onCompaction?.(isFinished ? infoRec['error'] ? 'failed' : 'done' : 'running'); });
          return;
        }
        const ofMessage = firstString(partRec?.['messageID'], propsRec?.['messageID']);
        if (partRec?.['role'] === 'user' || (ofMessage && userMessageIds.has(ofMessage))) return;
        if (ofMessage && summaries.has(ofMessage)) {
          const stepId = firstNonEmptyString(partRec?.['id']);
          if (partRec?.['type'] === 'step-finish' && stepId) addStep(stepId, partRec, callbacks);
          return;
        }

        const propField = firstString(propsRec?.['field']);
        if (evType === 'message.part.delta' && propField && propField !== 'text') return;
        const partId = firstNonEmptyString(partRec?.['id']);
        const partType = firstNonEmptyString(partRec?.['type']);
        if (partId && partType) turnState?.partTypes.set(partId, partType);
        if (partRec && partId && partType === 'step-finish') {
          addStep(partId, partRec, callbacks);
          return;
        }
        if (evType === 'message.part.delta' && turnState?.partTypes.get(firstString(propsRec?.['partID']) ?? '') === 'reasoning') {
          const thought = firstNonEmptyString(propsRec?.['delta']);
          if (thought && !suppressDeltas?.()) {
            safeInvokeCallback(() => {
              callbacks.onThinkingDelta?.(thought);
            });
          }
          return;
        }
        const explicitDelta = firstString(unwrapped['delta'], unwrapped['text'], propsRec?.['delta']) ?? '';
        let delta = explicitDelta;
        if (evType === 'message.part.delta' || explicitDelta.length > 0) {
          state.sawExplicitDelta = true;
        }
        if (partRec?.['type'] === 'text' && typeof partRec['text'] === 'string') {
          const partId = firstString(partRec['id']) ?? '__default__';
          const partDelta = updateOpenCodePartTextState(state, seenPartLen, partId, partRec['text'], Boolean(delta));
          if (!delta && partDelta) {
            delta = partDelta;
          }
        }
        if (delta && !suppressDeltas?.()) {
          appendFull(delta);
          safeInvokeCallback(() => {
            callbacks.onDelta(delta);
          });
        }
        if (partRec?.['type'] === 'tool') {
          const callId = firstNonEmptyString(partRec['callID'], partRec['id']);
          const toolName = withoutPlace(firstNonEmptyString(partRec['tool']) ?? 'opencode_tool');
          const st = firstNonEmptyString(stateRec?.['status']) ?? 'running';
          const helperSession = toolName === 'task' ? firstNonEmptyString(asRec(stateRec?.['metadata'])?.['sessionId']) : undefined;
          if (helperSession) {
            ownReplies.noteHelper(helperSession, { name: firstNonEmptyString(asRec(stateRec?.['input'])?.['description']), callId });
          }
          if (toolName === 'todowrite') {
            const steps = readTaskList(asRecord(stateRec?.['input'])?.['todos']);
            if (steps && st === 'completed') safeInvokeCallback(() => { showTaskList(callbacks, 'tasks', steps); });
          } else if (callId) {
            if (st === 'completed' || st === 'done') {
              const rawOutput = stringifySafeText(stateRec?.['output']);
              safeInvokeCallback(() => {
                callbacks.onToolResult(callId, 'done', rawOutput?.slice(0, 200), undefined, openCodeToolOutput(toolName, stateRec, rawOutput, sessionOpts.cwd));
              });
            } else if (st === 'error' || st === 'failed') {
              const rawErr = stringifySafeText(stateRec?.['error']) ?? stringifySafeText(stateRec?.['output']) ?? 'Tool error';
              const errText = rawErr.slice(0, 200);
              safeInvokeCallback(() => {
                callbacks.onToolResult(callId, 'error', errText, errText, { kind: 'text', text: rawErr });
              });
            } else {
              const rawTitle = firstNonEmptyString(stateRec?.['title']) ?? `OpenCode ${toolName}`;
              safeInvokeCallback(() => { callbacks.onMcpCall?.(callId, { toolName, arguments: stateRec?.['input'] }); });
              safeInvokeCallback(() => {
                callbacks.onToolCall({
                  callId,
                  toolName,
                  label: rawTitle,
                  status: 'running',
                  startedAt: Date.now(),
                });
              });
            }
          }
        }
        if (toolRec) {
          const toolName = firstNonEmptyString(toolRec['name']);
          const callId = firstNonEmptyString(toolRec['id']) ?? (toolName ? `oc_${Date.now()}` : undefined);
          const rawDetail = stringifySafeText(toolRec['detail']);
          const toolStatus = firstString(toolRec['status']);
          if (callId && (toolStatus === 'done' || toolStatus === 'error')) {
            const errText = toolStatus === 'error'
              ? stringifySafeText(toolRec['error']) ?? rawDetail ?? 'Tool error'
              : undefined;
            safeInvokeCallback(() => {
              callbacks.onToolResult(callId, toolStatus, rawDetail, errText);
            });
          } else if (callId && toolName) {
            safeInvokeCallback(() => {
              callbacks.onToolCall({
                callId,
                toolName,
                label: `OpenCode ${toolName}`,
                status: 'running',
                startedAt: Date.now(),
              });
            });
          }
        }

        // Support real OpenCode `permission.updated` / `permission.asked` events AND legacy `ev.permission` envelopes
        if (evType === 'question.asked') {
          void answerQuestion(propsRec ?? {}, callbacks, approvalSignal ?? signal).catch(() => {});
          return;
        }
        if (evType === 'question.replied' || evType === 'question.rejected') {
          const requestId = firstString(propsRec?.['requestID']);
          if (requestId) openQuestions.get(requestId)?.abort();
          return;
        }
        const isPropPerm = evType === 'permission.updated' || evType === 'permission.asked';
        const permId = isPropPerm
          ? firstNonEmptyString(propsRec?.['id'], propsRec?.['permissionID'], propsRec?.['requestID'])
          : firstNonEmptyString(permRec?.['id']);
        if (permId && !handledPermissions.has(permId)) {
          if (handledPermissions.size >= MAX_HANDLED_PERMISSIONS) {
            const oldest = handledPermissions.values().next().value;
            if (oldest !== undefined) handledPermissions.delete(oldest);
          }
          handledPermissions.add(permId);
          const permSourceObj = isPropPerm ? (propsRec ?? {}) : (permRec ?? {});
          const rawToolField = isPropPerm
            ? firstNonEmptyString(propsRec?.['toolName'], propsRec?.['tool'])
            : firstNonEmptyString(permRec?.['toolName']);
          const askedFor = isPropPerm ? firstNonEmptyString(propsRec?.['permission'], propsRec?.['type']) : undefined;
          const rawPermTypeField = askedFor === undefined ? undefined : withoutPlace(askedFor);
          const permTokens = isPropPerm
            ? [propsRec?.['permission'], propsRec?.['type']]
                .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
                .map((v) => v.trim().toLowerCase())
            : [];
          const rawToolLower = (rawToolField ?? '').trim().toLowerCase();
          const isMcpTool =
            rawToolLower.startsWith('mcp__')
            || rawToolLower.startsWith('mcp:')
            || rawToolLower.startsWith('mcp/');
          const isPermissionsKind =
            permTokens.some((t) => t === 'external_directory' || t === 'permission' || t === 'permissions')
            || rawToolLower === 'external_directory'
            || rawToolLower === 'permissions';
          const isExplicitWriteType = permTokens.some((t) =>
            /^(?:edit|write|patch|delete|remove|move|rename|create|mkdir|apply_patch|file_write|file_edit|file_change|notebook_edit)$/.test(t),
          );
          const isExplicitNetworkType = permTokens.some((t) =>
            /^(?:fetch|webfetch|web_fetch|websearch|web_search|network|http|https)$/.test(t),
          );
          const OPENCODE_BUILTIN_SHELL_RE =
            /^(?:bash|sh|shell|exec|execute|command|terminal|run_command|execute_command|command[_-]?exec(?:ution)?)$/;
          // Evaluate `isPermissionsKind` and explicit write/network types BEFORE `isShellTool`,
          // and match built-in shell tools strictly (anchored allowlist, never `mcp__*` or arbitrary substrings).
          const isShellTool =
            !isPermissionsKind
            && !isExplicitWriteType
            && !isExplicitNetworkType
            && !isMcpTool
            && (
              (permTokens.length > 0 && permTokens.some((t) => OPENCODE_BUILTIN_SHELL_RE.test(t)))
              || (permTokens.length === 0 && OPENCODE_BUILTIN_SHELL_RE.test(rawToolLower))
            );
          // For `external_directory` / permission events, prefer `permission`/`type` as `toolName`
          // so content-search tool names (`grep`, `rg`) never cause `pattern`/`patterns` to be skipped.
          const permToolName = isPropPerm
            ? (
              isPermissionsKind
                ? (rawPermTypeField ?? rawToolField ?? 'external_directory')
                : (rawToolField ?? rawPermTypeField ?? 'opencode_action')
            )
            : (rawToolField ?? 'opencode_action');
          const lowerTool = permToolName.toLowerCase();
          const isReadOnlyTool = /^(?:read|read_file|glob|grep|ls|list|list_dir|find)$/.test(lowerTool);
          const isReadOnlyType = permTokens.length === 0 || permTokens.every((t) => /^(?:read|read_file|glob|grep|ls|list|list_dir|find)$/.test(t));
          const isReadOnly = !isPermissionsKind && isReadOnlyTool && isReadOnlyType;
          const isNetworkTool =
            !isPermissionsKind
            && !isExplicitWriteType
            && (
              isExplicitNetworkType
              || /^(?:fetch|webfetch|web_fetch|websearch|web_search)$/.test(rawToolLower)
            );
          const baseRiskClass: 'exec' | 'write' | 'network' | 'read' =
            isPermissionsKind || isExplicitWriteType
              ? 'write'
              : isShellTool
                ? 'exec'
                : isNetworkTool
                  ? 'network'
                  : isReadOnly
                    ? 'read'
                    : 'write';
          let patternUnverifiableReason: string | undefined;
          if (isPropPerm && propsRec) {
            if ('patterns' in propsRec && propsRec['patterns'] !== undefined) {
              if (!Array.isArray(propsRec['patterns'])) {
                patternUnverifiableReason = `Malformed non-array "patterns" in ${permToolName} permission payload`;
              } else {
                for (let pi = 0; pi < propsRec['patterns'].length; pi += 1) {
                  const entry = propsRec['patterns'][pi];
                  if (typeof entry !== 'string' || !entry.trim()) {
                    patternUnverifiableReason = `Malformed or empty "patterns[${pi}]" (${entry === null ? 'null' : typeof entry}) in ${permToolName} permission payload`;
                    break;
                  }
                }
              }
            }
            if (!patternUnverifiableReason && 'pattern' in propsRec && propsRec['pattern'] !== undefined) {
              if (typeof propsRec['pattern'] !== 'string' || !propsRec['pattern'].trim()) {
                patternUnverifiableReason = `Malformed or empty "pattern" (${propsRec['pattern'] === null ? 'null' : typeof propsRec['pattern']}) in ${permToolName} permission payload`;
              }
            }
          }
          const pluralPatterns = isPropPerm && Array.isArray(propsRec?.['patterns'])
            ? propsRec['patterns'].filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map((p) => p.trim())
            : [];
          const singularPattern = isPropPerm && typeof propsRec?.['pattern'] === 'string' && propsRec['pattern'].trim()
            ? propsRec['pattern'].trim()
            : undefined;
          const allPatterns: string[] = [];
          if (singularPattern) allPatterns.push(singularPattern);
          for (const pat of pluralPatterns) {
            if (!allPatterns.includes(pat)) allPatterns.push(pat);
          }
          // Pass each shell pattern as an independent entry in `rawInput.commands` AND join
          // display/primary command with `\n` (NEVER `&&`) so `#` comments or unclosed quotes
          // in one pattern can NEVER swallow subsequent patterns and blind policy shell AST rails.
          const patternCmd = isPropPerm && isShellTool && allPatterns.length > 0
            ? (allPatterns.length === 1 ? allPatterns[0] : allPatterns.join('\n'))
            : undefined;
          let effectivePermSourceObj: Record<string, unknown> = permSourceObj;
          if (isPropPerm && isShellTool && allPatterns.length > 0) {
            const existingCmds = permSourceObj['commands'];
            if (existingCmds === undefined) {
              effectivePermSourceObj = { ...permSourceObj, commands: [...allPatterns] };
            } else if (Array.isArray(existingCmds)) {
              effectivePermSourceObj = { ...permSourceObj, commands: [...existingCmds, ...allPatterns] };
            }
          }
          const shellPatternSet = new Set<string>(isShellTool ? allPatterns : []);
          const extracted = extractHarnessApprovalTargets({
            toolName: permToolName,
            riskClass: baseRiskClass,
            command: patternCmd,
            rawInput: effectivePermSourceObj,
          });
          const permCommand = extracted.primaryCommand;
          const unverifiableReason = patternUnverifiableReason ?? extracted.unverifiableReason;
          const permPaths: string[] = extracted.targetPaths.filter((p) => !isShellTool || !shellPatternSet.has(p));
          // For `permission.asked`/`permission.updated` non-shell events (and unconditionally for `external_directory`
          // / permissions kind), always include `pattern` / `patterns` as target paths so `reachesProductPastGate`
          // evaluates them even when paired with a content-search tool name like `grep`/`rg`.
          if ((isPropPerm && !isShellTool) || isPermissionsKind) {
            for (const pat of allPatterns) {
              if (!permPaths.includes(pat)) permPaths.push(pat);
            }
          }
          const permSummary = isPropPerm
            ? (rawPermTypeField ?? permToolName)
            : (firstNonEmptyString(permRec?.['summary']) ?? permToolName);
          // For the tool of an MCP server OpenCode only names the tool and says `*`: the card shows what the call was given.
          const isAboutWholeTool = allPatterns.length > 0 && allPatterns.every((pattern) => pattern === '*');
          // The card shows what OpenCode asks about, one pattern per line.
          const shown = isAboutWholeTool ? []
            : allPatterns.length > 0
              ? allPatterns
              : permCommand ? [permCommand] : permPaths;
          // Preserve monotonic risk escalation: NEVER downgrade 'write'/'network'/'admin' to 'exec'
          // when a command field is also present, and always promote write-bearing payloads to 'write'.
          const carriesWritePayload = hasHarnessWritePayload(permSourceObj);
          const riskClass: RiskClass = resolveEffectiveHarnessRiskClass(
            baseRiskClass,
            extracted.commands.length > 0,
            carriesWritePayload,
          );
          const permAbortSignal = approvalSignal ?? signal;
          const approvalKind: 'command' | 'file-change' | 'permissions' | 'tool' =
            isPermissionsKind
              ? 'permissions'
              : riskClass === 'exec'
                ? 'command'
                : (riskClass === 'write' && (permPaths.length > 0 || carriesWritePayload))
                  ? 'file-change'
                  : 'tool';
          const approvalReq = {
            callId: permId,
            toolName: permToolName,
            riskClass,
            kind: approvalKind,
            summary: permSummary,
            ...(shown.length > 0
              ? {
                detail: shown.join('\n'),
                detailKind: isShellTool
                  ? 'command' as const
                  : isPermissionsKind ? 'permissions' as const : permPaths.length > 0 ? 'files' as const : 'input' as const,
              }
              : {}),
            ...(permCommand ? { command: permCommand } : {}),
            ...(permPaths.length > 0 ? { targetPaths: permPaths } : {}),
            rawInput: extracted.normalizedRawInput ?? effectivePermSourceObj,
            ...(unverifiableReason ? { unverifiableReason } : {}),
            // OpenCode keeps "always" for the whole project, so there is no answer for the session only.
            scopes: ['once', 'workspace'] as const,
            signal: permAbortSignal,
            ...helpers.askedBy(evSession),
          };
          // OpenCode 2 takes the answer under the session that asked.
          const answerSessionId = evSession && helpers.has(evSession)
            ? encodeSafePathSegment(evSession, 'sessionId')
            : encodedRemoteSessionId;
          // Dispatch permission approval & response asynchronously so SSE `readLoop` NEVER stalls!
          const decide = async (reason: string | undefined) => {
            let decision: 'once' | 'always' | 'reject' = 'reject';
            let fromCard = false;
            const hardDenyReadOnly =
              permPolicy.isNonOwner && (riskClass !== 'read' || Boolean(unverifiableReason));
            if (!permPolicy.isNonOwner && isFullAccessLevel(permPolicy.level)) {
              // The level allows whatever OpenCode still asks about.
              decision = 'once';
            } else if (!hardDenyReadOnly && !permAbortSignal.aborted && !closed) {
              const input = isAboutWholeTool
                ? await readOpenCodeCallInput({ baseClean, headers, fetchImpl }, evSession ?? remoteSessionId, propsRec?.['tool'], permAbortSignal)
                : undefined;
              const card = {
                ...approvalReq,
                ...(input ? { detail: JSON.stringify(input, null, 2), detailKind: 'input' as const } : {}),
                ...(reason ? { reason } : {}),
              };
              try {
                if (callbacks.onApprovalDetailed) {
                  const res = await callbacks.onApprovalDetailed(card, permAbortSignal);
                  decision = !res.approved ? 'reject' : res.scope === 'workspace' ? 'always' : 'once';
                } else {
                  decision = await callbacks.onApproval(card, permAbortSignal) ? 'once' : 'reject';
                }
                fromCard = true;
              } catch {
                decision = 'reject';
              }
            }
            // Fence post-await allow against turn completion/abort or session close
            if (permAbortSignal.aborted || closed) {
              decision = 'reject';
            }
            return { decision, fromCard };
          };
          let encodedPermId: string;
          try {
            encodedPermId = encodeSafePathSegment(permId, 'permissionId');
          } catch {
            return;
          }
          const path = generation === 'v2'
            ? `/api/session/${answerSessionId}/permission/${encodedPermId}/reply`
            : `/permission/${encodedPermId}/reply`;
          void answerOpenCodeRequest({
            ask: decide,
            reply: ({ decision }) => sendOpenCodeReply(
              fetchImpl,
              `${baseClean}${path}`,
              'POST',
              headers,
              generation === 'v2' ? { decision } : { reply: decision },
            ),
            fromCard: (answer) => answer.fromCard,
            over: () => permAbortSignal.aborted || closed,
            abandon: (error) => abandonTurn(error),
          });
        }
      };

      const feedText = (decoded: string): void => {
        let offset = 0;
        while (offset < decoded.length && !signal.aborted && !shouldStop) {
          const nl = decoded.indexOf('\n', offset);
          if (droppingOversizedLine) {
            if (nl === -1) {
              offset = decoded.length;
              break;
            }
            droppingOversizedLine = false;
            offset = nl + 1;
            continue;
          }
          const segEnd = nl === -1 ? decoded.length : nl;
          const segLen = segEnd - offset;
          if (buf.length + segLen > MAX_SSE_BUFFER_BYTES) {
            // Unconditional per-line cap: drop any oversized line regardless of `\n` position in chunk
            buf = '';
            if (nl === -1) {
              droppingOversizedLine = true;
              offset = decoded.length;
            } else {
              offset = nl + 1;
            }
            continue;
          }
          if (nl === -1) {
            buf += decoded.slice(offset);
            offset = decoded.length;
          } else {
            const line = buf ? `${buf}${decoded.slice(offset, nl)}` : decoded.slice(offset, nl);
            buf = '';
            offset = nl + 1;
            processSseLine(line);
          }
        }
      };

      try {
        while (!signal.aborted && !shouldStop) {
          let chunk: Awaited<ReturnType<typeof reader.read>>;
          try {
            chunk = await reader.read();
          } catch (readErr) {
            if (signal.aborted) break;
            throw readErr;
          }
          if (signal.aborted) break;
          if (chunk.done) {
            const tail = decoder.decode();
            if (tail) feedText(tail);
            if (!droppingOversizedLine && buf.length > 0 && !shouldStop) {
              if (buf.length <= MAX_SSE_BUFFER_BYTES) {
                processSseLine(buf);
              }
              buf = '';
            }
            break;
          }
          if (!chunk.value) continue;
          feedText(decoder.decode(chunk.value, { stream: true }));
        }
      } finally {
        signal.removeEventListener('abort', onAbort);
        await cancelReaderOnce();
        reader.releaseLock();
      }
      return { text: full, sawTerminal, truncated: outputTruncated };
    };

    const appendSystem = buildConciseHarnessAppendPrompt({
      cwd: sessionOpts.cwd,
      ...(serversTaken.length > 0 ? { mcpServerIds: serversTaken } : {}),
      // At Off, OpenCode's plan agent says what may be done.
      extraNote: permPolicy.isNonOwner
        ?'Read-only session: inspect files only; do not modify files or run mutating commands.'
        : readOnlyFoldersNote(sessionOpts.readOnlyWorkspaceRoots),
    });
    let handoffPrefix = reopened ? '' : formatHandoffPrefix(sessionOpts);
    let startedAnew = !reopened && sessionOpts.resumeSessionId !== undefined;
    let turnInFlight = false;
    /** OpenCode 1: true once the running turn's message is on its way, false if the turn ended before. */
    let messageSent = Promise.withResolvers<boolean>();
    let activeTurnInterruptFn: (() => void) | null = null;
    const sessionAbort = new AbortController();
    let stopPromise: Promise<void> | null = null;
    let pendingStop: Promise<void> | null = null;
    const server: OpenCodeServer = { baseClean, headers, fetchImpl };

    /** OpenCode 1: the sessions that work on something, or undefined when its answer does not say. */
    const askForWork = async (signal?: AbortSignal): Promise<readonly string[] | undefined> => {
      const resp = await requestOpenCode(server, 'GET', '/session/status', { signal });
      if (!resp.ok) {
        await discardBody(resp);
        return undefined;
      }
      const statuses = asRecord(await readBoundedJsonStrict(resp, MAX_RESPONSE_JSON_BYTES, 'OpenCode session status').catch(() => null));
      if (!statuses) return undefined;
      return Object.keys(statuses).filter((id) => {
        const type = asRecord(statuses[id])?.['type'];
        return type === 'busy' || type === 'retry';
      });
    };
    const sessionsAtWork = async (signal?: AbortSignal): Promise<readonly string[]> => (await askForWork(signal)) ?? [];
    const isReplyAtWork = async (signal: AbortSignal): Promise<boolean | undefined> =>
      (await askForWork(signal))?.includes(remoteSessionId);

    /** Stops the running reply of OpenCode 1 and waits until it has ended. One that does not ends with the server. */
    const stopReply = (): Promise<void> => {
      if (childExitAbort.signal.aborted) return Promise.resolve();
      if (pendingStop) return pendingStop;
      const limit = AbortSignal.any([AbortSignal.timeout(OPENCODE_STOP_LIMIT_MS), childExitAbort.signal]);
      const stop = (async () => {
        try {
          await discardBody(await requestOpenCode(server, 'POST', `/session/${encodedRemoteSessionId}/abort`, { signal: limit }));
          // Nothing waits for the end of a reply once its session is closed.
          while (!closed && (await sessionsAtWork(limit)).includes(remoteSessionId)) {
            await doneOrAborted(pause(OPENCODE_STOP_CHECK_MS), limit);
          }
        } catch {
          await endServer();
        }
      })().finally(() => {
        if (pendingStop === stop) pendingStop = null;
      });
      pendingStop = stop;
      return stop;
    };

    const readSession = openCodeSessionReader({ baseClean, headers, fetchImpl, route: '/session' });
    /** What went on after the last reply, as OpenCode 1 said when it was last asked. */
    let work: readonly DriverBackgroundWork[] = [];
    let workTimer: ReturnType<typeof setTimeout> | undefined;
    const readWork = async (): Promise<readonly DriverBackgroundWork[]> => {
      const found = await Promise.all((await sessionsAtWork()).map(async (id): Promise<DriverBackgroundWork> => {
        const known = work.find((entry) => entry.id === id);
        if (known) return known;
        return id === remoteSessionId
          ? { id, kind: 'task', label: backgroundWorkLabel(undefined, 'a reply to finished work', '') }
          : { id, kind: 'subagent', label: backgroundWorkLabel((await readSession(id))?.title, 'helper', '') };
      }));
      if (turnInFlight) return found;
      const isSame = found.length === work.length && found.every(({ id }) => work.some((entry) => entry.id === id));
      work = found;
      if (!isSame) {
        try { sessionOpts.onBackgroundWork?.(); } catch { /* isolate observer callback error */ }
      }
      return found;
    };
    /** Keeps `work` as it is in OpenCode, for as long as something goes on. */
    const followWork = async (wasAtWork = false): Promise<void> => {
      clearTimeout(workTimer);
      const isOver = (): boolean => closed || turnInFlight || childExitAbort.signal.aborted;
      if (isOver()) return;
      const before = work;
      let found = await readWork().catch(() => []);
      if (isOver()) return;
      // A helper that has just ended can still have to report.
      if (found.length === 0 && !wasAtWork) {
        ownReplies.close();
        return;
      }
      const known = [...before, ...found].filter(({ kind }) => kind === 'subagent');
      for (const { id, label } of known) ownReplies.noteHelper(id, { name: label });
      if (sessionOpts.onOwnTurn && !ownReplies.isFollowing) {
        await ownReplies.follow();
        found = await readWork().catch(() => []);
        if (isOver()) return;
      }
      const isReplying = found.some(({ id }) => id === remoteSessionId);
      if (isReplying || known.some((helper) => !found.some(({ id }) => id === helper.id))) {
        await ownReplies.catchUp(isReplying).catch(() => {});
        if (isOver()) return;
      }
      clearTimeout(workTimer);
      workTimer = setTimeout(() => { void followWork(found.length > 0); }, WORK_CHECK_MS);
      unrefTimer(workTimer);
    };

    if (generation === 'v2') {
      return openCodeV2Session({
        server,
        sessionOpts,
        remoteSessionId,
        reopened,
        choices,
        commands: () => commands,
        loadCommands,
        serverExited: childExitAbort.signal,
        assertServerAlive: assertChildAlive,
        stopServer: endServer,
        ...(inGiven ? { beforeTurn: inGiven.ensure.bind(inGiven) } : {}),
        systemAppend: appendSystem,
        handoffPrefix,
        startedAnew,
        helpers,
        askUser,
        closeQuestion: (requestId) => openQuestions.get(requestId)?.abort(),
        // 2.x's request, handed to the path that judges 1.x's `permission.asked`.
        answerPermission: async (properties, callbacks, signal, abandon) => {
          abandonTurn = abandon;
          const asked = new Response(`data: ${JSON.stringify({ type: 'permission.asked', properties })}\n\n`);
          if (asked.body) await parseOpenCodeSseStream(asked.body, callbacks, signal, undefined, undefined, signal);
        },
      });
    }

    const showOwnReply = async (
      callbacks: DriverTurnCallbacks,
      signal: AbortSignal,
    ): Promise<DriverTurnResult & { readonly failure?: Error }> => {
      if (turnInFlight) throw new Error(`OpenCode session "${sessionOpts.sessionId}" already has a turn in flight`);
      const done = new AbortController();
      const interrupted = new AbortController();
      const failed = new AbortController();
      // Not the end of the server: what it wrote before is shown all the same.
      const stopped = AbortSignal.any([signal, interrupted.signal, sessionAbort.signal, failed.signal]);
      const ended = new AbortController();
      const own = signal.aborted ? undefined : ownReplies.take(AbortSignal.any([stopped, ended.signal]));
      if (!own) return { content: '', cancelled: signal.aborted };
      turnInFlight = true;
      clearTimeout(workTimer);
      messageSent = Promise.withResolvers<boolean>();
      messageSent.resolve(true);
      const state: OpenCodeTurnState = {
        steered: false,
        partTypes: new Map(),
        stepIds: new Set(),
        aborted: false,
        ...(lastPromptedWith ? { promptedWith: lastPromptedWith } : {}),
      };
      turnState = state;
      const completedBefore = completedTurns;
      const endWatch = watchReply({
        isAtWork: isReplyAtWork,
        hasBegun: () => true,
        onDone: () => ended.abort(),
        onSilent: (error) => failed.abort(error),
      });
      abandonTurn = (error) => failed.abort(error);
      const interrupt = (): void => interrupted.abort();
      activeTurnInterruptFn = interrupt;
      const onStopped = (): void => {
        if (!childExitAbort.signal.aborted) void stopReply();
      };
      stopped.addEventListener('abort', onStopped, { once: true });
      try {
        const asking = AbortSignal.any([stopped, childExitAbort.signal, done.signal]);
        const { text: content } = await parseOpenCodeSseStream(own.events, callbacks, stopped, remoteSessionId, undefined, asking, undefined, false);
        const usage = state.usage ? { usage: state.usage } : {};
        if (failed.signal.reason instanceof Error) return { content, cancelled: false, failure: failed.signal.reason, ...usage };
        if (stopped.aborted || state.aborted) return { content, cancelled: true, ...usage };
        if (state.error) return { content, cancelled: false, failure: openCodeTurnFailure(state.error), ...usage };
        if (!own.isOver() && !ended.signal.aborted) {
          assertChildAlive();
          const failure = new Error('OpenCode closed the connection its reply came through. The rest of it is missing here.');
          return { content, cancelled: false, failure, ...usage };
        }
        completedTurns += 1;
        return { content, cancelled: false, ...usage };
      } finally {
        endWatch();
        if (activeTurnInterruptFn === interrupt) activeTurnInterruptFn = null;
        stopped.removeEventListener('abort', onStopped);
        done.abort();
        if (pendingStop) await pendingStop;
        if (callbacks.userMessageId && state.userMessageId) {
          rewindPoints.push({ messageId: callbacks.userMessageId, nativeId: state.userMessageId, completedBefore });
        }
        turnState = null;
        turnInFlight = false;
        helpers.clear();
      }
    };

    const session: DriverSession = {
      driverId: 'opencode',
      sessionId: sessionOpts.sessionId,
      isAlive: () => !closed && !childExitAbort.signal.aborted,
      commands: () => commands,
      resumeState: () => ({ sessionId: remoteSessionId, turns: rewindPoints }),
      // A helper can go on after the reply that started it. OpenCode names the sessions at work.
      hasBackgroundWork: async () => !closed
        && (ownReplies.hasReply || (!childExitAbort.signal.aborted && (await readWork()).length > 0)),
      backgroundWork: () => (childExitAbort.signal.aborted ? [] : work),
      showOwnTurn: async (callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        try { callbacks.onPromptSent?.(); } catch { /* isolate observer callback error */ }
        try {
          const { failure, ...reply } = await showOwnReply(callbacks, signal);
          if (failure) throw failure;
          return reply;
        } finally {
          void followWork(true);
        }
      },
      sendTurn: async (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        if (closed) {
          throw new Error(`OpenCode session "${sessionOpts.sessionId}" is already closed`);
        }
        if (turnInFlight) {
          throw new Error(`OpenCode session "${sessionOpts.sessionId}" already has a turn in flight`);
        }
        if (signal.aborted) {
          return { content: '', cancelled: true };
        }
        if (typeof sessionOpts.maxTurns === 'number' && sessionOpts.maxTurns > 0 && completedTurns >= sessionOpts.maxTurns) {
          throw new Error(`OpenCode session reached maxTurns limit (${sessionOpts.maxTurns})`);
        }
        turnInFlight = true;
        messageSent = Promise.withResolvers<boolean>();
        if (pendingStop) {
          await pendingStop;
          if (closed || signal.aborted) {
            turnInFlight = false;
            messageSent.resolve(false);
            if (closed) throw new Error(`OpenCode session "${sessionOpts.sessionId}" is already closed`);
            return { content: '', cancelled: true };
          }
        }
        ownReplies.close();
        const state: OpenCodeTurnState = {
          steered: false,
          partTypes: new Map(),
          stepIds: new Set(),
          aborted: false,
          ...(usedByOwnReply ? { usage: usedByOwnReply } : {}),
        };
        usedByOwnReply = undefined;
        turnState = state;
        const completedBefore = completedTurns;
        const turnDoneAbort = new AbortController();
        const turnInterruptAbort = new AbortController();
        const eventStreamAbort = new AbortController();
        /** Aborted with the error the turn ends with: OpenCode is silent, or asks something nobody can answer. */
        const turnFailedAbort = new AbortController();
        /** Aborted when OpenCode is done and its answer never came. */
        const turnOverAbort = new AbortController();
        const endWatch = watchReply({
          isAtWork: isReplyAtWork,
          hasBegun: () => state.userMessageId !== undefined,
          onDone: () => turnOverAbort.abort(),
          onSilent: (error) => turnFailedAbort.abort(error),
        });
        abandonTurn = (error) => turnFailedAbort.abort(error);
        const combinedSignal = AbortSignal.any([
          signal,
          turnInterruptAbort.signal,
          sessionAbort.signal,
          childExitAbort.signal,
          turnFailedAbort.signal,
        ]);
        const onDirectInterrupt = (): void => {
          turnDoneAbort.abort();
          eventStreamAbort.abort();
          turnInterruptAbort.abort();
        };
        activeTurnInterruptFn = onDirectInterrupt;
        const onOuterAbort = (): void => {
          turnDoneAbort.abort();
          eventStreamAbort.abort();
          if (!childExitAbort.signal.aborted) {
            void stopReply();
          }
        };
        if (combinedSignal.aborted) {
          onOuterAbort();
        } else {
          combinedSignal.addEventListener('abort', onOuterAbort, { once: true });
        }
        let streamedFromEventBus = '';
        let eventBusOutputTruncated = false;
        let postSseActive = false;
        let eventBusReadySettled = false;
        let resolveEventBusReady!: () => void;
        const eventBusReady = new Promise<void>((r) => {
          resolveEventBusReady = r;
        });
        let eventBusReadyTimer: ReturnType<typeof setTimeout> | null = null;
        const markEventBusReady = (): void => {
          if (eventBusReadySettled) return;
          eventBusReadySettled = true;
          if (eventBusReadyTimer) {
            clearTimeout(eventBusReadyTimer);
            eventBusReadyTimer = null;
          }
          resolveEventBusReady();
        };
        eventBusReadyTimer = setTimeout(markEventBusReady, 2_000);
        unrefTimer(eventBusReadyTimer);
        if (combinedSignal.aborted) {
          markEventBusReady();
        } else {
          combinedSignal.addEventListener('abort', markEventBusReady, { once: true });
        }
        const eventBusStreamState: {
          sawExplicitDelta: boolean;
          readonly seenPartText: Map<string, string>;
          readonly seenPartLen: Map<string, number>;
        } = {
          sawExplicitDelta: false,
          seenPartText: new Map<string, string>(),
          seenPartLen: new Map<string, number>(),
        };
        /** Listens as long as the turn lasts: what OpenCode asks the user comes only this way. */
        const startEventBus = async (): Promise<void> => {
          try {
            let attempt = 0;
            let consecutiveErrors = 0;
            while (!eventStreamAbort.signal.aborted) {
              if (attempt > 0) {
                const backoffStep = Math.min(consecutiveErrors > 0 ? consecutiveErrors : attempt, 5);
                const delayMs = Math.min(1_000, 50 * (2 ** Math.max(0, backoffStep - 1)));
                await new Promise<void>((r) => {
                  const onSleepAbort = (): void => {
                    clearTimeout(t);
                    r();
                  };
                  const t = setTimeout(() => {
                    eventStreamAbort.signal.removeEventListener('abort', onSleepAbort);
                    r();
                  }, delayMs);
                  unrefTimer(t);
                  eventStreamAbort.signal.addEventListener('abort', onSleepAbort, { once: true });
                });
                if (eventStreamAbort.signal.aborted) return;
              }
              const currentAttempt = attempt;
              attempt += 1;
              try {
                // Bun would end a stream that is quiet for five minutes.
                const request: RequestInit & { readonly timeout: false } = {
                  method: 'GET',
                  timeout: false,
                  redirect: 'error',
                  headers: {
                    ...(authHeader ? { authorization: authHeader } : {}),
                    accept: 'text/event-stream',
                    'x-opencode-directory': encodedDirectoryHeader,
                    'user-agent': `GoodVibes/${GOODVIBES_VERSION}`,
                    'x-goodvibes-client': 'goodvibes',
                  },
                  signal: eventStreamAbort.signal,
                };
                const evResp = await fetchImpl(`${baseClean}/event`, request);
                if (currentAttempt === 0) markEventBusReady();
                if (evResp.ok && evResp.body && (evResp.headers.get('content-type') ?? '').includes('text/event-stream')) {
                  consecutiveErrors = 0;
                  const streamRes = await parseOpenCodeSseStream(
                    evResp.body,
                    callbacks,
                    eventStreamAbort.signal,
                    remoteSessionId,
                    () => postSseActive,
                    turnDoneAbort.signal,
                    eventBusStreamState,
                    false,
                  );
                  if (streamRes.truncated) eventBusOutputTruncated = true;
                  if (streamRes.text) {
                    if (streamedFromEventBus.length + streamRes.text.length <= MAX_OPENCODE_OUTPUT_BYTES) {
                      streamedFromEventBus += streamRes.text;
                    } else {
                      const rem = Math.max(0, MAX_OPENCODE_OUTPUT_BYTES - streamedFromEventBus.length);
                      if (rem > 0) streamedFromEventBus += streamRes.text.slice(0, rem);
                      eventBusOutputTruncated = true;
                    }
                  }
                  // It ended while the message is still being answered: open it again.
                  continue;
                }
                await evResp.body?.cancel().catch(() => {});
                // Permanently unsupported /event endpoint (404/405/501) or auth rejection (401/403)
                if (
                  evResp.status === 404
                  || evResp.status === 405
                  || evResp.status === 501
                  || evResp.status === 401
                  || evResp.status === 403
                ) {
                  return;
                }
                // Transient non-200 (e.g. 502/503/504/429) or non-SSE glitch: reconnect with backoff
                consecutiveErrors += 1;
              } catch {
                if (currentAttempt === 0) markEventBusReady();
                if (eventStreamAbort.signal.aborted) return;
                consecutiveErrors += 1;
              }
            }
          } finally {
            markEventBusReady();
          }
        };
        const eventBusPromise = startEventBus();
        // Due again if OpenCode does not take the message that carries it.
        const sentPrefix = handoffPrefix;
        const noteNotTaken = (): void => {
          // OpenCode has announced the message under an id of its own: it is stored.
          if (state.userMessageId !== undefined) return;
          handoffPrefix = sentPrefix;
          try { callbacks.onPromptRefused?.(); } catch { /* isolate observer callback error */ }
        };
        /** A server that ends loses its connections first; that it has ended follows a moment later. */
        const noticeExit = async (): Promise<void> => {
          if (proc && !turnOverAbort.signal.aborted) await doneOrAborted(pause(EXIT_NOTICE_MS), combinedSignal);
        };
        /** OpenCode is done but its answer never came: the reply is what its events have told. */
        const endAsShown = (): DriverTurnResult => {
          if (state.error) throw openCodeTurnFailure(state.error);
          if (!state.aborted) completedTurns += 1;
          return { content: streamedFromEventBus, cancelled: state.aborted, ...(state.usage ? { usage: state.usage } : {}) };
        };

        try {
          await eventBusReady;
          if (combinedSignal.aborted) {
            eventStreamAbort.abort();
            await eventBusPromise.catch(() => {});
            if (childExitAbort.signal.aborted) {
              assertChildAlive();
            }
            turnFailedAbort.signal.throwIfAborted();
            return { content: streamedFromEventBus, cancelled: true };
          }
          if (startedAnew) {
            startedAnew = false;
            try { callbacks.onStartedAnew?.(); } catch { /* isolate observer callback error */ }
          }
          // Its own commands go alone, and the earlier conversation with the message after them.
          const isCompaction = isCompactCommand(prompt);
          const command = isCompaction ? undefined : await openCodeCommandOf(prompt, loadCommands);
          const isOwnCommand = isCompaction || command !== undefined;
          const effectivePrompt = handoffPrefix ? `${handoffPrefix}${prompt}` : prompt;
          const { variant, agent, refused } = await choices.of(activeModel);
          if (refused.length > 0) {
            try { callbacks.onOptionsRefused?.(refused); } catch { /* isolate observer callback error */ }
          }
          const promptedWith = {
            system: appendSystem,
            // Off is always the plan agent, whichever the user picked.
            ...(permPolicy.isReadOnly ? { agent: 'plan' } : agent ? { agent } : {}),
            ...(activeModel ? { model: splitOpenCodeModel(activeModel) } : {}),
            ...(variant ? { variant } : {}),
          };
          state.promptedWith = promptedWith;
          lastPromptedWith = promptedWith;
          let resp: Response;
          // The reply comes when the turn is over, and Bun would give up after five quiet minutes.
          const message: RequestInit & { readonly timeout: false } = {
            method: 'POST',
            redirect: 'error',
            headers,
            signal: AbortSignal.any([combinedSignal, turnOverAbort.signal]),
            timeout: false,
            body: JSON.stringify(isCompaction
              ? {
                  ...(activeModel
                    ? splitOpenCodeModel(activeModel)
                    : await openCodeLastModel({ baseClean, headers, fetchImpl }, encodedRemoteSessionId).catch(() => undefined)),
                  auto: false,
                }
              : command
                ? {
                    ...promptedWith,
                    command: command.name,
                    arguments: command.rest,
                    ...(activeModel ? { model: activeModel } : {}),
                    parts: openCodeParts('', callbacks.attachments).slice(1),
                  }
                : {
                    parts: openCodeParts(effectivePrompt, callbacks.attachments),
                    ...promptedWith,
                  }),
          };
          try {
            const route = isCompaction ? 'summarize' : command ? 'command' : 'message';
            const reply = fetchImpl(`${baseClean}/session/${encodedRemoteSessionId}/${route}`, message);
            messageSent.resolve(true);
            if (!isOwnCommand) handoffPrefix = '';
            try { callbacks.onPromptSent?.(); } catch { /* isolate observer callback error */ }
            resp = await reply;
          } catch (err) {
            await noticeExit();
            eventStreamAbort.abort();
            await eventBusPromise.catch(() => {});
            if (childExitAbort.signal.aborted && !closed) {
              noteNotTaken();
              assertChildAlive();
            }
            turnFailedAbort.signal.throwIfAborted();
            if (combinedSignal.aborted) return { content: streamedFromEventBus, cancelled: true };
            if (turnOverAbort.signal.aborted) return endAsShown();
            noteNotTaken();
            // Without its reply OpenCode would go on working unseen.
            await stopReply();
            throw err;
          }
          const observedLimits = extractOpenCodeRateLimitHeaders(resp.headers, resp.status);
          if (observedLimits) {
            this.lastUsageLimits = observedLimits;
            try { callbacks.onUsageLimitsUpdate?.(observedLimits); } catch { /* isolate observer callback error */ }
          }
          if (!resp.ok) {
            eventStreamAbort.abort();
            await eventBusPromise.catch(() => {});
            noteNotTaken();
            const errBody = await readBoundedTextStrict(resp, 8 * 1024, 'OpenCode error').catch(() => '');
            const detail = errBody.slice(0, 300);
            const prefix = resp.status === 429 || isRateLimitOrQuotaError(detail)
              ? 'OpenCode rate/quota limit reached: '
              : '';
            throw new Error(`${prefix}OpenCode message failed: HTTP ${resp.status}${detail ? ` (${detail})` : ''}`);
          }
          const contentType = resp.headers.get('content-type') ?? '';
          if (contentType.includes('text/event-stream') && resp.body) {
            postSseActive = true;
            eventStreamAbort.abort();
            await eventBusPromise.catch(() => {});
            let postAccum = '';
            let diverged = false;
            let prefixMatched = false;
            let truncatedPrefixMatched = false;
            const dedupCallbacks: DriverTurnCallbacks = {
              ...callbacks,
              onDelta(chunk) {
                if (!streamedFromEventBus || diverged || prefixMatched) {
                  callbacks.onDelta(chunk);
                  return;
                }
                if (truncatedPrefixMatched) {
                  return;
                }
                postAccum += chunk;
                if (streamedFromEventBus.startsWith(postAccum)) {
                  if (postAccum.length === streamedFromEventBus.length) {
                    if (eventBusOutputTruncated) {
                      truncatedPrefixMatched = true;
                    } else {
                      prefixMatched = true;
                    }
                    postAccum = '';
                  }
                  return;
                }
                if (postAccum.startsWith(streamedFromEventBus)) {
                  if (eventBusOutputTruncated) {
                    truncatedPrefixMatched = true;
                    postAccum = '';
                    return;
                  }
                  const tail = postAccum.slice(streamedFromEventBus.length);
                  prefixMatched = true;
                  postAccum = '';
                  if (tail) callbacks.onDelta(tail);
                  return;
                }
                diverged = true;
                const tail = postAccum;
                postAccum = '';
                if (tail) callbacks.onDelta(tail);
              },
            };
            let postRes: { readonly text: string; readonly sawTerminal: boolean; readonly truncated: boolean };
            try {
              postRes = await parseOpenCodeSseStream(resp.body, dedupCallbacks, turnDoneAbort.signal, undefined, undefined, turnDoneAbort.signal);
            } catch (err) {
              if (childExitAbort.signal.aborted) {
                assertChildAlive();
              }
              turnFailedAbort.signal.throwIfAborted();
              if (combinedSignal.aborted) {
                return { content: streamedFromEventBus, cancelled: true };
              }
              if (turnOverAbort.signal.aborted) return endAsShown();
              await stopReply();
              throw err;
            }
            if (childExitAbort.signal.aborted) {
              assertChildAlive();
            }
            turnFailedAbort.signal.throwIfAborted();
            const full = postRes.text;
            const content = diverged
              ? `${streamedFromEventBus}${full}`
              : full.length >= streamedFromEventBus.length
                ? full
                : streamedFromEventBus;
            if (combinedSignal.aborted || state.aborted) {
              return { content, cancelled: true };
            }
            if (state.error) throw openCodeTurnFailure(state.error);
            completedTurns += 1;
            return { content, cancelled: false };
          }
          let rawJson: unknown;
          try {
            rawJson = await readBoundedJsonStrict(resp, MAX_RESPONSE_JSON_BYTES, 'OpenCode message');
          } catch (err) {
            await noticeExit();
            eventStreamAbort.abort();
            await eventBusPromise.catch(() => {});
            if (childExitAbort.signal.aborted) {
              assertChildAlive();
            }
            turnFailedAbort.signal.throwIfAborted();
            if (combinedSignal.aborted) return { content: streamedFromEventBus, cancelled: true };
            if (turnOverAbort.signal.aborted) return endAsShown();
            await stopReply();
            throw err;
          }
          eventStreamAbort.abort();
          await eventBusPromise.catch(() => {});
          if (childExitAbort.signal.aborted) {
            assertChildAlive();
          }
          turnFailedAbort.signal.throwIfAborted();
          if (combinedSignal.aborted) {
            return { content: streamedFromEventBus, cancelled: true };
          }
          // The answer to shortening the conversation is `true`.
          const msgRec = isCompaction ? {} : asRecord(rawJson);
          if (!msgRec) {
            throw new Error('OpenCode message returned a non-object JSON response');
          }
          const infoRec = asRecord(msgRec['info']);
          const rawParts = Array.isArray(msgRec['parts']) ? msgRec['parts'] : [];
          for (const rawPart of rawParts) {
            const part = asRecord(rawPart);
            if (part?.['type'] === 'step-finish' && typeof part['id'] === 'string') addStep(part['id'], part, callbacks);
          }
          // A reply without step parts still names what its last request used.
          if (state.stepIds.size === 0 && (asRecord(infoRec?.['tokens']) || typeof infoRec?.['cost'] === 'number')) {
            state.usage = addOpenCodeStepUsage(state.usage, infoRec?.['tokens'], infoRec?.['cost']);
            try { callbacks.onUsage?.(state.usage); } catch { /* isolate observer callback error */ }
          }
          const usage = state.usage;
          if (state.userMessageId === undefined && !state.steered && typeof infoRec?.['parentID'] === 'string') {
            state.userMessageId = infoRec['parentID'];
            userMessageIds.add(infoRec['parentID']);
          }
          noteTurnError(infoRec?.['error']);
          if (state.aborted) {
            return { content: streamedFromEventBus, cancelled: true, ...(usage ? { usage } : {}) };
          }
          if (state.error) throw openCodeTurnFailure(state.error);
          completedTurns += 1;
          const partsText = rawParts
            .map((p) => {
              const pr = asRecord(p);
              return pr && pr['type'] === 'text' && typeof pr['text'] === 'string' ? pr['text'] : '';
            })
            .join('');
          const text = (typeof msgRec['text'] === 'string' && msgRec['text'].length > 0)
            ? msgRec['text']
            : partsText;
          if (text) {
            if (!streamedFromEventBus) {
              try { callbacks.onDelta(text); } catch { /* isolate observer callback error */ }
            } else if (!eventBusOutputTruncated && text.startsWith(streamedFromEventBus) && text.length > streamedFromEventBus.length) {
              try { callbacks.onDelta(text.slice(streamedFromEventBus.length)); } catch { /* isolate observer callback error */ }
            }
          }
          return { content: text || streamedFromEventBus, cancelled: combinedSignal.aborted, ...(usage ? { usage } : {}) };
        } finally {
          endWatch();
          if (activeTurnInterruptFn === onDirectInterrupt) {
            activeTurnInterruptFn = null;
          }
          markEventBusReady();
          combinedSignal.removeEventListener('abort', markEventBusReady);
          turnDoneAbort.abort();
          eventStreamAbort.abort();
          combinedSignal.removeEventListener('abort', onOuterAbort);
          await eventBusPromise.catch(() => {});
          if (pendingStop) {
            await pendingStop;
          }
          // Going back to a command sent ahead of the earlier conversation would lose that conversation.
          if (callbacks.userMessageId && state.userMessageId && !handoffPrefix) {
            rewindPoints.push({ messageId: callbacks.userMessageId, nativeId: state.userMessageId, completedBefore });
          }
          turnState = null;
          turnInFlight = false;
          messageSent.resolve(false);
          helpers.clear();
          void followWork();
        }
      },
      steer: async (prompt: string, attachments?: readonly AttachmentRecord[]) => {
        if (closed || childExitAbort.signal.aborted) {
          throw new Error(`OpenCode session "${sessionOpts.sessionId}" is closed`);
        }
        const idle = `Cannot steer OpenCode session "${sessionOpts.sessionId}": no active turn in flight`;
        // A turn that has its state and is being stopped takes nothing more.
        if (!turnInFlight || (pendingStop && turnState)) throw new SteerNotPossibleError(idle);
        // The message it adds to may still be waiting for a stopped run to end.
        const sent = messageSent;
        if (!(await sent.promise) || pendingStop) throw new SteerNotSentError();
        const running = turnState;
        if (messageSent !== sent || !running?.promptedWith) throw new SteerNotPossibleError(idle);
        running.steered = true;
        await steerOpenCodeSessionHttp({
          baseClean,
          encodedRemoteSessionId,
          sessionId: sessionOpts.sessionId,
          prompt,
          attachments,
          turn: running.promptedWith,
          headers,
          fetchImpl,
          childExitSignal: childExitAbort.signal,
        });
      },
      setModel: async (model: string, chosen?: DriverChoice) => {
        if (closed) {
          throw new Error(`OpenCode session "${sessionOpts.sessionId}" is already closed`);
        }
        activeModel = model;
        if (chosen) choices.set(chosen);
      },
      setOptions: async (chosen: DriverChoice) => {
        choices.set(chosen);
      },
      interrupt: async ({ isForced = false } = {}) => {
        if (turnInFlight && !isForced) {
          activeTurnInterruptFn?.();
          await stopReply();
          return;
        }
        // Without a reply Stop is for what still runs. That ends with the server; the next message opens
        // the conversation again.
        if (!turnInFlight && !closed && (await readWork().catch(() => [])).length === 0) return;
        await endServer(isForced);
      },
      rollback: async (_turns: number, firstRemovedUserMessageId?: string) => {
        if (closed || childExitAbort.signal.aborted || turnInFlight) return false;
        const index = rewindPoints.findIndex((point) => point.messageId === firstRemovedUserMessageId);
        const first = rewindPoints[index];
        // The first turn can hold the history before it as text, which must stay.
        if (!first || index === 0) return false;
        try {
          const copy = await forkOpenCodeSessionHttp({
            baseClean,
            encodedRemoteSessionId,
            messageId: first.nativeId,
            permission: rules(),
            headers,
            fetchImpl,
          });
          if (!copy) return false;
          remoteSessionId = copy.sessionId;
          encodedRemoteSessionId = encodeSafePathSegment(copy.sessionId, 'sessionId');
          rewindPoints.length = index;
          // The copy's messages have ids of their own.
          for (const point of rewindPoints) {
            point.nativeId = copy.messageIds.get(point.nativeId) ?? point.nativeId;
          }
          for (const id of copy.messageIds.values()) userMessageIds.add(id);
          completedTurns = first.completedBefore;
          return true;
        } catch {
          return false;
        }
      },
      stop: async () => {
        if (stopPromise) return stopPromise;
        stopPromise = (async () => {
          closed = true;
          clearTimeout(workTimer);
          sessionAbort.abort();
          ownReplies.close();
          // A server that GoodVibes did not start goes on, so its reply has to be stopped.
          if (!proc) await pendingStop;
          await endServer();
        })();
        return stopPromise;
      },
    };
    return {
      ...session,
      sendTurn: async (prompt, callbacks, signal) => {
        if (inGiven) await doneOrAborted(inGiven.ensure(), signal);
        await ownReplies.ready(AbortSignal.any([signal, sessionAbort.signal, childExitAbort.signal]));
        if (!ownReplies.hasReply || turnInFlight) return session.sendTurn(prompt, callbacks, signal);
        // The message waits until OpenCode has done what it began by itself, and shows that first.
        const own = await showOwnReply(callbacks, signal);
        if (own.cancelled) return own;
        usedByOwnReply = own.usage;
        const failure = own.failure ? `${own.content ? '\n\n' : ''}(${own.failure.message})` : '';
        const between = own.content || failure ? `${failure}\n\n` : '';
        if (between) {
          try { callbacks.onDelta(between); } catch { /* isolate observer callback error */ }
        }
        const reply = await session.sendTurn(prompt, callbacks, signal);
        return { ...reply, content: `${own.content}${between}${reply.content}` };
      },
    };
  }
}
