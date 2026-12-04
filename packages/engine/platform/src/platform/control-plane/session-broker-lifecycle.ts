import { logger } from '../utils/logger.js';
import { outsideEveryCall } from '../utils/outside-every-call.js';
import type { GatePresetName } from '../gate/presets.js';
import { forgetVerificationJournal } from '../core/verification/store.js';
import { clearExposure } from '../security/conversation-exposure.js';
import type { AutomationRouteBinding } from '../automation/routes.js';
import { keptCallerKey, LOCAL_OWNER_PRINCIPAL } from '../pairing/principal-ids.js';
import type { SharedSessionInputRecord } from './session-intents.js';
import type {
  CreateSharedSessionInput,
  EnsureSharedSessionInput,
  FindSharedSessionOptions,
  ListSharedSessionsOptions,
  ParticipantRouteAttachInput,
  RegisterSharedSessionInput,
  SharedSessionRecord,
  SharedSessionRegisterResult,
} from './session-types.js';
import {
  reconcileSessionBrokerBoot,
  sortSessions,
} from './session-broker-state.js';
import { reportSetAsideSessionEntries } from './session-broker-store.js';
import {
  cancelQueuedSessionInputs,
  retireAbandonedSurfaceInputs,
} from './session-broker-inputs.js';
import {
  REGISTRATION_MARK,
  SESSION_REGISTERED_BY_METADATA_KEY,
  SESSION_SURFACE_MANAGED_METADATA_KEY,
  SURFACE_ROUTE_FRESHNESS_MS,
  sessionRegistrant,
  attachSharedSessionParticipantAndRoute,
  closeSharedSessionRecord,
  createSharedSessionRecord,
  detachSharedSessionParticipant,
  participantToAttachInput,
  registerSharedSession,
  reopenSharedSessionRecord,
} from './session-broker-sessions.js';
import { applyBootOrphanSweep, sweepSharedSessions } from './session-broker-gc.js';
import {
  attachedFacts,
  CLOSED_HISTORY_IDLE_MS,
  WAITING_FOR_CAPACITY_KEY,
  type SessionBrokerCore,
} from './session-broker-core.js';

export async function startBroker(core: SessionBrokerCore): Promise<void> {
  if (core.loaded) return;
  core.loading ??= loadBroker(core).catch((error: unknown) => {
    core.loading = null;
    throw error;
  });
  await core.loading;
}

async function loadBroker(core: SessionBrokerCore): Promise<void> {
  await core.routeBindings.start();
  const loaded = await core.storage.load();
  core.sessions.clear();
  core.messages.clear();
  core.inputs.clear();
  core.deferred.clear();
  core.historyTouchedAt.clear();
  for (const session of loaded.sessions.values()) core.sessions.quietSet(session.id, session);
  for (const [sessionId, bucket] of loaded.messages.entries()) core.messages.quietSet(sessionId, bucket);
  for (const [sessionId, bucket] of loaded.inputs.entries()) core.inputs.quietSet(sessionId, bucket);
  for (const sessionId of loaded.deferred) core.deferred.add(sessionId);
  core.setAside = loaded.setAside;
  reportSetAsideSessionEntries(core.storePath, loaded.setAside);
  core.changed.clear();
  core.providerMessageIndex = null;
  core.bootSweepDone = false;
  core.loadedAt = Date.now();
  // Boot reconciliation: cancel stuck spawned/delivered inputs, clear stale activeAgentId.
  for (const sessionId of reconcileSessionBrokerBoot(core.sessions, core.inputs)) {
    core.refreshPendingInputCount(sessionId);
  }
  // Messages accepted while the fleet was full are still owed an agent.
  core.capacityWaiting.clear();
  const waiting = [...core.inputs.entries()].flatMap(([sessionId, bucket]) => bucket
    .filter((entry) => entry.state === 'queued' && typeof entry.metadata[WAITING_FOR_CAPACITY_KEY] === 'number')
    .map((entry) => ({ sessionId, entry })));
  waiting.sort((a, b) => (a.entry.metadata[WAITING_FOR_CAPACITY_KEY] as number) - (b.entry.metadata[WAITING_FOR_CAPACITY_KEY] as number));
  for (const { sessionId, entry } of waiting) core.capacityWaiting.set(entry.id, sessionId);
  // Sessions a dead process left active are closed by the first sweep one
  // heartbeat window after this load (gcSweep): heartbeats are not written
  // to disk, so the stored times cannot tell a live surface from a dead one.
  core.updateActiveSessionsGauge();
  // The sweep timer is installed before the first write so a store that fails
  // it cannot leave a broker that later reports loaded but never reaps.
  if (!core.gcInterval) {
    // .unref() so the GC interval does not keep the process alive past shutdown.
    // Armed in the process's own context, whichever call loaded the broker first (utils/outside-every-call.ts).
    const iv = outsideEveryCall(() => setInterval(() => { core.onGcSweep(); }, 60_000));
    (iv as unknown as { unref?: () => void }).unref?.();
    core.gcInterval = iv;
  }
  await core.persist();
  // Loaded only once the load fully succeeded: a failed first write is retried by the next start().
  core.loaded = true;
  if (core.continuationRunner) core.onScheduleCapacityDrain();
}

export async function stopBroker(core: SessionBrokerCore): Promise<void> {
  if (core.gcInterval) {
    clearInterval(core.gcInterval);
    core.gcInterval = null;
  }
  core.runtimeBusBridge.stopAll();
  await core.persist();
  core.storage.close();
}

export function countBusySessions(core: SessionBrokerCore): number {
  let count = 0;
  for (const session of core.sessions.values()) {
    if (session.pendingInputCount > 0) count++;
  }
  return count + (core.externalTurnCounter?.() ?? 0);
}

export function findSessionForAgent(core: SessionBrokerCore, agentId: string): string | null {
  for (const session of core.sessions.values()) if (session.activeAgentId === agentId) return session.id;
  return null;
}

export function listSessions(
  core: SessionBrokerCore,
  limit = 100,
  options: ListSharedSessionsOptions = {},
): SharedSessionRecord[] {
  const sorted = sortSessions([...core.sessions.values()].map((session) => core.withExternalFacts(session)));
  const filtered = sorted.filter((session) => {
    if (options.project !== undefined && session.project !== options.project) return false;
    if (options.kind !== undefined && session.kind !== options.kind) return false;
    if (options.includeClosed === false && session.status === 'closed') return false;
    return true;
  });
  return filtered.slice(0, Math.max(1, limit));
}

export function getSession(core: SessionBrokerCore, sessionId: string): SharedSessionRecord | null {
  const session = core.sessions.get(sessionId);
  return session === undefined ? null : core.withExternalFacts(session);
}

export function registrantOf(core: SessionBrokerCore, sessionId: string): string | undefined {
  // Read back as a kept caller key (pairing/principal-ids.ts): a sign-in's is `user:<name>`, one kept bare by its form.
  const kept = sessionRegistrant(core.sessions.get(sessionId), LOCAL_OWNER_PRINCIPAL);
  if (kept === undefined) return undefined;
  // `<caller key>#<program registration>`: the program of that caller that registered it (session-broker-sessions.ts
  // `registrantMayName`); the caller key part is read back as any kept key is.
  const mark = kept.indexOf(REGISTRATION_MARK);
  return mark < 0 ? keptCallerKey(kept) : `${keptCallerKey(kept.slice(0, mark))}${kept.slice(mark)}`;
}

export async function findPreferredSession(
  core: SessionBrokerCore,
  options: FindSharedSessionOptions = {},
): Promise<SharedSessionRecord | null> {
  await startBroker(core);
  const candidates = listSessions(core, 500).filter((session) => {
    if (!options.includeClosed && session.status === 'closed') return false;
    if (options.routeId && !session.routeIds.includes(options.routeId)) return false;
    if (options.surfaceKind && !session.surfaceKinds.includes(options.surfaceKind)) return false;
    if (options.project !== undefined && session.project !== options.project) return false;
    return true;
  });
  return candidates[0] ?? null;
}

export async function ensureSession(
  core: SessionBrokerCore,
  input: EnsureSharedSessionInput = {},
): Promise<SharedSessionRecord> {
  return core.serialized(input.sessionId ? `session:${input.sessionId}` : null, () => ensureSessionUnlocked(core, input));
}

async function ensureSessionUnlocked(
  core: SessionBrokerCore,
  input: EnsureSharedSessionInput,
): Promise<SharedSessionRecord> {
  await startBroker(core);
  const existing = input.sessionId ? core.sessions.get(input.sessionId) : undefined;
  if (existing) {
    const active = existing.status === 'closed'
      ? (await reopenSession(core, existing.id)) ?? existing
      : existing;
    // Adopt: record the participant + advance lastSeenAt (register heartbeat).
    return input.participant
      ? attachParticipantAndRoute(core, active, participantToAttachInput(input.participant, input.title))
      : active;
  }
  return createSessionRecord(core, {
    id: input.sessionId,
    kind: input.kind,
    project: input.project,
    title: input.title,
    metadata: input.metadata,
    routeBinding: input.routeBinding,
    participant: input.participant,
  }, undefined);
}

export async function registerSession(
  core: SessionBrokerCore,
  input: RegisterSharedSessionInput,
): Promise<SharedSessionRegisterResult> {
  await startBroker(core);
  // Two heartbeats for one new id would otherwise both see "absent" across the create's awaits.
  return core.serialized(`session:${input.sessionId}`, async () => {
    // A session this registration makes is its registrant's from then on (only it names the session as an asker);
    // a later registration of the same id, by anyone, changes nothing of that.
    const createManaged = (i: CreateSharedSessionInput) =>
      createSessionRecord(core, {
        ...i,
        metadata: {
          ...i.metadata,
          [SESSION_SURFACE_MANAGED_METADATA_KEY]: true,
          ...(input.registeredBy ? { [SESSION_REGISTERED_BY_METADATA_KEY]: input.registeredBy } : {}),
        },
      }, undefined);
    const result = await registerSharedSession({
      getSession: (id) => core.sessions.get(id) ?? null,
      createSession: createManaged,
      reopenSession: (id) => reopenSession(core, id),
      attachParticipant: (s, a) => attachParticipantAndRoute(core, s, a),
    }, input);
    const marked = await markSurfaceManaged(core, result.record.id); // backstop; no-op if already set
    return marked ? { ...result, record: marked } : result;
  });
}

async function markSurfaceManaged(core: SessionBrokerCore, sessionId: string): Promise<SharedSessionRecord | null> {
  const session = core.sessions.get(sessionId);
  if (!session) return null;
  if (session.metadata?.[SESSION_SURFACE_MANAGED_METADATA_KEY] === true) return session;
  const updated: SharedSessionRecord = {
    ...session,
    metadata: { ...session.metadata, [SESSION_SURFACE_MANAGED_METADATA_KEY]: true },
    updatedAt: Date.now(),
  };
  core.sessions.set(updated.id, updated);
  await core.persist();
  return updated;
}

/** Create a session; a channel profile's mode, when given, is written in the same save as the session. */
export async function createSessionRecord(
  core: SessionBrokerCore,
  input: CreateSharedSessionInput,
  channelMode: GatePresetName | undefined,
): Promise<SharedSessionRecord> {
  await startBroker(core);
  const record = createSharedSessionRecord(input);
  // A caller-chosen id that is already taken names that session: replacing it would reset its counts and status.
  const taken = input.id ? core.sessions.get(record.id) : undefined;
  if (taken) return taken;
  const session: SharedSessionRecord = channelMode === undefined ? record
    : { ...record, channelPermissionMode: channelMode, channelPermissionModeRevision: 1 };
  core.sessions.set(session.id, session);
  if (input.routeBinding?.id) {
    await core.routeBindings.patchBinding(input.routeBinding.id, { sessionId: session.id });
  }
  await core.persist();
  core.updateActiveSessionsGauge();
  core.publishUpdate('session-created', session);
  return session;
}

export async function closeSession(core: SessionBrokerCore, sessionId: string): Promise<SharedSessionRecord | null> {
  await startBroker(core);
  const session = core.sessions.get(sessionId);
  if (!session) return null;
  core.touch(sessionId);
  const touched = core.sessions.get(sessionId)!; // re-fetch after touch
  const closed = closeSharedSessionRecord(touched);
  const updated = touched.channelPermissionMode === undefined || touched.status === 'closed' ? closed : {
    ...closed, channelPermissionModeRevision: (touched.channelPermissionModeRevision ?? 0) + 1,
  };
  core.sessions.set(sessionId, updated);
  // Input admitted while the session was open and not yet recorded is refused from here on.
  core.closeFences.get(sessionId)?.issue();
  // A deliberate close ends what was waiting to start in it; left queued, the
  // rows keep the daemon "busy" and a later completion would start them.
  const cancelled = cancelQueuedSessionInputs(core.sessionInputStore(), sessionId, 'session closed');
  await core.persist();
  core.updateActiveSessionsGauge();
  core.publishUpdate('session-closed', core.sessions.get(sessionId) ?? updated);
  for (const input of cancelled) core.publishInputLifecycleEvent('session-input-cancelled', input);
  return core.sessions.get(sessionId) ?? updated;
}

export async function reopenSession(core: SessionBrokerCore, sessionId: string): Promise<SharedSessionRecord | null> {
  await startBroker(core);
  const session = core.sessions.get(sessionId);
  if (!session) return null;
  const reopened = reopenSharedSessionRecord(session);
  const updated = session.channelPermissionMode === undefined || session.status === 'active' ? reopened : {
    ...reopened, channelPermissionModeRevision: (session.channelPermissionModeRevision ?? 0) + 1,
  };
  core.sessions.set(sessionId, updated);
  await core.persist();
  core.updateActiveSessionsGauge();
  core.publishUpdate('session-reopened', updated);
  return updated;
}

export async function deleteSession(core: SessionBrokerCore, sessionId: string): Promise<'deleted' | 'not-found' | 'active'> {
  await startBroker(core);
  const session = core.sessions.get(sessionId);
  if (!session) return 'not-found';
  if (session.status !== 'closed') return 'active';
  // A hosted loop the engine still vouches for would register itself again as an empty active record.
  if (core.externalLivenessProbe?.(session) === true) return 'active';
  core.sessions.delete(sessionId);
  const forgotten = forgetSession(core, session);
  await core.persist();
  await forgotten;
  core.updateActiveSessionsGauge();
  core.publishUpdate('session-deleted', { sessionId });
  return 'deleted';
}

/**
 * Let go of everything held for a session whose record is gone for good
 * (deleted, or swept by a finite retention window): its close fence, its
 * loaded history (the record's removal already counts as the change the
 * next write drops its log for), its load bookkeeping, its verification
 * journal (tool output and file contents) and its routes. Everything but the
 * routes is let go before this returns; it resolves once they are released.
 */
function forgetSession(core: SessionBrokerCore, session: SharedSessionRecord): Promise<void> {
  const sessionId = session.id;
  core.closeFences.get(sessionId)?.retire('session deleted');
  core.closeFences.delete(sessionId);
  core.messages.quietDelete(sessionId);
  core.inputs.quietDelete(sessionId);
  core.deferred.delete(sessionId);
  core.historyTouchedAt.delete(sessionId);
  forgetVerificationJournal(session.project, sessionId);
  // What the session had read from outside goes with its record (security/conversation-exposure.ts): as a hosted
  // session, and as a program's conversation whose calls named it.
  clearExposure(`session:${sessionId}`);
  clearExposure(`conversation:${sessionId}`);
  return releaseSessionRoutes(core, sessionId);
}

/**
 * A session gone for good takes its thread and per-message route bindings
 * with it; channel and direct-conversation bindings stay for the next
 * message. A closed session keeps them, since a reply in its thread reopens
 * it or rolls the conversation over with a notice.
 */
async function releaseSessionRoutes(core: SessionBrokerCore, sessionId: string): Promise<void> {
  try {
    await core.routeBindings.releaseSession(sessionId);
  } catch (error) {
    logger.warn('[session-broker] route bindings of a deleted session could not be released; the 30-day idle sweep removes them', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function detachParticipant(
  core: SessionBrokerCore,
  sessionId: string,
  surfaceId: string,
): Promise<SharedSessionRecord | null> {
  await startBroker(core);
  const session = core.sessions.get(sessionId);
  if (!session) return null;
  if (session.status === 'closed') return session;
  const { session: updated, changed } = detachSharedSessionParticipant(session, surfaceId);
  if (!changed) return session;
  core.sessions.set(sessionId, updated);
  // A surface that detached will not collect what was queued for it. Only
  // rows nobody else is heartbeating for are failed; others stay for them.
  const retired = retireAbandonedSurfaceInputs(core.sessionInputStore(), Date.now(), { minAgeMs: 0, sessionId });
  await core.persist();
  core.publishUpdate('session-detached', {
    sessionId: updated.id,
    surfaceId,
    participants: updated.participants.length,
  });
  for (const input of retired) core.publishInputLifecycleEvent('session-input-failed', input);
  return core.sessions.get(sessionId) ?? updated;
}

export async function rebindRoute(
  core: SessionBrokerCore,
  bindingId: string,
  sessionId: string,
): Promise<SharedSessionRecord | null> {
  await startBroker(core);
  const session = core.sessions.get(sessionId);
  if (!session) return null;
  const binding = await core.routeBindings.patchBinding(bindingId, { sessionId });
  if (!binding) return null;
  return attachParticipantAndRoute(core, session, {
    surfaceKind: binding.surfaceKind,
    surfaceId: binding.surfaceId,
    externalId: binding.externalId,
    threadId: binding.threadId,
    userId: typeof binding.metadata.userId === 'string' ? binding.metadata.userId : undefined,
    displayName: typeof binding.metadata.userName === 'string' ? binding.metadata.userName : undefined,
    body: '',
  }, binding);
}

export async function attachParticipantAndRoute(
  core: SessionBrokerCore,
  session: SharedSessionRecord,
  input: ParticipantRouteAttachInput,
  binding?: AutomationRouteBinding,
): Promise<SharedSessionRecord> {
  core.touch(session.id);
  const existing = core.sessions.get(session.id) ?? session;
  const updated = attachSharedSessionParticipantAndRoute({ session: existing, message: input, binding });
  core.sessions.set(updated.id, updated);
  if (binding?.id) {
    await core.routeBindings.patchBinding(binding.id, { sessionId: updated.id });
  }
  await core.persist();
  // A heartbeat from a known participant only moves times: no client has anything to redraw.
  if (attachedFacts(existing) !== attachedFacts(updated)) {
    core.publishUpdate('session-route-attached', {
      sessionId: updated.id,
      routeId: binding?.id,
    });
  }
  return updated;
}

/** Host composition binds a channel default once, after trusted profile resolution. */
export async function bindChannelExecutionMode(
  core: SessionBrokerCore,
  sessionId: string,
  mode: GatePresetName,
): Promise<void> {
  const session = core.sessions.get(sessionId);
  if (!session || session.status !== 'active') throw new Error('Channel execution session is not active');
  if (session.channelPermissionMode !== undefined && session.channelPermissionMode !== mode) {
    throw new Error('Channel execution mode is already bound');
  }
  const bound = { ...session, channelPermissionMode: mode, channelPermissionModeRevision: 1 };
  core.sessions.set(sessionId, bound);
  try { await core.persist(true); }
  catch (error) {
    if (core.sessions.get(sessionId) === bound) core.sessions.set(sessionId, session);
    throw error;
  }
}

/** The authenticated session-mode endpoint updates the existing host-owned binding. */
export async function setChannelExecutionMode(
  core: SessionBrokerCore,
  sessionId: string,
  mode: GatePresetName,
): Promise<void> {
  const session = core.sessions.get(sessionId);
  if (!session || session.status !== 'active' || session.channelPermissionMode === undefined) {
    throw new Error('Channel execution session is not active');
  }
  if (session.channelPermissionMode === mode) return;
  const updated = {
    ...session,
    channelPermissionMode: mode,
    channelPermissionModeRevision: (session.channelPermissionModeRevision ?? 0) + 1,
  };
  core.sessions.set(sessionId, updated);
  try { await core.persist(true); }
  catch (error) {
    // Retain the advanced revision when restoring the previous mode so an ABA
    // transition can never revive an admission captured before this attempt.
    if (core.sessions.get(sessionId) === updated) core.sessions.set(sessionId, {
      ...session, channelPermissionModeRevision: updated.channelPermissionModeRevision + 1,
    });
    throw error;
  }
  core.publishUpdate('session-permission-mode-changed', {
    sessionId,
    mode,
    previousMode: session.channelPermissionMode,
  });
}

export async function retireBrokerAbandonedSurfaceInputs(
  core: SessionBrokerCore,
  now: number = Date.now(),
): Promise<SharedSessionInputRecord[]> {
  await startBroker(core);
  if (now - core.loadedAt < SURFACE_ROUTE_FRESHNESS_MS) return [];
  const retired = retireAbandonedSurfaceInputs(core.sessionInputStore(), now);
  if (retired.length === 0) return retired;
  await core.persist();
  for (const input of retired) core.publishInputLifecycleEvent('session-input-failed', input);
  return retired;
}

export function gcSweepBroker(core: SessionBrokerCore): void {
  void retireBrokerAbandonedSurfaceInputs(core).catch((error: unknown) => {
    logger.warn('[session-broker] retiring inputs no surface collected failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  core.releaseClosedHistory(CLOSED_HISTORY_IDLE_MS);
  // Surfaces that outlived a restart re-register within one heartbeat window;
  // only after it can the stored times say which sessions a dead process left.
  if (Date.now() - core.loadedAt < SURFACE_ROUTE_FRESHNESS_MS) return;
  let orphaned = 0;
  if (!core.bootSweepDone) {
    core.bootSweepDone = true;
    // Close (with the reason, never silently) sessions a dead process left active; see applyBootOrphanSweep for why "active at boot" alone is not the test.
    orphaned = applyBootOrphanSweep(core.sessions, {
      idleEmptyMs: core.idleEmptyMs,
      idleLongMs: core.idleLongMs,
      isExternallyLive: (session) => core.externalLivenessProbe?.(session) === true,
    }, (event, payload) => core.publishUpdate(event, payload)).length;
  }
  const swept = sweepSharedSessions(
    { sessions: core.sessions },
    {
      idleEmptyMs: core.idleEmptyMs,
      idleLongMs: core.idleLongMs,
      deletionRetentionMs: core.deletionRetentionMs,
      publishUpdate: (event, payload) => core.publishUpdate(event, payload),
      isExternallyLive: (session) => core.externalLivenessProbe?.(session) === true,
    },
  );
  for (const session of swept.deleted) void forgetSession(core, session);
  if (swept.changed || orphaned > 0) {
    core.updateActiveSessionsGauge();
    void core.persist().catch((error: unknown) => {
      logger.warn('[session-broker] GC persistence failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
}
