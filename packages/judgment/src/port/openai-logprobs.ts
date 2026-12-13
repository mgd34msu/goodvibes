import { assertSafeServiceBaseUrl, assertSafeServiceBaseUrlResolved } from '@goodvibes/sandbox';
import type {
  ChoiceQuestion,
  ChoiceResponse,
  NoulQuestion,
  NoulResponse,
  Question,
  Questions,
  ScoreQuestion,
  ScoreResponse,
  SystemOneRequest,
  SystemOneResult,
} from './wire-types.ts';
import { validateJudgmentConfig, type JudgmentConfig } from './config.ts';
import { PreparedBody, requestWithoutDeadline } from './client.ts';
import { JudgmentError } from './errors.ts';
import { interruptible } from './retry.ts';

/**
 * First-class local & OpenAI-compatible System One adapter (`adapter: 'openai-logprobs'`).
 *
 * Supports llama.cpp (`llama-server`), vLLM, Ollama, LM Studio, SGLang, and any
 * OpenAI-compatible `/v1/chat/completions` server that returns real token `logprobs`.
 *
 * Guarantees:
 * - Zero fabricated probabilities: missing `logprobs` or insufficient mass on valid
 *   answer tokens (< 0.65 total mass) fails closed instead of guessing.
 * - Shared prompt prefix across every question in a fused request so local inference
 *   engines automatically reuse the state's prefix KV cache.
 * - Exact softmax probability normalization across case/whitespace variants of each
 *   valid answer token (`yes`/`no`, `A..Z`, `1..N`).
 */

const MIN_VALID_TOKEN_MASS = 0.65;
const LOCAL_CONCURRENCY = 4;
const CHOICE_LABELS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

interface TopLogprobEntry {
  readonly token: string;
  readonly logprob: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

function chatCompletionsPath(baseURL: string): string {
  const clean = baseURL.replace(/\/+$/, '');
  if (clean.endsWith('/chat/completions')) return '';
  if (clean.endsWith('/v1')) return '/chat/completions';
  return '/v1/chat/completions';
}

function normalizeToken(raw: string): string {
  return raw.trim().toLowerCase();
}

const MAX_VALID_LOGPROB = 1e-6;
const MAX_VALID_TOTAL_MASS = 1.01;

function validateTopLogprobEntries(entries: readonly TopLogprobEntry[]): void {
  const seenTokens = new Set<string>();
  let totalMass = 0;
  for (const entry of entries) {
    if (seenTokens.has(entry.token)) {
      throw new JudgmentError(
        'invalid-response',
        `OpenAI-compatible endpoint returned duplicate token ${JSON.stringify(entry.token)} in top_logprobs`,
        { reason: 'malformed-response' },
      );
    }
    seenTokens.add(entry.token);
    totalMass += Math.exp(entry.logprob);
  }
  if (!Number.isFinite(totalMass) || totalMass > MAX_VALID_TOTAL_MASS) {
    throw new JudgmentError(
      'invalid-response',
      `OpenAI-compatible endpoint returned impossible probability mass (${totalMass.toFixed(3)} > ${MAX_VALID_TOTAL_MASS})`,
      { reason: 'malformed-response' },
    );
  }
}

function extractTopLogprobs(payload: unknown): {
  readonly entries: readonly TopLogprobEntry[];
  readonly truncated: boolean;
} {
  if (!isRecord(payload) || !Array.isArray(payload.choices) || payload.choices.length === 0) {
    throw new JudgmentError('invalid-response', 'OpenAI-compatible endpoint returned no completion choices', {
      reason: 'malformed-response',
    });
  }
  const choice = payload.choices[0];
  if (!isRecord(choice)) {
    throw new JudgmentError('invalid-response', 'OpenAI-compatible endpoint returned malformed completion choice', {
      reason: 'malformed-response',
    });
  }
  const finishReason = typeof choice.finish_reason === 'string' ? choice.finish_reason : '';
  if (finishReason === 'content_filter') {
    throw new JudgmentError('rejected', 'OpenAI-compatible endpoint filtered the decision response (finish_reason=content_filter)', {
      reason: 'malformed-response',
    });
  }
  // Note: with `max_tokens: 1`, compliant servers often report `finish_reason: "length"` after emitting the 1 answer token;
  // check for explicit prompt/context truncation signals reported on payload, choice, or payload.usage.
  const tokenCount = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  if (payload['truncated'] !== undefined && typeof payload['truncated'] !== 'boolean') {
    throw new JudgmentError('invalid-response', 'OpenAI-compatible endpoint returned invalid truncation evidence', {
      reason: 'malformed-response',
    });
  }
  if (choice['truncated'] !== undefined && typeof choice['truncated'] !== 'boolean') {
    throw new JudgmentError('invalid-response', 'OpenAI-compatible endpoint returned invalid choice truncation evidence', {
      reason: 'malformed-response',
    });
  }
  let usageTruncated = false;
  if (isRecord(payload['usage'])) {
    const usage = payload['usage'];
    if (usage['state_tokens'] !== undefined || usage['state_tokens_used'] !== undefined) {
      const original = usage['state_tokens'];
      const used = usage['state_tokens_used'];
      if (!tokenCount(original) || !tokenCount(used) || used > original) {
        throw new JudgmentError('invalid-response', 'OpenAI-compatible endpoint returned invalid state_tokens truncation evidence', {
          reason: 'malformed-response',
        });
      }
      if (used < original) usageTruncated = true;
    }
    if (
      (usage['truncated'] !== undefined && typeof usage['truncated'] !== 'boolean' && !tokenCount(usage['truncated']))
      || (usage['state_tokens_dropped'] !== undefined && !tokenCount(usage['state_tokens_dropped']))
      || (usage['truncated_questions'] !== undefined && (!Array.isArray(usage['truncated_questions']) || usage['truncated_questions'].some((q) => typeof q !== 'string')))
    ) {
      throw new JudgmentError('invalid-response', 'OpenAI-compatible endpoint returned invalid usage truncation evidence', {
        reason: 'malformed-response',
      });
    }
    if (
      usage['truncated'] === true
      || (typeof usage['truncated'] === 'number' && usage['truncated'] > 0)
      || (typeof usage['state_tokens_dropped'] === 'number' && usage['state_tokens_dropped'] > 0)
      || (Array.isArray(usage['truncated_questions']) && usage['truncated_questions'].length > 0)
    ) {
      usageTruncated = true;
    }
  }
  const truncated =
    payload['truncated'] === true
    || choice['truncated'] === true
    || usageTruncated
    || finishReason === 'max_context'
    || finishReason === 'context_length';
  if (truncated) {
    throw new JudgmentError('invalid-response', 'OpenAI-compatible endpoint reported truncated/incomplete evidence', {
      reason: 'truncated-evidence',
    });
  }
  if (!isRecord(choice.logprobs)) {
    throw new JudgmentError(
      'invalid-response',
      'OpenAI-compatible endpoint did not return token logprobs; refusing to fabricate probabilities',
      { reason: 'target-capability' },
    );
  }

  // Standard chat completions shape: choices[0].logprobs.content[0].top_logprobs
  const content = choice.logprobs.content;
  if (Array.isArray(content) && content.length > 0 && isRecord(content[0])) {
    const first = content[0];
    const entries: TopLogprobEntry[] = [];
    if (Array.isArray(first.top_logprobs)) {
      for (const item of first.top_logprobs) {
        if (isRecord(item) && typeof item.token === 'string' && typeof item.logprob === 'number' && Number.isFinite(item.logprob)) {
          if (item.logprob > MAX_VALID_LOGPROB) {
            throw new JudgmentError('invalid-response', `OpenAI-compatible endpoint returned impossible positive logprob (${item.logprob})`, {
              reason: 'malformed-response',
            });
          }
          entries.push({ token: item.token, logprob: item.logprob });
        }
      }
    }
    if (entries.length === 0 && typeof first.token === 'string' && typeof first.logprob === 'number' && Number.isFinite(first.logprob)) {
      if (first.logprob > MAX_VALID_LOGPROB) {
        throw new JudgmentError('invalid-response', `OpenAI-compatible endpoint returned impossible positive logprob (${first.logprob})`, {
          reason: 'malformed-response',
        });
      }
      entries.push({ token: first.token, logprob: first.logprob });
    }
    if (entries.length > 0) {
      validateTopLogprobEntries(entries);
      return { entries, truncated };
    }
  }

  // Legacy / llama.cpp text completions shape: choices[0].logprobs.top_logprobs[0] as Record<token, logprob>
  const legacyTop = choice.logprobs.top_logprobs;
  if (Array.isArray(legacyTop) && legacyTop.length > 0 && isRecord(legacyTop[0])) {
    const entries: TopLogprobEntry[] = [];
    for (const [token, lp] of Object.entries(legacyTop[0])) {
      if (typeof lp === 'number' && Number.isFinite(lp)) {
        if (lp > MAX_VALID_LOGPROB) {
          throw new JudgmentError('invalid-response', `OpenAI-compatible endpoint returned impossible positive logprob (${lp})`, {
            reason: 'malformed-response',
          });
        }
        entries.push({ token, logprob: lp });
      }
    }
    if (entries.length > 0) {
      validateTopLogprobEntries(entries);
      return { entries, truncated };
    }
  }

  throw new JudgmentError(
    'invalid-response',
    'OpenAI-compatible endpoint returned empty logprobs; refusing to fabricate probabilities',
    { reason: 'target-capability' },
  );
}

function formatInstructionsLine(instructions: unknown): string | undefined {
  if (instructions === undefined) return undefined;
  const text = typeof instructions === 'string' ? instructions : JSON.stringify(instructions);
  return text !== undefined ? `Question: ${text}` : undefined;
}

function buildQuestionPrompt(
  question: Question,
): {
  readonly prompt: string;
  readonly parse: (entries: readonly TopLogprobEntry[]) => NoulResponse | ChoiceResponse | ScoreResponse;
} {
  if (question.type === 'noul') {
    const q = question as NoulQuestion;
    const criteriaLines: string[] = [];
    if (q.criteria?.true !== undefined) {
      criteriaLines.push(`Answer "yes" when: ${typeof q.criteria.true === 'string' ? q.criteria.true : JSON.stringify(q.criteria.true)}`);
    }
    if (q.criteria?.false !== undefined) {
      criteriaLines.push(`Answer "no" when: ${typeof q.criteria.false === 'string' ? q.criteria.false : JSON.stringify(q.criteria.false)}`);
    }
    const questionLine = formatInstructionsLine(q.instructions);
    const prompt = [
      ...(questionLine !== undefined ? [questionLine] : []),
      ...criteriaLines,
      'Respond with exactly one word: yes or no.',
    ].join('\n');

    return {
      prompt,
      parse(entries) {
        let pYes = 0;
        let pNo = 0;
        for (const e of entries) {
          const t = normalizeToken(e.token);
          const prob = Math.exp(e.logprob);
          if (t === 'yes' || t === 'y' || t === 'true') pYes += prob;
          else if (t === 'no' || t === 'n' || t === 'false') pNo += prob;
        }
        const total = pYes + pNo;
        if (!Number.isFinite(total) || total < MIN_VALID_TOKEN_MASS) {
          throw new JudgmentError(
            'invalid-response',
            `OpenAI-compatible logprobs placed insufficient mass on yes/no (${total.toFixed(3)} < ${MIN_VALID_TOKEN_MASS})`,
            { reason: 'malformed-response' },
          );
        }
        const probability = Math.max(0, Math.min(1, pYes / total));
        return {
          type: 'noul',
          noul: probability,
        } as NoulResponse;
      },
    };
  }

  if (question.type === 'choice') {
    const q = question as ChoiceQuestion;
    const optionKeys = Object.keys(q.criteria);
    if (optionKeys.length === 0 || optionKeys.length > CHOICE_LABELS.length) {
      throw new JudgmentError('invalid-request', `Choice question has unsupported option count (${optionKeys.length})`, {
        reason: 'target-capability',
      });
    }
    const labelToOption = new Map<string, string>();
    const optionLines = optionKeys.map((opt, idx) => {
      const label = CHOICE_LABELS[idx]!;
      labelToOption.set(label.toLowerCase(), opt);
      const desc = q.criteria[opt];
      return `${label}: ${opt} — ${typeof desc === 'string' ? desc : JSON.stringify(desc)}`;
    });
    // Map full option names only when they do not collide with assigned option letters (e.g. `['b', 'a']`)
    for (const opt of optionKeys) {
      const lower = opt.toLowerCase();
      if (!labelToOption.has(lower)) {
        labelToOption.set(lower, opt);
      }
    }
    const questionLine = formatInstructionsLine(q.instructions);
    const allowedLabels = optionKeys.map((_, idx) => CHOICE_LABELS[idx]!).join(', ');
    const prompt = [
      ...(questionLine !== undefined ? [questionLine] : []),
      'Options:',
      ...optionLines,
      `Respond with exactly one option letter (${allowedLabels}).`,
    ].join('\n');

    return {
      prompt,
      parse(entries) {
        const rawMass: Record<string, number> = Object.fromEntries(optionKeys.map((k) => [k, 0]));
        let total = 0;
        for (const e of entries) {
          const mapped = labelToOption.get(normalizeToken(e.token));
          if (!mapped) continue;
          const prob = Math.exp(e.logprob);
          rawMass[mapped] = (rawMass[mapped] ?? 0) + prob;
          total += prob;
        }
        if (!Number.isFinite(total) || total < MIN_VALID_TOKEN_MASS) {
          throw new JudgmentError(
            'invalid-response',
            `OpenAI-compatible logprobs placed insufficient mass on choice options (${total.toFixed(3)} < ${MIN_VALID_TOKEN_MASS})`,
            { reason: 'malformed-response' },
          );
        }
        const probabilities: Record<string, number> = {};
        let bestOpt = optionKeys[0]!;
        let bestProb = -1;
        for (const opt of optionKeys) {
          const p = Math.max(0, Math.min(1, (rawMass[opt] ?? 0) / total));
          probabilities[opt] = p;
          if (p > bestProb) {
            bestProb = p;
            bestOpt = opt;
          }
        }
        return {
          type: 'choice',
          choice: bestOpt,
          confidence: bestProb,
          probabilities,
        } as unknown as ChoiceResponse;
      },
    };
  }

  // score question (0-indexed ordered array `q.criteria`)
  const q = question as ScoreQuestion;
  const levelCount = q.criteria.length;
  if (levelCount === 0) {
    throw new JudgmentError('invalid-request', 'Score question requires at least one level', {
      reason: 'target-capability',
    });
  }
  const levelKeys = q.criteria.map((_, idx) => String(idx));
  const questionLine = formatInstructionsLine(q.instructions);
  const levelLines = q.criteria.map((desc, idx) =>
    `${idx}: ${typeof desc === 'string' ? desc : JSON.stringify(desc)}`,
  );
  const prompt = [
    ...(questionLine !== undefined ? [questionLine] : []),
    'Score levels:',
    ...levelLines,
    `Respond with exactly one score number (${levelKeys.join(', ')}).`,
  ].join('\n');

  return {
    prompt,
    parse(entries) {
      const rawMass: Record<string, number> = Object.fromEntries(levelKeys.map((k) => [k, 0]));
      let total = 0;
      for (const e of entries) {
        const t = normalizeToken(e.token);
        if (!Object.hasOwn(rawMass, t)) continue;
        const prob = Math.exp(e.logprob);
        rawMass[t] = (rawMass[t] ?? 0) + prob;
        total += prob;
      }
      if (!Number.isFinite(total) || total < MIN_VALID_TOKEN_MASS) {
        throw new JudgmentError(
          'invalid-response',
          `OpenAI-compatible logprobs placed insufficient mass on score levels (${total.toFixed(3)} < ${MIN_VALID_TOKEN_MASS})`,
          { reason: 'malformed-response' },
        );
      }
      const probabilities: Record<string, number> = {};
      let weightedMean = 0;
      let bestProb = -1;
      for (let idx = 0; idx < levelCount; idx += 1) {
        const lvl = String(idx);
        const p = Math.max(0, Math.min(1, (rawMass[lvl] ?? 0) / total));
        probabilities[lvl] = p;
        weightedMean += idx * p;
        if (p > bestProb) {
          bestProb = p;
        }
      }
      const legend = Object.fromEntries(
        q.criteria.map((desc, idx) => [String(idx), desc]),
      );
      return {
        type: 'score',
        score: weightedMean,
        confidence: bestProb,
        probabilities,
        legend,
      } as unknown as ScoreResponse;
    },
  };
}

function parseRequestInput<Q extends Questions>(
  request: SystemOneRequest<Q> | PreparedBody,
): SystemOneRequest<Q> {
  if (request instanceof PreparedBody) {
    return JSON.parse(request.text) as SystemOneRequest<Q>;
  }
  return request;
}

async function runBounded<T, R>(
  items: readonly T[],
  limit: number,
  batchController: AbortController,
  worker: (item: T, signal: AbortSignal) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  let failed = false;
  let firstError: unknown;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed && !batchController.signal.aborted && nextIdx < items.length) {
      const idx = nextIdx++;
      try {
        results[idx] = await worker(items[idx]!, batchController.signal);
      } catch (err) {
        if (!failed) {
          failed = true;
          firstError = err;
          batchController.abort(err);
        }
        return;
      }
    }
  });
  await Promise.all(workers);
  if (failed) throw firstError;
  if (batchController.signal.aborted) {
    throw batchController.signal.reason ?? new JudgmentError('aborted', 'OpenAI logprobs batch aborted');
  }
  return results;
}

/**
 * Execute a System One `Questions` map against any OpenAI-compatible logprobs server
 * (llama-server, vLLM, Ollama, LM Studio, SGLang, OpenAI/OpenRouter).
 */
export async function askOpenAiLogprobs<Q extends Questions>(
  config: JudgmentConfig,
  rawRequest: SystemOneRequest<Q> | PreparedBody,
  signal: AbortSignal,
  extraHeaders?: Readonly<Record<string, string>>,
  onDispatch?: () => void,
): Promise<SystemOneResult<Q>> {
  const req = parseRequestInput(rawRequest);
  const model = req.model ?? config.model;
  const path = chatCompletionsPath(config.endpoint.baseURL);
  const stateText = typeof req.state === 'string' ? req.state : JSON.stringify(req.state, null, 2);

  // Shared system + state prefix across all questions in this call to maximize local KV-cache prefix reuse
  const systemMessage = {
    role: 'system',
    content: [
      'You are a calibrated System One classifier.',
      'Evaluate the provided JSON state strictly according to the question and respond with ONLY the requested single answer token (no punctuation, no explanation).',
      '',
      'STATE:',
      stateText,
    ].join('\n'),
  };

  const entries = Object.entries(req.questions) as Array<[keyof Q & string, Question]>;
  let promptTokens = 0;
  let completionTokens = 0;
  let resolvedModel: string | undefined;
  let anyTruncated = false;

  const batchController = new AbortController();
  const onParentAbort = (): void => batchController.abort(signal.reason);
  if (signal.aborted) {
    batchController.abort(signal.reason);
  } else {
    signal.addEventListener('abort', onParentAbort, { once: true });
  }

  let answered: Array<readonly [keyof Q & string, NoulResponse | ChoiceResponse | ScoreResponse]>;
  try {
    answered = await runBounded(entries, LOCAL_CONCURRENCY, batchController, async ([name, question], workerSignal) => {
      const built = buildQuestionPrompt(question);
      const body = {
        model,
        temperature: 0,
        max_tokens: 1,
        logprobs: true,
        top_logprobs: 20,
        messages: [
          systemMessage,
          { role: 'user', content: built.prompt },
        ],
      };
      const response = await requestWithoutDeadline(config, 'POST', path, workerSignal, body, extraHeaders, onDispatch);
      const extracted = extractTopLogprobs(response);
      if (!isRecord(response) || typeof response.model !== 'string' || response.model.trim().length === 0) {
        throw new JudgmentError(
          'invalid-response',
          'OpenAI-compatible endpoint returned no model identifier',
          { reason: 'malformed-response' },
        );
      }
      const reported = response.model.trim();
      if (resolvedModel !== undefined && resolvedModel !== reported) {
        throw new JudgmentError(
          'invalid-response',
          `OpenAI-compatible endpoint returned inconsistent models within one batch ("${resolvedModel}" vs "${reported}")`,
          { reason: 'model-mismatch' },
        );
      }
      resolvedModel = reported;
      if (response.usage !== undefined && response.usage !== null) {
        if (!isRecord(response.usage)) {
          throw new JudgmentError(
            'invalid-response',
            'OpenAI-compatible endpoint returned malformed usage metadata',
            { reason: 'malformed-response' },
          );
        }
        if (response.usage.prompt_tokens !== undefined) {
          const pt = response.usage.prompt_tokens;
          if (typeof pt !== 'number' || !Number.isSafeInteger(pt) || pt < 0) {
            throw new JudgmentError(
              'invalid-response',
              'OpenAI-compatible endpoint returned invalid usage.prompt_tokens',
              { reason: 'malformed-response' },
            );
          }
          promptTokens += pt;
        }
        if (response.usage.completion_tokens !== undefined) {
          const ct = response.usage.completion_tokens;
          if (typeof ct !== 'number' || !Number.isSafeInteger(ct) || ct < 0) {
            throw new JudgmentError(
              'invalid-response',
              'OpenAI-compatible endpoint returned invalid usage.completion_tokens',
              { reason: 'malformed-response' },
            );
          }
          completionTokens += ct;
        }
      }
      if (extracted.truncated) anyTruncated = true;
      return [name, built.parse(extracted.entries)] as const;
    });
  } finally {
    signal.removeEventListener('abort', onParentAbort);
  }

  if (resolvedModel === undefined) {
    throw new JudgmentError(
      'invalid-response',
      'OpenAI-compatible endpoint returned no model identifier',
      { reason: 'malformed-response' },
    );
  }
  const answers = Object.fromEntries(answered);
  return {
    model: resolvedModel,
    answers,
    usage: {
      input_tokens: promptTokens,
      output_tokens: completionTokens,
      truncated: anyTruncated,
    },
  } as unknown as SystemOneResult<Q>;
}

export interface LocalLogprobsProbeResult {
  readonly ok: boolean;
  readonly baseURL: string;
  readonly model: string;
  readonly resolvedModel?: string | undefined;
  readonly supportsLogprobs: boolean;
  readonly probability?: number | undefined;
  readonly reason?: string | undefined;
}

/**
 * Probe a local or OpenAI-compatible endpoint to confirm it is reachable AND returns real
 * token `logprobs` suitable for calibrated System One classification.
 */
export async function probeLocalLogprobsTarget(
  config: JudgmentConfig,
  signal?: AbortSignal,
): Promise<LocalLogprobsProbeResult> {
  try {
    assertSafeServiceBaseUrl(config.endpoint.baseURL, 'openai-logprobs endpoint');
    validateJudgmentConfig(config);
  } catch (err) {
    return {
      ok: false,
      baseURL: config.endpoint.baseURL,
      model: config.model,
      supportsLogprobs: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('Probe timed out')), Math.min(config.timeoutMs || 5_000, 10_000));
  (timeout as unknown as { unref?: () => void }).unref?.();
  const onAbort = (): void => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const useRealSocket = !config.fetch || config.fetch === globalThis.fetch;
    if (useRealSocket || config.dnsLookupFn !== undefined) {
      await interruptible(
        assertSafeServiceBaseUrlResolved(config.endpoint.baseURL, 'openai-logprobs endpoint', {
          ...(config.dnsLookupFn ? { dnsLookupFn: config.dnsLookupFn } : {}),
        }),
        controller.signal,
      );
    }
    const res = await askOpenAiLogprobs(
      config,
      {
        model: config.model,
        state: { probe: 'Is 2 + 2 equal to 4?' },
        questions: {
          sanity: {
            type: 'noul',
            instructions: 'Is the mathematical statement in `probe` true?',
          },
        },
      },
      controller.signal,
    );
    const ans = res.answers.sanity;
    const prob = ans && ans.type === 'noul' ? ans.noul : undefined;
    return {
      ok: typeof prob === 'number' && prob > 0.5,
      baseURL: config.endpoint.baseURL,
      model: config.model,
      resolvedModel: res.model,
      supportsLogprobs: true,
      probability: prob,
    };
  } catch (err) {
    return {
      ok: false,
      baseURL: config.endpoint.baseURL,
      model: config.model,
      supportsLogprobs: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onAbort);
  }
}
