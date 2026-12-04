/**
 * manager-ownership.ts, client attachment leases, attachment reaping,
 * terminated session retirement, principal ownership/sharing, and contract
 * runner ownership lookup for HostedSessionManager.
 */

import type { HostedContractRunners } from '../contract/operator-service.js';
import { isTerminalContractStatus } from '../contract/types.js';
import { forgetVerificationJournal } from '../core/verification/store.js';
import { logger } from '../utils/logger.js';
import { attachmentSweepIntervalFor, clampAttachmentLease } from './attachments.js';
import { HostedSessionClientOwnerError, HostedSessionLastOwnerError } from './errors.js';
import { resolveHostedModelDefinition } from './model-route.js';
import type { HostedSessionRecord } from './types.js';
import {
  assertSessionUsable,
  attachmentLeaseMs,
  effectivePolicy,
  requireKnown,
  requireLive,
  type HostedSessionAttachment,
  type HostedSessionManagerState,
  type LiveSession,
} from './manager-types.js';
import { historyOfLive, persist, publish } from './manager-persistence.js';
import { ensureComposed, terminateSession } from './manager-lifecycle.js';

/** The contracts operator surface's view of this engine (contract/operator-service.ts): every floor's runner, and a live session's. */
export function buildContractRunners(state: HostedSessionManagerState): HostedContractRunners {
  return {
    runners: () => state.floors.floors().map((floor) => floor.contractRunner),
    knows: (sessionId) => state.sessions.has(sessionId),
    ownedByOthers: (sessionId, principalId) => state.sessions.get(sessionId)?.attached.ownedByOthers(principalId) === true,
    forSession: async (sessionId) => {
      const live = state.sessions.get(sessionId);
      if (!live || live.record.status === 'terminated') return null;
      await ensureComposed(state, live);
      assertSessionUsable(state, live);
      if (!live.lease) return null;
      const registry = live.lease.floor.services.providerRegistry;
      return {
        runner: live.lease.floor.contractRunner,
        workspaceRoot: live.record.workspaceRoot,
        selectedModel: live.record.modelId ? resolveHostedModelDefinition(registry, live.record.modelId) : registry.getCurrentModel(),
      };
    },
  };
}

/**
 * Attach a client. Composes the loop when the session came back from disk,
 * and hands back the history so the client can render what it missed.
 */
export async function attachSession(
  state: HostedSessionManagerState,
  sessionId: string,
  clientId: string,
  options?: { readonly leaseMs?: number | undefined; readonly principalId?: string | undefined },
): Promise<HostedSessionAttachment> {
  const live = requireLive(state, sessionId);
  await ensureComposed(state, live);
  assertSessionUsable(state, live);
  if (live.attached.ownedByAnother(clientId, options?.principalId)) throw new HostedSessionClientOwnerError(sessionId, clientId);
  // Attaching again is how a client renews: the call was always idempotent,
  // and this is the same "polling renews the lease" shape the rewind host
  // registration uses. See ./attachments.ts. Attaching does not make the
  // caller an owner: owners grow only by create and share.
  live.attached.renew(clientId, state.now(), clampAttachmentLease(options?.leaseMs, attachmentLeaseMs(state)), options?.principalId);
  live.record = {
    ...live.record,
    attachedClients: live.attached.clientIds(),
    updatedAt: state.now(),
  };
  publish(state, 'hosted-session-attached', live.record, { clientId });
  const history = historyOfLive(live);
  if (live.runtime?.isRunning()) return { session: live.record, history };
  return { session: live.record, history, historyAsOf: state.now() };
}

/**
 * Detach a client and apply the policy when it was the last one.
 *
 * Returns the record as it stands afterwards, terminated when the policy
 * said kill, idle and reattachable when it said survive.
 */
export async function detachSession(
  state: HostedSessionManagerState,
  sessionId: string,
  clientId: string,
  principalId?: string,
): Promise<HostedSessionRecord> {
  const live = requireKnown(state, sessionId);
  if (live.attached.ownedByAnother(clientId, principalId)) throw new HostedSessionClientOwnerError(sessionId, clientId);
  if (live.termination) return await terminateSession(state, live, 'detached', 'the last client detached');
  // A client that was never attached changes nothing: naming an id is not
  // the same as being the last attached client leaving.
  if (!live.attached.delete(clientId)) return live.record;
  return await afterDetach(state, live, clientId);
}

/** The record's side of a detach whose lease entry has already been removed. */
async function afterDetach(state: HostedSessionManagerState, live: LiveSession, clientId: string): Promise<HostedSessionRecord> {
  if (live.termination) return await terminateSession(state, live, 'detached', 'the last client detached');
  live.record = { ...live.record, attachedClients: live.attached.clientIds(), updatedAt: state.now() };
  publish(state, 'hosted-session-detached', live.record, { clientId });
  if (live.attached.size > 0 || live.record.status === 'terminated') {
    await persist(state, live.record);
    return live.record;
  }
  const policy = effectivePolicy(state, live.record.detachPolicy);
  if (policy === 'kill') {
    return await terminateSession(state, live, 'detached', 'the last client detached and the effective policy is kill');
  }
  live.record = { ...live.record, effectiveDetachPolicy: policy };
  await persist(state, live.record);
  return live.record;
}

/** Begin expiring attachments nobody renewed. Idempotent. */
export function startAttachmentSweep(state: HostedSessionManagerState): void {
  if (state.attachmentTimer) return;
  const interval = state.options.attachmentSweepIntervalMs ?? attachmentSweepIntervalFor(attachmentLeaseMs(state));
  state.attachmentTimer = setInterval(() => { void reapAttachments(state); }, interval);
  (state.attachmentTimer as unknown as { unref?: () => void }).unref?.();
}

/**
 * One sweep. A lapsed attachment goes through `detach` rather than being
 * removed quietly: the client did leave, it just never said so, and the
 * session's own policy decides whether that ends it. Public so a test can
 * drive it without waiting on a timer.
 */
export async function reapAttachments(state: HostedSessionManagerState): Promise<void> {
  await retireTerminated(state);
  const publisher = state.publisher;
  const connected = publisher?.isClientConnected
    ? (clientId: string): boolean => publisher.isClientConnected!(clientId)
    : publisher?.listClients
      ? (clientId: string): boolean => publisher.listClients!().some((client) => client.id === clientId)
      : undefined;
  for (const live of [...state.sessions.values()]) {
    if (live.record.status === 'terminated') continue;
    for (const clientId of live.attached.expire(state.now(), attachmentLeaseMs(state), connected)) {
      logger.info('[hosted-sessions] an attachment lapsed without renewal; treating it as a detach', {
        sessionId: live.record.id,
        clientId,
      });
      await afterDetach(state, live, clientId).catch(() => undefined);
    }
    await endIfUnattended(state, live);
  }
}

/**
 * End a kill-policy session that no client is attached to once it has sat
 * idle for one attachment lease. "The last client detached" never happens to
 * a session created without a client, so without this it held a workspace
 * floor and a slot until the daemon stopped while its record said it dies on
 * detach. Work still owed to the session keeps it: a running or queued turn,
 * an input not yet delivered, a contract it started that has not settled.
 */
async function endIfUnattended(state: HostedSessionManagerState, live: LiveSession): Promise<void> {
  if (live.record.status !== 'idle' || live.attached.size > 0) return;
  if (live.termination || live.initialization || live.composition || live.parking) return;
  if (effectivePolicy(state, live.record.detachPolicy) !== 'kill') return;
  if (state.now() - live.record.updatedAt < attachmentLeaseMs(state)) return;
  if (live.runtime?.isRunning() || state.spine.hasOutstanding(live.record.id)) return;
  const runner = live.lease?.floor.contractRunner;
  if (runner && live.record.contractIds.some((id) => {
    const contract = runner.get(id);
    return contract !== null && !isTerminalContractStatus(contract.status);
  })) return;
  await terminateSession(state, live, 'detached', 'no client attached within the attachment lease and the effective policy is kill').catch(() => undefined);
}

/**
 * Forget terminated sessions that have outlived `hostedSessions.terminatedRetentionMs`:
 * the store removes the file, and the engine drops the record and what it
 * kept for the session. A retired id is then simply not found.
 */
async function retireTerminated(state: HostedSessionManagerState): Promise<void> {
  const candidates = [...state.sessions.values()].filter((live) => live.released === true && live.record.status === 'terminated');
  if (candidates.length === 0) return;
  const retired = await state.options.store.sweep(candidates.map((live) => live.record), state.now());
  for (const sessionId of retired) {
    // The verification journal holds the session's tool output and file contents; it goes with the transcript.
    forgetVerificationJournal(state.sessions.get(sessionId)?.record.workspaceRoot, sessionId);
    state.sessions.delete(sessionId);
    state.nativeCheckpoints.delete(sessionId);
    state.nativeCheckpointWrites.delete(sessionId);
    state.nativeDurable.delete(sessionId);
    state.spine.forget(sessionId);
  }
  if (retired.length > 0) logger.info('[hosted-sessions] retired terminated sessions past their retention', { count: retired.length });
}

/**
 * Whether `principalId` started this session or an owner shared it with it
 * (its identified owners, which are saved with it and outlive its end and a
 * restart).
 */
export function isSessionOwnedBy(state: HostedSessionManagerState, sessionId: string, principalId: string | undefined): boolean {
  if (principalId === undefined) return false;
  return state.sessions.get(sessionId)?.attached.identifiedOwners().includes(principalId) === true;
}

/** The session's owners (its creator and whoever it was shared with); throws SESSION_NOT_FOUND for an unknown id. */
export function ownersOfSession(state: HostedSessionManagerState, sessionId: string): readonly string[] {
  return requireKnown(state, sessionId).attached.identifiedOwners();
}

/**
 * Add `principalId` to the session's owners: it may then attach, read the
 * transcript and watch the session's turns live. Who may share is decided by
 * the caller's route (`session.share`, subject the current owners). The new
 * owner is saved with the session, so it survives a restart. One write, only
 * when the principal was not an owner already.
 */
export async function shareSession(
  state: HostedSessionManagerState,
  sessionId: string,
  principalId: string,
): Promise<{ readonly session: HostedSessionRecord; readonly owners: readonly string[]; readonly added: boolean }> {
  const live = requireKnown(state, sessionId);
  const added = live.attached.share(principalId);
  if (added) {
    live.record = { ...live.record, updatedAt: state.now() };
    await persist(state, live.record);
  }
  return { session: live.record, owners: live.attached.identifiedOwners(), added };
}

/**
 * Remove `principalId` from the session's owners and end its attachments, so
 * it can no longer attach, read the transcript or watch the session. Who may
 * remove is decided by the caller's route (`session.share`, subject the
 * current owners). The last owner is never removed (HostedSessionLastOwnerError).
 * Its clients leave through the ordinary detach, so the session's detach
 * policy applies when they were the last attached. One write, only when the
 * principal was an owner.
 */
export async function unshareSession(
  state: HostedSessionManagerState,
  sessionId: string,
  principalId: string,
): Promise<{ readonly session: HostedSessionRecord; readonly owners: readonly string[]; readonly removed: boolean }> {
  const live = requireKnown(state, sessionId);
  const owners = live.attached.identifiedOwners();
  if (!owners.includes(principalId)) return { session: live.record, owners, removed: false };
  if (owners.length === 1) throw new HostedSessionLastOwnerError(sessionId, principalId);
  const { detachedClients } = live.attached.unshare(principalId);
  const last = detachedClients.at(-1);
  if (last === undefined) {
    live.record = { ...live.record, updatedAt: state.now() };
    await persist(state, live.record);
  } else {
    for (const clientId of detachedClients.slice(0, -1)) publish(state, 'hosted-session-detached', live.record, { clientId });
    // The last detach writes the record, with the owners as they now stand.
    await afterDetach(state, live, last);
  }
  return { session: live.record, owners: live.attached.identifiedOwners(), removed: true };
}
