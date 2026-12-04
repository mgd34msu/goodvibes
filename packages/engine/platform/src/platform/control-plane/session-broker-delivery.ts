import { assertSynchronousJudgmentGuard } from '@goodvibes/judgment/decisions';
import {
  readNativeConversationTurnPermit,
  revalidateNativeConversationTurnPermit,
  type NativeConversationTurnPermit,
} from '../workflow/work-ledger/native-intake-client.js';
import type { Page } from '@goodvibes/engine/errors';
import type { GatePresetName } from '../gate/presets.js';
import { durableAfter, type Durable } from '../state/operation.js';
import type {
  SharedSessionInputIntent,
  SharedSessionInputRecord,
} from './session-intents.js';
import type {
  SharedSessionMessage,
  SharedSessionSubmission,
  SteerSharedSessionMessageInput,
  SubmitSharedSessionMessageInput,
} from './session-types.js';
import {
  applySurfaceInputDelivery,
  assertSurfaceInputClaimable,
  assertSurfaceInputClaimCurrent,
  filterSessionInputsSince,
  moveSharedSessionInput,
  moveSharedSessionInputOrKeep,
  recordSharedSessionInput,
  updateSharedSessionInput,
} from './session-broker-inputs.js';
import {
  appendSharedSessionMessage,
  type AppendSharedSessionMessageInput,
} from './session-broker-messages.js';
import { handleSharedSessionIntent } from './session-broker-intent.js';
import {
  submitDelegatedSessionMessage,
  type DelegatedSessionInputBinding,
  type DelegatedSessionSubmission,
} from './session-broker-delegated.js';
import { MAX_PERSISTED_MESSAGES, type SessionBrokerCore } from './session-broker-core.js';
import {
  attachParticipantAndRoute,
  bindChannelExecutionMode,
  createSessionRecord,
  reopenSession,
  startBroker,
} from './session-broker-lifecycle.js';

export async function submitMessage(
  core: SessionBrokerCore,
  input: SubmitSharedSessionMessageInput,
): Promise<Durable<SharedSessionSubmission>> {
  return await durableAfter(await handleIntent(core, 'submit', input, true), core.storage.synced());
}

export async function submitDelegatedMessage(
  core: SessionBrokerCore,
  input: SubmitSharedSessionMessageInput,
  onQueued: (input: SharedSessionInputRecord) => DelegatedSessionInputBinding,
): Promise<DelegatedSessionSubmission> {
  return submitDelegatedSessionMessage({
    submit: (message, bind) => handleIntent(core, 'submit', message, false, bind),
    read: (sessionId, inputId) => core.inputs.get(sessionId)?.find(entry => entry.id === inputId) ?? null,
    complete: async (sessionId, inputId) => {
      const before = core.inputs.get(sessionId)?.find((entry) => entry.id === inputId);
      const moved = moveSharedSessionInput(core.sessionInputStore(), sessionId, inputId, 'completed');
      if (!moved || !before) throw new Error('Delegated input is no longer held by its session');
      // Already completed: report the row as it is, without announcing a second completion.
      if (!moved.ok) {
        if (moved.input.state === 'completed') return moved.input;
        throw new Error(`Delegated input could not be completed from state ${moved.input.state}: ${moved.reason}`);
      }
      try {
        await core.persist(true);
      } catch (error) {
        // Not durable, so not completed: put the row back so the host can retry the same completion.
        updateSharedSessionInput(core.sessionInputStore(), sessionId, inputId, () => before);
        throw error;
      }
      core.publishInputLifecycleEvent('session-input-completed', moved.input);
      return moved.input;
    },
  }, input, onQueued);
}

export async function steerMessage(
  core: SessionBrokerCore,
  input: SteerSharedSessionMessageInput,
): Promise<Durable<SharedSessionSubmission>> {
  return await durableAfter(
    await handleIntent(core, 'steer', input, input.allowSpawnFallback === true),
    core.storage.synced(),
  );
}

export async function followUpMessage(
  core: SessionBrokerCore,
  input: SubmitSharedSessionMessageInput,
): Promise<Durable<SharedSessionSubmission>> {
  return await durableAfter(await handleIntent(core, 'follow-up', input, true), core.storage.synced());
}

export async function appendSystemMessage(
  core: SessionBrokerCore,
  sessionId: string,
  body: string,
  metadata: Record<string, unknown> = {},
): Promise<SharedSessionMessage | null> {
  if (!body.trim()) return null;
  // A message for an id the broker does not hold would be stored forever in a bucket no session owns.
  await startBroker(core);
  if (!core.sessions.has(sessionId)) return null;
  return appendMessage(core, sessionId, {
    role: 'system',
    body,
    metadata,
  });
}

export async function appendCompanionMessage(
  core: SessionBrokerCore,
  sessionId: string,
  input: {
    readonly messageId: string;
    readonly body: string;
    readonly timestamp: number;
    readonly source: string;
    readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  },
): Promise<Durable<SharedSessionMessage> | null> {
  if (!input.body.trim()) return null;
  await startBroker(core);
  if (!core.sessions.has(sessionId)) return null;
  const message = await appendMessage(core, sessionId, {
    role: 'user',
    body: input.body,
    metadata: {
      ...(input.metadata ?? {}),
      source: input.source,
      messageId: input.messageId,
      timestamp: input.timestamp,
    },
  });
  return await durableAfter(message, core.storage.synced());
}

export async function appendMessage(
  core: SessionBrokerCore,
  sessionId: string,
  input: Omit<AppendSharedSessionMessageInput, 'sessionId'>,
): Promise<SharedSessionMessage> {
  await startBroker(core);
  const message = appendSharedSessionMessage(core.messageStore(), {
    sessionId,
    ...input,
  }, MAX_PERSISTED_MESSAGES);
  await core.persist();
  core.publishUpdate('session-message-appended', {
    sessionId,
    message,
  });
  return message;
}

export async function cancelInput(
  core: SessionBrokerCore,
  sessionId: string,
  inputId: string,
): Promise<SharedSessionInputRecord | null> {
  await startBroker(core);
  const current = core.inputs.get(sessionId)?.find((entry) => entry.id === inputId);
  if (!current) return null;
  if (current.state !== 'queued') return current;
  const moved = moveSharedSessionInput(core.sessionInputStore(), sessionId, inputId, 'cancelled');
  if (!moved?.ok) return current;
  await core.persist();
  core.publishInputLifecycleEvent('session-input-cancelled', moved.input);
  return moved.input;
}

async function handleIntent(
  core: SessionBrokerCore,
  intent: SharedSessionInputIntent,
  input: SubmitSharedSessionMessageInput,
  allowSpawnFallback: boolean,
  onQueued?: (input: SharedSessionInputRecord) => void,
): Promise<SharedSessionSubmission> {
  // Channel intake runs before anything is recorded: the sender's attribution
  // rides on the message, and the channel profile's mode is written with the
  // session before the message is stored, so a failed save leaves neither.
  const prepared = core.channelIntake ? await core.channelIntake.prepare(input) : null;
  const message = prepared ? { ...input, metadata: prepared.metadata } : input;
  // Concurrent webhook deliveries for one conversation must not both see "no session yet" and each create one.
  const routeKey = message.routeId
    ? `route:${message.routeId}`
    : message.externalId ? `route:${message.surfaceKind ?? ''}|${message.externalId}|${message.threadId ?? ''}` : null;
  return core.serialized(routeKey, () => handleIntentUnlocked(core, intent, message, allowSpawnFallback, onQueued, prepared?.permissionMode));
}

async function handleIntentUnlocked(
  core: SessionBrokerCore,
  intent: SharedSessionInputIntent,
  input: SubmitSharedSessionMessageInput,
  allowSpawnFallback: boolean,
  onQueued?: (input: SharedSessionInputRecord) => void,
  channelMode?: GatePresetName,
): Promise<SharedSessionSubmission> {
  return handleSharedSessionIntent(
    {
      sessions: core.sessions,
      messageSender: core.messageSender,
      start: () => startBroker(core),
      resolveBinding: (i) => core.resolveBinding(i),
      createSession: (i) => createSessionRecord(core, i ?? {}, channelMode),
      reopenSession: (sessionId) => reopenSession(core, sessionId),
      attachParticipantAndRoute: async (session, i, binding) => {
        const attached = await attachParticipantAndRoute(core, session, i, binding);
        // A session this channel reaches without a mode (made before the profile
        // applied, or whose earlier bind failed) is bound now, before the message is stored.
        if (channelMode === undefined || attached.channelPermissionMode !== undefined || attached.status !== 'active') return attached;
        await bindChannelExecutionMode(core, attached.id, channelMode);
        return core.sessions.get(attached.id) ?? attached;
      },
      appendMessage: (sessionId, i) => appendMessage(core, sessionId, i),
      sessionFence: (sessionId) => core.sessionFence(sessionId),
      appendUnpublishedMessage: (sessionId, i) => appendSharedSessionMessage(core.messageStore(), { sessionId, ...i }, MAX_PERSISTED_MESSAGES),
      sessionInputStore: () => core.sessionInputStore(),
      publishInputLifecycleEvent: (event, i, extra) => core.publishInputLifecycleEvent(event, i, extra),
      resolveActiveAgentId: (session) => core.resolveActiveAgentId(session),
      hasSpawnInFlight: (sessionId) => core.hasSpawnInFlight(sessionId),
      persist: (durable) => core.persist(durable),
      publishUpdate: (event, payload) => core.publishUpdate(event, payload),
      announceSurfaceReply: (binding) => core.announceSurfaceReply(binding),
      ...(core.surfaceNoticeSender ? { sendSurfaceNotice: core.surfaceNoticeSender } : {}),
      buildContinuationTask: (sessionId) => core.buildContinuationTask(sessionId),
      loadSessionHistory: (sessionId) => core.loadDeferredHistory(sessionId),
      findProviderMessage: (key) => core.findProviderMessage(key),
      noteProviderMessage: (key, sessionId, inputId) => { core.providerMessageIndexed().set(key, { sessionId, inputId }); },
      ...(core.conversationGateConfig ? { conversationGateConfig: core.conversationGateConfig } : {}),
      ...(core.guestSender ? { senderIsGuest: core.guestSender } : {}),
    },
    intent,
    input,
    allowSpawnFallback,
    onQueued,
  );
}

/** Host-private native reservation. Never queues into the legacy retry/spawn path. */
export async function reserveNativeTurnInput(
  core: SessionBrokerCore,
  sessionId: string,
  permit: NativeConversationTurnPermit,
): Promise<SharedSessionInputRecord> {
  const source = readNativeConversationTurnPermit(permit);
  await revalidateNativeConversationTurnPermit(permit);
  await startBroker(core);
  const session = core.sessions.get(sessionId);
  if (!session || session.kind !== 'hosted' || session.status !== 'active') throw new Error('Native hosted session is unavailable');
  const entry = recordSharedSessionInput(core.sessionInputStore(), {
    sessionId,
    intent: 'submit',
    maxPersistedInputs: 500,
    message: {
      sessionId,
      surfaceKind: 'service',
      surfaceId: 'daemon:native-conversation',
      body: source.text,
      metadata: { nativeConversation: { projectId: source.projectId, requestId: source.requestId, sourceRef: { ...source.sourceRef } } },
    },
  });
  const reserved = moveSharedSessionInputOrKeep(core.sessionInputStore(), sessionId, entry.id, 'delivered')!;
  // The exact canonical id and body must be durable before any native turn.
  try { await core.storage.write(core.stateView(), core.changed, true); }
  catch (error) {
    // No caller received this reservation, so no turn can have started. A
    // monotonic failed observation clears local busy ownership without ever
    // rolling back possibly published reservation bytes or granting replay.
    moveSharedSessionInputOrKeep(core.sessionInputStore(), sessionId, reserved.id, 'failed', { error: 'Native reservation durability failed' });
    await core.storage.write(core.stateView(), core.changed, true).catch(() => {});
    throw error;
  }
  return structuredClone(reserved);
}

/** Settle only the exact native reservation after its actual owned lifetime drains. */
export async function settleNativeTurnInput(
  core: SessionBrokerCore,
  sessionId: string,
  inputId: string,
  permit: NativeConversationTurnPermit,
  state: 'completed' | 'cancelled' | 'failed',
): Promise<SharedSessionInputRecord> {
  if (!['completed', 'cancelled', 'failed'].includes(state)) throw new Error('Invalid native broker terminal state');
  const source = readNativeConversationTurnPermit(permit);
  const current = core.inputs.get(sessionId)?.find(item => item.id === inputId);
  if (!current || current.body !== source.text || current.correlationId !== `session-input:${inputId}`
    || JSON.stringify(current.metadata['nativeConversation']) !== JSON.stringify({ projectId: source.projectId, requestId: source.requestId, sourceRef: source.sourceRef })
    || (current.state !== 'delivered' && current.state !== state)) throw new Error('Native hosted broker settlement mismatch');
  // Settling the same outcome again is the identity; any other move goes through the lifecycle.
  const updated = current.state === state ? current : moveSharedSessionInputOrKeep(core.sessionInputStore(), sessionId, inputId, state)!;
  await core.storage.write(core.stateView(), core.changed, true);
  core.publishInputLifecycleEvent(`session-input-${state}`, updated);
  return structuredClone(updated);
}

export function getInputsSince(
  core: SessionBrokerCore,
  sessionId: string,
  options: { readonly state?: SharedSessionInputRecord['state'] | undefined; readonly since?: number | undefined; readonly limit?: number | undefined } = {},
): SharedSessionInputRecord[] {
  return [...filterSessionInputsSince(core.inputs.get(sessionId) ?? [], options).items];
}

export function getInputsPage(
  core: SessionBrokerCore,
  sessionId: string,
  options: { readonly state?: SharedSessionInputRecord['state'] | undefined; readonly since?: number | undefined; readonly limit?: number | undefined } = {},
): Page<SharedSessionInputRecord> {
  return filterSessionInputsSince(core.inputs.get(sessionId) ?? [], options);
}

export async function markInputDelivered(
  core: SessionBrokerCore,
  sessionId: string,
  inputId: string,
  options: {
    readonly consumed?: boolean | undefined;
    readonly agentId?: string | undefined;
    readonly claim?: boolean | undefined;
    readonly surfaceInstance?: string | undefined;
    readonly claimEpoch?: number | null | undefined;
    readonly beforeApply?: (() => void) | undefined;
  } = {},
): Promise<SharedSessionInputRecord | null> {
  await startBroker(core);
  // The async startup boundary must not turn a stale source into a claim.
  assertSynchronousJudgmentGuard(() => options.beforeApply?.(), () => new Error('Session delivery authority checks must be synchronous'));
  // The claim (or the claimant's report) is checked where the row moves, with no await before the apply below.
  const claiming = options.claim === true && options.consumed !== true;
  const claim = claiming ? assertSurfaceInputClaimable(core.sessionInputStore(), sessionId, inputId, Date.now(), options.claimEpoch ?? undefined) : undefined;
  if (!claiming && options.claimEpoch !== undefined) assertSurfaceInputClaimCurrent(core.sessionInputStore(), sessionId, inputId, options.claimEpoch ?? undefined, options.agentId?.trim() || undefined);
  const { claim: _claimed, claimEpoch: _token, beforeApply: _before, ...report } = options;
  const applied = applySurfaceInputDelivery(core.sessionInputStore(), sessionId, inputId, { ...report, ...(claim === undefined ? {} : { claim }) }, {
    publish: (event, payload) => core.publishUpdate(event, payload),
    publishInput: (event, input, extra) => core.publishInputLifecycleEvent(event, input, extra),
    announce: (binding) => core.announceSurfaceReply(binding),
  });
  if (!applied) return null;
  await core.persist();
  return applied;
}

export async function failInput(
  core: SessionBrokerCore,
  sessionId: string,
  inputId: string,
  error: string,
): Promise<SharedSessionInputRecord | null> {
  await startBroker(core);
  const current = core.inputs.get(sessionId)?.find((entry) => entry.id === inputId);
  if (!current || (current.state !== 'queued' && current.state !== 'delivered')) return null;
  const updated = moveSharedSessionInputOrKeep(core.sessionInputStore(), sessionId, inputId, 'failed', { error });
  if (!updated || updated.state !== 'failed') return null;
  core.refreshPendingInputCount(sessionId);
  await core.persist();
  core.publishInputLifecycleEvent('session-input-failed', updated);
  return updated;
}
