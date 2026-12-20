/**
 * Native, vendor-neutral System One wire contract & transport errors owned directly by
 * `@goodvibes/judgment` (zero dependency on `@typesafe-ai/sdk`).
 *
 * Wire-compatible with hosted TypeSafe Jev, Cloudflare Workers AI Clef/Clef-flash,
 * Laya, local System One servers (Kev, DiffusionGemma Jev), AND OpenAI-compatible
 * local logprobs servers (`llama-server`, vLLM, Ollama, LM Studio, SGLang).
 */

export type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type EntryType =
  | string
  | { [key: string]: JsonValue }
  | JsonValue[]
  | null;

export type Description = EntryType;

export interface NoulQuestion {
  type: 'noul';
  instructions?: EntryType;
  criteria?: {
    true?: EntryType;
    false?: EntryType;
  } | null;
}

export type ChoiceCriteria = {
  [label: string]: Description;
};

export interface ChoiceQuestion<T extends ChoiceCriteria = ChoiceCriteria> {
  type: 'choice';
  instructions?: EntryType;
  criteria: T;
}

export type ScoreCriteria = readonly [EntryType, EntryType, ...EntryType[]];

export interface ScoreQuestion<T extends ScoreCriteria = ScoreCriteria> {
  type: 'score';
  instructions?: EntryType;
  criteria: T;
}

export type Question = NoulQuestion | ScoreQuestion | ChoiceQuestion;

export interface Questions {
  [name: string]: Question;
}

export interface NoulResponse {
  readonly type: 'noul';
  readonly noul: number;
}

export interface ChoiceResponse<T extends ChoiceCriteria = ChoiceCriteria> {
  readonly type: 'choice';
  readonly choice: keyof T & string;
  readonly confidence: number;
  readonly probabilities: { readonly [label in keyof T]: number };
}

export type ScoreOf<T extends ScoreCriteria> = number extends T['length']
  ? number
  : Extract<keyof T, `${number}`>;

export type ScoreLegend<T extends ScoreCriteria> = {
  readonly [score in ScoreOf<T>]: T[score];
};

export interface ScoreResponse<T extends ScoreCriteria = ScoreCriteria> {
  readonly type: 'score';
  readonly score: number;
  readonly confidence: number;
  readonly legend: ScoreLegend<T>;
  readonly probabilities: { readonly [score in ScoreOf<T>]: number };
}

export type ResultFor<T extends Question> = T extends NoulQuestion
  ? NoulResponse
  : T extends ScoreQuestion<infer S>
    ? ScoreResponse<S>
    : T extends ChoiceQuestion<infer E>
      ? ChoiceResponse<E>
      : never;

export interface Usage {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly truncated?: boolean | number | undefined;
}

export interface SystemOneResult<Q extends Questions> {
  readonly model: string;
  readonly answers: { readonly [K in keyof Q]: ResultFor<Q[K]> };
  readonly usage: Usage;
}

export interface ModelCard {
  readonly name: string;
  readonly description: string;
  readonly release_date: string;
}

export interface SystemOneRequest<Q extends Questions = Questions> {
  state: EntryType;
  questions: Q;
  model?: string;
}

/** Base class for local System One wire transport errors. */
export class TypeSafeError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TypeSafeError';
  }
}

function parseRetryAfterHeader(headers: Headers): number | undefined {
  const raw = headers.get('retry-after')?.trim();
  if (!raw) return undefined;
  if (/^\d+$/.test(raw)) {
    const secs = Number(raw);
    return Number.isFinite(secs) && secs >= 0 ? secs * 1000 : undefined;
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}

export class APIError extends TypeSafeError {
  readonly status: number;
  readonly headers: Headers;
  readonly body: unknown;
  readonly requestId: string | undefined;

  constructor(status: number, body: unknown, headers: Headers, message?: string) {
    super(message ?? `Decision endpoint answered HTTP ${status}`);
    this.name = 'APIError';
    this.status = status;
    this.body = body;
    this.headers = headers;
    this.requestId = headers.get('x-typesafe-request-id') ?? headers.get('x-request-id') ?? undefined;
  }

  static fromResponse(status: number, body: unknown, headers: Headers): APIError {
    if (status === 429) {
      return new RateLimitError(status, body, headers);
    }
    return new APIError(status, body, headers);
  }
}

export class RateLimitError extends APIError {
  readonly retryAfterMs: number | undefined;
  constructor(status: number, body: unknown, headers: Headers, message?: string) {
    super(status, body, headers, message);
    this.name = 'RateLimitError';
    this.retryAfterMs = parseRetryAfterHeader(headers);
  }
}

export class APIConnectionError extends TypeSafeError {
  constructor(message = 'Decision endpoint connection failed', options?: ErrorOptions) {
    super(message, options);
    this.name = 'APIConnectionError';
  }
}

export class APITimeoutError extends APIConnectionError {
  readonly timeoutMs: number;
  constructor(timeoutMs: number, options?: ErrorOptions) {
    super(`Decision request timed out after ${timeoutMs}ms`, options);
    this.name = 'APITimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

export class APIUserAbortError extends TypeSafeError {
  constructor(message = 'Decision request aborted by caller', options?: ErrorOptions) {
    super(message, options);
    this.name = 'APIUserAbortError';
  }
}
