import { assertSafeServiceBaseUrlResolved } from '@goodvibes/sandbox';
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

function extractTopLogprobs(payload: unknown): readonly TopLogprobEntry[] {
  if (!isRecord(payload) || !Array.isArray(payload.choices) || payload.choices.length === 0) {
    throw new JudgmentError('invalid-response', 'OpenAI-compatible endpoint returned no completion choices', {
      reason: 'malformed-response',
    });
  }
  const choice = payload.choices[0];
  if (!isRecord(choice) || !isRecord(choice.logprobs)) {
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
          entries.push({ token: item.token, logprob: item.logprob });
        }
      }
    }
    if (entries.length === 0 && typeof first.token === 'string' && typeof first.logprob === 'number' && Number.isFinite(first.logprob)) {
      entries.push({ token: first.token, logprob: first.logprob });
    }
    if (entries.length > 0) return entries;
  }

  // Legacy / llama.cpp text completions shape: choices[0].logprobs.top_logprobs[0] as Record<token, logprob>
  const legacyTop = choice.logprobs.top_logprobs;
  if (Array.isArray(legacyTop) && legacyTop.length > 0 && isRecord(legacyTop[0])) {
    const entries: TopLogprobEntry[] = [];
    for (const [token, lp] of Object.entries(legacyTop[0])) {
      if (typeof lp === 'number' && Number.isFinite(lp)) {
        entries.push({ token, logprob: lp });
      }
    }
    if (entries.length > 0) return entries;
  }

  throw new JudgmentError(
    'invalid-response',
    'OpenAI-compatible endpoint returned empty logprobs; refusing to fabricate probabilities',
    { reason: 'target-capability' },
  );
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
    const instructions = typeof q.instructions === 'string' ? q.instructions : JSON.stringify(q.instructions);
    const prompt = [
      `Question: ${instructions}`,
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
    const instructions = typeof q.instructions === 'string' ? q.instructions : JSON.stringify(q.instructions);
    const allowedLabels = optionKeys.map((_, idx) => CHOICE_LABELS[idx]!).join(', ');
    const prompt = [
      `Question: ${instructions}`,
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
  const instructions = typeof q.instructions === 'string' ? q.instructions : JSON.stringify(q.instructions);
  const levelLines = q.criteria.map((desc, idx) =>
    `${idx}: ${typeof desc === 'string' ? desc : JSON.stringify(desc)}`,
  );
  const prompt = [
    `Question: ${instructions}`,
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
      return {
        type: 'score',
        score: weightedMean,
        confidence: bestProb,
        probabilities,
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
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await worker(items[idx]!);
    }
  });
  await Promise.all(workers);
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
  let resolvedModel = model;

  const answered = await runBounded(entries, LOCAL_CONCURRENCY, async ([name, question]) => {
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
    const response = await requestWithoutDeadline(config, 'POST', path, signal, body, extraHeaders);
    if (isRecord(response)) {
      if (typeof response.model === 'string' && response.model.trim()) {
        resolvedModel = response.model.trim();
      }
      if (isRecord(response.usage)) {
        if (typeof response.usage.prompt_tokens === 'number') promptTokens += response.usage.prompt_tokens;
        if (typeof response.usage.completion_tokens === 'number') completionTokens += response.usage.completion_tokens;
      }
    }
    const topLogprobs = extractTopLogprobs(response);
    return [name, built.parse(topLogprobs)] as const;
  });

  const answers = Object.fromEntries(answered);
  return {
    model: resolvedModel,
    answers,
    usage: {
      input_tokens: promptTokens,
      output_tokens: completionTokens,
      truncated: false,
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
    validateJudgmentConfig(config);
    await assertSafeServiceBaseUrlResolved(config.endpoint.baseURL, 'openai-logprobs endpoint', {
      ...(config.fetch ? { dnsLookupFn: async () => [] } : {}),
    });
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
