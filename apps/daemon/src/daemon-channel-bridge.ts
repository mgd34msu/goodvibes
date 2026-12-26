import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  firstChars,
  PURCHASE_TOOL,
  shortTitle,
  type EventEnvelope,
  type ProjectRecord,
  type SessionRecord,
} from '@goodvibes/contracts';
import type { NativeAgentDriver } from '@goodvibes/driver-native';
import type { FleetCoordinator } from '@goodvibes/fleet';
import type { GitHubCheckRun } from '@goodvibes/forge-github';
import type { EventSink, SessionEngine } from '@goodvibes/kernel';
import type { CiFailure, CiWatchTarget } from '@goodvibes/mod-ci-watch';
import type { TurnInjectionHistory } from '@goodvibes/mod-knowledge';
import type { CardMaterialRedactor } from '@goodvibes/redaction';
import type { ScheduleRecord, ScheduleRunContext } from '@goodvibes/mod-schedules';
import type { SkillsIndexDeltaTracker } from '@goodvibes/mod-skills';
import type { TriggerRule } from '@goodvibes/mod-triggers';
import type { WatcherChange } from '@goodvibes/mod-watchers';
import {
  createProtectedSourceOwner,
  piecesToScreen,
  type ExposureTracker,
  type PolicyGate,
} from '@goodvibes/policy';
import { redactExportText, redactValue } from '@goodvibes/redaction';
import { Pace } from '@goodvibes/sandbox';
import {
  buildDefaultExportRedactionContext,
  deleteSessionCeiling,
  isRestrictedDevicePrincipal,
  requestPrincipalStorage,
  withKeyedLock,
} from './auth-principals.ts';
import { chatLine, type ChannelReplies } from './channel-replies.ts';
import type { DaemonClusterBridges } from './cluster-bridges.ts';
import type {
  ActiveDriverSessionEntry,
  DaemonContext,
  DaemonLiveServices,
  NarrowSessionCeilingOverrides,
} from './daemon-context.ts';
import type { FinishedTurn } from './finished-turns.ts';
import type { IdleDriverSessions } from './idle-driver-sessions.ts';
import { ensureChannelSessionBindingsSchema } from './daemon-migrations.ts';
import type { DaemonPluginHost } from './plugin-loader.ts';
import type { SharedChats } from './shared-chats.ts';
import { TURN_HUNG, watchForHang } from './turn-hang.ts';

/** What a notification says. */
const PUSH_TITLE_CHARS = 120;
const PUSH_BODY_CHARS = 180;
/** How much of a text is read for that. */
const PUSH_READ_CHARS = 4_000;

export interface DaemonChannelBridge {
  /** Tells devices something. Of a long text they get the beginning, and those with limited rights without the owner's details. */
  readonly dispatchScopedPush: (input: {
    readonly title: string;
    readonly body: string;
    readonly data?: Readonly<Record<string, unknown>> | undefined;
    readonly requiredAnyScopes: readonly ('admin' | 'session:read')[];
    /** Settles with how many devices were told. */
  }) => Promise<number>;
  /** Tells the devices of the user's that a conversation is done. */
  readonly announceFinished: (turn: FinishedTurn) => void;
  readonly screenUntrustedContent: (
    origin: string,
    rawText: string,
  ) => Promise<{ readonly text: string; readonly held: boolean; readonly holdReason?: string | undefined }>;
  readonly handleCiFailure: (target: CiWatchTarget, checks?: readonly GitHubCheckRun[]) => void;
  readonly handleChannelInbound: (
    msg: {
      /** The same one when it comes again after GoodVibes ended in the middle. */
      readonly id?: string | undefined;
      readonly channelId: string;
      readonly sender: string;
      readonly content: string;
      readonly sessionId?: string | undefined;
      readonly fromReview?: true | undefined;
    },
    opts?: {
      readonly allowAdminImplicitBind?: boolean | undefined;
      /** Another machine may answer it when this one can't, so nothing is said in the chat yet. */
      readonly mayGoElsewhere?: boolean | undefined;
    },
    /** False when no session here can take it. Rejects when GoodVibes ends before one has. */
  ) => Promise<boolean>;
  /** Shows the user a text in the session this channel goes on in. False when there is none. */
  readonly noteInChannelSession: (channelId: string, text: string) => boolean;
  /** Whether a session here has this message already, or keeps it for later. */
  readonly isInSession: (messageId: string) => boolean;
  readonly handleTriggerBusEvent: (env: EventEnvelope) => void;
  readonly handleScheduleDue: (
    sched: ScheduleRecord,
    runCtx?: ScheduleRunContext,
  ) => Promise<void>;
  readonly handleWatcherChanges: (changes: readonly WatcherChange[]) => void;
  readonly handlePromptTrigger: (
    outcome: { readonly rule: TriggerRule; readonly firingId: string },
    dispatchCtx: {
      readonly isDisposed: () => boolean;
      readonly transferSlotOwnership: () => boolean;
      readonly releaseSlot: () => void;
    },
  ) => Promise<void>;
  readonly handleHomeAssistantTurn: (req: {
    readonly text: string;
    readonly deviceId?: string | undefined;
    readonly conversationId?: string | undefined;
  }) => Promise<string>;
  readonly attachRuntimeEventSubscription: () => () => void;
}

export function createDaemonChannelBridge(deps: {
  readonly sink: EventSink;
  readonly engine: SessionEngine;
  readonly channelReplies: ChannelReplies;
  readonly sharedChats: Pick<SharedChats, 'bringUp'>;
  readonly policy: PolicyGate;
  readonly exposure: ExposureTracker;
  readonly fleet: FleetCoordinator;
  readonly pluginHost: DaemonPluginHost;
  readonly nativeDriver: NativeAgentDriver | undefined;
  readonly sharedCardRedactor: CardMaterialRedactor;
  readonly live: DaemonLiveServices;
  readonly daemonShutdownAbort: AbortController;
  readonly activeDriverSessions: Map<string, ActiveDriverSessionEntry>;
  readonly idleDriverSessions: IdleDriverSessions;
  readonly sessionMutationLocks: Map<string, Promise<void>>;
  readonly sessionCwdCache: Map<string, string>;
  readonly pausedFleetSessions: Set<string>;
  readonly skillsDeltaTrackers: Map<string, SkillsIndexDeltaTracker>;
  readonly skillsTurnOneRendered: Set<string>;
  readonly skillsTurnOneIndex: Map<string, string>;
  readonly activeSchedulePowerIds: Map<string, string>;
  readonly delegatedChildSessions: Set<string>;
  readonly delegationDepth: Map<string, number>;
  readonly triggerOriginSessions: Set<string>;
  readonly activeTriggerSlotSessions: Set<string>;
  readonly getInMemoryTurnInjectionHistory: () => TurnInjectionHistory | null;
  readonly getPersistentTurnInjectionHistory: () => TurnInjectionHistory | null;
  readonly secretValuesProvider: () => readonly string[];
  readonly isSurfaceLeader: (surface: string) => boolean;
  readonly getClusterBridges: () => Pick<DaemonClusterBridges, 'startOnLeader' | 'takeCiFailure'> | undefined;
  readonly resolveTargetProject: (
    explicitProjectId: string | undefined,
    contextLabel: string,
    hint?: { readonly cwd?: string | undefined; readonly sessionId?: string | undefined },
  ) => ProjectRecord;
  readonly resolveSessionCwd: (sessionId: string) => string | undefined;
  readonly runPreSessionHooks: DaemonContext['runPreSessionHooks'];
  readonly markTriggerOrigin: (sessionId: string, parentSessionId?: string) => void;
  readonly isTriggerOrigin: (sessionId: string) => boolean;
  readonly releaseDelegatedChild: (sessionId: string) => void;
  readonly deleteSessionProvenance: (sessionId: string) => void;
  readonly tryAcquireTriggerSlotForSession: (sessionId: string) => boolean;
  readonly registerTransferredTriggerSlot: (sessionId: string, releaseSlot: () => void) => void;
  readonly releaseTriggerSlotForSession: (sessionId: string) => void;
  readonly narrowSessionCeiling: (
    sessionId: string,
    sourceSessionId?: string,
    extraOverrides?: NarrowSessionCeilingOverrides,
  ) => void;
  readonly clearCoreToolSession: (sessionId: string) => void;
}): DaemonChannelBridge {
  const {
    sink,
    engine,
    channelReplies,
    sharedChats,
    policy,
    exposure,
    fleet,
    pluginHost,
    nativeDriver,
    sharedCardRedactor,
    live,
    daemonShutdownAbort,
    activeDriverSessions,
    idleDriverSessions,
    sessionMutationLocks,
    sessionCwdCache,
    pausedFleetSessions,
    skillsDeltaTrackers,
    skillsTurnOneRendered,
    skillsTurnOneIndex,
    activeSchedulePowerIds,
    delegatedChildSessions,
    delegationDepth,
    triggerOriginSessions,
    activeTriggerSlotSessions,
    getInMemoryTurnInjectionHistory,
    getPersistentTurnInjectionHistory,
    secretValuesProvider,
    isSurfaceLeader,
    getClusterBridges,
    resolveTargetProject,
    resolveSessionCwd,
    runPreSessionHooks,
    markTriggerOrigin,
    isTriggerOrigin,
    releaseDelegatedChild,
    deleteSessionProvenance,
    tryAcquireTriggerSlotForSession,
    registerTransferredTriggerSlot,
    releaseTriggerSlotForSession,
    narrowSessionCeiling,
    clearCoreToolSession,
  } = deps;

  let sourceScreeningSeq = 0;

  const resolveChannelProjectId = (channelId: string): string | undefined => {
    const fromManager = live.channelManager?.getProfile(channelId)?.projectId?.trim();
    if (fromManager) return fromManager;
    try {
      const row = sink.db.query<{ project_id: string | null }, [string]>(
        'SELECT project_id FROM mod_channel_profiles WHERE id = ?',
      ).get(channelId);
      const pid = row?.project_id?.trim();
      return pid || undefined;
    } catch {
      return undefined;
    }
  };

  const findBoundSessionForChannel = (
    channelId: string,
    senderKey: string,
    expectedProjectId?: string,
  ): string | undefined => {
    const rows = sink.db.query<{ session_id: string }, [string, string, string]>(
      `SELECT session_id
       FROM channel_session_bindings
       WHERE channel_id = ? AND (sender_key = ? OR sender_key IS NULL)
       ORDER BY CASE WHEN sender_key = ? THEN 0 ELSE 1 END, created_at DESC
       LIMIT 10`,
    ).all(channelId, senderKey, senderKey);
    for (const row of rows) {
      const sess = sink.getSession(row.session_id);
      if (!sess || sess.status === 'closed') continue;
      if (expectedProjectId && sess.projectId !== expectedProjectId) continue;
      return sess.id;
    }
    return undefined;
  };

  const screenUntrustedContent: DaemonChannelBridge['screenUntrustedContent'] = async (origin, rawText) => {
    const ac = new AbortController();
    const rev = `screen_${++sourceScreeningSeq}`;
    const owner = createProtectedSourceOwner({
      authority: {
        ownerId: `daemon:${origin}`,
        revision: rev,
        retention: 'ephemeral-no-log',
        signal: ac.signal,
        assertCurrent: () => {
          if (live.daemonStopped || daemonShutdownAbort.signal.aborted) {
            throw new Error('Daemon shutting down');
          }
        },
      },
      // Use classic local-literal screening synchronously when no local System One port is configured,
      // or semantic screening when a live judgmentPort is active.
      port: live.currentJudgmentPort,
      declaredSecrets: secretValuesProvider,
    });
    try {
      for (const piece of piecesToScreen(rawText)) {
        const captured = owner.capture([piece]);
        const screened = await owner.screen(captured, { signal: daemonShutdownAbort.signal });
        if (screened.status === 'held') return { text: rawText, held: true, holdReason: screened.reason };
        await owner.release(captured);
      }
      return { text: rawText, held: false };
    } catch {
      return { text: rawText, held: true, holdReason: 'route-unavailable' };
    } finally {
      await owner.close().catch(() => {});
    }
  };

  const sendScopedPush: DaemonChannelBridge['dispatchScopedPush'] = async (input) => {
    const remote = live.remoteAccessService;
    if (!remote || live.daemonStopped || sink.isClosed()) return 0;
    const exportCtx = buildDefaultExportRedactionContext({
      profileValues: live.ownerProfileStore?.exportMaskValues() ?? [],
    });
    const { data } = input;
    const safeData = data && (redactValue(data, 'export', exportCtx) as typeof data);
    const authorizedDevices = remote.listDevices(500, { includeRevoked: false }).filter((d) => {
      if (d.revokedAt !== undefined) return false;
      return input.requiredAnyScopes.some((scope) => d.scopes.includes(scope));
    });
    const sent = await Promise.all(
      authorizedDevices.map((d) => {
        // One with all rights sees the same in the app, too.
        const hasAllRights = d.scopes.includes('admin');
        const shown = (text: string, maxChars: number): string => {
          const start = firstChars(text.trim(), PUSH_READ_CHARS);
          return shortTitle(hasAllRights ? start : redactExportText(start, exportCtx), maxChars);
        };
        const sentData = hasAllRights ? data : safeData;
        return remote.dispatchPush({
          deviceId: d.id,
          title: shown(input.title, PUSH_TITLE_CHARS),
          body: shown(input.body, PUSH_BODY_CHARS),
          ...(sentData ? { data: sentData } : {}),
        }).then((r) => r.sent, () => 0);
      }),
    );
    return sent.reduce((sum, n) => sum + n, 0);
  };
  const dispatchScopedPush: DaemonChannelBridge['dispatchScopedPush'] = (input) => sendScopedPush(input).catch(() => 0);

  /** The names of the failed checks, cleaned; undefined when one of them is held back. */
  const screenCheckNames = async (target: CiWatchTarget): Promise<string[] | undefined> => {
    const names: string[] = [];
    for (const rawCheckName of target.failingChecks) {
      const screenedName = await screenUntrustedContent(`ci-check-name:${target.owner}/${target.repo}`, rawCheckName);
      if (screenedName.held) return undefined;
      const cleanName = screenedName.text.replace(/[\r\n]+/g, ' ').trim();
      if (cleanName) names.push(cleanName);
    }
    return names;
  };

  const handleCiFailure: DaemonChannelBridge['handleCiFailure'] = (target, checks = []) => {
    if (live.daemonStopped || sink.isClosed()) return;
    const capturedCiWatch = live.ciWatchService;
    const repo = `${target.owner}/${target.repo}`;
    const title = `CI failure: ${repo}@${target.ref}`;
    let project: ProjectRecord | undefined;
    try {
      project = resolveTargetProject(target.projectId, `handle CI failure for ${repo}`);
    } catch {
      project = undefined;
    }
    const checkDetails = checks.length > 0 ? (live.optInRuntimes.ciWatch?.formatFailingCheckSummary(checks) ?? '') : '';
    const rawSummary = checkDetails || [target.failingChecks.join(', ') || 'CI check failed', target.lastJobLogExcerpt].filter(Boolean).join('\n\n');
    const push = (body: string): void => {
      dispatchScopedPush({
        title: `CI failed: ${repo}@${target.ref}`,
        body,
        requiredAnyScopes: ['admin', 'session:read'],
      });
    };
    /** Ends the repair that has begun, so that the next failure can have one. */
    let endRepair: (() => void) | undefined;
    const handle = async (): Promise<void> => {
      const screenedSummary = await screenUntrustedContent(`ci-failure:${repo}`, rawSummary);
      if (live.daemonStopped || sink.isClosed()) return;
      const summary = screenedSummary.held
        ? `[CI failure summary quarantined by security screening: ${screenedSummary.holdReason ?? 'protected-input'}]`
        : screenedSummary.text;
      const contract = target.contractId ? live.contractsEngine?.getContract(target.contractId) ?? undefined : undefined;
      // Screen every failing check name before handing it to `beginContinuation` so raw untrusted check names
      // are never interpolated outside the untrusted CI log fence.
      const failingChecks = project && !screenedSummary.held && contract?.status !== 'cancelled' ? await screenCheckNames(target) : undefined;
      if (live.daemonStopped || sink.isClosed()) return;
      const machines = getClusterBridges();
      const ciWatch = capturedCiWatch && live.ciWatchService === capturedCiWatch ? capturedCiWatch : undefined;
      // One that waits for the end of a repair is only told now.
      const mayRepair = Boolean(ciWatch && failingChecks && !target.failureWaits && !target.isFromBackup && !ciWatch.whyNoRepair(target.id, target.policyRevision));
      if (!mayRepair) ciWatch?.holdFailure(target.id);
      const failure = ciWatch?.failureOf(target, checks);
      const isTold = mayRepair && failure !== undefined && ciWatch?.knownFailures.find(failure.runs).isTold === true;
      if (ciWatch && failure && machines) {
        const lookUp = async (): Promise<CiFailure> => ciWatch.failureOf(target, (await ciWatch.check(target.id)).checks);
        const isMine = await machines.takeCiFailure(failure, mayRepair, lookUp);
        if (live.daemonStopped || sink.isClosed()) return;
        if (!isMine) {
          if (mayRepair) ciWatch.countRepairElsewhere(target.id);
          return;
        }
      }
      if (!isTold) push(target.isFromBackup ? `It may be repaired where your backup comes from, so no repair begins here. ${summary}` : summary);
      if (!mayRepair || !project || !ciWatch || !failure || live.ciWatchService !== ciWatch) return;
      // Fail closed: never launch an un-fenced/unbudgeted autonomous CI repair turn without an allowed continuation.
      const contRes = ciWatch.beginContinuation({
        watchId: target.id,
        failingChecks: failingChecks ?? [],
        logs: summary,
        expectedPolicyRevision: target.policyRevision,
        ...(contract?.goal ? { contractGoal: contract.goal } : {}),
        ...(contract?.criteria?.length ? { acceptanceCriteria: contract.criteria } : {}),
      });
      if (!contRes.allowed || !contRes.continuation || !contRes.repairPrompt) {
        ciWatch.holdFailure(target.id);
        return;
      }
      if (failure.runs.length === 0) {
        // After the repair it is looked whether another run failed meanwhile, so it has to be known which one this is about.
        void ciWatch.check(target.id).then(({ checks: seen }) => ciWatch.knownFailures.noteTakenHere(ciWatch.failureOf(target, seen).runs)).catch(() => {});
      }
      const { repairPrompt, continuation } = contRes;
      endRepair = () => { ciWatch.completeContinuation(continuation.id, 'failed'); };
      let isRefused = false;
      const run = isSurfaceLeader('ci-watch') ? null : await machines?.startOnLeader({
        project,
        title,
        prompt: repairPrompt,
        signal: daemonShutdownAbort.signal,
        ci: { ...failure, summary },
      }).catch(() => {
        isRefused = true;
        return null;
      });
      if (isRefused) {
        ciWatch.completeContinuation(continuation.id, 'failed');
        return;
      }
      if (run) {
        markTriggerOrigin(run.sessionId);
        // It was called off while the machine was asked.
        if (!ciWatch.completeContinuation(continuation.id, 'running', run.sessionId)) run.stop();
        return;
      }
      let createdSessionId: string | undefined;
      try {
        const isOver = (): boolean => live.daemonStopped || sink.isClosed() || live.ciWatchService !== ciWatch;
        const tellWarnings = isOver()
          ? undefined
          : await runPreSessionHooks({ projectId: project.id, title, cwd: project.path, source: 'ci-watch' });
        if (isOver()) {
          ciWatch.completeContinuation(continuation.id, 'failed');
          return;
        }
        const s = engine.createSession({ projectId: project.id, title });
        createdSessionId = s.id;
        tellWarnings?.(s.id);
        markTriggerOrigin(s.id);
        const bound = ciWatch.completeContinuation(continuation.id, 'running', s.id);
        if (!bound) {
          try { engine.deleteSession(s.id); } catch { /* ignore */ }
          return;
        }
        exposure.record(s.id, 'ci', repo);
        policy.taintLedger.recordRead(s.id, 'ci', repo, summary);
        engine.sendMessage(s.id, repairPrompt, { explicitOwnerTurn: false });
      } catch {
        ciWatch.completeContinuation(continuation.id, 'failed');
        if (createdSessionId && !sink.isClosed() && sink.getSession(createdSessionId)) {
          try { engine.deleteSession(createdSessionId); } catch { /* ignore */ }
        }
      }
    };
    handle().catch((err: unknown) => {
      if (live.daemonStopped || sink.isClosed()) return;
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`[goodvibes-daemon] The failed CI run of ${repo}@${target.ref} could not be handled: ${reason}`);
      push(`No agent repairs it: ${reason}`);
      endRepair?.();
    }).catch(() => {});
  };

  const screenOutsideMessage = async (msg: {
    readonly channelId: string;
    readonly sender: string;
    readonly content: string;
  }): Promise<{ readonly sender: string; readonly text: string; readonly holdReason?: string | undefined }> => {
    const sender = await screenUntrustedContent(`channel-sender:${msg.channelId}`, msg.sender);
    const content = await screenUntrustedContent(`channel:${msg.channelId}`, msg.content);
    const holdReason = sender.held
      ? (sender.holdReason ?? 'protected-sender')
      : content.held ? (content.holdReason ?? 'protected-input') : undefined;
    return {
      sender: (sender.held ? 'untrusted-sender' : sender.text).replace(/[\r\n]+/g, ' ').trim() || 'untrusted-sender',
      text: content.text,
      ...(holdReason !== undefined ? { holdReason } : {}),
    };
  };

  const lockOutsideSession = (sessionId: string, msg: { readonly channelId: string; readonly sender: string }): void => {
    markTriggerOrigin(sessionId);
    narrowSessionCeiling(sessionId, undefined, {
      permissionMode: 'plan',
      turnInputParty: { party: 'other', who: msg.sender },
    });
    exposure.record(sessionId, 'channel', msg.channelId);
  };

  /** Keep a session that gets text from outside to reading, and remember what it read. */
  const holdOutsideSession = async (
    session: SessionRecord,
    msg: { readonly channelId: string; readonly sender: string; readonly text: string },
    wasAlreadyChannelBound: boolean,
  ): Promise<void> => {
    const cached = activeDriverSessions.get(session.id);
    const preOverrides = engine.getSessionOverrides(session.id);
    const securityBoundaryChanged = Boolean(
      !wasAlreadyChannelBound
      || !isTriggerOrigin(session.id)
      || preOverrides?.turnInputParty?.party !== 'other'
      || preOverrides?.permissionMode !== 'plan'
      || (cached && (cached.permissionMode !== 'plan' || !cached.isNonOwner)),
    );
    lockOutsideSession(session.id, msg);
    policy.taintLedger.recordRead(session.id, 'channel', msg.channelId, `${msg.sender}\n${msg.text}`);
    if (cached && (securityBoundaryChanged || (session.status === 'idle' && !session.activeTurnId))) {
      await idleDriverSessions.close(session.id, cached);
    }
  };

  const assertNotEnding = (): void => {
    if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) throw new Error('GoodVibes is ending');
  };

  /** What the user can do about a chat for which no project was found. */
  const howToGiveProject = (channelProjectId: string | undefined): string => {
    if (channelProjectId) return 'The project of this channel is no longer in GoodVibes. Choose another one for it under Channels, in the web app or the terminal app, then write again.';
    return sink.listProjects().length === 0
      ? 'There is no project in GoodVibes yet. Add one in the app, then write again.'
      : 'GoodVibes can\'t tell which of your projects this chat is for. Choose one for the channel under Channels, in the web app or the terminal app, then write again.';
  };

  /** The messages of one account in one channel arrive one after the other. */
  const arrivals = new Map<string, Promise<void>>();

  const handleChannelInbound: DaemonChannelBridge['handleChannelInbound'] = async (msg, opts) => {
    assertNotEnding();
    // What a channel passes on is the user's own message. It runs as if typed here: at the user's level,
    // unmarked, and without stopping what is running. Two things are text from outside instead: a
    // Telegram message from an account that is not added, let through from the review, and a plugin's
    // channel, whose public webhook names no account GoodVibes could check.
    const fromOutside = msg.fromReview === true || msg.channelId.startsWith('plugin:');
    const outside = fromOutside ? await screenOutsideMessage(msg) : undefined;
    assertNotEnding();
    const text = outside?.text ?? msg.content;
    const safeSender = outside?.sender ?? (msg.sender.replace(/[\r\n]+/g, ' ').trim() || 'you');
    // The second of two quick messages goes into the session that the first one begins.
    return withKeyedLock(arrivals, `${msg.channelId}\0${safeSender}`, async () => {
      assertNotEnding();
      try {
        return await bringIntoSession(msg, { text, safeSender, fromOutside, holdReason: outside?.holdReason }, opts);
      } catch (err) {
        // The channel gives it again after the next start.
        assertNotEnding();
        if (msg.channelId.startsWith('plugin:')) throw err;
        if (opts?.mayGoElsewhere) return false;
        if (!fromOutside) {
          channelReplies.tellNotTaken({ channelId: msg.channelId, sender: safeSender }, `The message was not taken: ${err instanceof Error ? err.message : String(err)}`);
        }
        return true;
      }
    });
  };

  const noteInChannelSession: DaemonChannelBridge['noteInChannelSession'] = (channelId, text) => {
    if (live.daemonStopped || sink.isClosed()) return false;
    ensureChannelSessionBindingsSchema(sink.db);
    const session = sink.db.query<{ session_id: string }, [string]>(
      'SELECT session_id FROM channel_session_bindings WHERE channel_id = ? ORDER BY created_at DESC, rowid DESC',
    ).all(channelId).map(({ session_id }) => sink.getSession(session_id)).find((found) => found && found.status !== 'closed');
    if (!session) return false;
    engine.addNote({ sessionId: session.id, id: `channel_${randomUUID()}`, text, tone: 'plain' });
    return true;
  };

  const isInSession = (messageId: string): boolean => !sink.isClosed()
    && sink.db.query('SELECT 1 FROM messages WHERE id = ?1 UNION ALL SELECT 1 FROM queued_messages WHERE id = ?1').get(messageId) !== null;

  const bringIntoSession = async (
    msg: Parameters<DaemonChannelBridge['handleChannelInbound']>[0],
    { text, safeSender, fromOutside, holdReason }: {
      readonly text: string;
      readonly safeSender: string;
      readonly fromOutside: boolean;
      readonly holdReason: string | undefined;
    },
    opts: Parameters<DaemonChannelBridge['handleChannelInbound']>[1],
  ): Promise<boolean> => {
    // It comes once more when GoodVibes ended before its channel knew that a session has it.
    if (msg.id !== undefined && isInSession(msg.id)) return true;
    const chat = { channelId: msg.channelId, sender: safeSender };
    let targetSessionId: string | undefined;
    let isNewlyBoundSession = false;
    let wasAlreadyChannelBound = false;
    ensureChannelSessionBindingsSchema(sink.db);
    const channelProjectId = resolveChannelProjectId(msg.channelId);
    const inboundCaller = requestPrincipalStorage.getStore();
    const canImplicitBindExistingSession =
      opts?.allowAdminImplicitBind === true && !isRestrictedDevicePrincipal(inboundCaller);
    const namedSession = msg.sessionId ? sink.getSession(msg.sessionId) : undefined;
    const existingTarget = namedSession?.status === 'closed' ? undefined : namedSession;
    if (msg.sessionId && !existingTarget && !canImplicitBindExistingSession) return false;
    // A session the user's own channel was tied to can be closed by now. Then it goes on as any other chat.
    if (existingTarget) {
      const bound = sink.db.query<{ channel_id: string }, [string, string]>(
        'SELECT channel_id FROM channel_session_bindings WHERE channel_id = ? AND session_id = ?',
      ).get(msg.channelId, existingTarget.id);
      if (!bound) {
        if (!canImplicitBindExistingSession) {
          // Only a session the channel already writes to can be named here, so a public webhook can never
          // reach another live session.
          return false;
        }
        sink.db.query(
          'INSERT OR IGNORE INTO channel_session_bindings (channel_id, session_id, created_at, sender_key) VALUES (?, ?, ?, ?)',
        ).run(msg.channelId, existingTarget.id, Date.now(), safeSender);
      } else {
        wasAlreadyChannelBound = true;
      }
      targetSessionId = existingTarget.id;
    } else {
      const reusedSessionId = findBoundSessionForChannel(msg.channelId, safeSender, channelProjectId);
      if (reusedSessionId) {
        targetSessionId = reusedSessionId;
        wasAlreadyChannelBound = true;
      }
    }
    if (!targetSessionId) {
      let project: ProjectRecord | undefined;
      try {
        project = resolveTargetProject(channelProjectId, `route inbound channel "${msg.channelId}"`);
      } catch {
        project = undefined;
      }
      if (!project) {
        if (!opts?.mayGoElsewhere) channelReplies.tellNotTaken(chat, howToGiveProject(channelProjectId));
        return false;
      }
      const channelTitle = `Channel: ${firstChars(safeSender, 32)}`;
      let tellWarnings: Awaited<ReturnType<typeof runPreSessionHooks>>;
      try {
        tellWarnings = await runPreSessionHooks({
          projectId: project.id,
          title: channelTitle,
          cwd: project.path,
          source: 'channel',
        });
      } catch (err) {
        assertNotEnding();
        // The user's hook has turned it down.
        if (!fromOutside) channelReplies.tellNotTaken(chat, err instanceof Error ? err.message : String(err));
        return true;
      }
      assertNotEnding();
      const created = engine.createSession({ projectId: project.id, title: channelTitle });
      tellWarnings(created.id);
      sink.db.query(
        'INSERT OR IGNORE INTO channel_session_bindings (channel_id, session_id, created_at, sender_key) VALUES (?, ?, ?, ?)',
      ).run(msg.channelId, created.id, Date.now(), safeSender);
      targetSessionId = created.id;
      isNewlyBoundSession = true;
    }
    const lockedTargetSessionId = targetSessionId;
    const isTaken = await withKeyedLock(sessionMutationLocks, lockedTargetSessionId, async () => {
      assertNotEnding();
      const lockedSess = sink.getSession(lockedTargetSessionId);
      if (!lockedSess || lockedSess.status === 'closed') return false;
      if (holdReason !== undefined) {
        if (isNewlyBoundSession) lockOutsideSession(lockedTargetSessionId, chat);
        // Fail closed: quarantine held channel sender/content without killing any active turn or injecting into a model turn
        sink.commit([{
          sessionId: lockedTargetSessionId,
          event: {
            type: 'message.upserted',
            message: {
              id: `ch_hold_${randomUUID()}`,
              sessionId: lockedTargetSessionId,
              role: 'system',
              content: `[Inbound channel "${msg.channelId}" message from ${safeSender} quarantined by security screening: ${holdReason}]`,
              deliveryState: 'sent',
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
          },
        }]);
        return true;
      }
      if (fromOutside) {
        await holdOutsideSession(lockedSess, { ...chat, text }, wasAlreadyChannelBound);
        assertNotEnding();
        const postStopSess = sink.getSession(lockedTargetSessionId);
        if (!postStopSess || postStopSess.status === 'closed') return false;
      }
      if (!fromOutside) {
        await sharedChats.bringUp(lockedTargetSessionId, chat, { isNew: isNewlyBoundSession, messageId: msg.id });
        assertNotEnding();
        const status = sink.getSession(lockedTargetSessionId)?.status;
        if (status === undefined || status === 'closed') return false;
      }
      channelReplies.answerIn(lockedTargetSessionId, chat, () => engine.sendMessage(
        lockedTargetSessionId,
        chatLine(chat, text),
        { explicitOwnerTurn: !fromOutside, messageId: msg.id },
      ));
      return true;
    });
    // The session was closed meanwhile: the user's message goes into another one.
    return isTaken || (!fromOutside && bringIntoSession({ ...msg, sessionId: undefined }, { text, safeSender, fromOutside, holdReason }, opts));
  };

  // Live `mod-triggers` EventSink evaluation handler, wired via `ModuleContext.subscribeEvents` so
  // it attaches only while `mod-triggers` is enabled and detaches cleanly on module unload.
  /** The project a trigger belongs to, whoever caused the event it reacts to. */
  const projectOfRule = (rule: { readonly projectId?: string | undefined }): ProjectRecord | undefined =>
    rule.projectId ? sink.listProjects().find((p) => p.id === rule.projectId) : undefined;

  const handleTriggerBusEvent: DaemonChannelBridge['handleTriggerBusEvent'] = (env) => {
    if (live.daemonStopped || sink.isClosed() || !live.triggersEngine || !env.sessionId) return;
    const ev = env.event;
    const isUntrustedTriggerSource = Boolean(
      isTriggerOrigin(env.sessionId)
      || engine.getSessionOverrides(env.sessionId)?.turnInputParty?.party === 'other',
    );
    if (isUntrustedTriggerSource) return;
    if (ev.type === 'turn.completed' || ev.type === 'turn.failed' || ev.type === 'approval.requested' || ev.type === 'checkpoint.created') {
      const payloadText = JSON.stringify(ev);
      const sourceSession = sink.getSession(env.sessionId);
      let eventProject: ProjectRecord | undefined;
      try {
        eventProject = resolveTargetProject(sourceSession?.projectId, `dispatch trigger for ${ev.type}`, { sessionId: env.sessionId });
      } catch {
        eventProject = undefined;
      }
      const capturedTrigEngine = live.triggersEngine;
      void capturedTrigEngine.evaluateAndExecute(ev.type, payloadText, undefined, undefined, eventProject?.path).then(async (outcomes) => {
        if (
          live.daemonStopped
          || sink.isClosed()
          || outcomes.length === 0
          || live.triggersEngine !== capturedTrigEngine
          || capturedTrigEngine.isDisposed()
        ) {
          return;
        }
        for (const outcome of outcomes) {
          if (outcome.rule.grantId) continue; // Already executed via pinned action grant
          const project = projectOfRule(outcome.rule) ?? eventProject;
          if (!project) continue;
          let tellWarnings: Awaited<ReturnType<typeof runPreSessionHooks>>;
          try {
            tellWarnings = await runPreSessionHooks({
              projectId: project.id,
              title: `Trigger: ${outcome.rule.name}`,
              cwd: project.path,
              source: 'trigger',
            });
          } catch {
            continue;
          }
          if (
            live.daemonStopped
            || sink.isClosed()
            || live.triggersEngine !== capturedTrigEngine
            || capturedTrigEngine.isDisposed()
          ) {
            return;
          }
          const sess = engine.createSession({ projectId: project.id, title: `Trigger: ${outcome.rule.name}` });
          if (!tryAcquireTriggerSlotForSession(sess.id)) {
            capturedTrigEngine.markFiringStormCapped(outcome.firingId);
            try { engine.deleteSession(sess.id); } catch { /* ignore */ }
            continue;
          }
          tellWarnings(sess.id);
          markTriggerOrigin(sess.id);
          try {
            engine.sendMessage(sess.id, outcome.rule.actionPrompt, { explicitOwnerTurn: false });
          } catch {
            releaseTriggerSlotForSession(sess.id);
          }
        }
      }).catch(() => {});
    }
  };

  /** False when the machine that leads the group did not take the run, so that it belongs here. */
  const runScheduleOnLeader = async (
    sched: ScheduleRecord,
    project: ProjectRecord,
    runCtx: ScheduleRunContext | undefined,
  ): Promise<boolean> => {
    const run = await getClusterBridges()?.startOnLeader({ project, title: `Schedule: ${sched.name}`, prompt: sched.prompt, signal: runCtx?.signal });
    if (!run) return false;
    markTriggerOrigin(run.sessionId);
    runCtx?.addNote(`On ${run.label}`);
    const onAbort = (): void => {
      // When GoodVibes ends here, the work goes on there and is followed again after the next start.
      if (!live.daemonStopped && !sink.isClosed() && !daemonShutdownAbort.signal.aborted) run.stop();
    };
    runCtx?.signal.addEventListener('abort', onAbort, { once: true });
    if (runCtx?.signal.aborted) onAbort();
    try {
      await run.ended;
    } finally {
      runCtx?.signal.removeEventListener('abort', onAbort);
    }
    return true;
  };

  const handleScheduleDue: DaemonChannelBridge['handleScheduleDue'] = async (sched, runCtx) => {
    if (live.daemonStopped || sink.isClosed() || runCtx?.signal.aborted || daemonShutdownAbort.signal.aborted) return;
    const project = resolveTargetProject(sched.projectId, `dispatch schedule "${sched.name}"`);
    if (!isSurfaceLeader('schedules') && await runScheduleOnLeader(sched, project, runCtx)) return;
    if (live.daemonStopped || sink.isClosed() || runCtx?.signal.aborted || daemonShutdownAbort.signal.aborted) return;
    const hookAbortSentinel = Symbol('schedule-hook-abort');
    let tellWarnings: Awaited<ReturnType<typeof runPreSessionHooks>>;
    try {
      const hookPromise = runPreSessionHooks({
        projectId: project.id,
        title: `Schedule: ${sched.name}`,
        cwd: project.path,
        source: 'schedule',
      });
      // Suppress unhandled rejection if aborted while hook is still running
      void hookPromise.catch(() => {});
      let onHookAbort: (() => void) | undefined;
      try {
        tellWarnings = await Promise.race([
          hookPromise,
          new Promise<never>((_resolve, reject) => {
            onHookAbort = (): void => {
              reject(hookAbortSentinel);
            };
            if (runCtx?.signal.aborted || daemonShutdownAbort.signal.aborted) {
              onHookAbort();
              return;
            }
            runCtx?.signal.addEventListener('abort', onHookAbort, { once: true });
            daemonShutdownAbort.signal.addEventListener('abort', onHookAbort, { once: true });
          }),
        ]);
      } finally {
        if (onHookAbort) {
          runCtx?.signal.removeEventListener('abort', onHookAbort);
          daemonShutdownAbort.signal.removeEventListener('abort', onHookAbort);
        }
      }
    } catch (err) {
      if (
        err === hookAbortSentinel
        || live.daemonStopped
        || sink.isClosed()
        || runCtx?.signal.aborted
        || daemonShutdownAbort.signal.aborted
      ) {
        return;
      }
      throw err;
    }
    if (live.daemonStopped || sink.isClosed() || runCtx?.signal.aborted || daemonShutdownAbort.signal.aborted) return;
    const session = engine.createSession({ projectId: project.id, title: `Schedule: ${sched.name}` });
    tellWarnings(session.id);
    markTriggerOrigin(session.id);
    const schedReason = `Schedule: ${sched.name}`;
    const releaseSchedulePowerLock = (): void => {
      if (activeSchedulePowerIds.delete(session.id) && live.powerManager) {
        void live.powerManager.setWorkSignal({
          signal: 'activeSchedules',
          action: 'decrement',
          id: session.id,
        }).catch(() => {});
      }
    };
    activeSchedulePowerIds.set(session.id, schedReason);
    if (live.powerManager) {
      void live.powerManager.setWorkSignal({
        signal: 'activeSchedules',
        action: 'increment',
        id: session.id,
        reason: schedReason,
      }).catch(() => {});
    }
    // Keep the schedule run active until the dispatched turn settles, aborts or hangs, so overlapPolicy
    // ('skip'|'queue') is accurate without permanently holding power locks on hanging turns.
    try {
      await new Promise<void>((resolveRun, rejectRun) => {
        let settled = false;
        const cleanup = (): void => {
          hangWatch.cancel();
          unsub();
          runCtx?.signal.removeEventListener('abort', onAbort);
          daemonShutdownAbort.signal.removeEventListener('abort', onAbort);
        };
        const finish = (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          resolveRun();
        };
        const fail = (err: unknown): void => {
          if (settled) return;
          settled = true;
          cleanup();
          rejectRun(err instanceof Error ? err : new Error(String(err)));
        };
        const onAbort = (): void => {
          if (!live.daemonStopped && !sink.isClosed()) {
            try { engine.cancelTurn(session.id); } catch { /* ignore */ }
          }
          finish();
        };
        const hangWatch = watchForHang({
          sessionId: session.id,
          getSession: (id) => (live.daemonStopped || sink.isClosed() ? undefined : sink.getSession(id)),
          isTurnRunning: (id) => engine.isTurnRunning(id),
          isPaused: (id) => engine.isCutOffByPause(id),
          onHang: () => {
            if (!live.daemonStopped && !sink.isClosed()) {
              try { engine.cancelTurn(session.id); } catch { /* ignore */ }
            }
            fail(new Error(`Scheduled turn "${sched.name}" ${TURN_HUNG}`));
          },
        });
        const unsub = sink.subscribe((env) => {
          if (settled) return;
          hangWatch.onEnvelope(env);
          if (env.sessionId !== session.id && !(env.event.type === 'session.deleted' && env.event.sessionId === session.id)) return;
          if (env.event.type === 'turn.failed') {
            fail(new Error(env.event.error || 'Scheduled turn failed'));
            return;
          }
          if (
            env.event.type === 'turn.completed'
            || (env.event.type === 'turn.cancelled' && !env.event.isSteered && !env.event.isPaused)
            || env.event.type === 'session.deleted'
          ) {
            finish();
          }
        });
        runCtx?.signal.addEventListener('abort', onAbort, { once: true });
        daemonShutdownAbort.signal.addEventListener('abort', onAbort, { once: true });
        if (live.daemonStopped || sink.isClosed() || runCtx?.signal.aborted || daemonShutdownAbort.signal.aborted) {
          onAbort();
          return;
        }
        try {
          engine.sendMessage(session.id, sched.prompt, { explicitOwnerTurn: false });
        } catch (err) {
          fail(err);
        }
      });
    } finally {
      releaseSchedulePowerLock();
    }
  };

  /** What changed first is dealt with first. */
  let watcherChangesDone: Promise<void> = Promise.resolve();
  const handleWatcherChanges: DaemonChannelBridge['handleWatcherChanges'] = (changes) => {
    watcherChangesDone = watcherChangesDone.then(() => dealWithWatcherChanges(changes)).catch(() => {});
  };

  const dealWithWatcherChanges = async (changes: readonly WatcherChange[]): Promise<void> => {
    const pace = new Pace();
    let projects: readonly ProjectRecord[] | undefined;
    for (const ch of changes) {
      if (pace.isDue()) {
        await pace.rest();
        projects = undefined;
      }
      // A watcher belongs to the machine it was made on, and what changed there is dealt with there.
      if (live.daemonStopped || sink.isClosed() || !live.triggersEngine) return;
      projects ??= sink.listProjects();
      const watcher = live.watchersRegistry?.get(ch.watcherId);
      const resolvedChangePath = watcher?.workspaceRoot
        ? resolve(watcher.workspaceRoot, ch.path)
        : resolve(ch.path);
      let eventProject = watcher?.projectId ? projects.find((pr) => pr.id === watcher.projectId) : undefined;
      if (!eventProject) {
        try {
          eventProject = resolveTargetProject(undefined, `dispatch watcher "${ch.label}"`, { cwd: resolvedChangePath });
        } catch {
          eventProject = undefined;
        }
      }
      const payload = JSON.stringify({
        watcherId: ch.watcherId,
        path: ch.path,
        resolvedPath: resolvedChangePath,
        label: ch.label,
        eventKind: ch.eventKind,
        previousHash: ch.previousHash,
        currentHash: ch.currentHash,
      });
      const capturedWatcherTrigEngine = live.triggersEngine;
      void capturedWatcherTrigEngine.evaluateAndExecute('watcher.changed', payload, undefined, undefined, eventProject?.path).then(async (outcomes) => {
        if (
          live.daemonStopped
          || sink.isClosed()
          || outcomes.length === 0
          || live.triggersEngine !== capturedWatcherTrigEngine
          || capturedWatcherTrigEngine.isDisposed()
        ) {
          return;
        }
        for (const outcome of outcomes) {
          if (outcome.rule.grantId) continue; // Executed via pinned Action Grant
          const project = projectOfRule(outcome.rule) ?? eventProject;
          if (!project) continue;
          const sanitizedRawPath = resolvedChangePath
            .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\u200e\u200f]+/g, ' ')
            .trim();
          const screenedPath = await screenUntrustedContent(`watcher-path:${ch.watcherId}`, sanitizedRawPath);
          if (
            live.daemonStopped
            || sink.isClosed()
            || live.triggersEngine !== capturedWatcherTrigEngine
            || capturedWatcherTrigEngine.isDisposed()
          ) {
            return;
          }
          if (screenedPath.held) {
            continue;
          }
          const safeChangePath = screenedPath.text
            .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\u200e\u200f]+/g, ' ')
            .trim();
          let tellWarnings: Awaited<ReturnType<typeof runPreSessionHooks>>;
          try {
            tellWarnings = await runPreSessionHooks({
              projectId: project.id,
              title: `Watcher: ${outcome.rule.name}`,
              cwd: project.path,
              source: 'watcher',
            });
          } catch {
            continue;
          }
          if (
            live.daemonStopped
            || sink.isClosed()
            || live.triggersEngine !== capturedWatcherTrigEngine
            || capturedWatcherTrigEngine.isDisposed()
          ) {
            return;
          }
          const s = engine.createSession({ projectId: project.id, title: `Watcher: ${outcome.rule.name}` });
          if (!tryAcquireTriggerSlotForSession(s.id)) {
            capturedWatcherTrigEngine.markFiringStormCapped(outcome.firingId);
            try { engine.deleteSession(s.id); } catch { /* ignore */ }
            continue;
          }
          tellWarnings(s.id);
          markTriggerOrigin(s.id);
          exposure.record(s.id, 'watcher', ch.watcherId);
          policy.taintLedger.recordRead(s.id, 'watcher', ch.watcherId, safeChangePath);
          try {
            engine.sendMessage(s.id, outcome.rule.actionPrompt.replace(/\{\{path\}\}/g, () => safeChangePath), { explicitOwnerTurn: false });
          } catch {
            releaseTriggerSlotForSession(s.id);
          }
        }
      }).catch(() => {});
    }
  };

  const handlePromptTrigger: DaemonChannelBridge['handlePromptTrigger'] = async (outcome, dispatchCtx) => {
    if (live.daemonStopped || sink.isClosed() || dispatchCtx.isDisposed()) return;
    let project: ProjectRecord | undefined;
    try {
      project = projectOfRule(outcome.rule) ?? resolveTargetProject(undefined, `dispatch prompt trigger "${outcome.rule.name}"`);
    } catch {
      return;
    }
    let tellWarnings: Awaited<ReturnType<typeof runPreSessionHooks>>;
    try {
      tellWarnings = await runPreSessionHooks({
        projectId: project.id,
        title: `Trigger: ${outcome.rule.name}`,
        cwd: project.path,
        source: 'prompt-trigger',
      });
    } catch {
      return;
    }
    if (live.daemonStopped || sink.isClosed() || dispatchCtx.isDisposed()) return;
    // `mod-triggers` ALREADY holds one acquired run slot (`dispatchCtx.slotAcquired === true`);
    // transfer ownership to the session lifecycle rather than acquiring a second slot!
    if (!dispatchCtx.transferSlotOwnership()) return;
    let sess: SessionRecord;
    try {
      sess = engine.createSession({ projectId: project.id, title: `Trigger: ${outcome.rule.name}` });
    } catch {
      dispatchCtx.releaseSlot();
      return;
    }
    registerTransferredTriggerSlot(sess.id, dispatchCtx.releaseSlot);
    markTriggerOrigin(sess.id);
    tellWarnings(sess.id);
    try {
      engine.sendMessage(sess.id, outcome.rule.actionPrompt, { explicitOwnerTurn: false });
    } catch {
      releaseTriggerSlotForSession(sess.id);
    }
  };

  const handleHomeAssistantTurn: DaemonChannelBridge['handleHomeAssistantTurn'] = async (req) => {
    if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
      throw new Error('Daemon shutting down');
    }
    const project = resolveTargetProject(undefined, 'handle Home Assistant turn');
    const safeConvId =
      firstChars((req.conversationId ?? '').slice(0, 256).replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim(), 64) || 'assist';
    const haTitle = `Home Assistant: ${safeConvId}`;
    const tellWarnings = await runPreSessionHooks({
      projectId: project.id,
      title: haTitle,
      cwd: project.path,
      source: 'homeassistant',
    });
    if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
      throw new Error('Daemon shutting down');
    }
    // What arrives from Home Assistant is the user, so it runs like a message typed here.
    const sess = engine.createSession({ projectId: project.id, title: haTitle });
    tellWarnings(sess.id);
    return new Promise<string>((resolveReply, rejectReply) => {
      let settled = false;
      const cleanup = (): void => {
        hangWatch.cancel();
        unsub();
        daemonShutdownAbort.signal.removeEventListener('abort', onShutdown);
      };
      const safeCancelTurn = (): void => {
        if (!live.daemonStopped && !sink.isClosed()) {
          try { engine.cancelTurn(sess.id); } catch { /* ignore if sink closed */ }
        }
      };
      const onShutdown = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        safeCancelTurn();
        rejectReply(new Error('Daemon shutting down'));
      };
      const hangWatch = watchForHang({
        sessionId: sess.id,
        getSession: (id) => (live.daemonStopped || sink.isClosed() ? undefined : sink.getSession(id)),
        isTurnRunning: (id) => engine.isTurnRunning(id),
        isPaused: (id) => engine.isCutOffByPause(id),
        onHang: () => {
          if (settled) return;
          settled = true;
          cleanup();
          safeCancelTurn();
          rejectReply(new Error(`The answer was ${TURN_HUNG}`));
        },
      });
      daemonShutdownAbort.signal.addEventListener('abort', onShutdown, { once: true });
      const unsub = sink.subscribe((envelope) => {
        if (settled) return;
        hangWatch.onEnvelope(envelope);
        if (envelope.sessionId !== sess.id && !(envelope.event.type === 'session.deleted' && envelope.event.sessionId === sess.id)) return;
        if (envelope.event.type === 'turn.completed') {
          settled = true;
          cleanup();
          resolveReply(envelope.event.content);
        } else if (envelope.event.type === 'turn.failed') {
          settled = true;
          cleanup();
          rejectReply(new Error(envelope.event.error));
        } else if (envelope.event.type === 'turn.cancelled' && !envelope.event.isSteered && !envelope.event.isPaused) {
          settled = true;
          cleanup();
          rejectReply(new Error('Home Assistant turn cancelled'));
        } else if (envelope.event.type === 'session.deleted') {
          settled = true;
          cleanup();
          rejectReply(new Error('Home Assistant turn session deleted'));
        }
      });
      if (daemonShutdownAbort.signal.aborted || live.daemonStopped) {
        onShutdown();
        return;
      }
      try {
        engine.sendMessage(sess.id, req.text, { explicitOwnerTurn: true });
      } catch (err) {
        if (!settled) {
          settled = true;
          cleanup();
          rejectReply(err);
        }
      }
    });
  };

  const attachRuntimeEventSubscription: DaemonChannelBridge['attachRuntimeEventSubscription'] = () => {
    // Seed sessionCwdCache for any sessions persisted before daemon restart so `post-session` hooks always see `cwd`
    for (const existingSess of sink.listSessions()) {
      const existingCwd = existingSess.worktreePath ?? sink.listProjects().find((pr) => pr.id === existingSess.projectId)?.path;
      if (existingCwd) {
        sessionCwdCache.set(existingSess.id, existingCwd);
      }
    }

    // Subscribe to EventSink for session cwd caching, plugin event bridging, `mod-remote-access` push alerts, and session cleanup
    return sink.subscribe((env) => {
      const ev = env.event;
      if (ev.type === 'fleet.upserted' || ev.type === 'fleet.removed') {
        fleet.syncFromEvent(ev);
      }
      if (ev.type === 'session.created' || ev.type === 'session.updated') {
        const sessCwd = ev.session.worktreePath ?? sink.listProjects().find((pr) => pr.id === ev.session.projectId)?.path;
        if (sessCwd) {
          sessionCwdCache.set(ev.session.id, sessCwd);
        }
      }
      if (pluginHost.isLoading() || pluginHost.hasEventSubscribers(ev.type)) {
        void pluginHost.emitDaemonEvent(ev.type, env).catch(() => {});
      }
      if (ev.type === 'session.deleted') {
        const deletedCwd = sessionCwdCache.get(ev.sessionId) ?? resolveSessionCwd(ev.sessionId);
        sessionCwdCache.delete(ev.sessionId);
        if (live.hooksEngine) {
          void live.hooksEngine.dispatchAsync('post-session', 'session', {
            cwd: deletedCwd,
            sessionId: ev.sessionId,
            summary: `Session ${ev.sessionId} deleted`,
            eventPath: 'post:session:delete',
            signal: daemonShutdownAbort.signal,
          }).catch(() => {});
        }
        void pluginHost.runHooks('post-session', {
          target: 'session',
          cwd: deletedCwd,
          sessionId: ev.sessionId,
          summary: `Session ${ev.sessionId} deleted`,
        }, daemonShutdownAbort.signal).catch(() => {});
        live.ciWatchService?.sessionEnded(ev.sessionId, 'stopped');
        live.contractsEngine?.sessionDeleted(ev.sessionId);
        deleteSessionCeiling(sink, ev.sessionId);
        clearCoreToolSession(ev.sessionId);
        triggerOriginSessions.delete(ev.sessionId);
        releaseTriggerSlotForSession(ev.sessionId);
        delegationDepth.delete(ev.sessionId);
        deleteSessionProvenance(ev.sessionId);
        pausedFleetSessions.delete(ev.sessionId);
        skillsDeltaTrackers.delete(ev.sessionId);
        skillsTurnOneRendered.delete(ev.sessionId);
        skillsTurnOneIndex.delete(ev.sessionId);
        getInMemoryTurnInjectionHistory()?.deleteSession(ev.sessionId);
        getPersistentTurnInjectionHistory()?.deleteSession(ev.sessionId);
        if (activeSchedulePowerIds.has(ev.sessionId)) {
          activeSchedulePowerIds.delete(ev.sessionId);
          if (live.powerManager) {
            void live.powerManager.setWorkSignal({
              signal: 'activeSchedules',
              action: 'decrement',
              id: ev.sessionId,
            }).catch(() => {});
          }
        }
        nativeDriver?.compactionSnapshots.deleteSession(ev.sessionId);
        live.activePaymentsHandle?.windows.cancelSessionWindows(ev.sessionId);
        live.activePaymentsHandle?.redactor.disarmSession(ev.sessionId);
        sharedCardRedactor.disarmSession(ev.sessionId);
        live.activeBrowserHandle?.closePagesForSession(ev.sessionId);
        if (delegatedChildSessions.has(ev.sessionId)) {
          fleet.finishNode(`sub_${ev.sessionId}`, 'done', { allowOverwritePaused: true });
          releaseDelegatedChild(ev.sessionId);
        }
        fleet.pruneBySessionId(ev.sessionId);
        fleet.syncFromEvent(ev);
        try { sink.db.query('DELETE FROM channel_session_bindings WHERE session_id = ?').run(ev.sessionId); } catch { /* ignore */ }
        try { sink.db.query('DELETE FROM daemon_workflow_run_sessions WHERE session_id = ?').run(ev.sessionId); } catch { /* ignore */ }
        try { sink.db.query('UPDATE rooms SET session_id = NULL WHERE session_id = ?').run(ev.sessionId); } catch { /* ignore */ }
        try { sink.db.query('UPDATE room_participants SET session_id = NULL WHERE session_id = ?').run(ev.sessionId); } catch { /* ignore */ }
        return;
      }
      if (ev.type === 'approval.requested') {
        for (const fn of fleet.listNodes(false)) {
          if (fn.sessionId === ev.approval.sessionId) {
            fleet.setAttention(fn.id, { reason: 'approval', detail: ev.approval.summary });
          }
        }
      } else if (ev.type === 'approval.resolved') {
        const remainingApproval = sink.listApprovals(true).find((a) => a.sessionId === ev.approval.sessionId);
        for (const fn of fleet.listNodes(false)) {
          if (fn.sessionId === ev.approval.sessionId) {
            if (remainingApproval) {
              fleet.setAttention(fn.id, { reason: 'approval', detail: remainingApproval.summary });
            } else {
              fleet.clearAttention(fn.id);
            }
          }
        }
      }
      // A turn stopped for an instruction goes on with that in the next one. A paused one holds nothing up.
      if (
        (ev.type === 'turn.completed' || ev.type === 'turn.failed' || (ev.type === 'turn.cancelled' && !ev.isSteered))
        && activeSchedulePowerIds.has(ev.sessionId)
      ) {
        activeSchedulePowerIds.delete(ev.sessionId);
        if (live.powerManager) {
          void live.powerManager.setWorkSignal({
            signal: 'activeSchedules',
            action: 'decrement',
            id: ev.sessionId,
          }).catch(() => {});
        }
      }
      if (
        (ev.type === 'turn.completed' || ev.type === 'turn.failed' || (ev.type === 'turn.cancelled' && !ev.isSteered))
        && activeTriggerSlotSessions.has(ev.sessionId)
      ) {
        releaseTriggerSlotForSession(ev.sessionId);
      }
      if (
        (ev.type === 'turn.completed' || ev.type === 'turn.failed' || (ev.type === 'turn.cancelled' && !ev.isPaused))
        && delegatedChildSessions.has(ev.sessionId)
        && sink.listQueued(ev.sessionId).length === 0
      ) {
        // It was done before the pause had stopped it, so there is nothing to resume.
        const wasPaused = pausedFleetSessions.delete(ev.sessionId);
        fleet.finishNode(`sub_${ev.sessionId}`, ev.type === 'turn.failed' ? 'error' : 'done', { allowOverwritePaused: wasPaused });
        if (wasPaused) fleet.showPause(ev.sessionId, 'idle');
        releaseDelegatedChild(ev.sessionId);
      }
      if (live.remoteAccessService) {
        if (ev.type === 'approval.requested') {
          dispatchScopedPush({
            title: ev.approval.toolName === PURCHASE_TOOL ? 'Approve a purchase?' : `Approval needed: ${ev.approval.toolName}`,
            body: ev.approval.summary,
            data: {
              kind: 'approval',
              approvalId: ev.approval.id,
              sessionId: ev.approval.sessionId,
              toolName: ev.approval.toolName,
              riskClass: ev.approval.riskClass,
            },
            requiredAnyScopes: ['admin'],
          });
        } else if (ev.type === 'turn.failed') {
          dispatchScopedPush({
            title: 'The agent could not finish',
            body: ev.error.trim() || 'No reason was given.',
            data: {
              kind: 'failure',
              sessionId: ev.sessionId,
              turnId: ev.turnId,
            },
            requiredAnyScopes: ['admin', 'session:read'],
          });
        }
      }
    });
  };

  const announceFinished: DaemonChannelBridge['announceFinished'] = ({ sessionId, turnId, content }) => {
    if (!live.remoteAccessService) return;
    dispatchScopedPush({
      title: 'The agent is done',
      body: content.trim() || 'Open the chat to see what it did.',
      data: { kind: 'completion', sessionId, turnId },
      requiredAnyScopes: ['admin', 'session:read'],
    });
  };

  return {
    dispatchScopedPush,
    announceFinished,
    screenUntrustedContent,
    handleCiFailure,
    handleChannelInbound,
    noteInChannelSession,
    isInSession,
    handleTriggerBusEvent,
    handleScheduleDue,
    handleWatcherChanges,
    handlePromptTrigger,
    handleHomeAssistantTurn,
    attachRuntimeEventSubscription,
  };
}
