/** What a reply has used so far, request by request: the result that says it can be missing, or say no cost. */
import type { RequestTokens } from '@goodvibes/driver-core';
import { asPlainRecord } from './approval-guard.ts';

type Frame = Readonly<Record<string, unknown>>;

export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number | undefined;
}

function tokens(value: unknown): number {
  return typeof value === 'number' && value > 0 ? value : 0;
}

function requestOf(model: string, usage: unknown): RequestTokens {
  const used = asPlainRecord(usage) ?? {};
  return {
    model,
    inputTokens: tokens(used['input_tokens']),
    outputTokens: tokens(used['output_tokens']),
    cacheReadTokens: tokens(used['cache_read_input_tokens']),
    cacheWriteTokens: tokens(used['cache_creation_input_tokens']),
    cacheWriteLongTokens: tokens(asPlainRecord(used['cache_creation'])?.['ephemeral_1h_input_tokens']),
    ...(used['speed'] === 'fast' ? { isFast: true } : {}),
  };
}

/** The counts of a request grow while its answer comes in, and not every frame has the newest. */
function together(before: RequestTokens, now: RequestTokens): RequestTokens {
  return {
    model: now.model,
    inputTokens: Math.max(before.inputTokens, now.inputTokens),
    outputTokens: Math.max(before.outputTokens, now.outputTokens),
    cacheReadTokens: Math.max(before.cacheReadTokens, now.cacheReadTokens),
    cacheWriteTokens: Math.max(before.cacheWriteTokens, now.cacheWriteTokens),
    cacheWriteLongTokens: Math.max(before.cacheWriteLongTokens, now.cacheWriteLongTokens),
    ...(before.isFast || now.isFast ? { isFast: true } : {}),
  };
}

function allTokens(requests: readonly RequestTokens[]): number {
  return requests.reduce((sum, { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }) =>
    sum + inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens, 0);
}

/** The model that did most, by the result's own list of the conversation. */
function mainModel(result: Frame): string | undefined {
  const used = Object.entries(asPlainRecord(result['modelUsage']) ?? {});
  return used.toSorted(([, a], [, b]) => tokens(asPlainRecord(b)?.['outputTokens']) - tokens(asPlainRecord(a)?.['outputTokens']))[0]?.[0];
}

/** What a result says its reply used, without the helpers. */
export function requestsOfResult(result: Frame, model: string | undefined): RequestTokens[] {
  const said = requestOf(model ?? mainModel(result) ?? '', result['usage']);
  return allTokens([said]) > 0 ? [said] : [];
}

export class SeenRequests {
  private readonly requests = new Map<string, { readonly used: RequestTokens; readonly isOfHelper: boolean }>();
  /** The request whose answer comes in, of the conversation itself and of each helper. */
  private readonly answering = new Map<unknown, string>();

  /** Whether the answer to a request is complete with this frame. */
  note(frame: Frame): boolean {
    const event = asPlainRecord(frame['event']);
    const from = frame['parent_tool_use_id'] ?? null;
    if (event?.['type'] === 'message_delta') {
      const id = this.answering.get(from);
      const known = id === undefined ? undefined : this.requests.get(id);
      if (id === undefined || !known) return false;
      this.requests.set(id, { ...known, used: together(known.used, requestOf(known.used.model, event['usage'])) });
      return true;
    }
    const message = asPlainRecord(event?.['type'] === 'message_start' ? event['message'] : frame['type'] === 'assistant' ? frame['message'] : undefined);
    const { id, model, usage } = message ?? {};
    if (typeof id !== 'string' || typeof model !== 'string') return false;
    if (event) this.answering.set(from, id);
    const now = requestOf(model, usage);
    const known = this.requests.get(id)?.used;
    this.requests.set(id, { used: known ? together(known, now) : now, isOfHelper: from !== null });
    return false;
  }

  /** All since the last result. */
  all(): RequestTokens[] {
    return [...this.requests.values()].map(({ used }) => used).filter((request) => allTokens([request]) > 0);
  }

  /** `before` and the tokens since the last result. Those of helpers are not among them, as in a result. */
  addedTo(before: TokenCounts): TokenCounts {
    return [...this.requests.values()].filter(({ isOfHelper }) => !isOfHelper).reduce<TokenCounts>((sum, { used }) => ({
      inputTokens: sum.inputTokens + used.inputTokens,
      outputTokens: sum.outputTokens + used.outputTokens,
      cacheReadTokens: (sum.cacheReadTokens ?? 0) + used.cacheReadTokens,
    }), before);
  }

  /** All of a reply that has ended, with `result` or without one. Those of the next one are counted from here. */
  take(result?: Frame): RequestTokens[] {
    const seen = this.all();
    this.requests.clear();
    this.answering.clear();
    const said = result ? requestsOfResult(result, seen.at(-1)?.model) : [];
    return allTokens(said) > allTokens(seen) ? said : seen;
  }
}
