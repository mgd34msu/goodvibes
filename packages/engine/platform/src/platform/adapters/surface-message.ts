/**
 * The one sequence every chat surface runs for an inbound message:
 * channel policy, route binding, control command (`status`, `cancel` or
 * `retry <id>`), session submission, spawn, agent binding and reply queue.
 *
 * An adapter supplies only what is its own: authentication, reading the
 * provider payload, and the answer the provider expects. Every surface
 * therefore gets the same control commands, the same origin rule for them
 * (a conversation acts only on what it started) and the same handling of the
 * conversation gate's answers.
 */
import { randomUUID } from 'node:crypto';
import type { AutomationRouteBinding } from '../automation/routes.js';
import type { UpsertRouteBindingInput } from '../channels/route-manager.js';
import type { SharedSessionSubmission } from '../control-plane/session-types.js';
import type { SurfaceAdapterContext, SurfaceIngressDecision, TrySpawnAgentResult } from './types.js';
import { ingressAnswerResponse, type IngressAudience } from './helpers.js';
import { duplicateDeliveryResponse, surfaceInboundDedup } from './inbound-dedup.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import { isAdmissionRefusal } from '../daemon/work-admission.js';
import { combinePreInputHookText, firePreInputHook, type HookDispatcherFire } from '../hooks/dispatch-helpers.js';

export interface SurfacePreInputContext {
  readonly text: string;
  readonly surface: AutomationRouteBinding['surfaceKind'];
  readonly sessionId?: string | undefined;
  readonly channelId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly intent?: 'submit' | 'follow-up' | undefined;
}

export interface SurfacePreInputDecision {
  readonly allowed: boolean;
  readonly text: string;
  readonly checked: boolean;
  readonly reason?: string | undefined;
  readonly status?: number | undefined;
}

export type SurfacePreInputRunner = (input: SurfacePreInputContext) => Promise<SurfacePreInputDecision>;

const surfacePreInputRunners = new WeakMap<object, SurfacePreInputRunner>();

/** Bind a Pre:input:submit runner to an adapter context so `submitSurfaceMessage` enforces it before broker submission. */
export function attachSurfacePreInputRunner(target: object, runner: SurfacePreInputRunner): void {
  surfacePreInputRunners.set(target, runner);
}

export const PRE_INPUT_CHECK_TOKEN_METADATA_KEY = '__goodvibesPreInputCheckToken';

const MAX_CHECKED_SURFACE_INPUTS = 2_048;
const checkedSurfaceInputs = new Set<string>();
const checkedSurfaceTokens = new Set<string>();

function surfaceInputKey(sessionId: string, inputId: string): string {
  return `${sessionId}\u0000${inputId}`;
}

function recordBounded(set: Set<string>, value: string): void {
  set.delete(value);
  set.add(value);
  if (set.size > MAX_CHECKED_SURFACE_INPUTS) {
    const oldest = set.values().next();
    if (!oldest.done) set.delete(oldest.value);
  }
}

function markSurfaceInputPreInputChecked(sessionId: string, inputId: string): void {
  recordBounded(checkedSurfaceInputs, surfaceInputKey(sessionId, inputId));
}

function markSurfaceTokenPreInputChecked(token: string): void {
  recordBounded(checkedSurfaceTokens, token);
}

/** Whether `(sessionId, inputId)` or its server-minted pre-input token already passed `Pre:input:submit` inside `submitSurfaceMessage`. */
export function isSurfaceInputPreInputChecked(
  sessionId: string,
  inputId: string,
  metadata?: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (checkedSurfaceInputs.has(surfaceInputKey(sessionId, inputId))) return true;
  const token = metadata?.[PRE_INPUT_CHECK_TOKEN_METADATA_KEY];
  return typeof token === 'string' && checkedSurfaceTokens.has(token);
}

type IngressInput = Parameters<SurfaceAdapterContext['authorizeSurfaceIngress']>[0];

/**
 * Where the answer to a control command is shown. `response`: the provider
 * renders the HTTP answer (a slash command, Google Chat, Teams, Mattermost,
 * Home Assistant, a webhook caller). `notice`: the provider discards it
 * (Slack and Discord events, Telegram, WhatsApp, SMS, Signal, iMessage,
 * BlueBubbles, Matrix, ntfy), so the answer is sent to the conversation.
 */
export type ControlAnswerChannel = 'response' | 'notice';

export interface SurfaceControlDeps {
  readonly parseSurfaceControlCommand?: SurfaceAdapterContext['parseSurfaceControlCommand'] | undefined;
  readonly performSurfaceControlCommand?: SurfaceAdapterContext['performSurfaceControlCommand'] | undefined;
  readonly deliverSurfaceNotice?: SurfaceAdapterContext['deliverSurfaceNotice'] | undefined;
}

export interface SurfaceControlInput {
  readonly surface: string;
  readonly text: string;
  /** The conversation the message arrived on; a function when the binding is only needed for a command. */
  readonly binding: AutomationRouteBinding | (() => Promise<AutomationRouteBinding>);
  readonly userId?: string | undefined;
  readonly channelId?: string | undefined;
  readonly answer: ControlAnswerChannel;
  readonly signal?: AbortSignal | undefined;
}

export interface SurfaceControlAnswer {
  readonly message: string;
  readonly bindingId: string;
  /** Set for `notice`: whether the answer reached the conversation. */
  readonly delivered?: boolean | undefined;
}

/**
 * Answers `status`, `cancel` or `retry <id>` when the text is one. Only text
 * naming an id the daemon knows can be a command, so ordinary messages cost
 * map lookups and no model request.
 */
export async function answerSurfaceControl(
  context: SurfaceControlDeps,
  input: SurfaceControlInput,
): Promise<SurfaceControlAnswer | null> {
  if (!context.parseSurfaceControlCommand || !context.performSurfaceControlCommand || !input.text.trim()) return null;
  const command = await context.parseSurfaceControlCommand(input.text, input.signal ? { signal: input.signal } : {});
  if (!command) return null;
  const binding = typeof input.binding === 'function' ? await input.binding() : input.binding;
  const message = await context.performSurfaceControlCommand(command, {
    surface: input.surface,
    routeId: binding.id,
    ...(input.userId ? { userId: input.userId } : {}),
    ...(input.channelId ? { channelId: input.channelId } : {}),
  });
  if (input.answer === 'response') return { message, bindingId: binding.id };
  let delivered = false;
  try {
    delivered = context.deliverSurfaceNotice ? (await context.deliverSurfaceNotice(binding, message)).delivered : false;
  } catch {
    delivered = false;
  }
  return { message, bindingId: binding.id, delivered };
}

export interface SurfaceMessageDeps extends SurfaceControlDeps {
  readonly sessionBroker: Pick<SurfaceAdapterContext['sessionBroker'], 'submitMessage' | 'bindAgent'>
    & Partial<Pick<SurfaceAdapterContext['sessionBroker'], 'failInput' | 'holdForCapacity' | 'followUpMessage'>>;
  readonly trySpawnAgent: (...args: Parameters<SurfaceAdapterContext['trySpawnAgent']>) => TrySpawnAgentResult | Promise<TrySpawnAgentResult>;
  readonly queueSurfaceReplyFromBinding?: SurfaceAdapterContext['queueSurfaceReplyFromBinding'] | undefined;
  /** Optional hook dispatcher for enforcing Pre:input:submit before broker submission when no bound runner is attached. */
  readonly hookDispatcher?: HookDispatcherFire | null | undefined;
}

export interface SurfaceMessageInput {
  readonly surface: AutomationRouteBinding['surfaceKind'];
  readonly text: string;
  readonly logLabel: string;
  /** `false` when the caller has already answered control commands, or the surface has none. */
  readonly control: ControlAnswerChannel | false;
  readonly providerMessageId?: string | undefined;
  readonly sessionId?: string | undefined;
  /** Defaults to the binding's. */
  readonly externalId?: string | undefined;
  /** Defaults to the binding's thread, then its channel. */
  readonly threadId?: string | undefined;
  readonly userId?: string | undefined;
  readonly displayName?: string | undefined;
  readonly channelId?: string | undefined;
  /** Defaults to the binding's title. */
  readonly title?: string | undefined;
  readonly metadata?: Record<string, unknown> | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Called once the message is held by a live agent or a new one started: a redelivery must not repeat it. */
  readonly committed?: (() => void) | undefined;
  /** Called once the message is on disk (its session input row synced), before any agent starts: the moment it may be acknowledged. */
  readonly saved?: (() => void) | undefined;
  /** The binding the agent's answer goes to, when this message carries a one-shot reply credential. */
  readonly replyBinding?: ((binding: AutomationRouteBinding) => AutomationRouteBinding) | undefined;
  /** Hands the agent's task and contract to the reply queue so a contract's later reports reach this conversation (ntfy). */
  readonly trackContract?: boolean | undefined;
  /** Replaces the route reply queue (the generic webhook answers through its callback). */
  readonly queueReply?: ((started: { readonly agentId: string; readonly sessionId: string; readonly submission: SharedSessionSubmission }) => void) | undefined;
  /**
   * `follow-up`: the message is the next thing said in the session's own
   * conversation (a terminal's main chat): a live terminal collects it from the
   * session's inputs, runs it as its next turn and reports the answer, which
   * goes back down this route. Default `submit`, work for an agent.
   */
  readonly intent?: 'submit' | 'follow-up' | undefined;
}

export type SurfaceMessageOutcome =
  | { readonly kind: 'control'; readonly message: string; readonly bindingId: string; readonly delivered?: boolean | undefined }
  /** A live agent took the message, it waits behind one, or it went to a surface that is attached to the session. */
  | { readonly kind: 'continued'; readonly bindingId: string; readonly sessionId: string; readonly agentId: string | null; readonly submission: SharedSessionSubmission }
  | { readonly kind: 'started'; readonly bindingId: string; readonly sessionId: string; readonly agentId: string; readonly submission: SharedSessionSubmission }
  /** The conversation gate answered the sender itself (a work proposal, a reading it could not make); nothing failed. */
  | { readonly kind: 'answered'; readonly response: Response; readonly outcome: string }
  /** Nothing was started, for the reason in `error`. */
  | { readonly kind: 'not-started'; readonly response: Response; readonly error: string };

/**
 * How long a surface with a 3-second acknowledgement deadline (Slack, Discord)
 * waits for the message to be saved before it answers. A save is milliseconds;
 * past this the acknowledgement says the save is still running, so the
 * provider does not drop a late answer.
 */
export const SURFACE_ACK_DEADLINE_MS = 2_500;

/** The acknowledgement when the save has not finished by the deadline. A resend is safe: its provider id makes it a no-op once the first is saved. */
export function surfaceAckStillSaving(task: string): string {
  return `Received, still saving: _${task}_. If no answer comes, send it again.`;
}

/**
 * Whether `saved` settled within `ms`: 'saved', 'failed' (it rejected), or
 * 'pending' (still running; it goes on after this returns).
 */
export async function savedWithin(saved: Promise<unknown>, ms: number): Promise<'saved' | 'failed' | 'pending'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'pending'>((resolve) => { timer = setTimeout(() => resolve('pending'), ms); });
  try {
    return await Promise.race([saved.then(() => 'saved' as const, () => 'failed' as const), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Starts `submitSurfaceMessage` and returns it with a promise that resolves
 * once the message is saved, or rejects when the submit ends without saving it
 * (refused, failed): what a surface acknowledges on.
 */
export function submitSurfaceMessageSaved(
  context: SurfaceMessageDeps,
  binding: AutomationRouteBinding,
  input: SurfaceMessageInput,
): { readonly submitted: Promise<SurfaceMessageOutcome>; readonly saved: Promise<void> } {
  let markSaved: () => void = () => {};
  const saved = new Promise<void>((resolve) => { markSaved = resolve; });
  const submitted = submitSurfaceMessage(context, binding, { ...input, saved: () => { markSaved(); input.saved?.(); } });
  const savedOrEnded = Promise.race([saved, submitted.then((outcome) => {
    if (outcome.kind === 'control' || outcome.kind === 'answered') return;
    throw new Error(outcome.kind === 'not-started' ? outcome.error : 'the message was not saved');
  })]);
  savedOrEnded.catch(() => undefined);
  return { submitted, saved: savedOrEnded };
}

/** Everything after the route binding, for a message that has text. */
export async function submitSurfaceMessage(
  context: SurfaceMessageDeps,
  binding: AutomationRouteBinding,
  input: SurfaceMessageInput,
): Promise<SurfaceMessageOutcome> {
  if (input.control) {
    const control = await answerSurfaceControl(context, {
      surface: input.surface,
      text: input.text,
      binding,
      userId: input.userId,
      channelId: input.channelId ?? binding.channelId,
      answer: input.control,
      signal: input.signal,
    });
    if (control) return { kind: 'control', ...control };
  }

  const followUp = input.intent === 'follow-up' ? context.sessionBroker.followUpMessage?.bind(context.sessionBroker) : undefined;
  if (input.intent === 'follow-up' && !followUp) {
    const error = 'This runtime cannot queue a message into a session\'s conversation.';
    return { kind: 'not-started', error, response: Response.json({ error }, { status: 503 }) };
  }

  const preInputRunner = surfacePreInputRunners.get(context) ?? surfacePreInputRunners.get(context.trySpawnAgent);
  let effectiveText = input.text;
  let preInputChecked = false;
  if (preInputRunner) {
    const preInput = await preInputRunner({
      text: input.text,
      surface: input.surface,
      sessionId: input.sessionId ?? binding.sessionId,
      channelId: input.channelId ?? binding.channelId,
      threadId: input.threadId ?? binding.threadId,
      intent: input.intent,
    });
    if (!preInput.allowed) {
      const error = preInput.reason ?? 'Input blocked by Pre:input:submit hook.';
      return {
        kind: 'not-started',
        error,
        response: Response.json(
          { ok: false, error, code: 'HOOK_DENIED', outcome: 'hook-denied' },
          { status: preInput.status ?? 403 },
        ),
      };
    }
    effectiveText = preInput.text;
    preInputChecked = preInput.checked;
  } else if (context.hookDispatcher && input.text.trim().length > 0) {
    const inputHook = await firePreInputHook(
      context.hookDispatcher,
      input.sessionId ?? binding.sessionId ?? input.channelId ?? binding.channelId ?? input.threadId ?? binding.threadId ?? input.surface,
      {
        text: input.text,
        surface: 'daemon',
        delivery: input.intent === 'follow-up' ? 'follow-up' : 'turn',
      },
    );
    if (!inputHook.allowed) {
      const error = inputHook.reason ?? 'Input blocked by Pre:input:submit hook.';
      return {
        kind: 'not-started',
        error,
        response: Response.json(
          { ok: false, error, code: 'HOOK_DENIED', outcome: 'hook-denied' },
          { status: 403 },
        ),
      };
    }
    const combined = combinePreInputHookText(inputHook.text, inputHook.additionalContext);
    if (!combined.trim()) {
      const error = 'Input rewritten to empty text by Pre:input:submit hook.';
      return {
        kind: 'not-started',
        error,
        response: Response.json(
          { ok: false, error, code: 'HOOK_DENIED', outcome: 'hook-denied' },
          { status: 400 },
        ),
      };
    }
    effectiveText = combined;
    preInputChecked = true;
  }

  let preInputCheckToken: string | undefined;
  if (preInputChecked) {
    // Register a server-minted token BEFORE broker submission so HostedSessionSpineIntake
    // never races ahead of markSurfaceInputPreInputChecked on persist()/notifyChanged().
    preInputCheckToken = randomUUID();
    markSurfaceTokenPreInputChecked(preInputCheckToken);
  }
  const baseMetadata = input.metadata ?? binding.metadata;
  const submissionMetadata = preInputCheckToken !== undefined
    ? { ...(baseMetadata ?? {}), [PRE_INPUT_CHECK_TOKEN_METADATA_KEY]: preInputCheckToken }
    : baseMetadata;

  const submission = await (followUp ?? context.sessionBroker.submitMessage.bind(context.sessionBroker))({
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    routeId: binding.id,
    ...(input.providerMessageId ? { providerMessageId: input.providerMessageId } : {}),
    surfaceKind: input.surface,
    surfaceId: binding.surfaceId,
    externalId: input.externalId ?? binding.externalId,
    threadId: input.threadId ?? binding.threadId ?? binding.channelId,
    userId: input.userId,
    displayName: input.displayName ?? input.userId,
    title: input.title ?? binding.title,
    body: effectiveText,
    metadata: submissionMetadata,
  });
  if (submission.mode === 'rejected') {
    const error = submission.input.error ?? 'The session did not accept the message.';
    return { kind: 'not-started', error, response: Response.json({ error, sessionId: submission.session.id }, { status: 409 }) };
  }
  if (preInputChecked) {
    markSurfaceInputPreInputChecked(submission.session.id, submission.input.id);
  }
  input.saved?.();
  if (submission.mode !== 'spawn') {
    input.committed?.();
    return { kind: 'continued', bindingId: binding.id, sessionId: submission.session.id, agentId: submission.activeAgentId ?? null, submission };
  }

  const spawned = await context.trySpawnAgent({ mode: 'spawn', task: submission.task ?? effectiveText }, input.logLabel, submission.session.id);
  // The daemon is restarting into an update: the saved message waits, queued, and the broker starts it after the restart.
  if (spawned instanceof Response && isAdmissionRefusal(spawned)
    && await context.sessionBroker.holdForCapacity?.(submission.session.id, submission.input.id)) {
    input.committed?.();
    return {
      kind: 'answered', outcome: 'waiting-for-restart',
      response: Response.json({ ok: true, acknowledged: true, queued: true, outcome: 'waiting-for-restart', sessionId: submission.session.id, inputId: submission.input.id }, { status: 202 }),
    };
  }
  if (spawned instanceof Response) {
    const answer = await readSpawnAnswer(spawned);
    // The row says failed now, with the reason, instead of waiting out the start window.
    if (answer.kind === 'not-started') {
      await context.sessionBroker.failInput?.(submission.session.id, submission.input.id, answer.error)?.catch((error: unknown) => {
        logger.warn('The message whose agent could not start was not marked failed', { sessionId: submission.session.id, error: summarizeError(error) });
      });
    }
    return answer;
  }
  input.committed?.();
  await context.sessionBroker.bindAgent(submission.session.id, spawned.id, submission.input.id);
  if (input.queueReply) {
    input.queueReply({ agentId: spawned.id, sessionId: submission.session.id, submission });
  } else {
    const replyTo = submission.routeBinding ?? binding;
    context.queueSurfaceReplyFromBinding?.(input.replyBinding ? input.replyBinding(replyTo) : replyTo, {
      agentId: spawned.id,
      task: effectiveText,
      ...(input.trackContract && submission.task ? { agentTask: submission.task } : {}),
      ...(input.trackContract && typeof spawned.contractId === 'string' && spawned.contractId ? { contractId: spawned.contractId } : {}),
      sessionId: submission.session.id,
    });
  }
  return { kind: 'started', bindingId: binding.id, sessionId: submission.session.id, agentId: spawned.id, submission };
}

export interface SurfaceIngressMessage extends Omit<SurfaceMessageInput, 'surface'> {
  readonly ingress: IngressInput;
  readonly binding: UpsertRouteBindingInput;
}

export type SurfaceIngressOutcome =
  /** Not admitted: refused by the channel policy, or consumed as an answer to something pending. */
  | { readonly kind: 'refused'; readonly reason: string; readonly decision: SurfaceIngressDecision }
  /** Admitted and bound, but there is no text to act on (an attachment, an empty message). */
  | { readonly kind: 'no-text'; readonly binding: AutomationRouteBinding }
  /** A redelivery of a provider message this daemon is handling or has handled; nothing was done again. */
  | { readonly kind: 'duplicate' }
  | SurfaceMessageOutcome;

/**
 * Whether handling a provider message ended in a state a redelivery must not
 * repeat: a command ran, a gate or ingress answer was given, the message was
 * taken by an agent, or an admitted message had nothing to act on. A refusal
 * that consumed nothing, a failed start or a throw before the message was
 * taken lets a redelivery do the work again.
 */
function keepsDeliveryClaim(outcome: SurfaceIngressOutcome): boolean {
  switch (outcome.kind) {
    case 'refused': return outcome.decision.consumed !== undefined;
    case 'not-started': return false;
    default: return true;
  }
}

/**
 * The whole sequence: policy, binding, then {@link submitSurfaceMessage}, once
 * per provider message. Every surface's pipeline claims the provider's own
 * message id here, so no adapter keeps a claim of its own: a redelivery
 * arriving while the first is handled, or after it, answers `duplicate`. The
 * session broker keeps the durable claim for a submitted message (its stored
 * input row, read across a restart); this one covers what happens before the
 * broker (a control command, an ingress answer, an attachment notice) for as
 * long as a provider redelivers (inbound-dedup.ts). A message without a
 * provider id is not deduplicated.
 */
export async function runSurfaceMessage(
  context: SurfaceAdapterContext,
  input: SurfaceIngressMessage,
): Promise<SurfaceIngressOutcome> {
  const providerId = input.providerMessageId?.trim();
  const key = providerId
    ? `${input.binding.surfaceKind}:${input.binding.surfaceId}:${input.externalId ?? input.binding.externalId}:${providerId}`
    : '';
  if (!surfaceInboundDedup.claim(key)) return { kind: 'duplicate' };
  let kept = false;
  try {
    const outcome = await runSurfaceMessageOnce(context, {
      ...input,
      committed: () => { kept = true; input.committed?.(); },
    });
    if (keepsDeliveryClaim(outcome)) kept = true;
    return outcome;
  } finally {
    if (!kept) surfaceInboundDedup.release(key);
  }
}

async function runSurfaceMessageOnce(
  context: SurfaceAdapterContext,
  input: SurfaceIngressMessage,
): Promise<SurfaceIngressOutcome> {
  const policy = await context.authorizeSurfaceIngress(input.ingress);
  if (!policy.allowed) return { kind: 'refused', reason: policy.reason, decision: policy };
  const binding = await context.routeBindings.upsertBinding(input.binding);
  if (!input.text) return { kind: 'no-text', binding };
  return submitSurfaceMessage(context, binding, {
    ...input,
    surface: input.binding.surfaceKind,
    userId: input.userId ?? input.ingress.userId,
    channelId: input.channelId ?? input.ingress.channelId,
  });
}

/**
 * The answer most surfaces give for a message outcome. A refusal is answered
 * for the surface's {@link IngressAudience}: acknowledged to a provider that
 * redelivers, refused with 403 to a caller that reads the answer.
 */
export function surfaceOutcomeResponse(
  outcome: Exclude<SurfaceIngressOutcome, { kind: 'no-text' }>,
  audience: IngressAudience,
  extra: Record<string, unknown> = {},
): Response {
  switch (outcome.kind) {
    case 'duplicate':
      return duplicateDeliveryResponse();
    case 'refused':
      return ingressAnswerResponse(outcome.decision, audience);
    case 'control':
      return Response.json({
        ok: true, acknowledged: true, control: true, message: outcome.message, bindingId: outcome.bindingId,
        ...(outcome.delivered === undefined ? {} : { delivered: outcome.delivered }), ...extra,
      });
    case 'continued':
      return Response.json({ ok: true, acknowledged: true, continued: true, bindingId: outcome.bindingId, sessionId: outcome.sessionId, agentId: outcome.agentId, ...extra });
    case 'started':
      return Response.json({ ok: true, acknowledged: true, queued: true, bindingId: outcome.bindingId, sessionId: outcome.sessionId, agentId: outcome.agentId, ...extra });
    case 'answered':
    case 'not-started':
      return outcome.response;
  }
}

/** The one line a person sees when the conversation gate answered instead of starting work. */
export function gateAnswerText(outcome: string): string {
  switch (outcome) {
    case 'work-proposed': return 'This reads as work, so I proposed it instead of starting it. Answer the proposal to start it.';
    case 'work-proposal-undelivered': return 'The work proposal could not be shown here, so nothing was started. Send the request again.';
    case 'work-proposal-expired': return 'The work proposal expired before it could be answered. Send the request again.';
    case 'waiting-for-capacity': return 'All agents are busy right now. Your message is queued and will be answered as soon as one is free.';
    case 'waiting-for-restart': return 'Received. The assistant is restarting into an update; your message is kept and answered as soon as it is back.';
    default: return 'Received; nothing was started.';
  }
}

/**
 * A spawn answered with a Response either came from the conversation gate,
 * which already answered the sender (2xx), or is a real failure to start.
 */
async function readSpawnAnswer(response: Response): Promise<SurfaceMessageOutcome> {
  let body: Record<string, unknown> = {};
  try {
    const parsed = await response.clone().json() as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    body = {};
  }
  if (response.ok) {
    return { kind: 'answered', response, outcome: typeof body.outcome === 'string' ? body.outcome : 'answered' };
  }
  const error = typeof body.error === 'string' && body.error.trim()
    ? body.error
    : `The agent could not be started (HTTP ${response.status}).`;
  return { kind: 'not-started', response, error };
}
