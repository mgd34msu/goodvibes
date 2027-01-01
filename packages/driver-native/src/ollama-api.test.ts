import { expect, test } from 'bun:test';
import { asOpenAiAnswer, ollamaBody, ollamaUrl } from './ollama-api.ts';

test('a request goes to the address of Ollama itself, with the size of the context, and says what it said before', () => {
  expect(ollamaUrl('http://127.0.0.1:11434/v1', 'chat')).toBe('http://127.0.0.1:11434/api/chat');
  const tools = [{ type: 'function', function: { name: 'read', description: 'Reads', parameters: { type: 'object' } } }];
  expect(ollamaBody({
    model: 'qwen3',
    messages: [
      { role: 'system', content: 'Be brief' },
      { role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'read', arguments: '{"path":"x"}' } }] },
      { role: 'tool', tool_call_id: 'a', content: 'text of x' },
    ],
    tools, max_tokens: 900, temperature: 0.2, reasoning_effort: 'none', stream: true, stream_options: { include_usage: true },
  }, 32_768)).toEqual({
    model: 'qwen3',
    messages: [
      { role: 'system', content: 'Be brief' },
      { role: 'user', content: 'What is this?', images: ['QUJD'] },
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'read', arguments: { path: 'x' } } }] },
      { role: 'tool', content: 'text of x', tool_name: 'read' },
    ],
    tools, think: false, options: { num_ctx: 32_768, num_predict: 900, temperature: 0.2 }, stream: true,
  });
  expect(ollamaBody({ reasoning_effort: 'xhigh' }, 4_096)['think']).toBe('high');
});

test('its answer comes back as the others do, also when a line arrives in pieces', async () => {
  const lines = [
    { message: { role: 'assistant', content: '', thinking: 'Hm' }, done: false },
    { message: { role: 'assistant', content: 'Look: ü' }, done: false },
    { message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'read', arguments: { path: 'x' } } }] }, done: false },
    { message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 40, eval_count: 7 },
  ].map((line) => `${JSON.stringify(line)}\n`).join('');
  const bytes = new TextEncoder().encode(lines);
  const pieces = Array.from({ length: Math.ceil(bytes.length / 11) }, (_, i) => bytes.slice(i * 11, (i + 1) * 11));
  const answer = asOpenAiAnswer(new Response(new ReadableStream({
    start(out) {
      for (const piece of pieces) out.enqueue(piece);
      out.close();
    },
  })));
  const events = (await answer.text()).split('\n\n').filter(Boolean).map((event) => event.replace('data: ', ''));
  expect(events.pop()).toBe('[DONE]');
  const chunks = events.map((event) => JSON.parse(event) as { choices: [{ delta: object; finish_reason: string | null }]; usage?: object });
  expect(chunks.map(({ choices: [{ delta }] }) => delta)).toEqual([
    { reasoning_content: 'Hm' },
    { content: 'Look: ü' },
    { tool_calls: [{ index: 0, id: expect.any(String), type: 'function', function: { name: 'read', arguments: '{"path":"x"}' } }] },
    {},
  ]);
  expect(chunks.at(-1)).toMatchObject({ choices: [{ finish_reason: 'tool_calls' }], usage: { prompt_tokens: 40, completion_tokens: 7 } });
});
