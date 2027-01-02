import { assertSynchronousJudgmentGuard } from './attempt-guard.ts';
import { APIError, APITimeoutError, type Questions } from './wire-types.ts';
import { checkAnswers, markCheckedAnswers, projectAnswers } from './answers.ts';
import { PreparedBody, toJudgmentError } from './client.ts';
import { acceptsBackendModel, askBackend, CLOUDFLARE_MAX_QUESTIONS, cloudflareContextFits, judgmentAdapter, sharedContextForm, validateBackendInput } from './backends.ts';
import { DEFAULT_ATTEMPT_TIMEOUT_MS, HOSTED_BASE_URL, validateJudgmentConfig, type JudgmentConfig, type JudgmentEndpoint } from './config.ts';
import { AnswerWatch, type AnswerWatches } from './recovery-probe.ts';
import { ENTER_NEW_ADDRESS, isServerFailure, JudgmentContextLimitError, JudgmentError, sendsElsewhere, type JudgmentFailureReason } from './errors.ts';
import { partitionJudgmentInput, type JudgmentPart, type RequestLimit } from './request-partition.ts';
import { checkInputBytes, LIMITS, requiresLongContextFor, serializeInput, validateQuestions, wireBody, wireBodyBytes, type SerializedInput } from './limits.ts';
import { mapLimit } from '../patterns/common.ts';
import { placeSharedContext, type SharedContextForm } from './shared-context.ts';
import { withRequestId } from './request-id.ts';
import { connectionRefused, delay, interruptible, retryable, retryDelay, retryPolicy } from './retry.ts';
import { recordNativeModelObservation } from './model-observation.ts';
import { isJudgmentModelName } from './model-profiles.ts';
import { captureJudgmentInput } from './input-snapshot.ts';
import { cooldownNotice, DECISION_MODELS_UNAVAILABLE_NOTICE, missedDeadlineNotice, SILENT_MODELS_NOTICE } from './availability-notice.ts';
import { TEST_QUESTION } from './target-check.ts';
import { type EntryType, type JudgmentAttempt, type JudgmentEndpointHealth, type JudgmentPort, type JudgmentRequest, type JudgmentResult } from './types.ts';

/** Optional ambient provider supplying W3C trace headers (`traceparent`, `tracestate`) for outbound judgment requests. */
export type JudgmentTraceHeaderProvider = () => Readonly<Record<string, string>> | undefined;

let judgmentTraceHeaderProvider: JudgmentTraceHeaderProvider | null = null;

/**
 * Register an optional ambient provider that supplies W3C trace propagation
 * headers (`traceparent`, `tracestate`) for outbound judgment requests without
 * coupling `@goodvibes/judgment` to host telemetry implementations.
 */
export function registerJudgmentTraceHeaderProvider(
  provider: JudgmentTraceHeaderProvider | null,
): void {
  judgmentTraceHeaderProvider = provider;
}

function readAmbientTraceHeaders(): Record<string, string> | undefined {
  if (!judgmentTraceHeaderProvider) return undefined;
  let supplied: Readonly<Record<string, string>> | undefined;
  try {
    supplied = judgmentTraceHeaderProvider();
  } catch {
    return undefined;
  }
  if (!supplied) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(supplied)) {
    const lower = key.toLowerCase();
    if (
      (lower === 'traceparent' || lower === 'tracestate')
      && typeof value === 'string'
      && value.length > 0
      && !/[\r\n\0]/.test(value)
    ) {
      out[lower] = value;
    }
  }
  return out['traceparent'] ? out : undefined;
}

/** The reason AbortSignal.timeout (or an enclosing deadline abort) gives; the owner's deadline passed. */
function isTimeoutReason(reason: unknown): boolean {
  return (reason instanceof DOMException && reason.name === 'TimeoutError')
    || (reason instanceof JudgmentError && reason.kind === 'unavailable' && reason.reason === 'deadline-missed');
}

function needsContextUpgrade(error: unknown): boolean {
  if (!(error instanceof APIError) || error.status !== 400) return false;
  const body = error.body;
  if (!body || typeof body !== 'object' || !('detail' in body)) return false;
  const detail = body.detail;
  return !!detail && typeof detail === 'object' && 'error_type' in detail && detail.error_type === 'max_tokens_exceeded';
}

/** The last word on a chain no target answered: what happened to the last attempt, and what to do. */
function unavailableMessage(reason: JudgmentFailureReason | undefined, status: number | undefined, timeoutMs: number, targets: number): string {
  const elsewhere = reason === 'endpoint-moved' ? sendsElsewhere(status) : undefined;
  const what = elsewhere ?? (reason === 'endpoint-status' && status !== undefined ? `answered HTTP ${status}`
    : reason === 'endpoint-timeout' ? `did not answer within ${timeoutMs} ms`
    : reason === 'unreachable' ? 'could not be reached'
    : reason === 'no-credential' ? 'has no key' : undefined);
  if (what === undefined) return DECISION_MODELS_UNAVAILABLE_NOTICE;
  const next = elsewhere ? ENTER_NEW_ADDRESS
    : reason === 'no-credential' ? 'Add one in the settings, under Decision model.'
    : reason === 'unreachable' ? 'Check that it is running and that its address is right.'
    : 'Try again in a moment.';
  return targets === 1 ? `The decision model's server ${what}. ${next}` : `None of the ${targets} decision models answered. The server of the last one ${what}. ${next}`;
}

/** Says of a server that let nobody in whether it was given a key. */
function withKeyReason(error: JudgmentError, { apiKey, authentication }: JudgmentEndpoint): JudgmentError {
  const { kind, status, reason, requestId, message } = error;
  if (kind !== 'rejected' || reason !== undefined || (status !== 401 && status !== 403)) return error;
  return new JudgmentError(kind, message, {
    status,
    reason: apiKey && authentication !== 'none' ? 'key-refused' : 'no-credential',
    ...(requestId === undefined ? {} : { requestId }),
  });
}

/** Whether an error came from the model's server, also when it refuses the question. A server that is down or overloaded does not count. */
const isAnswer = (error: unknown): boolean => error instanceof APIError
  ? error.status < 500 && error.status !== 408
  : error instanceof JudgmentError && (error.kind === 'invalid-response' || error.status !== undefined);

/** Requests split for one target run side by side, at most this many at once. */
const PARTS_AT_ONCE = 8;

/** What one part of a request (the whole request, when it is not split) got back. */
interface PartAnswer {
  readonly answers: JudgmentResult<Questions>['answers'];
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly requestId: string | undefined;
}

/** The first thing that went wrong in one pass over a target: a failed attempt, or the host refusing one. */
interface PassOutcome {
  failure?: {
    readonly cause: unknown;
    readonly error: JudgmentError;
    readonly attemptTimedOut: boolean;
    readonly attempt: JudgmentAttempt;
  };
  refusal?: { readonly error: unknown };
}

/** Each configured target gets one finite attempt; a valid answer ends the chain. */
export function createSystemOnePort(config: JudgmentConfig): JudgmentPort {
  validateJudgmentConfig(config);
  const targets = [{ endpoint: config.endpoint, model: config.model }, ...(config.fallbacks ?? [])].map(target => ({
    model: target.model, endpoint: { ...target.endpoint, ...(target.endpoint.responseModels === undefined ? {} : { responseModels: [...target.endpoint.responseModels] }) },
  }));
  const fetch = config.fetch;
  const dnsLookupFn = config.dnsLookupFn;
  const policy = retryPolicy(config.retry);
  const timeoutMs = config.timeoutMs || DEFAULT_ATTEMPT_TIMEOUT_MS;
  const startAttemptTimer = config.attemptTimer ?? ((ms: number, expire: () => void) => {
    const timer = setTimeout(expire, ms);
    return () => clearTimeout(timer);
  });
  // A target is skipped until the time its Retry-After named; the status it
  // came with says why (429 is a rate limit; anything else an outage).
  const cooldowns = targets.map(() => 0);
  const cooledStatus = targets.map((): number | undefined => undefined);
  const defaultModel = config.model;
  const ownerSignal = config.signal;

  const known: AnswerWatches = config.watches ?? new Map();
  const watchKeys = targets.map(({ endpoint, model }) => JSON.stringify([endpoint.baseURL, endpoint.adapter, endpoint.apiKey, model]));
  const watches = watchKeys.map((key) => {
    const watch = known.get(key) ?? new AnswerWatch();
    known.set(key, watch);
    return watch;
  });
  for (const [key, watch] of [...known]) {
    if (watchKeys.includes(key)) continue;
    watch.drop();
    known.delete(key);
  }
  const isSkipped = (endpointIndex: number): boolean => watches[endpointIndex]!.isSilent || cooldowns[endpointIndex]! > Date.now();

  let answersNow = !watches.every(watch => watch.isSilent);
  const noteAnswering = (answers: boolean): void => {
    if (answers === answersNow) return;
    answersNow = answers;
    config.onAnswering?.(answers);
  };
  const testTarget = async (target: typeof targets[number]): Promise<boolean> => {
    if (ownerSignal?.aborted) return false;
    const controller = new AbortController();
    const stopTimer = startAttemptTimer(timeoutMs, () => controller.abort(new APITimeoutError(timeoutMs)));
    try {
      await interruptible(askBackend(
        { ...target, timeoutMs, retry: {}, ...(fetch !== undefined ? { fetch } : {}), ...(dnsLookupFn !== undefined ? { dnsLookupFn } : {}) },
        new PreparedBody(wireBody(TEST_QUESTION, target.model)),
        controller.signal,
      ), controller.signal);
      return true;
    } catch (error) {
      return isAnswer(error);
    } finally {
      stopTimer();
    }
  };
  for (const [index, watch] of watches.entries()) {
    watch.ownedBy({
      test: () => testTarget(targets[index]!),
      runningSince: () => config.runningSince?.(),
      onSilent: () => { if (watches.every(each => each.isSilent)) noteAnswering(false); },
      onAnswer: () => noteAnswering(true),
    });
  }
  config.onAnswering?.(answersNow);
  const health: JudgmentEndpointHealth[] = targets.map(({ endpoint, model }, endpointIndex) => ({ endpointIndex, endpointKind: endpoint.kind, model, attempts: 0, consecutiveFailures: 0 }));
  const noteFailedAttempt = (endpointIndex: number, outcome: JudgmentAttempt['outcome']): void => {
    health[endpointIndex] = { ...health[endpointIndex]!, attempts: health[endpointIndex]!.attempts + 1, consecutiveFailures: health[endpointIndex]!.consecutiveFailures + 1, lastOutcome: outcome };
  };
  const keys = targets.map((target) => target.endpoint.apiKey).filter(key => key.length > 0);
  const safeId = (value: string | undefined): string | undefined => {
    // Provider request IDs are kept for support cases: the card scanner reads
    // digit runs inside identifiers as ids, not as card numbers.
    if (!value || value.length > 256 || !/^[A-Za-z0-9._:-]+$/.test(value) || keys.some((key) => value.includes(key))) return undefined;
    return value;
  };

  const ask = async <const Q extends Questions>(request: JudgmentRequest<Q>): Promise<JudgmentResult<Q>> => {
      const started = performance.now();
      const logicalRequestId = crypto.randomUUID();
      const attempts: JudgmentAttempt[] = [];
      let attemptCount = 0;
      const lineage = () => ({ logicalRequestId, attempts: [...attempts],
        ...(attemptCount > attempts.length ? { omittedAttempts: attemptCount - attempts.length } : {}) });
      const remember = (attempt: JudgmentAttempt) => {
        attempts.push(attempt);
        if (attempts.length > 128) attempts.shift();
      };
      const { signal, beforeAttempt, beforeAsyncAttempt, onRetry, deadlineMs } = request;
      const owners = [...new Set([signal, ownerSignal].filter((owner): owner is AbortSignal => owner !== undefined))];
      const requestedModel = request.model ?? defaultModel;
      const controller = new AbortController();
      const missedDeadline = new JudgmentError('unavailable', missedDeadlineNotice(deadlineMs), { reason: 'deadline-missed' });
      // An owner aborted by AbortSignal.timeout is a deadline, not a cancellation.
      const cancelled = () => controller.abort(owners.some(owner => owner.aborted && isTimeoutReason(owner.reason))
        ? missedDeadline : new JudgmentError('aborted', 'the judgment call was cancelled'));
      let deadlineAt: number | undefined;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      for (const owner of owners) {
        if (owner.aborted) cancelled();
        owner.addEventListener('abort', cancelled, { once: true });
      }
      const checkCancellation = () => {
        if (owners.some(owner => owner.aborted)) cancelled();
        if (controller.signal.aborted) throw controller.signal.reason;
      };
      try {
        if (owners.length === 0) throw new JudgmentError('invalid-request', 'judgment calls require an owning AbortSignal on the request or port', { reason: 'no-owner-signal' });
        if (!isJudgmentModelName(requestedModel)) {
          throw new JudgmentError('invalid-request', 'the name of a judgment model must be one line of text with 1 to 256 characters', { reason: 'invalid-model' });
        }
        if ('totalTimeoutMs' in request) throw new JudgmentError('invalid-request', 'judgment total-time limits are set with deadlineMs', { reason: 'invalid-deadline' });
        if (deadlineMs !== undefined && (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 2_147_483_647)) {
          throw new JudgmentError('invalid-request', 'a judgment deadline must be whole positive milliseconds', { reason: 'invalid-deadline' });
        }
        if (deadlineMs !== undefined) {
          deadlineAt = performance.now() + deadlineMs;
          deadlineTimer = setTimeout(() => controller.abort(missedDeadline), deadlineMs);
        }
        checkCancellation();
        let input: Pick<JudgmentRequest<Q>, 'state' | 'questions' | 'sharedContext' | 'withoutSharedContext'>;
        try { input = captureJudgmentInput(request); }
        catch { throw new JudgmentError('invalid-request', 'judgment input must be JSON-serializable', { reason: 'not-serializable' }); }
        const { state, questions, sharedContext, withoutSharedContext } = input;
        validateQuestions(questions);
        const whole: JudgmentPart = { state, questions };
        // The shared context goes once per request, in the form each target's
        // wire takes. The whole request is placed and serialized once per form;
        // size checks and every wire body of that form reuse it.
        const serializedForms = new Map<SharedContextForm, SerializedInput>();
        const serializedFor = (endpoint: JudgmentEndpoint, part: JudgmentPart): SerializedInput => {
          const form = sharedContextForm(endpoint);
          const isWhole = part.state === state && part.questions === questions;
          let serialized = isWhole ? serializedForms.get(form) : undefined;
          if (serialized === undefined) {
            const without = isWhole ? withoutSharedContext : withoutSharedContext?.filter(name => Object.hasOwn(part.questions, name));
            const wire = placeSharedContext(form, part.state, part.questions, sharedContext, without);
            serialized = serializeInput(wire.state, wire.questions);
            if (isWhole) serializedForms.set(form, serialized);
          }
          return serialized;
        };
        let lastFailure: JudgmentError | undefined;
        // What the last failed attempt ran into, for the terminal message.
        let lastReason: JudgmentFailureReason | undefined;
        let malformedFailure: JudgmentError | undefined;
        // Targets whose latest attempt failed in a way waiting can heal (5xx,
        // 429, timeout, connection). With none, the chain was refused, not down.
        const transientTargets = new Set<number>();
        let skippedTarget = false;
        const eligible = targets.map((target, endpointIndex) => ({ target, endpointIndex }));
        for (let eligibleIndex = 0; eligibleIndex < eligible.length; eligibleIndex++) {
          const entry = eligible[eligibleIndex];
          if (entry === undefined) throw new JudgmentError('invalid-request', 'invalid judgment target order');
          const { target, endpointIndex } = entry;
          const watch = watches[endpointIndex]!;
          if (isSkipped(endpointIndex)) { skippedTarget = true; continue; }
          const targetModel = endpointIndex === 0 ? requestedModel : target.model;
          // Split only as far as this target needs, so another target's limits never cut its request.
          let parts: readonly JudgmentPart[] = [whole];
          try { parts = partitionJudgmentInput(state, questions, requestLimit(target, part => serializedFor(target.endpoint, part))) ?? parts; }
          catch { /* the whole request reports what is wrong with it */ }
          const longContext = new Map<number, Readonly<Record<string, string>>>();
          const answeredParts = new Map<number, PartAnswer>();
          let partsModel: string | undefined;
          let retried = false;

          const sendPart = async (index: number, stop: AbortController, pass: PassOutcome): Promise<void> => {
            const part = parts[index]!;
            for (;;) {
              checkCancellation();
              try {
                if (beforeAsyncAttempt) {
                  let checked: unknown;
                  try {
                    checked = await interruptible(Promise.resolve().then(() => {
                      checkCancellation();
                      return beforeAsyncAttempt();
                    }), controller.signal);
                  } catch {
                    checkCancellation();
                    throw new JudgmentError('rejected', 'the judgment attempt is no longer authorized', { reason: 'attempt-refused' });
                  }
                  checkCancellation();
                  if (checked !== undefined) throw new JudgmentError('invalid-request', 'the asynchronous judgment attempt guard must complete without a return value', { reason: 'invalid-attempt-guard' });
                }
                assertSynchronousJudgmentGuard(beforeAttempt);
              } catch (error) {
                checkCancellation();
                const refused = error instanceof JudgmentError ? error : new JudgmentError('rejected', 'the judgment attempt is no longer authorized', { reason: 'attempt-refused' });
                pass.refusal = { error: refused };
                stop.abort(refused);
                throw refused;
              }
              checkCancellation();
              if (stop.signal.aborted) throw stop.signal.reason;
              attemptCount += 1;
              const attemptNumber = attemptCount;
              const attemptStarted = performance.now();
              let requestId: string | undefined;
              let dispatched = false;
              const attemptController = new AbortController();
              const abortAttempt = () => attemptController.abort(controller.signal.reason);
              const stopAttempt = () => attemptController.abort(stop.signal.reason);
              controller.signal.addEventListener('abort', abortAttempt, { once: true });
              stop.signal.addEventListener('abort', stopAttempt, { once: true });
              let attemptTimedOut = false;
              let failure: unknown;
              const waitOver = watch.questionSent(() => { attemptTimedOut = true; attemptController.abort(new APITimeoutError(timeoutMs)); });
              const restartsBefore = watch.timesRestarted;
              let stopAttemptTimer: (() => void) | undefined;
              const giveUpAfter = (ms: number): void => {
                stopAttemptTimer = startAttemptTimer(Math.max(1, Math.ceil(ms)), () => {
                  const leftMs = timeoutMs - Math.max(performance.now() - attemptStarted, watch.waitedMs);
                  // The model answered other questions meanwhile, or the user stopped one, so this one has more time.
                  if (watch.timesRestarted !== restartsBefore && leftMs >= 1) giveUpAfter(leftMs);
                  else watch.gaveNoAnswer();
                });
              };
              giveUpAfter(timeoutMs - watch.waitedMs);
              try {
                const serialized = serializedFor(target.endpoint, part);
                checkInputBytes(serialized);
                let headers = longContext.get(index);
                if (headers === undefined && judgmentAdapter(target.endpoint) === 'system-one' && requiresLongContextFor(serialized)) {
                  headers = { 'TypeSafe-Danger-Zone-Long-Context': 'true' };
                  longContext.set(index, headers);
                }
                validateBackendInput(target.endpoint, targetModel, { questions: part.questions }, wireBodyBytes(serialized, targetModel));
                const body = new PreparedBody(wireBody(serialized, targetModel));
                if (target.endpoint.authentication !== 'none' && !target.endpoint.apiKey.trim()) {
                  throw new JudgmentError('unavailable', 'this judgment target has no resolved credential', { reason: 'no-credential' });
                }
                const traceHeaders = readAmbientTraceHeaders();
                const attemptHeaders = traceHeaders || headers
                  ? { ...traceHeaders, ...headers }
                  : undefined;
                const { result } = await interruptible(withRequestId(
                  () => askBackend<Questions>(
                    {
                      ...target,
                      timeoutMs,
                      retry: {},
                      ...(fetch !== undefined ? { fetch } : {}),
                      ...(dnsLookupFn !== undefined ? { dnsLookupFn } : {}),
                    },
                    body,
                    attemptController.signal,
                    attemptHeaders,
                    () => { dispatched = true; },
                  ),
                  (id) => { requestId = safeId(id); },
                ), attemptController.signal);
                watch.answered();
                checkCancellation();
                if (!result || typeof result.model !== 'string' || keys.some((key) => result.model.includes(key)) || !result.answers || !result.usage
                  || ![result.usage.input_tokens, result.usage.output_tokens].every((n) => Number.isFinite(n) && n >= 0)) {
                  throw new JudgmentError('invalid-response', 'the decision model gave no answer that can be read', { reason: 'malformed-response' });
                }
                try { checkAnswers(part.questions, result.answers, requestId); }
                catch (error) {
                  if (!(error instanceof JudgmentError) || error.kind !== 'invalid-response') throw error;
                  throw new JudgmentError('invalid-response', 'the decision model answered something else than it was asked', { reason: 'malformed-response' });
                }
                if (!acceptsBackendModel(target.endpoint, targetModel, result.model)) throw new JudgmentError('invalid-response', 'the decision model does not match this configured target or its declared alias', { reason: 'model-mismatch' });
                if (partsModel !== undefined && result.model !== partsModel) {
                  throw new JudgmentError('invalid-response', 'split judgment parts were answered by inconsistent models', { reason: 'model-mismatch' });
                }
                partsModel = result.model;
                remember({
                  attempt: attemptNumber, endpointIndex, endpointKind: target.endpoint.kind, requestedModel: targetModel, dispatched,
                  latencyMs: performance.now() - attemptStarted, outcome: 'answered', ...(requestId ? { requestId } : {}),
                });
                answeredParts.set(index, {
                  answers: projectAnswers(part.questions, result.answers), model: result.model,
                  inputTokens: result.usage.input_tokens, outputTokens: result.usage.output_tokens, requestId,
                });
                config.onAnswered?.();
                return;
              } catch (error) {
                if (dispatched && isAnswer(error)) watch.answered();
                failure = controller.signal.aborted ? controller.signal.reason : attemptController.signal.aborted ? attemptController.signal.reason : error;
                // Another part failed first and stopped this one: what happens to the target is decided by that one.
                const stopped = stop.signal.aborted;
                const last = withKeyReason(toJudgmentError(failure), target.endpoint);
                requestId = last.kind === 'internal' ? undefined : safeId(last.requestId) ?? requestId;
                const attempt: JudgmentAttempt = {
                  attempt: attemptNumber, endpointIndex, endpointKind: target.endpoint.kind, requestedModel: targetModel, dispatched,
                  latencyMs: performance.now() - attemptStarted, outcome: stopped && !controller.signal.aborted ? 'aborted' : last.kind,
                  ...(last.status === undefined ? {} : { status: last.status }), ...(requestId ? { requestId } : {}),
                };
                if (stopped) {
                  remember(attempt);
                  throw failure;
                }
                // Exact server tokenization can exceed the character estimate.
                // Retry the complete input on the same endpoint in long-context
                // mode, retaining this refusal and rechecking owner authority.
                if (last.kind !== 'internal' && !longContext.has(index) && judgmentAdapter(target.endpoint) === 'system-one' && needsContextUpgrade(failure)) {
                  remember(attempt);
                  noteFailedAttempt(endpointIndex, last.kind);
                  longContext.set(index, { 'TypeSafe-Danger-Zone-Long-Context': 'true' });
                  continue;
                }
                pass.failure = { cause: failure, error: last, attemptTimedOut, attempt };
                stop.abort(failure);
                throw failure;
              } finally {
                if (failure !== undefined && !attemptController.signal.aborted) {
                  attemptController.abort(failure);
                }
                stopAttemptTimer?.();
                waitOver(controller.signal.aborted && controller.signal.reason !== missedDeadline);
                controller.signal.removeEventListener('abort', abortAttempt);
                stop.signal.removeEventListener('abort', stopAttempt);
              }
            }
          };

          for (;;) {
            let retryWaitMs: number | undefined;
            checkCancellation();
            const pass: PassOutcome = {};
            const stop = new AbortController();
            try {
              const waiting = parts.map((_, index) => index).filter(index => !answeredParts.has(index));
              await mapLimit(waiting, PARTS_AT_ONCE, index => sendPart(index, stop, pass));
              checkCancellation();
              const done = parts.map((_, index) => answeredParts.get(index)!);
              const first = done[0]!;
              const answers = (done.length === 1 ? first.answers : Object.fromEntries(Object.keys(questions).map((name) => [
                name,
                done.find((part) => Object.hasOwn(part.answers, name))!.answers[name],
              ]))) as JudgmentResult<Q>['answers'];
              health[endpointIndex] = { ...health[endpointIndex]!, attempts: health[endpointIndex]!.attempts + 1, consecutiveFailures: 0, lastOutcome: 'answered' };
              const answered = recordNativeModelObservation({
                answers, requestedModel, model: first.model,
                usage: {
                  inputTokens: done.reduce((sum, part) => sum + part.inputTokens, 0),
                  outputTokens: done.reduce((sum, part) => sum + part.outputTokens, 0),
                },
                latencyMs: performance.now() - started, requestId: first.requestId, lineage: lineage(),
              }, { requestedModel, model: first.model, targetModel, endpointIndex });
              // Checked once, here; the decision log and the readers trust this mark.
              markCheckedAnswers(questions, answered.answers);
              return answered;
            } catch (error) {
              // A refusal by the host ends the call: it is not the target's failure.
              if (pass.refusal) throw pass.refusal.error;
              // Nothing was attempted (a cancellation or a missed deadline before dispatch).
              if (!pass.failure) throw error;
              const { cause, error: last, attemptTimedOut, attempt } = pass.failure;
              lastFailure = last;
              // Read from the converted error only: the raw thrown value may be hostile.
              lastReason = last.reason ?? (last.kind !== 'unavailable' ? undefined : attemptTimedOut ? 'endpoint-timeout'
                : last.status !== undefined ? 'endpoint-status' : 'unreachable');
              if (last.kind === 'invalid-response') malformedFailure = last;
              if (last.kind === 'unavailable' && lastReason !== 'no-credential') transientTargets.add(endpointIndex);
              else transientTargets.delete(endpointIndex);
              remember(attempt);
              noteFailedAttempt(endpointIndex, last.kind);
              // Host admission failures leave above. A valid semantic refusal or
              // abstention is final; HTTP/config/response failures (including
              // HTTP 3xx redirects on this target) belong to this target and may
              // advance to another configured model.
              const isTargetHttpRedirect =
                cause instanceof JudgmentError
                && last.kind === 'rejected'
                && last.reason === 'endpoint-moved';
              if (
                last.kind === 'internal'
                || last.kind === 'aborted'
                || (cause instanceof JudgmentError && last.kind === 'rejected' && !isTargetHttpRedirect)
              ) throw last;
              // One further attempt on the same target for a transient failure,
              // when no other target is ready to take the call and the wait fits
              // inside both the backoff ceiling and the remaining deadline.
              const laterTargetReady = eligible.slice(eligibleIndex + 1).some(next => !isSkipped(next.endpointIndex));
              if (!retried && !laterTargetReady && !watch.isSilent && !controller.signal.aborted && retryable(cause) && !connectionRefused(cause)) {
                const wait = retryDelay(cause, 0, policy);
                if (wait <= policy.backoffMaxMs && (deadlineAt === undefined || wait < deadlineAt - performance.now())) retryWaitMs = wait;
              }
              if (
                retryWaitMs === undefined
                && cause instanceof APIError
                && (cause.status === 429 || cause.status === 503)
                && (cause.headers.has('retry-after') || cause.headers.has('retry-after-ms'))
              ) {
                cooldowns[endpointIndex] = Date.now() + retryDelay(cause, 0, policy);
                cooledStatus[endpointIndex] = cause.status;
              }
            }
            checkCancellation();
            if (retryWaitMs !== undefined) {
              retried = true;
              if (onRetry) {
                try {
                  const progress = Object.freeze({ logicalRequestId,
                    attempt: Object.freeze({ ...attempts[attempts.length - 1]! }),
                    elapsedMs: performance.now() - started, nextDelayMs: retryWaitMs });
                  await interruptible(Promise.resolve().then(() => { checkCancellation(); return onRetry(progress); }), controller.signal);
                } catch { checkCancellation(); }
              }
              await delay(retryWaitMs, controller.signal);
              continue;
            }
            if (eligibleIndex + 1 < eligible.length && onRetry) {
              // A Retry-After applies to the failed target, never to an independent backup.
              try {
                const progress = Object.freeze({ logicalRequestId,
                  attempt: Object.freeze({ ...attempts[attempts.length - 1]! }),
                  elapsedMs: performance.now() - started, nextDelayMs: 0 });
                // The observer remains owned until it settles or the call is
                // cancelled. In particular, a next endpoint cannot race an
                // asynchronous observer changing the original host authority.
                await interruptible(Promise.resolve().then(() => {
                  checkCancellation();
                  return onRetry(progress);
                }), controller.signal);
              } catch {
                // Progress failures stay isolated from provider outcomes;
                // cancellation still halts, and the next attempt rechecks its
                // actual asynchronous and synchronous host admission guards.
                checkCancellation();
              }
              checkCancellation();
            }
            break;
          }
        }
        const last = attempts.at(-1);
        // A malformed answer is reported as one, not as an outage, even after
        // every backup was tried; either way the decision takes its fallback.
        if (malformedFailure) throw malformedFailure;
        // A chain no target answered is unavailable only when some target
        // failed in a way waiting can heal. When every target refused (a
        // revoked key, a context limit, a capability limit), the refusal is
        // the answer, whatever the number of targets: a fallback endpoint must
        // not turn "fix your key" into "the service is down".
        if (lastFailure && lastFailure.kind !== 'unavailable' && transientTargets.size === 0 && !skippedTarget) {
          if (lastFailure.kind === 'rejected' && (lastFailure.status === 401 || lastFailure.status === 403)) {
            throw new JudgmentError('rejected', `${lastFailure.message}. ${DECISION_MODELS_UNAVAILABLE_NOTICE}`, {
              status: lastFailure.status,
              ...(lastFailure.reason === undefined ? {} : { reason: lastFailure.reason }),
              ...(lastFailure.requestId === undefined ? {} : { requestId: lastFailure.requestId }),
            });
          }
          throw lastFailure;
        }
        // Nothing was asked: a model that does not answer is not waited for again.
        if (last === undefined && watches.some(watch => watch.isSilent)) {
          throw new JudgmentError('unavailable', SILENT_MODELS_NOTICE, { reason: 'targets-slow' });
        }
        // When every target is cooling down, the useful advice is the wait,
        // named for what caused it: a rate limit (429), or an outage that sent
        // Retry-After with another status.
        const now = Date.now();
        const waits = cooldowns.map(until => until - now);
        if (waits.every(wait => wait > 0)) {
          const retryAfterMs = Math.ceil(Math.min(...waits));
          const rateLimited = cooledStatus.every(status => status === 429);
          const status = rateLimited ? 429 : cooledStatus.find(code => code !== 429);
          throw new JudgmentError('unavailable', cooldownNotice(retryAfterMs, status), {
            retryAfterMs, reason: rateLimited ? 'rate-limited' : 'endpoint-status',
            ...(status === undefined ? {} : { status }),
            ...(last?.requestId === undefined ? {} : { requestId: last.requestId }),
          });
        }
        // Name what happened to the last attempt; the configuration checklist
        // is only for a failure with nothing more specific to say.
        throw new JudgmentError('unavailable', unavailableMessage(lastReason, last?.status, timeoutMs, targets.length), {
          ...(lastReason === undefined ? {} : { reason: lastReason }),
          ...(last?.status === undefined ? {} : { status: last.status }),
          ...(last?.requestId === undefined ? {} : { requestId: last.requestId }),
        });
      } catch (error) {
        const failure = toJudgmentError(error);
        // A deadline of the caller says nothing about the server.
        if (failure.reason !== undefined && failure.reason !== 'targets-slow' && failure.reason !== 'deadline-missed' && isServerFailure(failure.reason)) {
          config.onServerFailure?.(failure.reason);
        }
        // Do not retain upstream causes, bodies, headers, URLs or API keys in a public error/log.
        const requestId = failure.kind === 'internal' ? undefined : safeId(failure.requestId) ?? attempts.at(-1)?.requestId;
        if (failure instanceof JudgmentContextLimitError) throw new JudgmentContextLimitError({
          ...(requestId ? { requestId } : {}), lineage: lineage(),
        });
        throw new JudgmentError(failure.kind, keys.reduce((message, key) => message.replaceAll(key, '[redacted]'), failure.message), {
          ...(failure.status === undefined ? {} : { status: failure.status }), ...(requestId ? { requestId } : {}),
          ...(failure.reason === undefined ? {} : { reason: failure.reason }),
          ...(failure.retryAfterMs === undefined ? {} : { retryAfterMs: failure.retryAfterMs }),
          lineage: lineage(),
        });
      } finally {
        clearTimeout(deadlineTimer);
        for (const owner of owners) owner.removeEventListener('abort', cancelled);
      }
  };
  return {
    model: defaultModel,
    // The extra second lets a target's own timer fire first, so the miss is counted for that target.
    callLimitMs: targets.length * timeoutMs + 1_000,
    takes: ({ state, questions, sharedContext, withoutSharedContext }) => {
      const asked = targets.filter(({ endpoint }, index) => !isSkipped(index) && (endpoint.authentication === 'none' || endpoint.apiKey.trim() !== ''));
      return asked.length === 0 || asked.some((target) => {
        const serialized = (part: JudgmentPart): SerializedInput => {
          const without = withoutSharedContext?.filter(name => Object.hasOwn(part.questions, name));
          const wire = placeSharedContext(sharedContextForm(target.endpoint), part.state, part.questions, sharedContext, without);
          return serializeInput(wire.state, wire.questions);
        };
        // Even at four characters a token, which is less than dense text has, it is more than Jev reads.
        if (target.endpoint.baseURL === HOSTED_BASE_URL && serialized({ state, questions }).stateChars / 4 > LIMITS.maxLongContextTokens) return false;
        const limit = requestLimit(target, serialized);
        return limit.fits(state, questions) || partitionJudgmentInput(state, questions, limit) !== undefined;
      });
    },
    health: () => health.map((item, index) => {
      const remaining = Math.max(0, (cooldowns[index] ?? 0) - Date.now());
      return { ...item, ...(remaining > 0 ? { cooldownRemainingMs: remaining } : {}) };
    }),
    ask,
  };
}

/**
 * What one target accepts in one request, in its documented limits:
 * - A System One target natively accepts long-context mode (`TypeSafe-Danger-Zone-Long-Context: true`)
 *   up to `LIMITS.maxRequestBytes`, so `fits()` must not intercept it early on `requiresLongContextFor`.
 * - A Cloudflare target enforces its 64-question cap (`CLOUDFLARE_MAX_QUESTIONS`) and conservative 64k-token context budget (`cloudflareContextFits`).
 * - Any target enforces its configured `maxInputBytes` and `maxQuestions`.
 */
function requestLimit(
  target: { readonly model: string; readonly endpoint: JudgmentEndpoint },
  serialize: (part: JudgmentPart) => SerializedInput,
): RequestLimit {
  const { model, endpoint } = target;
  return {
    fits(state: EntryType, questions: Questions) {
      const count = Object.keys(questions).length;
      const serialized = serialize({ state, questions });
      if (serialized.bytes > LIMITS.maxRequestBytes) return false;
      const bytes = wireBodyBytes(serialized, model);
      if (endpoint.maxInputBytes !== undefined && bytes > endpoint.maxInputBytes) return false;
      if (endpoint.maxQuestions !== undefined && count > endpoint.maxQuestions) return false;
      if (judgmentAdapter(endpoint) === 'cloudflare-workers-ai') {
        return count <= CLOUDFLARE_MAX_QUESTIONS && cloudflareContextFits(bytes, count);
      }
      return true;
    },
    stateChars(questions: Questions) {
      const serialized = serialize({ state: {}, questions });
      const overhead = serialized.bytes;
      const count = serialized.questionLengths.length;
      const room = judgmentAdapter(endpoint) === 'cloudflare-workers-ai'
        ? Math.floor((65_536 - 4096 - count * 512) / 4) - overhead - model.length
        : LIMITS.maxRequestBytes - overhead - model.length;
      return Math.max(0, endpoint.maxInputBytes === undefined ? room : Math.min(room, endpoint.maxInputBytes - overhead - model.length));
    },
  };
}
