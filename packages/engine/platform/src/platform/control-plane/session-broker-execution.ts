import { logger } from '../utils/logger.js';
import { outsideEveryCall } from '../utils/outside-every-call.js';
import { summarizeError } from '../utils/error-display.js';
import {
  isDelegatedSessionInput,
  type SharedSessionCompletion,
  type SharedSessionContinuationRunner,
  type SharedSessionInputRecord,
} from './session-intents.js';
import type { SharedSessionRecord } from './session-types.js';
import {
  CHANNEL_REPLY_METADATA_KEY,
  claimNextQueuedSessionInput,
  finalizeAgentSessionInputs,
  markChannelReplyOwedInputs,
  settleChannelReplyInputs,
  updateSharedSessionInput,
} from './session-broker-inputs.js';
import {
  appendSharedSessionMessage,
  shouldStoreAgentCompletion,
} from './session-broker-messages.js';
import { bindSharedSessionAgent } from './session-broker-sessions.js';
import {
  ARRIVAL_INTENT_KEY,
  MAX_PERSISTED_MESSAGES,
  SPAWN_IN_FLIGHT_MS,
  WAITING_FOR_CAPACITY_KEY,
  type SessionBrokerCore,
} from './session-broker-core.js';
import { startBroker } from './session-broker-lifecycle.js';
import { failInput, markInputDelivered } from './session-broker-delivery.js';

export async function holdForCapacity(
  core: SessionBrokerCore,
  sessionId: string,
  inputId: string,
  arrivalIntent?: string,
): Promise<'held' | 'already' | null> {
  await startBroker(core);
  const row = core.inputs.get(sessionId)?.find((entry) => entry.id === inputId);
  if (!row || row.state !== 'queued') return null;
  if (core.capacityWaiting.has(inputId)) return 'already';
  core.capacityWaiting.set(inputId, sessionId);
  const keepIntent = arrivalIntent !== undefined && row.metadata[ARRIVAL_INTENT_KEY] === undefined;
  if (typeof row.metadata[WAITING_FOR_CAPACITY_KEY] !== 'number' || keepIntent) {
    // One write marks the wait and keeps the arrival reading together.
    updateSharedSessionInput(core.sessionInputStore(), sessionId, inputId, (current) => ({
      ...current,
      metadata: {
        ...current.metadata,
        ...(typeof current.metadata[WAITING_FOR_CAPACITY_KEY] === 'number' ? {} : { [WAITING_FOR_CAPACITY_KEY]: Date.now() }),
        ...(keepIntent ? { [ARRIVAL_INTENT_KEY]: arrivalIntent } : {}),
      },
    }));
    await core.persist();
  }
  logger.info('A message is waiting for a free agent', { sessionId, inputId, waiting: core.capacityWaiting.size });
  return 'held';
}

/** Start waiting messages now; `idle()` waits for the pass. */
export function scheduleCapacityDrain(core: SessionBrokerCore): void {
  if (core.capacityWaiting.size === 0) return;
  // Started by whichever agent's end freed a slot: the waiting messages of other sessions are started in the process's
  // own context (utils/outside-every-call.ts), each as its own session says, never as the run that ended.
  const pending = outsideEveryCall(() => drainCapacityWaiting(core)).catch((error: unknown) => {
    logger.warn('Messages waiting for a free agent could not be started', { error: summarizeError(error) });
  });
  core.capacityDrainsPending.add(pending);
  void pending.finally(() => core.capacityDrainsPending.delete(pending));
}

export async function waitForCapacityIdle(core: SessionBrokerCore): Promise<void> {
  while (core.capacityDrainsPending.size > 0 || core.capacityDrain) {
    await Promise.allSettled([...core.capacityDrainsPending, ...(core.capacityDrain ? [core.capacityDrain] : [])]);
  }
}

function drainCapacityWaiting(core: SessionBrokerCore): Promise<void> {
  if (core.capacityDrain) { core.capacityDrainAgain = true; return core.capacityDrain; }
  core.capacityDrain = (async () => {
    try {
      do {
        core.capacityDrainAgain = false;
        await startWaitingForCapacity(core);
      } while (core.capacityDrainAgain);
    } finally {
      core.capacityDrain = null;
    }
  })();
  return core.capacityDrain;
}

async function startWaitingForCapacity(core: SessionBrokerCore): Promise<void> {
  await startBroker(core);
  for (const [inputId, sessionId] of [...core.capacityWaiting]) {
    const row = core.inputs.get(sessionId)?.find((entry) => entry.id === inputId);
    const session = core.sessions.get(sessionId);
    if (!row || row.state !== 'queued' || !session || session.status !== 'active') {
      core.capacityWaiting.delete(inputId);
      continue;
    }
    // A session busy with another agent takes this message when that agent ends.
    if (session.activeAgentId || core.hasSpawnInFlight(sessionId) || core.followUpsRunning.has(inputId)) continue;
    core.followUpsRunning.add(inputId);
    try {
      await runFollowUp(core, sessionId, row);
    } finally {
      core.followUpsRunning.delete(inputId);
    }
    const after = core.inputs.get(sessionId)?.find((entry) => entry.id === inputId);
    // Still queued: the fleet is still full; the next agent to end tries again.
    if (after?.state === 'queued') return;
    core.capacityWaiting.delete(inputId);
  }
}

export function beginSpawn(core: SessionBrokerCore, sessionId: string): () => void {
  const claim = Date.now() + SPAWN_IN_FLIGHT_MS;
  core.spawnsInFlight.set(sessionId, claim);
  return () => {
    if (core.spawnsInFlight.get(sessionId) !== claim) return;
    core.spawnsInFlight.delete(sessionId);
    // Nothing was started, so what queued behind the claim must not wait for an agent that never comes.
    void runQueuedFollowUp(core, sessionId).catch((error: unknown) => {
      logger.warn('A message queued behind a spawn that did not start could not be run', { sessionId, error: summarizeError(error) });
    });
  };
}

export async function bindAgent(
  core: SessionBrokerCore,
  sessionId: string,
  agentId: string,
  inputId?: string,
  foldedInputIds: readonly string[] = [],
): Promise<SharedSessionRecord | null> {
  await startBroker(core);
  const session = core.sessions.get(sessionId);
  if (!session) return null;
  if (session.status !== 'active') {
    logger.warn('An agent was not bound to a closed session', { sessionId, agentId });
    return session;
  }
  const updated = bindSharedSessionAgent(session, agentId, core.agentStatusProvider.getStatus(agentId)?.model);
  core.sessions.set(sessionId, updated);
  core.spawnsInFlight.delete(sessionId);
  const claimed = claimNextQueuedSessionInput(core.sessionInputStore(), sessionId, agentId, inputId);
  const alsoClaimed = foldedInputIds.flatMap((id) => claimNextQueuedSessionInput(core.sessionInputStore(), sessionId, agentId, id) ?? []);
  await core.persist();
  core.publishUpdate('session-agent-bound', updated);
  for (const folded of alsoClaimed) core.publishInputLifecycleEvent('session-input-spawned', folded, { agentId });
  if (claimed) {
    core.publishInputLifecycleEvent('session-input-spawned', claimed, {
      agentId,
    });
    // The claimed input is the message this agent was started for. When it
    // arrived over a channel, that channel is where the answer belongs.
    core.announceSurfaceReply({
      sessionId,
      agentId,
      ...(claimed.routeId ? { routeId: claimed.routeId } : {}),
      ...(claimed.surfaceKind ? { surfaceKind: claimed.surfaceKind } : {}),
      task: claimed.body,
      reason: 'spawn-claimed-input',
    });
  }
  return updated;
}

export async function completeAgent(
  core: SessionBrokerCore,
  sessionId: string,
  agentId: string,
  body: string,
  metadata: Record<string, unknown> = {},
  options: { readonly channelReplyOwed?: boolean } = {},
): Promise<SharedSessionCompletion | null> {
  // Registered before the first await, so a channel send of this answer that
  // starts while it is being stored waits for the save (markChannelReplyOwed).
  const run = completeAgentNow(core, sessionId, agentId, body, metadata, options);
  core.completionsInFlight.set(agentId, run);
  try { return await run; }
  finally { if (core.completionsInFlight.get(agentId) === run) core.completionsInFlight.delete(agentId); }
}

async function completeAgentNow(
  core: SessionBrokerCore,
  sessionId: string,
  agentId: string,
  body: string,
  metadata: Record<string, unknown>,
  options: { readonly channelReplyOwed?: boolean },
): Promise<SharedSessionCompletion | null> {
  await startBroker(core);
  const session = core.sessions.get(sessionId);
  if (!session) return null;
  // One completion per agent. A second reporter of the same end (the reply
  // poll after the agent's own terminal event, a surface's retried report)
  // finds the answer stored, the session released and no row left to settle:
  // nothing is written and no event is published again.
  const role = metadata.status === 'failed' || metadata.status === 'cancelled' ? 'system' : 'assistant';
  // The model the run actually used (its route, after any fallback); kept on
  // the completion message so the session's log states it after a restart.
  const model = typeof metadata.model === 'string' && metadata.model ? metadata.model : core.agentStatusProvider.getStatus(agentId)?.model;
  if (shouldStoreAgentCompletion(core.messageStore(), sessionId, agentId)) {
    // Checked and appended in one synchronous section (the store is loaded above): two reporters of the same
    // end that arrive together cannot both pass the check before either appends.
    const message = appendSharedSessionMessage(core.messageStore(), { sessionId, role, body, agentId, metadata: model ? { ...metadata, model } : metadata }, MAX_PERSISTED_MESSAGES);
    await core.persist();
    core.publishUpdate('session-message-appended', { sessionId, message });
  } else if (session.activeAgentId !== agentId && !(core.inputs.get(sessionId) ?? []).some((entry) => !isDelegatedSessionInput(entry)
    && entry.activeAgentId === agentId && (entry.state === 'delivered' || entry.state === 'spawned'))) {
    return { session };
  }
  // The session can be deleted while the message above is being written; do not bring it back.
  const current = core.sessions.get(sessionId);
  if (!current) return null;
  const now = Date.now();
  const updated: SharedSessionRecord = {
    ...current,
    activeAgentId: current.activeAgentId === agentId ? undefined : current.activeAgentId,
    lastAgentId: agentId,
    ...(model ? { lastAgentModel: model } : current.lastAgentId === agentId ? {} : { lastAgentModel: undefined }),
    updatedAt: now,
    lastActivityAt: now,
    // A later successful run clears the previous failure; a cancel leaves it as it was.
    ...(metadata.status === 'failed' ? { lastError: body } : metadata.status === 'cancelled' ? {} : { lastError: undefined }),
  };
  core.sessions.set(sessionId, updated);
  const finalizedInputs = finalizeAgentSessionInputs(
    core.sessionInputStore(),
    sessionId,
    agentId,
    metadata.status === 'failed' ? 'failed' : metadata.status === 'cancelled' ? 'cancelled' : 'completed',
    metadata.status === 'failed' ? body : undefined,
    { channelReplyOwed: options.channelReplyOwed ?? core.channelReplyOwedProbe?.(agentId) === true },
  );
  await core.persist();
  core.publishUpdate('session-agent-completed', {
    sessionId,
    agentId,
    status: metadata.status ?? 'completed',
  });
  for (const finalized of finalizedInputs) {
    core.publishInputLifecycleEvent(`session-input-${finalized.state}`, finalized, { agentId });
  }
  const continuation = await runQueuedFollowUp(core, sessionId);
  // This session is free now: a message of its own that waited for an agent can start.
  scheduleCapacityDrain(core);
  return {
    session: core.sessions.get(sessionId)!,
    ...(continuation?.input ? { continuedInput: continuation.input } : {}),
    ...(continuation?.agentId ? { continuedAgentId: continuation.agentId } : {}),
  };
}

export async function settleChannelReply(
  core: SessionBrokerCore,
  sessionId: string,
  agentId: string,
  routeId?: string,
): Promise<void> {
  await startBroker(core);
  await core.completionsInFlight.get(agentId)?.catch(() => undefined);
  if (settleChannelReplyInputs(core.sessionInputStore(), sessionId, agentId, routeId)) await core.persist();
}

export async function markChannelReplyOwed(
  core: SessionBrokerCore,
  sessionId: string,
  agentId: string,
): Promise<void> {
  await startBroker(core);
  await core.completionsInFlight.get(agentId)?.catch(() => undefined);
  if (markChannelReplyOwedInputs(core.sessionInputStore(), sessionId, agentId)) await core.persist();
}

export function listOwedChannelReplies(
  core: SessionBrokerCore,
  only?: { readonly sessionId: string; readonly agentId: string },
): Array<{ readonly sessionId: string; readonly agentId: string; readonly routeId: string; readonly task: string; readonly body: string }> {
  const owed: Array<{ sessionId: string; agentId: string; routeId: string; task: string; body: string }> = [];
  for (const session of core.sessions.values()) {
    if (session.routeIds.length === 0 || (only && session.id !== only.sessionId)) continue;
    // One answer per agent and route: an agent that answers two conversations owes each its own send.
    const seen = new Set<string>();
    for (const row of core.inputs.peek(session.id) ?? []) {
      if (row.metadata?.[CHANNEL_REPLY_METADATA_KEY] !== 'owed' || !row.activeAgentId || !row.routeId) continue;
      if (only && row.activeAgentId !== only.agentId) continue;
      const key = `${row.activeAgentId}\u0000${row.routeId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const answer = [...(core.messages.peek(session.id) ?? [])].reverse()
        .find((message) => message.agentId === row.activeAgentId && (message.role === 'assistant' || message.role === 'system'));
      owed.push({ sessionId: session.id, agentId: row.activeAgentId, routeId: row.routeId, task: row.body, body: answer?.body ?? '' });
    }
  }
  return owed;
}

async function runQueuedFollowUp(
  core: SessionBrokerCore,
  sessionId: string,
): Promise<{ input: SharedSessionInputRecord; agentId: string } | null> {
  if (core.sessions.get(sessionId)?.status !== 'active') return null;
  const bucket = core.inputs.get(sessionId) ?? [];
  const next = bucket.find((entry) => entry.intent === 'follow-up' && entry.state === 'queued' && !isDelegatedSessionInput(entry));
  // Follow-ups run one at a time, in order: a second completion while this
  // one is being started leaves it to the run already handling it.
  if (!next || core.followUpsRunning.has(next.id)) return null;
  core.followUpsRunning.add(next.id);
  try {
    return await runFollowUp(core, sessionId, next);
  } finally {
    core.followUpsRunning.delete(next.id);
  }
}

async function runFollowUp(
  core: SessionBrokerCore,
  sessionId: string,
  next: SharedSessionInputRecord,
): Promise<{ input: SharedSessionInputRecord; agentId: string } | null> {
  if (!core.continuationRunner) {
    // A queued follow-up with nobody to run it is a message that will never
    // be answered. Harmless for a local caller that polls its own inputs;
    // for one that arrived over a channel it is silence, so say so.
    if (next.routeId ?? next.surfaceKind) {
      logger.error('A channel follow-up is queued but no continuation runner is installed, it will not be answered', {
        sessionId,
        inputId: next.id,
        bindingId: next.routeId ?? null,
        surface: next.surfaceKind ?? null,
      });
    }
    return null;
  }
  const routeBinding = next.routeId ? core.routeBindings.getBinding(next.routeId) : undefined;
  const task = core.buildContinuationTask(sessionId);
  let spawned: Awaited<ReturnType<SharedSessionContinuationRunner>>;
  try {
    spawned = await core.continuationRunner({
      sessionId,
      input: next,
      task,
      routeBinding,
    });
  } catch (error) {
    // A refused start (fleet full, spawn policy) will not retry by itself: a row left queued reads as busy forever.
    logger.warn('A queued follow-up could not be started', { sessionId, inputId: next.id, error: summarizeError(error) });
    await failInput(core, sessionId, next.id, `The follow-up was not started: ${summarizeError(error)}. Send it again to retry.`);
    return null;
  }
  if (spawned?.disposition === 'capacity') {
    // Not a refusal: the message waits, queued, for the next agent to end.
    await holdForCapacity(core, sessionId, next.id);
    return null;
  }
  if (spawned?.disposition === 'transferred') {
    if (spawned.requestId.trim() && !spawned.inputConsumed) await markInputDelivered(core, sessionId, next.id, { consumed: true });
    return null;
  }
  if (!spawned?.agentId) {
    // Nothing will retry this follow-up: say so on the row instead of leaving
    // it queued, which reads as "busy" forever and never gets an answer.
    const reason = spawned?.disposition === 'held' || spawned?.disposition === 'unknown'
      ? `The follow-up was not started: ${spawned.reason}`
      : 'The follow-up was not started: no agent could be run for it. Send it again to retry.';
    await failInput(core, sessionId, next.id, reason);
    return null;
  }
  await bindAgent(core, sessionId, spawned.agentId, next.id);
  const claimed = core.inputs.get(sessionId)?.find((entry) => entry.activeAgentId === spawned.agentId && entry.state === 'spawned') ?? null;
  if (claimed) {
    core.publishInputLifecycleEvent('session-follow-up-spawned', claimed, {
      agentId: spawned.agentId,
    });
  }
  await core.persist();
  return claimed ? { input: claimed, agentId: spawned.agentId } : null;
}
