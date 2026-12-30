import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  agentRowId,
  firstChars,
  PURCHASE_TOOL,
  shortTitle,
  type AssistantMachines,
  type DriverId,
  type EventEnvelope,
  type ProjectRecord,
  type RpcOutcome,
  type SessionRecord,
} from '@goodvibes/contracts';
import { orAborted, SteerNotSentError } from '@goodvibes/driver-core';
import type { FleetCoordinator } from '@goodvibes/fleet';
import type { GitHubCheckRun } from '@goodvibes/forge-github';
import type { EventSink, SessionEngine } from '@goodvibes/kernel';
import type { NewThing } from '@goodvibes/mod-assistant';
import type { ArrivedFile } from '@goodvibes/mod-channels';
import type { CiFailure, CiWatchTarget } from '@goodvibes/mod-ci-watch';
import type { TurnInjectionHistory } from '@goodvibes/mod-knowledge';
import type { Notice, RemoteAccessService } from '@goodvibes/mod-remote-access';
import type { CardMaterialRedactor } from '@goodvibes/redaction';
import type { ScheduleRecord, ScheduleRunContext } from '@goodvibes/mod-schedules';
import type { SkillsIndexDeltaTracker } from '@goodvibes/mod-skills';
import type { TriggeredChat } from '@goodvibes/mod-triggers';
import type { WatcherChange } from '@goodvibes/mod-watchers';
import {
  createProtectedSourceOwner,
  piecesToScreen,
  type ExposureTracker,
  type PolicyGate,
} from '@goodvibes/policy';
import { redactExportText, redactValue } from '@goodvibes/redaction';
import { Pace } from '@goodvibes/sandbox';
import { z } from 'zod';
import { ARRIVED_CALL } from './assistant-channels.ts';
import { isOnlyShown } from './assistant-chat-copy.ts';
import { checkThing, notRunThing } from './assistant-sources.ts';
import {
  buildDefaultExportRedactionContext,
  deleteSessionCeiling,
  isRestrictedDevicePrincipal,
  requestPrincipalStorage,
  withKeyedLock,
} from './auth-principals.ts';
import { getFiles, type GotFiles } from './channel-files.ts';
import { chatLine, type ChannelReplies } from './channel-replies.ts';
import type { DaemonClusterBridges } from './cluster-bridges.ts';
import type {
  ActiveDriverSessionEntry,
  DaemonContext,
  DaemonLiveServices,
  NarrowSessionCeilingOverrides,
} from './daemon-context.ts';
import type { NoticeAbout } from './device-notices.ts';
import type { FinishedTurn } from './finished-turns.ts';
import type { IdleDriverSessions } from './idle-driver-sessions.ts';
import type { IntoReplies } from './into-replies.ts';
import { ensureChannelSessionBindingsSchema } from './daemon-migrations.ts';
import type { DaemonPluginHost } from './plugin-loader.ts';
import { attachFiles, removeFiles } from './program-messages.ts';
import type { SharedChats } from './shared-chats.ts';
import { TURN_HUNG, watchForHang } from './turn-hang.ts';

/** What the chats of conversations with Home Assistant are kept under, among those of the channels. No channel has this ID. */
const HOME_ASSISTANT = 'channels.homeassistant.turn';
/** What a notification says. */
const PUSH_TITLE_CHARS = 120;
const PUSH_BODY_CHARS = 180;
/** How much of a text is read for that. */
const PUSH_READ_CHARS = 4_000;
/** What the history of a trigger says about an event. All of it stands in its chat. */
const TRIGGER_ABOUT_CHARS = 300;

/** A message from a channel, as one machine passes it on to the one the assistant works on. */
const ArrivedSchema = z.object({
  id: z.string().min(1),
  channelId: z.string().min(1),
  sender: z.string(),
  content: z.string(),
  /** Where its files are, as JSON. */
  files: z.string().optional(),
});
type Arrived = z.infer<typeof ArrivedSchema>;

/** What a session gets of a message from a chat. */
interface Taken extends Pick<GotFiles, 'files' | 'missing'> {
  readonly text: string;
  /** Why it is kept away from the agent. */
  readonly holdReason: string | undefined;
}

/** What devices are told. Of a long text they get the beginning, and those with limited rights without the owner's details. */
export interface DeviceNews {
  readonly title: string;
  readonly body: string;
  readonly data?: Readonly<Record<string, unknown>> | undefined;
  readonly about: NoticeAbout;
  readonly requiredAnyScopes: readonly ('admin' | 'session:read')[];
}

export interface DaemonChannelBridge {
  /** Tells devices something, and goes on trying where that is not possible now. Gives back how many devices there are to tell. */
  readonly dispatchScopedPush: (news: DeviceNews) => number;
  /** One try, while something else can tell them otherwise. Settles with how many devices were told. */
  readonly tellDevicesOnce: (news: DeviceNews) => Promise<number>;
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
      /** They are at the chat service until a session takes the message. */
      readonly files?: readonly ArrivedFile[] | undefined;
      readonly sessionId?: string | undefined;
      readonly fromReview?: true | undefined;
    },
    opts?: {
      readonly allowAdminImplicitBind?: boolean | undefined;
      /** Another machine may answer it when this one can't, so nothing is said in the chat yet. */
      readonly mayGoElsewhere?: boolean | undefined;
      /**
       * Another machine got it, and it only comes here as a code for a bank. `isOneOfSeveral`: a bank asks about a
       * purchase on another machine too. `shownAs` is the name of a channel that this machine doesn't have.
       */
      readonly onlyForBank?: { readonly isOneOfSeveral: boolean; readonly shownAs?: string | undefined } | undefined;
    },
    /** False when no session here can take it. Rejects when GoodVibes ends before one has. */
  ) => Promise<boolean>;
  /** Shows the user a text in the session this channel goes on in. False when there is none. */
  readonly noteInChannelSession: (channelId: string, text: string) => boolean;
  /** Whether a session here has this message already, or keeps it for later. */
  readonly isInSession: (messageId: string) => boolean;
  /** A message for the assistant that another machine of the group got, which passes it on because the assistant works here. */
  readonly takeArrived: (arrived: unknown) => Promise<RpcOutcome>;
  readonly handleTriggerBusEvent: (env: EventEnvelope) => void;
  readonly handleScheduleDue: (
    sched: ScheduleRecord,
    runCtx?: ScheduleRunContext,
  ) => Promise<void>;
  readonly handleWatcherChanges: (changes: readonly WatcherChange[]) => void;
  /** Settles when the reply has ended. */
  readonly handlePromptTrigger: (chat: TriggeredChat) => Promise<void>;
  readonly handleHomeAssistantTurn: (req: {
    readonly text: string;
    readonly deviceId?: string | undefined;
    readonly conversationId?: string | undefined;
  }) => Promise<string>;
  readonly attachRuntimeEventSubscription: () => () => void;
}

export function createDaemonChannelBridge(deps: {
  readonly dataDir: string;
  readonly sink: EventSink;
  readonly engine: SessionEngine;
  readonly channelReplies: ChannelReplies;
  readonly getIntoReplies: () => Pick<IntoReplies, 'put'>;
  readonly sharedChats: Pick<SharedChats, 'bringUp'>;
  readonly policy: PolicyGate;
  readonly exposure: ExposureTracker;
  readonly fleet: FleetCoordinator;
  readonly pluginHost: DaemonPluginHost;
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
  readonly runPreSessionHooks: DaemonContext['runPreSessionHooks'];
  readonly markTriggerOrigin: (sessionId: string, parentSessionId?: string) => void;
  readonly isTriggerOrigin: (sessionId: string) => boolean;
  readonly markDelegatedChild: (sessionId: string, depth: number) => void;
  readonly releaseDelegatedChild: (sessionId: string) => void;
  readonly deleteSessionProvenance: (sessionId: string) => void;
  readonly whenTriggerReplyEnded: (sessionId: string) => Promise<void>;
  readonly triggerReplyEnded: (sessionId: string) => void;
  readonly narrowSessionCeiling: (
    sessionId: string,
    sourceSessionId?: string,
    extraOverrides?: NarrowSessionCeilingOverrides,
  ) => void;
  readonly clearCoreToolSession: (sessionId: string) => void;
  /** Something is new, and nobody's chat has told of it. */
  readonly tellAssistant: (things: readonly NewThing[]) => void;
  readonly getAssistantMachines: () => Pick<AssistantMachines, 'isChatHere' | 'isDoneHere' | 'where' | 'passOn'>;
}): DaemonChannelBridge {
  const {
    dataDir,
    sink,
    engine,
    channelReplies,
    getIntoReplies,
    sharedChats,
    policy,
    exposure,
    fleet,
    pluginHost,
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
    markDelegatedChild,
    releaseDelegatedChild,
    deleteSessionProvenance,
    whenTriggerReplyEnded,
    triggerReplyEnded,
    narrowSessionCeiling,
    clearCoreToolSession,
    tellAssistant,
    getAssistantMachines,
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
            throw new Error('GoodVibes is stopping.');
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

  /** Whether it is of something all machines of the group have, so that one of them tells of it. */
  const isOfAllMachines = ({ about, data }: DeviceNews): boolean => {
    if (/^(?:assistant|mail):/.test(about)) return true;
    const sessionId = data?.['sessionId'];
    return typeof sessionId === 'string' && sink.getSession(engine.userSessionOf(sessionId))?.assistant === true;
  };

  /** What each device that may know of it is told. */
  const noticesOf = (remote: RemoteAccessService, news: DeviceNews): readonly Notice[] => {
    const { title, body, data, about, requiredAnyScopes } = news;
    const isForAll = isOfAllMachines(news);
    const exportCtx = buildDefaultExportRedactionContext({
      profileValues: live.ownerProfileStore?.exportMaskValues() ?? [],
    });
    const safeData = data && (redactValue(data, 'export', exportCtx) as typeof data);
    return remote.listDevices({ includeRevoked: false }).flatMap((d) => {
      if (d.revokedAt !== undefined || !requiredAnyScopes.some((scope) => d.scopes.includes(scope))) return [];
      // A device that was paired with another machine and never used here has no page of what is only here.
      if (d.isFromGroup && d.lastSeenAt === undefined && !isForAll) return [];
      // One with all rights sees the same in the app, too.
      const hasAllRights = d.scopes.includes('admin');
      const shown = (text: string, maxChars: number): string => {
        const start = firstChars(text.trim(), PUSH_READ_CHARS);
        return shortTitle(hasAllRights ? start : redactExportText(start, exportCtx), maxChars);
      };
      const sentData = hasAllRights ? data : safeData;
      return [{
        deviceId: d.id,
        title: shown(title, PUSH_TITLE_CHARS),
        body: shown(body, PUSH_BODY_CHARS),
        ...(sentData ? { data: sentData } : {}),
        about,
        // Should it lose its rights while this waits, it doesn't get what only those with all of them see.
        scopes: hasAllRights ? ['admin'] : requiredAnyScopes,
      }];
    });
  };
  const deviceTeller = (): RemoteAccessService | null => (live.daemonStopped || sink.isClosed() ? null : live.remoteAccessService);
  const dispatchScopedPush: DaemonChannelBridge['dispatchScopedPush'] = (news) => {
    const remote = deviceTeller();
    if (!remote) return 0;
    try {
      return noticesOf(remote, news).filter((notice) => remote.notify(notice) > 0).length;
    } catch {
      return 0;
    }
  };
  const tellDevicesOnce: DaemonChannelBridge['tellDevicesOnce'] = async (news) => {
    const remote = deviceTeller();
    if (!remote) return 0;
    const told = await Promise.all(noticesOf(remote, news).map((notice) => remote.dispatchPush(notice).then(({ sent }) => sent > 0, () => false)));
    return told.filter(Boolean).length;
  };

  /** The names of the failed checks, cleaned; undefined when one of them is held back. */
  const screenCheckNames = async (target: CiWatchTarget): Promise<string[] | undefined> => {
    const names = target.failingChecks.map((name) => name.replace(/[\r\n]+/g, ' ').trim()).filter(Boolean);
    if (names.length === 0) return names;
    const { held } = await screenUntrustedContent(`ci-check-name:${target.owner}/${target.repo}`, names.join('\n'));
    return held ? undefined : names;
  };

  const handleCiFailure: DaemonChannelBridge['handleCiFailure'] = (target, checks = []) => {
    if (sink.isClosed()) return;
    const capturedCiWatch = live.ciWatchService;
    capturedCiWatch?.noteUntold(target);
    if (live.daemonStopped) {
      capturedCiWatch?.putRepairOff(target.id);
      return;
    }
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
    const push = (body: string): boolean => {
      const devices = dispatchScopedPush({
        title: `CI failed: ${repo}@${target.ref}`,
        body,
        about: `ci:${target.id}`,
        requiredAnyScopes: ['admin', 'session:read'],
      });
      capturedCiWatch?.noteTold(target);
      return devices > 0;
    };
    let isAssistantTold = false;
    /** Ends the repair that has begun, so that the next failure can have one. */
    let endRepair: (() => void) | undefined;
    const handle = async (): Promise<void> => {
      const screenedSummary = await screenUntrustedContent(`ci-failure:${repo}`, rawSummary);
      if (live.daemonStopped || sink.isClosed()) return;
      const summary = screenedSummary.held
        ? `[CI failure summary quarantined by security screening: ${screenedSummary.holdReason ?? 'protected-input'}]`
        : screenedSummary.text;
      const contract = target.contractId ? live.contractsEngine?.getContract(target.contractId) : undefined;
      // Null when it was deleted, and undefined when the contracts are switched off
      const isCalledOff = contract === null || contract?.status === 'cancelled';
      // Screen every failing check name before handing it to `beginContinuation` so raw untrusted check names
      // are never interpolated outside the untrusted CI log fence.
      const failingChecks = project && !screenedSummary.held && !isCalledOff ? await screenCheckNames(target) : undefined;
      if (live.daemonStopped || sink.isClosed()) return;
      const machines = getClusterBridges();
      const ciWatch = capturedCiWatch && live.ciWatchService === capturedCiWatch ? capturedCiWatch : undefined;
      // One that waits for the end of a repair is only told now.
      const mayRepair = Boolean(ciWatch && failingChecks && !target.failureWaits && !target.isFromBackup && !ciWatch.whyNoRepair(target.id, target.policyRevision));
      if (!mayRepair) ciWatch?.holdFailure(target.id);
      const failure = ciWatch?.failureOf(target, checks);
      const isTold = target.wasTold || (mayRepair && failure !== undefined && ciWatch?.knownFailures.find(failure.runs).isTold === true);
      if (ciWatch && failure && machines) {
        const lookUp = async (): Promise<CiFailure> => ciWatch.failureOf(target, (await ciWatch.check(target.id)).checks);
        const isMine = await machines.takeCiFailure(failure, mayRepair, lookUp);
        if (live.daemonStopped || sink.isClosed()) return;
        if (!isMine) {
          ciWatch.noteTold(target);
          if (mayRepair) ciWatch.countRepairElsewhere(target.id);
          return;
        }
      }
      let isShown = isTold;
      if (isTold) ciWatch?.noteTold(target);
      else isShown = push(target.isFromBackup ? `It may be repaired where your backup comes from, so no repair begins here. ${summary}` : summary);
      isAssistantTold = true;
      tellAssistant([checkThing(target, { runs: failure?.runs ?? [], summary, isShown })]);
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
      const couldNotBegin = (): void => {
        // When GoodVibes ends, it is put off.
        if (!live.daemonStopped) ciWatch.completeContinuation(continuation.id, 'failed');
      };
      endRepair = couldNotBegin;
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
        couldNotBegin();
        return;
      }
      if (run) {
        markTriggerOrigin(run.sessionId);
        live.assistantWork?.followNow(run.sessionId);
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
          couldNotBegin();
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
        couldNotBegin();
        if (createdSessionId && !sink.isClosed() && sink.getSession(createdSessionId)) {
          try { engine.deleteSession(createdSessionId); } catch { /* ignore */ }
        }
      }
    };
    // What is cut off when GoodVibes ends, such as a hook, can take longer to end than GoodVibes.
    orAborted(handle(), daemonShutdownAbort.signal).catch((err: unknown) => {
      if (live.daemonStopped || sink.isClosed()) return;
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`[goodvibes-daemon] The failed CI run of ${repo}@${target.ref} could not be handled: ${reason}`);
      const summary = `No agent repairs it: ${reason}`;
      const isShown = push(summary);
      if (!isAssistantTold) tellAssistant([checkThing(target, { runs: [], summary, isShown })]);
      endRepair?.();
    }).then(() => {
      if (live.daemonStopped && !sink.isClosed()) capturedCiWatch?.putRepairOff(target.id);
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
    const safeSender = outside?.sender ?? (msg.sender.replace(/[\r\n]+/g, ' ').trim() || 'you');
    // The second of two quick messages goes into the session that the first one begins.
    return withKeyedLock(arrivals, `${msg.channelId}\0${safeSender}`, async () => {
      assertNotEnding();
      try {
        if (!fromOutside && !opts?.onlyForBank && isForAssistant(msg) && !getAssistantMachines().isDoneHere(ARRIVED_CALL, msg) && !isBankCode(msg.content)) {
          return await passToAssistant({ ...msg, sender: safeSender });
        }
        return await takeIn(msg, { text: outside?.text ?? msg.content, holdReason: outside?.holdReason, safeSender, fromOutside }, opts);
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

  const takeIn = async (
    msg: Parameters<DaemonChannelBridge['handleChannelInbound']>[0],
    { text, holdReason, safeSender, fromOutside }: Pick<Taken, 'text' | 'holdReason'> & { readonly safeSender: string; readonly fromOutside: boolean },
    opts: Parameters<DaemonChannelBridge['handleChannelInbound']>[1],
  ): Promise<boolean> => {
    let got: Taken = { text, holdReason, files: [], missing: [] };
    try {
      got = await withFiles(msg, got, fromOutside);
      return await bringIntoSession(msg, { ...got, safeSender, fromOutside }, opts);
    } finally {
      await removeFiles(got.files);
    }
  };

  /** Whether the user writes to the assistant: the channel has no project of its own, and they have set the assistant up. */
  const isForAssistant = ({ channelId, sessionId }: { readonly channelId: string; readonly sessionId?: string | undefined }): boolean => {
    if (!live.assistant?.chat) return false;
    const named = sessionId ? sink.getSession(sessionId) : undefined;
    return named && named.status !== 'closed' ? named.assistant === true : resolveChannelProjectId(channelId) === undefined;
  };

  /** A code for a purchase of this machine is needed here, wherever the assistant is. */
  const isBankCode = (text: string): boolean => live.activePaymentsHandle?.chatForCode(text, undefined) !== undefined;

  /** The assistant works on another machine of the group, which has the same channels and answers there itself. */
  const passToAssistant = async (
    { id = randomUUID(), channelId, sender, content, files }: Parameters<DaemonChannelBridge['handleChannelInbound']>[0],
  ): Promise<boolean> => {
    const arrived: Arrived = { id, channelId, sender, content, ...(files ? { files: JSON.stringify(files) } : {}) };
    const stop = daemonShutdownAbort.signal;
    return await orAborted(getAssistantMachines().passOn(ARRIVED_CALL, arrived, stop), stop) === true;
  };

  const takeArrived: DaemonChannelBridge['takeArrived'] = async (params) => {
    const { files, ...msg } = ArrivedSchema.parse(params);
    const { channelManager } = live;
    try {
      if (!channelManager?.getProfile(msg.channelId)) {
        const where = `on ${getAssistantMachines().where()?.name ?? 'the computer'}, where your assistant works`;
        throw new Error(channelManager ? `This channel isn't set up ${where}.` : `The channels are turned off ${where}.`);
      }
      const said = { text: msg.content, holdReason: undefined, safeSender: msg.sender, fromOutside: false };
      return { ok: true, result: await takeIn({ ...msg, files: files === undefined ? undefined : channelManager.readFiles(files) }, said, undefined) };
    } catch (err) {
      // Without an answer it is passed on again, to the machine that has the assistant by then.
      if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) return new Promise(() => {});
      return { ok: false, code: 'NOT_TAKEN', message: err instanceof Error ? err.message : String(err), status: 409 };
    }
  };

  /** Gets the files of a message. What is said in a voice message, and why something is missing, comes into its text. */
  const withFiles = async (
    msg: Parameters<DaemonChannelBridge['handleChannelInbound']>[0],
    before: Taken,
    fromOutside: boolean,
  ): Promise<Taken> => {
    if (!msg.files || before.holdReason !== undefined || (msg.id !== undefined && isInSession(msg.id))) return before;
    const { channelManager: channels, voice } = live;
    if (!channels) throw new Error('The channels are turned off.');
    const { files, spoken, missing, notWritten } = await getFiles(msg.channelId, msg.files, { dataDir, channels, voice, stop: daemonShutdownAbort.signal });
    const said = [before.text, spoken].filter(Boolean).join('\n') || (files.length > 0 ? `Attached ${files.map(({ name }) => name).join(', ')}` : '');
    const text = [
      said,
      ...missing.map((sentence) => `[${sentence}${fromOutside ? '' : ' The chat was told.'}]`),
      ...notWritten.map((sentence) => `[${sentence}]`),
    ].filter(Boolean).join('\n');
    if (!fromOutside) return { text, holdReason: undefined, files, missing };
    const screened = await screenUntrustedContent(`channel:${msg.channelId}`, text);
    return { text: screened.text, holdReason: screened.held ? screened.holdReason ?? 'protected-input' : undefined, files, missing };
  };

  const noteInChannelSession: DaemonChannelBridge['noteInChannelSession'] = (channelId, text) => {
    if (live.daemonStopped || sink.isClosed()) return false;
    ensureChannelSessionBindingsSchema(sink.db);
    const sessionId = isForAssistant({ channelId }) ? live.assistant?.chat?.sessionId : sink.db.query<{ session_id: string }, [string]>(
      'SELECT session_id FROM channel_session_bindings WHERE channel_id = ? ORDER BY created_at DESC, rowid DESC',
    ).all(channelId).map(({ session_id }) => sink.getSession(session_id)).find((found) => found && found.status !== 'closed')?.id;
    if (sessionId === undefined) return false;
    engine.addNote({ sessionId, id: `channel_${randomUUID()}`, text, tone: 'plain' });
    return true;
  };

  const isInSession = (messageId: string): boolean => !sink.isClosed()
    && sink.db.query('SELECT 1 FROM messages WHERE id = ?1 UNION ALL SELECT 1 FROM queued_messages WHERE id = ?1').get(messageId) !== null;

  const bringIntoSession = async (
    msg: Parameters<DaemonChannelBridge['handleChannelInbound']>[0],
    { text, safeSender, fromOutside, holdReason, files, missing }: Taken & { readonly safeSender: string; readonly fromOutside: boolean },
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
    // Text from outside never comes into the chat of the assistant, which would only be allowed to read from then on.
    const existingTarget = namedSession?.status === 'closed' || namedSession?.assistant ? undefined : namedSession;
    if (msg.sessionId && !existingTarget && !canImplicitBindExistingSession) return false;
    const assistantChat = !fromOutside && !opts?.onlyForBank && isForAssistant(msg) ? live.assistant?.chat?.sessionId : undefined;
    // A session the user's own channel was tied to can be closed by now. Then it goes on as any other chat.
    if (assistantChat !== undefined) {
      targetSessionId = assistantChat;
    } else if (existingTarget) {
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
    // A code for the user's bank belongs where the purchase was made, also when it is written in another chat.
    const { onlyForBank } = opts ?? {};
    const forBank = fromOutside ? undefined : live.activePaymentsHandle?.chatForCode(text, onlyForBank ? undefined : targetSessionId);
    if (forBank === 'several' || (forBank && onlyForBank?.isOneOfSeveral)) {
      channelReplies.tellNotTaken(chat, 'Several payments are waiting for their bank, and this could be for any of them. Write it in the app, in the chat of the purchase.');
      return true;
    }
    const purchaseChat = forBank && sink.getSession(forBank.chat);
    const isForBank = purchaseChat !== undefined && purchaseChat.status !== 'closed';
    if (isForBank) targetSessionId = purchaseChat.id;
    else if (onlyForBank) return false;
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
      const attachments = await attachFiles(dataDir, lockedTargetSessionId, files);
      if (fromOutside) {
        await holdOutsideSession(lockedSess, { ...chat, text }, wasAlreadyChannelBound);
        assertNotEnding();
        const postStopSess = sink.getSession(lockedTargetSessionId);
        if (!postStopSess || postStopSess.status === 'closed') return false;
      }
      if (!fromOutside) {
        // What else was said there is for the session the channel goes on in. The assistant has the same chat on all machines.
        if (!isForBank && assistantChat === undefined) await sharedChats.bringUp(lockedTargetSessionId, chat, { isNew: isNewlyBoundSession, messageId: msg.id });
        assertNotEnding();
        const status = sink.getSession(lockedTargetSessionId)?.status;
        if (status === undefined || status === 'closed') return false;
        live.activePaymentsHandle?.wroteForBank(lockedTargetSessionId, text);
      }
      const content = chatLine({ ...chat, channelId: onlyForBank?.shownAs ?? chat.channelId }, text);
      const messageId = msg.id ?? randomUUID();
      // The agent takes it in and answers beside its work.
      const into = fromOutside || isForBank ? 'not-possible' : await channelReplies.answerInRunning(messageId, chat, () => getIntoReplies().put({
        sessionId: lockedTargetSessionId, content, attachments, messageId, assertNotStopped: assertNotEnding,
      })).catch((err: unknown) => {
        // Stopped meanwhile, the reply takes nothing in, and the message goes out by itself.
        if (err instanceof SteerNotSentError) return 'not-possible' as const;
        throw err;
      });
      if (typeof into === 'string') {
        channelReplies.answerIn(lockedTargetSessionId, chat, () => engine.sendMessage(
          lockedTargetSessionId,
          content,
          { explicitOwnerTurn: !fromOutside, beganByItself: false, messageId, ...(attachments.length > 0 ? { attachments } : {}) },
        ));
      }
      if (missing.length > 0 && !fromOutside) channelReplies.tellNotTaken(chat, missing.join('\n'));
      return true;
    });
    // The session was closed meanwhile: the user's message goes into another one.
    return isTaken || (!fromOutside && bringIntoSession({ ...msg, sessionId: undefined }, { text, safeSender, fromOutside, holdReason, files, missing }, opts));
  };

  // Live `mod-triggers` EventSink evaluation handler, wired via `ModuleContext.subscribeEvents` so
  // it attaches only while `mod-triggers` is enabled and detaches cleanly on module unload.
  /** The project a trigger belongs to, whoever caused the event it reacts to. */
  const projectOfRule = (rule: { readonly projectId?: string | undefined }): ProjectRecord | undefined =>
    rule.projectId ? sink.getProject(rule.projectId) : undefined;

  const handleTriggerBusEvent: DaemonChannelBridge['handleTriggerBusEvent'] = (env) => {
    if (live.daemonStopped || sink.isClosed() || !live.triggersEngine || !env.sessionId) return;
    const ev = env.event;
    if (isShownOnly(env.sessionId)) return;
    const isUntrustedTriggerSource = Boolean(
      isTriggerOrigin(env.sessionId)
      || engine.getSessionOverrides(env.sessionId)?.turnInputParty?.party === 'other',
    );
    if (isUntrustedTriggerSource) return;
    // A trigger for each finished reply would begin something new to look at with each look, without an end.
    if ((ev.type === 'turn.completed' || ev.type === 'turn.failed') && live.assistant?.isLook(env.sessionId)) return;
    if (ev.type === 'turn.completed' || ev.type === 'turn.failed' || ev.type === 'approval.requested' || ev.type === 'checkpoint.created') {
      const payloadText = JSON.stringify(ev);
      const sourceSession = sink.getSession(env.sessionId);
      let eventProject: ProjectRecord | undefined;
      try {
        eventProject = resolveTargetProject(sourceSession?.projectId, `dispatch trigger for ${ev.type}`, { sessionId: env.sessionId });
      } catch {
        eventProject = undefined;
      }
      const what = ev.type === 'turn.failed'
        ? ev.error
        : ev.type === 'approval.requested' ? ev.approval.summary : ev.type === 'checkpoint.created' ? ev.checkpoint.label : undefined;
      const about = [sourceSession && `in "${sourceSession.title}"`, what].filter(Boolean).join(', ');
      live.triggersEngine.evaluateAndExecute(ev.type, payloadText, undefined, {
        source: { projectId: eventProject?.id, about: about ? firstChars(about, TRIGGER_ABOUT_CHARS) : undefined },
      }).catch(() => {});
    }
  };

  /** False when the machine that leads the group did not take the run, so that it belongs here. */
  const runScheduleOnLeader = async (
    sched: ScheduleRecord,
    project: ProjectRecord,
    runCtx: ScheduleRunContext | undefined,
    hasBegun: () => void,
  ): Promise<boolean> => {
    const isOver = AbortSignal.any([daemonShutdownAbort.signal, ...(runCtx ? [runCtx.signal] : [])]);
    const run = await getClusterBridges()?.startOnLeader({ project, title: `Schedule: ${sched.name}`, prompt: sched.prompt, signal: isOver }).catch((err: unknown) => {
      if (isOver.aborted) return null;
      throw err;
    });
    if (!run) return false;
    hasBegun();
    markTriggerOrigin(run.sessionId);
    live.assistantWork?.followNow(run.sessionId);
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

  /** What the assistant has planned it does itself, on the machine it works on. False when it isn't there. */
  const runAsAssistant = async (sched: ScheduleRecord, runCtx: ScheduleRunContext | undefined, hasBegun: () => void): Promise<boolean> => {
    const { assistant } = live;
    if (!assistant?.chat) return false;
    const id = runCtx?.runId ?? randomUUID();
    const isOver = assistant.doPlanned(id, { title: `Schedule: ${sched.name}`, prompt: sched.prompt });
    hasBegun();
    const machine = getAssistantMachines().where();
    if (machine && !machine.isThisOne) runCtx?.addNote(`On ${machine.name}`);
    const stops = [daemonShutdownAbort.signal, ...(runCtx ? [runCtx.signal] : [])];
    try {
      await orAborted(isOver, AbortSignal.any(stops));
    } catch (err) {
      if (!stops.some(({ aborted }) => aborted)) throw err;
      // When GoodVibes ends here, it goes on after the next start.
      if (!live.daemonStopped && !sink.isClosed() && !daemonShutdownAbort.signal.aborted) assistant.leavePlanned(id);
    }
    return true;
  };

  const handleScheduleDue: DaemonChannelBridge['handleScheduleDue'] = async (sched, runCtx) => {
    let isThere = false;
    try {
      await runSchedule(sched, runCtx, () => { isThere = true; runCtx?.hasBegun(); });
    } catch (err) {
      if (!isThere) tellAssistant([notRunThing(runCtx?.runId ?? randomUUID(), `Schedule: ${sched.name}`, err instanceof Error ? err.message : String(err))]);
      throw err;
    }
  };

  /** `hasBegun` is called when its chat is there. */
  const runSchedule = async (sched: ScheduleRecord, runCtx: ScheduleRunContext | undefined, hasBegun: () => void): Promise<void> => {
    if (live.daemonStopped || sink.isClosed() || runCtx?.signal.aborted || daemonShutdownAbort.signal.aborted) return;
    const project = resolveTargetProject(sched.projectId, `dispatch schedule "${sched.name}"`);
    if (project.assistant && await runAsAssistant(sched, runCtx, hasBegun)) return;
    if (!isSurfaceLeader('schedules') && await runScheduleOnLeader(sched, project, runCtx, hasBegun)) return;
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
    hasBegun();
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
              live.assistantWork?.noteHung(session.id);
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
      projects ??= sink.allProjects();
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
      live.triggersEngine.evaluateAndExecute('watcher.changed', payload, undefined, {
        source: { projectId: eventProject?.id, about: resolvedChangePath, watcher: { id: ch.watcherId, path: resolvedChangePath } },
      }).catch(() => {});
    }
  };

  /** What changed, as it may stand in a prompt. */
  const safeChangePath = async ({ id, path }: NonNullable<TriggeredChat['source']['watcher']>): Promise<string> => {
    const onOneLine = (text: string): string => text.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\u200e\u200f]+/g, ' ').trim();
    const { text, held, holdReason } = await screenUntrustedContent(`watcher-path:${id}`, onOneLine(path));
    if (held) throw new Error(`The name of what changed was held back${holdReason ? `: ${holdReason}` : ''}`);
    return onOneLine(text);
  };

  const handlePromptTrigger: DaemonChannelBridge['handlePromptTrigger'] = async ({ rule, source, isOver, hasBegun }) => {
    const { projectId, watcher } = source;
    const project = projectOfRule(rule) ?? resolveTargetProject(projectId, `dispatch trigger "${rule.name}"`);
    const path = watcher ? await safeChangePath(watcher) : undefined;
    if (isOver()) return;
    const title = `${watcher ? 'Watcher' : 'Trigger'}: ${rule.name}`;
    const tellWarnings = await runPreSessionHooks({
      projectId: project.id,
      title,
      cwd: project.path,
      source: watcher ? 'watcher' : projectId ? 'trigger' : 'prompt-trigger',
    });
    if (isOver()) return;
    const sess = engine.createSession({ projectId: project.id, title });
    hasBegun();
    markTriggerOrigin(sess.id);
    tellWarnings(sess.id);
    if (watcher && path !== undefined) {
      exposure.record(sess.id, 'watcher', watcher.id);
      policy.taintLedger.recordRead(sess.id, 'watcher', watcher.id, path);
    }
    const ended = whenTriggerReplyEnded(sess.id);
    const prompt = path === undefined ? rule.actionPrompt : rule.actionPrompt.replace(/\{\{path\}\}/g, () => path);
    try {
      engine.sendMessage(sess.id, prompt, { explicitOwnerTurn: false });
    } catch {
      triggerReplyEnded(sess.id);
    }
    await ended;
  };

  /** The chat a conversation with Home Assistant goes on in, also after a restart. Once it is closed or deleted, a new one. */
  const chatOfHomeAssistant = (conversationId: string): Promise<SessionRecord> => withKeyedLock(arrivals, `${HOME_ASSISTANT}\0${conversationId}`, async () => {
    ensureChannelSessionBindingsSchema(sink.db);
    const known = findBoundSessionForChannel(HOME_ASSISTANT, conversationId);
    const chat = known === undefined ? undefined : sink.getSession(known);
    if (chat) return chat;
    const project = resolveTargetProject(undefined, 'handle Home Assistant turn');
    const shownId = firstChars(conversationId.slice(0, 256).replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim(), 64) || 'assist';
    const title = `Home Assistant: ${shownId}`;
    const tellWarnings = await runPreSessionHooks({ projectId: project.id, title, cwd: project.path, source: 'homeassistant' });
    if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
      throw new Error('GoodVibes is stopping.');
    }
    const created = engine.createSession({ projectId: project.id, title });
    tellWarnings(created.id);
    sink.db.query(
      'INSERT OR IGNORE INTO channel_session_bindings (channel_id, session_id, created_at, sender_key) VALUES (?, ?, ?, ?)',
    ).run(HOME_ASSISTANT, created.id, Date.now(), conversationId);
    return created;
  });

  const handleHomeAssistantTurn: DaemonChannelBridge['handleHomeAssistantTurn'] = async (req) => {
    if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
      throw new Error('GoodVibes is stopping.');
    }
    const sess = await chatOfHomeAssistant(req.conversationId ?? '');
    return new Promise<string>((resolveReply, rejectReply) => {
      let settled = false;
      const messageId = randomUUID();
      /** Whether the reply to this message is the one that runs. The chat can be at work on something else, and this waits then. */
      let isAnswering = false;
      /** That reply was stopped to go on with an instruction or after a pause, so the next one is for this message too. */
      let goesOn = false;
      const cleanup = (): void => {
        hangWatch.cancel();
        unsub();
        daemonShutdownAbort.signal.removeEventListener('abort', onShutdown);
      };
      const safeCancelTurn = (): void => {
        if (!live.daemonStopped && !sink.isClosed()) {
          try {
            if (!engine.deleteQueuedMessage(sess.id, messageId)) engine.cancelTurn(sess.id);
          } catch { /* ignore if sink closed */ }
        }
      };
      const onShutdown = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        safeCancelTurn();
        rejectReply(new Error('GoodVibes is stopping.'));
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
        if (envelope.event.type === 'turn.started') {
          isAnswering = goesOn || envelope.event.userMessageId === messageId;
          goesOn = false;
        } else if (envelope.event.type === 'turn.completed' && isAnswering) {
          settled = true;
          cleanup();
          resolveReply(sink.textOfReply(sess.id, envelope.event.turnId) || envelope.event.content);
        } else if (envelope.event.type === 'turn.failed' && isAnswering) {
          settled = true;
          cleanup();
          rejectReply(new Error(envelope.event.error));
        } else if (envelope.event.type === 'turn.cancelled' && isAnswering && (envelope.event.isSteered || envelope.event.isPaused)) {
          goesOn = true;
        } else if (
          (envelope.event.type === 'turn.cancelled' && isAnswering)
          || (envelope.event.type === 'queue.deleted' && envelope.event.itemId === messageId)
        ) {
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
        // What arrives from Home Assistant is the user, so it runs like a message typed here.
        engine.sendMessage(sess.id, req.text, { explicitOwnerTurn: true, messageId });
      } catch (err) {
        if (!settled) {
          settled = true;
          cleanup();
          rejectReply(err);
        }
      }
    });
  };

  /** An agent that had ended is told something more: its row says that it works again, and it counts among those that do. */
  const showAgentAgain = (sessionId: string, driverId: DriverId): void => {
    const depth = delegationDepth.get(sessionId);
    if (depth === undefined || delegatedChildSessions.has(sessionId) || fleet.isSessionTerminated(sessionId)) return;
    const row = sink.listFleetNodes().find(({ id }) => id === agentRowId(sessionId));
    if (!row) return;
    markDelegatedChild(sessionId, depth);
    // What did the work before, and where, can't be changed in a row.
    if (row.driverId !== driverId || row.hostNodeId !== undefined) fleet.removeNode(row.id);
    fleet.upsertNode({
      id: row.id,
      ...(row.parentId ? { parentId: row.parentId } : {}),
      sessionId,
      kind: 'subagent',
      driverId,
      label: row.label,
      status: 'running',
      isBackgroundService: false,
    });
  };

  /** Whether it is an agent of the assistant's, or a chat in which it looks at something: what comes of these the assistant says. */
  const isToldByAssistant = (sessionId: string): boolean => {
    const chat = live.assistant?.chat;
    return chat !== undefined && chat.sessionId !== sessionId && engine.userSessionOf(sessionId) === chat.sessionId;
  };

  /** The chat of the assistant while it works on another machine: that one says what there is to say of it. */
  const isShownOnly = (sessionId: string | undefined): boolean => isOnlyShown({ assistantMachines: getAssistantMachines() }, sessionId);

  const attachRuntimeEventSubscription: DaemonChannelBridge['attachRuntimeEventSubscription'] = () => {
    // Seed sessionCwdCache for any sessions persisted before daemon restart so `post-session` hooks always see `cwd`
    const folders = new Map(sink.allProjects().map(({ id, path }) => [id, path]));
    for (const existingSess of sink.listSessions()) {
      const existingCwd = existingSess.worktreePath ?? folders.get(existingSess.projectId);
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
      if (ev.type === 'turn.started') showAgentAgain(ev.sessionId, ev.driverId);
      if (ev.type === 'session.created' || ev.type === 'session.updated') {
        const sessCwd = ev.session.worktreePath ?? sink.getProject(ev.session.projectId)?.path;
        if (sessCwd) {
          sessionCwdCache.set(ev.session.id, sessCwd);
        }
      }
      const isHere = !isShownOnly(env.sessionId);
      if (isHere && (pluginHost.isLoading() || pluginHost.hasEventSubscribers(ev.type))) {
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
        triggerReplyEnded(ev.sessionId);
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
      if (ev.type === 'turn.completed' || ev.type === 'turn.failed' || (ev.type === 'turn.cancelled' && !ev.isSteered)) {
        triggerReplyEnded(ev.sessionId);
      }
      if (
        (ev.type === 'turn.completed' || ev.type === 'turn.failed' || (ev.type === 'turn.cancelled' && !ev.isPaused))
        && delegatedChildSessions.has(ev.sessionId)
        && sink.listQueued(ev.sessionId).length === 0
        // One on another machine may only have ended one of its replies.
        && getClusterBridges()?.worksElsewhere(ev.sessionId) !== true
      ) {
        // It was done before the pause had stopped it, so there is nothing to resume.
        const wasPaused = pausedFleetSessions.delete(ev.sessionId);
        fleet.finishNode(`sub_${ev.sessionId}`, ev.type === 'turn.failed' ? 'error' : 'done', { allowOverwritePaused: wasPaused });
        if (wasPaused) fleet.showPause(ev.sessionId, 'idle');
        releaseDelegatedChild(ev.sessionId);
      }
      if (live.remoteAccessService && isHere) {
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
            about: `approval:${ev.approval.id}`,
            requiredAnyScopes: ['admin'],
          });
        } else if (ev.type === 'turn.failed' && !isToldByAssistant(ev.sessionId)) {
          dispatchScopedPush({
            title: 'The agent could not finish',
            body: ev.error.trim() || 'No reason was given.',
            data: {
              kind: 'failure',
              sessionId: ev.sessionId,
              turnId: ev.turnId,
            },
            about: `chat:${ev.sessionId}`,
            requiredAnyScopes: ['admin', 'session:read'],
          });
        }
      }
    });
  };

  const announceFinished: DaemonChannelBridge['announceFinished'] = ({ sessionId, turnId, content }) => {
    if (!live.remoteAccessService || isToldByAssistant(sessionId)) return;
    dispatchScopedPush({
      title: live.assistant?.isChat(sessionId) ? live.assistant.settings.name : 'The agent is done',
      body: content.trim() || 'Open the chat to see what it did.',
      data: { kind: 'completion', sessionId, turnId },
      about: `chat:${sessionId}`,
      requiredAnyScopes: ['admin', 'session:read'],
    });
  };

  return {
    dispatchScopedPush,
    tellDevicesOnce,
    announceFinished,
    screenUntrustedContent,
    handleCiFailure,
    handleChannelInbound,
    noteInChannelSession,
    isInSession,
    takeArrived,
    handleTriggerBusEvent,
    handleScheduleDue,
    handleWatcherChanges,
    handlePromptTrigger,
    handleHomeAssistantTurn,
    attachRuntimeEventSubscription,
  };
}
