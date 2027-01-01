/**
 * From Opus, Sonnet and Haiku 5.5 and Fable 5.1 on, Claude takes its thinking back only where nothing changed that
 * stood before it when it was written: the instructions, the tools, the conversation up to there. Otherwise the whole
 * request is refused. So each block is kept with a fingerprint of that, and stays out once the two differ.
 */
import { createHash, type Hash } from 'node:crypto';
import { cutAt } from '@goodvibes/contracts';
import { normalizedAnthropicCapKey } from './catalog.ts';
import { ProviderHttpError } from './retry.ts';
import { stripProviderPrefix, type ThinkingBlockRecord } from './wire-shared.ts';

type Block = Record<string, unknown>;

export interface AnthropicTurn {
  role: 'user' | 'assistant';
  content: string | Block[];
}

/** The models that take their thinking back whatever stood before it. */
const UNBOUND_MODEL_RE = /^claude-(?:(?:opus|sonnet|haiku)-[1-4]\b|(?:opus|sonnet|fable|mythos)-5(?![-@.]?\d)|mythos-preview|[1-3]\b|instant|v\d)/;

export function bindsThinking(model: string, customProviderIds?: ReadonlySet<string>): boolean {
  const name = normalizedAnthropicCapKey(stripProviderPrefix(model, customProviderIds));
  return name.startsWith('claude-') && !UNBOUND_MODEL_RE.test(name);
}

/**
 * Whether a provider refuses a request because of the thinking in it: something stands before it that did not when it
 * was written, or another model wrote it. Without thinking the same request is taken.
 */
export const isThinkingRefused = (error: unknown): boolean =>
  error instanceof ProviderHttpError && error.statusCode === 400
  && /bound to a different conversation|invalid `signature` in `(?:redacted_)?thinking` block/i.test(`${error.message} ${error.body}`);

/** A block can go back only with what its provider signed. */
export const isReplayable = (block: ThinkingBlockRecord): boolean => Boolean(block.redacted ? block.data : block.signature);

/**
 * The text and the calls of an answer with its thinking where it came, but for the first `leftOut` blocks of it. The
 * text around those stays in the pieces it came in, or it would not be the same for what was thought later.
 */
export function answerBlocks(
  text: string,
  calls: ReadonlyArray<{ readonly id: string; readonly name: string; readonly input: Record<string, unknown> }>,
  thinking: readonly ThinkingBlockRecord[],
  leftOut: number,
  onThinking: (block: Block, record: ThinkingBlockRecord) => void,
): Block[] {
  const blocks: Block[] = [];
  let textFrom = 0;
  let callsFrom = 0;
  const upTo = (textTo: number, callsTo: number): void => {
    if (textTo > textFrom) blocks.push({ type: 'text', text: text.slice(textFrom, textTo) });
    for (const { id, name, input } of calls.slice(callsFrom, callsTo)) blocks.push({ type: 'tool_use', id, name, input });
    textFrom = Math.max(textFrom, textTo);
    callsFrom = Math.max(callsFrom, callsTo);
  };
  for (const [i, record] of thinking.entries()) {
    upTo(cutAt(text, Math.min(record.textBefore ?? 0, text.length)), record.callsBefore ?? 0);
    if (i < leftOut) continue;
    const block: Block = record.redacted
      ? { type: 'redacted_thinking', data: record.data }
      : { type: 'thinking', thinking: record.thinking, signature: record.signature };
    blocks.push(block);
    onThinking(block, record);
  }
  upTo(text.length, calls.length);
  return blocks;
}

/** The order of the keys does not count. */
function inOrder(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(inOrder);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, part]) => [key, inOrder(part)]));
}

const nameOf = (record: ThinkingBlockRecord): string =>
  createHash('sha256').update(record.data ?? record.signature ?? '').digest('base64url').slice(0, 22);

/** What a request holds from its beginning on, without the thinking. */
export class RequestPrefix {
  readonly #hash: Hash;
  #role = '';

  /** `waiting` are the tools that count only where the conversation refers to them, by their names. */
  constructor(system: string, tools: readonly unknown[], private readonly waiting: ReadonlyMap<string, unknown> = new Map()) {
    this.#hash = createHash('sha256').update(JSON.stringify([system, inOrder(tools)]));
  }

  add(role: string, block: Block): void {
    // JSON has no line breaks of its own.
    this.#hash.update(`\n${role === this.#role ? '' : `${role}\n`}${JSON.stringify(inOrder(block))}`);
    for (const part of Array.isArray(block['content']) ? block['content'] as Block[] : []) {
      if (part['type'] === 'tool_reference') this.#hash.update(JSON.stringify(inOrder(this.waiting.get(String(part['tool_name'])))));
    }
    this.#role = role;
  }

  get fingerprint(): string {
    return this.#hash.copy().digest('base64url').slice(0, 22);
  }
}

/** Reads a whole request. `stale` is how many of its blocks of thinking, from the oldest on, have to stay out. */
export function readRequest(
  system: string,
  tools: readonly unknown[],
  turns: readonly AnthropicTurn[],
  thinking: ReadonlyMap<object, ThinkingBlockRecord>,
  waiting?: ReadonlyMap<string, unknown>,
): { readonly prefix: RequestPrefix; readonly stale: number } {
  const prefix = new RequestPrefix(system, tools, waiting);
  const found: Array<{ readonly record: ThinkingBlockRecord; readonly fits: boolean }> = [];
  for (const { role, content } of turns) {
    for (const block of typeof content === 'string' ? [{ type: 'text', text: content }] : content) {
      const record = thinking.get(block);
      // Up to version 4.4.0 no fingerprint was kept.
      if (record) found.push({ record, fits: record.before === undefined || record.before === prefix.fingerprint });
      else prefix.add(role, block);
    }
  }
  // Only a run up to the newest block is taken, and in it each has to follow the one it followed when it was written.
  let stale = found.length;
  for (; stale > 0; stale -= 1) {
    const { record, fits } = found[stale - 1]!;
    const next = found[stale]?.record;
    if (!fits || (next?.before !== undefined && next.previous !== nameOf(record))) break;
  }
  return { prefix, stale };
}

/** The thinking of an answer with what stood before it: the request, and what came before it in the answer. */
export function bindThinking(
  prefix: RequestPrefix,
  newestSent: ThinkingBlockRecord | undefined,
  text: string,
  calls: Parameters<typeof answerBlocks>[1],
  thinking: readonly ThinkingBlockRecord[],
): ThinkingBlockRecord[] {
  const bound = new Map<ThinkingBlockRecord, ThinkingBlockRecord>();
  const records = new Map<object, ThinkingBlockRecord>();
  let previous = newestSent;
  for (const block of answerBlocks(text, calls, thinking.filter(isReplayable), 0, (made, record) => records.set(made, record))) {
    const record = records.get(block);
    if (record) {
      bound.set(record, { before: prefix.fingerprint, ...record, ...(previous ? { previous: nameOf(previous) } : {}) });
      previous = record;
    } else {
      prefix.add('assistant', block);
    }
  }
  return thinking.map((record) => bound.get(record) ?? record);
}
