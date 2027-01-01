/**
 * What an OpenAI model gave beside its text and its calls: its thinking, which only OpenAI can read, and whether a text
 * was said on the way or is the answer. It goes back just as it came and in the same order. Without it the model has to
 * think everything through again at each step, and can take what it said between two calls for its answer.
 */
import { createHash } from 'node:crypto';
import { parseJsonExactly } from '@goodvibes/redaction';
import type { ProviderHttpError } from './retry.ts';
import { callIdFor, OPENAI_RESPONSES_IDS } from './tool-call-ids.ts';
import { asRecord, nonEmptyString, type ParsedLlmResponse, type ThinkingBlockRecord, type WireMessage } from './wire-shared.ts';

type Item = Record<string, unknown>;

type KeptItem =
  | { readonly type: 'reasoning'; readonly item: Readonly<Item> }
  /** So much of the text of the answer. */
  | { readonly type: 'message'; readonly length: number; readonly id?: string | undefined; readonly phase?: string | undefined }
  /** The next call of the answer. `written` is how the model wrote its arguments, where the answer has them differently. */
  | { readonly type: 'function_call'; readonly id?: string | undefined; readonly written?: string | undefined };

export interface KeptOutput {
  /** Which service gave it. Another one can't read it. */
  readonly from: string;
  readonly items: readonly KeptItem[];
}

export const serviceMark = (baseUrl: string): string => createHash('sha256').update(baseUrl).digest('base64url').slice(0, 22);

/** A longer one, as GitHub Copilot gives them, isn't taken back. */
const LONGEST_ID = 64;
const idOf = (item: Item): { readonly id?: string } => {
  const id = nonEmptyString(item['id']);
  return id !== undefined && id.length <= LONGEST_ID ? { id } : {};
};

const partsOf = (item: Item): Item[] =>
  (Array.isArray(item['content']) ? item['content'] : []).map(asRecord).filter((part) => part !== null);

function isSame(written: string, args: string): boolean {
  try { return JSON.stringify(parseJsonExactly(written)) === args; } catch { return false; }
}

/** What to keep of a whole answer beside its text and calls. */
export function keptOutput(
  output: readonly Item[],
  { text, toolCalls }: Pick<ParsedLlmResponse, 'text' | 'toolCalls'>,
  baseUrl: string,
): ThinkingBlockRecord[] {
  const items: KeptItem[] = [];
  let said = '';
  let calls = 0;
  for (const item of output) {
    if (item['type'] === 'reasoning') {
      // Only what is in it can be read again: nothing is stored there.
      if (nonEmptyString(item['encrypted_content'])) items.push({ type: 'reasoning', item });
    } else if (item['type'] === 'message') {
      const parts = partsOf(item).map((part) => nonEmptyString(part['text']) ?? '').join('');
      said += parts;
      const phase = nonEmptyString(item['phase']);
      items.push({ type: 'message', length: parts.length, ...idOf(item), ...(phase ? { phase } : {}) });
    } else if (item['type'] === 'function_call') {
      const call = toolCalls[calls];
      const args = JSON.stringify(call?.args);
      const written = nonEmptyString(item['arguments']) ?? '{}';
      if (call?.name !== item['name'] || !isSame(written, args)) return [];
      calls += 1;
      items.push({ type: 'function_call', ...idOf(item), ...(written === args ? {} : { written }) });
    } else {
      return [];
    }
  }
  // Thinking that nothing follows is refused.
  while (items.at(-1)?.type === 'reasoning') items.pop();
  if (said !== text || calls !== toolCalls.length) return [];
  if (!items.some((item) => item.type === 'reasoning' || (item.type === 'message' && item.phase))) return [];
  return [{ thinking: '', output: { from: serviceMark(baseUrl), items } }];
}

/** An answer as it came, or `undefined` when nothing was kept, another service gave it or its text was changed since. */
export function answerAsGiven(message: WireMessage, from: string): Item[] | undefined {
  const kept = message.thinkingBlocks?.find(({ output }) => output?.from === from)?.output;
  if (!kept) return undefined;
  const calls = message.toolCalls ?? [];
  const lengths = kept.items.map((item) => (item.type === 'message' ? item.length : 0));
  if (lengths.reduce((sum, length) => sum + length, 0) !== message.content.length) return undefined;
  if (kept.items.filter(({ type }) => type === 'function_call').length !== calls.length) return undefined;
  let at = 0;
  let call = 0;
  return kept.items.flatMap((item): Item[] => {
    if (item.type === 'reasoning') return [item.item];
    const id = item.id === undefined ? {} : { id: item.id };
    if (item.type === 'message') {
      const text = message.content.slice(at, at += item.length);
      return [{
        type: 'message', ...id, role: 'assistant', status: 'completed', ...(item.phase === undefined ? {} : { phase: item.phase }),
        content: [{ type: 'output_text', text, annotations: [] }],
      }];
    }
    const { id: callId, name, arguments: args } = calls[call++]!;
    return [{ type: 'function_call', ...id, call_id: callIdFor(OPENAI_RESPONSES_IDS, callId), name, arguments: item.written !== undefined && isSame(item.written, args) ? item.written : args, status: 'completed' }];
  });
}

/** Whether a request is refused because of what was kept: it can't be read there, or a part that belongs to it is missing. */
export const isKeptRefused = ({ statusCode, message, body }: ProviderHttpError, messages: readonly WireMessage[]): boolean =>
  (statusCode === 400 || statusCode === 404)
  && /invalid_encrypted_content|encrypted content|required '?reasoning'? item|required following item|item with id/i.test(`${message} ${body}`)
  && messages.some((m) => m.thinkingBlocks?.some(({ output }) => output));

/** About how many tokens something takes in a request that only the service can read, as OpenAI's own program counts it. */
export const tokensOfHidden = (hidden: string): number => Math.ceil(Math.max(0, hidden.length * 0.75 - 650) / 4);

/** About how many tokens it takes in a request. */
export const tokensOfOutput = ({ items }: KeptOutput): number =>
  items.reduce((sum, item) => sum + (item.type === 'reasoning' ? tokensOfHidden(nonEmptyString(item.item['encrypted_content']) ?? '') : 0), 0);
