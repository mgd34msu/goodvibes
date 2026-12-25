import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  PURCHASE_TOOL,
  unrefTimer,
  type EventEnvelope,
  type ProjectRecord,
  type SessionRecord,
} from '@goodvibes/contracts';
import type { NativeAgentDriver } from '@goodvibes/driver-native';
import type { FleetCoordinator } from '@goodvibes/fleet';
import type { GitHubCheckRun } from '@goodvibes/forge-github';
import type { EventSink, SessionEngine } from '@goodvibes/kernel';
import type { CiFailure, CiWatchService, CiWatchTarget } from '@goodvibes/mod-ci-watch';
import type { TurnInjectionHistory } from '@goodvibes/mod-knowledge';
import type { CardMaterialRedactor } from '@goodvibes/redaction';
import type { ScheduleRecord, ScheduleRunContext } from '@goodvibes/mod-schedules';
import type { SkillsIndexDeltaTracker } from '@goodvibes/mod-skills';
import type { TriggerRule } from '@goodvibes/mod-triggers';
import type { WatcherChange } from '@goodvibes/mod-watchers';
import {
  createProtectedSourceOwner,
  type ExposureTracker,
  type PolicyGate,
} from '@goodvibes/policy';
import { redactExportText, redactValue } from '@goodvibes/redaction';
import {
  buildDefaultExportRedactionContext,
  deleteSessionCeiling,
  isRestrictedDevicePrincipal,
  requestPrincipalStorage,
  withKeyedLock,
} from './auth-principals.ts';
import type { DaemonClusterBridges, RunOnLeader } from './cluster-bridges.ts';
import type {
  ActiveDriverSessionEntry,
  DaemonLiveServices,
  NarrowSessionCeilingOverrides,
} from './daemon-context.ts';
import type { FinishedTurn } from './finished-turns.ts';
import type { IdleDriverSessions } from './idle-driver-sessions.ts';
import { ensureChannelSessionBindingsSchema } from './daemon-migrations.ts';
import { instructionAfter } from './own-reply.ts';
import type { DaemonPluginHost } from './plugin-loader.ts';
import { TURN_HUNG, watchForHang } from './turn-hang.ts';

export interface DaemonChannelBridge {
  readonly dispatchScopedPush: (input: {
    readonly title: string;
    readonly body: string;
    readonly data?: Readonly<Record<string, unknown>> | undefined;
    readonly requiredAnyScopes: readonly ('admin' | 'session:read')[];
  }) => void;
  /** Tells the devices of the user's that a conversation is done. */
  readonly announceFinished: (turn: FinishedTurn) => void;
  readonly screenUntrustedContent: (
    origin: string,
    rawText: string,
  ) => Promise<{ readonly text: string; readonly held: boolean; readonly holdReason?: string | undefined }>;
  readonly handleCiFailure: (target: CiWatchTarget, checks?: readonly GitHubCheckRun[]) => void;
  readonly handleChannelInbound: (
    msg: {
      readonly channelId: string;
      readonly sender: string;
      readonly content: string;
      readonly sessionId?: string | undefined;
      readonly fromReview?: true | undefined;
    },
    opts?: { readonly allowAdminImplicitBind?: boolean | undefined },
  ) => Promise<void>;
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
  readonly getClusterBridges: () => Pick<DaemonClusterBridges, 'startOnLeader' | 'takeCiFailure' | 'worksElsewhere'> | undefined;
  readonly resolveTargetProject: (
    explicitProjectId: string | undefined,
    contextLabel: string,
    hint?: { readonly cwd?: string | undefined; readonly sessionId?: string | undefined },
  ) => ProjectRecord;
  readonly resolveSessionCwd: (sessionId: string) => string | undefined;
  readonly runPreSessionHooks: (input: {
    readonly projectId: string;
    readonly title: string;
    readonly cwd?: string | undefined;
    readonly driverId?: string | undefined;
    readonly model?: string | undefined;
    readonly source?: string | undefined;
  }) => Promise<void>;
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

  interface PendingChannelReply {
    readonly sessionId: string;
    readonly channelId: string;
    readonly sender: string;
    readonly messageId: string;
    readonly turnId?: string | undefined;
  }

  const pendingChannelRepliesByMessageId = new Map<string, PendingChannelReply>();
  const pendingChannelRepliesByTurnId = new Map<string, PendingChannelReply>();

  const countPendingRepliesForSession = (sessionId: string): number => {
    let count = 0;
    for (const entry of pendingChannelRepliesByMessageId.values()) {
      if (entry.sessionId === sessionId) count += 1;
    }
    for (const entry of pendingChannelRepliesByTurnId.values()) {
      if (entry.sessionId === sessionId) count += 1;
    }
    return count;
  };

  const clearPendingRepliesForSession = (sessionId: string): void => {
    for (const [msgId, entry] of pendingChannelRepliesByMessageId.entries()) {
      if (entry.sessionId === sessionId) pendingChannelRepliesByMessageId.delete(msgId);
    }
    for (const [turnId, entry] of pendingChannelRepliesByTurnId.entries()) {
      if (entry.sessionId === sessionId) pendingChannelRepliesByTurnId.delete(turnId);
    }
  };

  const deliverChannelReply = (entry: PendingChannelReply, rawText: string, turnId: string): void => {
    if (live.daemonStopped || sink.isClosed()) return;
    const reply = rawText.trim();
    if (reply.length === 0) return;
    const boundedReply = reply.length > 3_800 ? `${reply.slice(0, 3_797)}...` : reply;

    if (entry.channelId.startsWith('plugin:')) {
      const pluginSelector = entry.channelId.slice('plugin:'.length).trim();
      const colonIdx = pluginSelector.indexOf(':');
      if (colonIdx > 0 && colonIdx < pluginSelector.length - 1) {
        void pluginHost.sendChannelMessage(pluginSelector, {
          text: boundedReply,
          content: boundedReply,
          sessionId: entry.sessionId,
          turnId,
          sender: entry.sender,
        }).catch(() => {});
      }
      return;
    }

    if (live.channelManager) {
      void live.channelManager.send(entry.channelId, boundedReply).catch(() => {});
    }
  };

  const ensureChannelBindingSenderColumn = (): void => {
    ensureChannelSessionBindingsSchema(sink.db);
    const cols = new Set(
      sink.db.query<{ name: string }, []>('PRAGMA table_info(channel_session_bindings)').all().map((c) => c.name),
    );
    if (!cols.has('sender_key')) {
      sink.db.exec('ALTER TABLE channel_session_bindings ADD COLUMN sender_key TEXT');
    }
  };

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
    const trimmed = rawText.slice(0, 39_000);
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
      const captured = owner.capture([trimmed]);
      const screened = await owner.screen(captured, { signal: daemonShutdownAbort.signal });
      if (screened.status === 'settled') return { text: trimmed, held: false };
      return { text: trimmed, held: true, holdReason: screened.reason };
    } catch {
      return { text: trimmed, held: true, holdReason: 'route-unavailable' };
    } finally {
      await owner.close().catch(() => {});
    }
  };

  const dispatchScopedPush: DaemonChannelBridge['dispatchScopedPush'] = (input) => {
    const remote = live.remoteAccessService;
    if (!remote || live.daemonStopped || sink.isClosed()) return;
    const exportCtx = buildDefaultExportRedactionContext({
      profileValues: live.ownerProfileStore?.exportMaskValues() ?? [],
    });
    const safeTitle = redactExportText(input.title, exportCtx);
    const safeBody = redactExportText(input.body, exportCtx);
    const safeData = input.data
      ? (redactValue(input.data, 'export', exportCtx) as Readonly<Record<string, unknown>>)
      : undefined;
    const authorizedDevices = remote.listDevices(500, { includeRevoked: false }).filter((d) => {
      if (d.revokedAt !== undefined) return false;
      return input.requiredAnyScopes.some((scope) => d.scopes.includes(scope));
    });
    if (authorizedDevices.length === 0) return;
    void Promise.all(
      authorizedDevices.map((d) =>
        remote.dispatchPush({
          deviceId: d.id,
          title: safeTitle,
          body: safeBody,
          ...(safeData ? { data: safeData } : {}),
        }).catch(() => 0),
      ),
    ).catch(() => {});
  };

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

  /** Follows a repair on the machine that leads the group, and looks whether the branch passes after it. */
  const followRepairThere = async (ciWatch: CiWatchService, watchId: string, continuationId: string, run: RunOnLeader): Promise<void> => {
    markTriggerOrigin(run.sessionId);
    if (!ciWatch.completeContinuation(continuationId, 'running', run.sessionId)) {
      // It was called off while the machine was asked.
      run.stop();
      return;
    }
    const end = await run.ended.then(() => 'completed' as const, () => 'failed' as const);
    if (live.daemonStopped || sink.isClosed() || live.ciWatchService !== ciWatch) return;
    ciWatch.completeContinuation(continuationId, end);
    // The watch here hears nothing of what was pushed there, so another failure looks like the old one to it.
    const { target, checks, newlyFailing } = await ciWatch.check(watchId);
    if (target.retiredAt !== undefined || target.lastStatus !== 'failing') return;
    const { runs } = ciWatch.failureOf(target, checks);
    const { isTakenHere, takenBy } = ciWatch.knownFailures.find(runs);
    if (newlyFailing || (runs.length > 0 && !isTakenHere && takenBy.length === 0)) handleCiFailure(target, checks);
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
    const rawSummary = checkDetails || (target.failingChecks.length > 0 ? target.failingChecks.join(', ') : 'CI check failed');
    void (async () => {
      const screenedSummary = await screenUntrustedContent(`ci-failure:${repo}`, rawSummary);
      if (live.daemonStopped || sink.isClosed()) return;
      const summary = screenedSummary.held
        ? `[CI failure summary quarantined by security screening: ${screenedSummary.holdReason ?? 'protected-input'}]`
        : screenedSummary.text;
      const contract = target.contractId ? live.contractsEngine?.getContractDetail(target.contractId)?.contract : undefined;
      // Screen every failing check name before handing it to `beginContinuation` so raw untrusted check names
      // are never interpolated outside the untrusted CI log fence.
      const failingChecks = project && !screenedSummary.held && contract?.status !== 'cancelled' ? await screenCheckNames(target) : undefined;
      if (live.daemonStopped || sink.isClosed()) return;
      const machines = getClusterBridges();
      const ciWatch = capturedCiWatch && live.ciWatchService === capturedCiWatch ? capturedCiWatch : undefined;
      const mayRepair = Boolean(
        ciWatch && failingChecks && !ciWatch.whyNoRepair(target.id, target.policyRevision)
        // An earlier repair goes on there, although GoodVibes was restarted here.
        && !ciWatch.listContinuations(target.id).some(({ sessionId }) => sessionId !== undefined && machines?.worksElsewhere(sessionId)),
      );
      const failure = ciWatch?.failureOf(target, checks);
      if (ciWatch && failure && machines) {
        const lookUp = async (): Promise<CiFailure> => ciWatch.failureOf(target, (await ciWatch.check(target.id)).checks);
        const isMine = await machines.takeCiFailure(failure, mayRepair, lookUp);
        if (live.daemonStopped || sink.isClosed()) return;
        if (!isMine) {
          if (mayRepair) ciWatch.countRepairElsewhere(target.id);
          return;
        }
      }
      dispatchScopedPush({
        title: `CI failed: ${repo}@${target.ref}`,
        body: summary.slice(0, 180),
        requiredAnyScopes: ['admin', 'session:read'],
      });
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
        return;
      }
      const { repairPrompt, continuation } = contRes;
      const run = isSurfaceLeader('ci-watch') ? null : await machines?.startOnLeader({
        project,
        title,
        prompt: repairPrompt,
        signal: daemonShutdownAbort.signal,
        ci: { ...failure, summary },
      }).catch(() => null);
      if (run) {
        await followRepairThere(ciWatch, target.id, continuation.id, run).catch(() => {});
        return;
      }
      let createdSessionId: string | undefined;
      try {
        if (!live.daemonStopped && !sink.isClosed() && live.ciWatchService === ciWatch) {
          await runPreSessionHooks({ projectId: project.id, title, cwd: project.path, source: 'ci-watch' });
        }
        if (live.daemonStopped || sink.isClosed() || live.ciWatchService !== ciWatch) {
          ciWatch.completeContinuation(continuation.id, 'failed');
          return;
        }
        const s = engine.createSession({ projectId: project.id, title });
        createdSessionId = s.id;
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
        if (createdSessionId && !sink.isClosed() && sink.getSession(createdSessionId)) {
          try { engine.deleteSession(createdSessionId); } catch { /* ignore */ }
        }
        ciWatch.completeContinuation(continuation.id, 'failed');
      }
    })();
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

  const handleChannelInbound: DaemonChannelBridge['handleChannelInbound'] = async (msg, opts) => {
    if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) return;
    if (!isSurfaceLeader('channels')) return;
    // What a channel passes on is the user's own message. It runs as if typed here: at the user's level,
    // unmarked, and without stopping what is running. Two things are text from outside instead: a
    // Telegram message from an account that is not added, let through from the review, and a plugin's
    // channel, whose public webhook names no account GoodVibes could check.
    const fromOutside = msg.fromReview === true || msg.channelId.startsWith('plugin:');
    const outside = fromOutside ? await screenOutsideMessage(msg) : undefined;
    if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) return;
    const text = outside?.text ?? msg.content;
    const safeSender = outside?.sender ?? (msg.sender.replace(/[\r\n]+/g, ' ').trim() || 'you');
    let targetSessionId: string | undefined;
    let isNewlyBoundSession = false;
    let wasAlreadyChannelBound = false;
    ensureChannelBindingSenderColumn();
    const channelProjectId = resolveChannelProjectId(msg.channelId);
    const inboundCaller = requestPrincipalStorage.getStore();
    const canImplicitBindExistingSession =
      opts?.allowAdminImplicitBind === true && !isRestrictedDevicePrincipal(inboundCaller);
    if (msg.sessionId) {
      const existingTarget = sink.getSession(msg.sessionId);
      if (!existingTarget || existingTarget.status === 'closed') return;
      const bound = sink.db.query<{ channel_id: string }, [string, string]>(
        'SELECT channel_id FROM channel_session_bindings WHERE channel_id = ? AND session_id = ?',
      ).get(msg.channelId, existingTarget.id);
      if (!bound) {
        if (!canImplicitBindExistingSession) {
          // Only a session the channel already writes to can be named here, so a public webhook can never
          // reach another live session.
          return;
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
      if (project) {
        const channelTitle = `Channel: ${safeSender.slice(0, 32)}`;
        try {
          await runPreSessionHooks({
            projectId: project.id,
            title: channelTitle,
            cwd: project.path,
            source: 'channel',
          });
        } catch {
          return;
        }
        if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) return;
        const created = engine.createSession({ projectId: project.id, title: channelTitle });
        sink.db.query(
          'INSERT OR IGNORE INTO channel_session_bindings (channel_id, session_id, created_at, sender_key) VALUES (?, ?, ?, ?)',
        ).run(msg.channelId, created.id, Date.now(), safeSender);
        targetSessionId = created.id;
        isNewlyBoundSession = true;
      }
    }
    if (targetSessionId) {
      const lockedTargetSessionId = targetSessionId;
      await withKeyedLock(sessionMutationLocks, lockedTargetSessionId, async () => {
        if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) return;
        const lockedSess = sink.getSession(lockedTargetSessionId);
        if (!lockedSess || lockedSess.status === 'closed') return;
        if (outside?.holdReason !== undefined) {
          if (isNewlyBoundSession) lockOutsideSession(lockedTargetSessionId, { channelId: msg.channelId, sender: safeSender });
          // Fail closed: quarantine held channel sender/content without killing any active turn or injecting into a model turn
          sink.commit([{
            sessionId: lockedTargetSessionId,
            event: {
              type: 'message.upserted',
              message: {
                id: `ch_hold_${randomUUID()}`,
                sessionId: lockedTargetSessionId,
                role: 'system',
                content: `[Inbound channel "${msg.channelId}" message from ${safeSender} quarantined by security screening: ${outside.holdReason}]`,
                deliveryState: 'sent',
                createdAt: Date.now(),
                updatedAt: Date.now(),
              },
            },
          }]);
          return;
        }
        if (fromOutside) {
          await holdOutsideSession(lockedSess, { channelId: msg.channelId, sender: safeSender, text }, wasAlreadyChannelBound);
          if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) return;
          const postStopSess = sink.getSession(lockedTargetSessionId);
          if (!postStopSess || postStopSess.status === 'closed') return;
        }
        const sent = engine.sendMessage(
          lockedTargetSessionId,
          `[Channel ${msg.channelId} from ${safeSender}]: ${text}`,
          { explicitOwnerTurn: !fromOutside },
        );
        if (countPendingRepliesForSession(lockedTargetSessionId) < 16) {
          const pendingEntry: PendingChannelReply = {
            sessionId: lockedTargetSessionId,
            channelId: msg.channelId,
            sender: safeSender,
            messageId: sent.messageId,
            ...(!sent.queued && sent.turnId ? { turnId: sent.turnId } : {}),
          };
          if (!sent.queued && sent.turnId) {
            pendingChannelRepliesByTurnId.set(sent.turnId, pendingEntry);
          } else {
            pendingChannelRepliesByMessageId.set(sent.messageId, pendingEntry);
          }
        }
      });
    }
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
          try {
            await runPreSessionHooks({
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
        await Promise.race([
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
            || (env.event.type === 'turn.cancelled' && !env.event.isSteered)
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

  const handleWatcherChanges: DaemonChannelBridge['handleWatcherChanges'] = (changes) => {
    // A watcher belongs to the machine it was made on, and what changed there is dealt with there.
    if (live.daemonStopped || sink.isClosed() || !live.triggersEngine) return;
    const projects = sink.listProjects();
    for (const ch of changes) {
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
          try {
            await runPreSessionHooks({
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
    try {
      await runPreSessionHooks({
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
      (req.conversationId ?? '').slice(0, 256).replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 64) || 'assist';
    const haTitle = `Home Assistant: ${safeConvId}`;
    await runPreSessionHooks({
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
    return new Promise<string>((resolveReply, rejectReply) => {
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(timer);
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
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        safeCancelTurn();
        rejectReply(new Error('Home Assistant turn timed out'));
      }, 60_000);
      unrefTimer(timer);
      daemonShutdownAbort.signal.addEventListener('abort', onShutdown, { once: true });
      const unsub = sink.subscribe((envelope) => {
        if (settled) return;
        if (envelope.sessionId !== sess.id && !(envelope.event.type === 'session.deleted' && envelope.event.sessionId === sess.id)) return;
        if (envelope.event.type === 'turn.completed') {
          settled = true;
          cleanup();
          resolveReply(envelope.event.content);
        } else if (envelope.event.type === 'turn.failed') {
          settled = true;
          cleanup();
          rejectReply(new Error(envelope.event.error));
        } else if (envelope.event.type === 'turn.cancelled' && !envelope.event.isSteered) {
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
      if (pluginHost.hasEventSubscribers(ev.type)) {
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
        }).catch(() => {});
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
        clearPendingRepliesForSession(ev.sessionId);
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
      // A turn stopped for an instruction goes on with that in the next one.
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
        (ev.type === 'turn.completed' || ev.type === 'turn.failed' || ev.type === 'turn.cancelled')
        && delegatedChildSessions.has(ev.sessionId)
        && !pausedFleetSessions.has(ev.sessionId)
        && sink.listQueued(ev.sessionId).length === 0
      ) {
        fleet.finishNode(`sub_${ev.sessionId}`, ev.type === 'turn.failed' ? 'error' : 'done');
        releaseDelegatedChild(ev.sessionId);
      }
      if (ev.type === 'queue.dequeued') {
        const queuedReply = pendingChannelRepliesByMessageId.get(ev.itemId);
        if (queuedReply && queuedReply.sessionId === ev.sessionId) {
          pendingChannelRepliesByMessageId.delete(ev.itemId);
          pendingChannelRepliesByTurnId.set(ev.turnId, { ...queuedReply, turnId: ev.turnId });
        }
      } else if (ev.type === 'turn.started') {
        const queuedReply = pendingChannelRepliesByMessageId.get(ev.userMessageId);
        if (queuedReply && queuedReply.sessionId === ev.sessionId) {
          pendingChannelRepliesByMessageId.delete(ev.userMessageId);
          pendingChannelRepliesByTurnId.set(ev.turnId, { ...queuedReply, turnId: ev.turnId });
        }
      } else if (ev.type === 'queue.deleted') {
        pendingChannelRepliesByMessageId.delete(ev.itemId);
      }
      if (ev.type === 'turn.failed') {
        const pendingReply = pendingChannelRepliesByTurnId.get(ev.turnId);
        if (pendingReply && pendingReply.sessionId === ev.sessionId) {
          pendingChannelRepliesByTurnId.delete(ev.turnId);
          const rawReason = ev.error.trim();
          const notice = rawReason
            ? `[GoodVibes] Turn failed: ${rawReason.slice(0, 400)}`
            : '[GoodVibes] Turn failed before a reply could be generated.';
          deliverChannelReply(pendingReply, notice, ev.turnId);
        }
      } else if (ev.type === 'turn.cancelled') {
        const pendingReply = pendingChannelRepliesByTurnId.get(ev.turnId);
        if (pendingReply && pendingReply.sessionId === ev.sessionId) {
          pendingChannelRepliesByTurnId.delete(ev.turnId);
          const instruction = instructionAfter(sink, ev);
          if (instruction) pendingChannelRepliesByMessageId.set(instruction.id, pendingReply);
          else deliverChannelReply(pendingReply, '[GoodVibes] Request was cancelled before completion.', ev.turnId);
        }
      } else if (ev.type === 'turn.completed') {
        const pendingReply = pendingChannelRepliesByTurnId.get(ev.turnId);
        if (pendingReply && pendingReply.sessionId === ev.sessionId) {
          pendingChannelRepliesByTurnId.delete(ev.turnId);
          deliverChannelReply(pendingReply, ev.content, ev.turnId);
        }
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
          const exportCtx = buildDefaultExportRedactionContext({
            profileValues: live.ownerProfileStore?.exportMaskValues() ?? [],
          });
          const safeError = redactExportText(ev.error.trim(), exportCtx).trim();
          dispatchScopedPush({
            title: 'GoodVibes turn failed',
            body: safeError.slice(0, 140) || 'Turn failed',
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
    const exportCtx = buildDefaultExportRedactionContext({
      profileValues: live.ownerProfileStore?.exportMaskValues() ?? [],
    });
    const safeContent = redactExportText(content, exportCtx).trim();
    dispatchScopedPush({
      title: 'GoodVibes turn completed',
      body: safeContent.slice(0, 140) || 'Completed',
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
    handleTriggerBusEvent,
    handleScheduleDue,
    handleWatcherChanges,
    handlePromptTrigger,
    handleHomeAssistantTurn,
    attachRuntimeEventSubscription,
  };
}
