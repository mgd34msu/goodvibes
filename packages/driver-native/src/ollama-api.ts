/**
 * Ollama also answers in the format of OpenAI, but how much of a chat a model takes in at once can only be said at its own
 * address. Without that it gives a model a few thousand tokens on most computers, and leaves out the beginning of what is
 * longer, without a word. So a request goes to its own address, and the answer comes back in the format of the others.
 */
import { asRecord } from './wire-shared.ts';

/** What stands at the end of an address in the format of OpenAI. */
const OPENAI_PATH = /\/v1\/?$/;

export const ollamaUrl = (baseUrl: string, path: string): string => `${baseUrl.replace(OPENAI_PATH, '').replace(/\/$/, '')}/api/${path}`;

const parsed = (json: unknown): unknown => {
  if (typeof json !== 'string') return json;
  try {
    return JSON.parse(json || '{}');
  } catch {
    return {};
  }
};

const records = (value: unknown): Array<Record<string, unknown>> =>
  (Array.isArray(value) ? value as unknown[] : []).map(asRecord).filter((item) => item !== null);

function contentOf(content: unknown): { readonly content: string; readonly images?: readonly string[] } {
  if (!Array.isArray(content)) return { content: typeof content === 'string' ? content : '' };
  const parts = records(content);
  const images = parts.flatMap((part) => {
    const url = asRecord(part['image_url'])?.['url'];
    return typeof url === 'string' ? url.slice(url.indexOf(',') + 1) : [];
  });
  return { content: parts.flatMap(({ text }) => (typeof text === 'string' ? text : [])).join('\n'), ...(images.length > 0 ? { images } : {}) };
}

/** What Ollama calls the levels that it has no such word for. */
const THINKING: Readonly<Record<string, string | false>> = { none: false, minimal: 'low', xhigh: 'high' };

const SAMPLING = ['temperature', 'top_p', 'seed', 'presence_penalty', 'frequency_penalty'] as const;

/** The body of a request in the format of OpenAI as Ollama's own address takes it. `contextTokens` is what the model is to take in at once. */
export function ollamaBody(body: Readonly<Record<string, unknown>>, contextTokens: number | undefined): Record<string, unknown> {
  const nameOfCall = new Map<unknown, unknown>();
  const messages = records(body['messages']).map((message) => {
    const calls = records(message['tool_calls']).map((call) => {
      const made = asRecord(call['function']);
      nameOfCall.set(call['id'], made?.['name']);
      return { function: { name: made?.['name'], arguments: parsed(made?.['arguments']) } };
    });
    return {
      role: message['role'],
      ...contentOf(message['content']),
      ...(message['reasoning_content'] === undefined ? {} : { thinking: message['reasoning_content'] }),
      ...(calls.length > 0 ? { tool_calls: calls } : {}),
      ...(message['role'] === 'tool' ? { tool_name: nameOfCall.get(message['tool_call_id']) } : {}),
    };
  });
  const options = Object.fromEntries([
    ['num_ctx', contextTokens],
    ['num_predict', body['max_tokens'] ?? body['max_completion_tokens']],
    ...SAMPLING.map((name) => [name, body[name]]),
  ].filter(([, value]) => value !== undefined));
  const effort = body['reasoning_effort'];
  return {
    model: body['model'],
    messages,
    ...(body['tools'] === undefined ? {} : { tools: body['tools'] }),
    ...(effort === undefined ? {} : { think: THINKING[String(effort)] ?? effort }),
    ...(Object.keys(options).length > 0 ? { options } : {}),
    stream: true,
  };
}

/** One line of Ollama's answer as the pieces an answer in the format of OpenAI has. */
function chunksOf(line: string, calls: { count: number }): string[] {
  const said = asRecord(parsed(line));
  if (!said) return [];
  if (said['error'] !== undefined) return [JSON.stringify({ error: typeof said['error'] === 'string' ? { message: said['error'] } : said['error'] })];
  const message = asRecord(said['message']);
  const made = records(message?.['tool_calls']).map((call) => {
    const { name, arguments: args } = asRecord(call['function']) ?? {};
    const index = calls.count++;
    return { index, id: typeof call['id'] === 'string' && call['id'] ? call['id'] : `call_${crypto.randomUUID()}`, type: 'function', function: { name, arguments: JSON.stringify(args ?? {}) } };
  });
  const isDone = said['done'] === true;
  const delta = {
    ...(message?.['content'] ? { content: message['content'] } : {}),
    ...(message?.['thinking'] ? { reasoning_content: message['thinking'] } : {}),
    ...(made.length > 0 ? { tool_calls: made } : {}),
  };
  const reason = said['done_reason'] === 'length' ? 'length' : calls.count > 0 ? 'tool_calls' : 'stop';
  const chunk = {
    choices: [{ index: 0, delta, finish_reason: isDone ? reason : null }],
    ...(isDone ? {
      usage: {
        prompt_tokens: said['prompt_eval_count'] ?? 0,
        completion_tokens: said['eval_count'] ?? 0,
        ...(said['prompt_eval_cached_count'] === undefined ? {} : { prompt_tokens_details: { cached_tokens: said['prompt_eval_cached_count'] } }),
      },
    } : {}),
  };
  return isDone ? [JSON.stringify(chunk), '[DONE]'] : [JSON.stringify(chunk)];
}

/** Ollama's answer, line by line, as an answer in the format of OpenAI. */
export function asOpenAiAnswer(response: Response): Response {
  if (!response.ok || !response.body) return response;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const calls = { count: 0 };
  let rest = '';
  const pass = (lines: readonly string[], out: TransformStreamDefaultController<Uint8Array>): void => {
    for (const line of lines) {
      if (!line.trim()) continue;
      for (const chunk of chunksOf(line, calls)) out.enqueue(encoder.encode(`data: ${chunk}\n\n`));
    }
  };
  const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform: (bytes, out) => {
      const lines = (rest + decoder.decode(bytes, { stream: true })).split('\n');
      rest = lines.pop() ?? '';
      pass(lines, out);
    },
    flush: (out) => pass([rest + decoder.decode()], out),
  }));
  return new Response(stream, { status: response.status, headers: { 'content-type': 'text/event-stream' } });
}
