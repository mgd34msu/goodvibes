/** Muse: a file of JSON lines for each conversation, below the `sessions` folder. */
import { join } from 'node:path';
import { count, fields, hasTokens, text, time, type UsageEntry } from './entry.ts';
import type { LineReader } from './readers.ts';

const REQUESTS = new Set<unknown>(['model_completed', 'automated_review_completed']);

export const museRecords: LineReader = {
  version: 1,
  folders: (root) => [join(root, 'sessions')],
  isRecord: (name) => name === 'session.jsonl',
  parser: () => ({
    state: () => '',
    read: (line) => {
      if (!line.includes('model_completed') && !line.includes('automated_review_completed')) return [];
      const record = fields(JSON.parse(line.toString('utf8')));
      const event = fields(fields(record?.['payload'])?.['event']);
      const isRequest = record?.['record_type'] === 'event' && record['payload_type'] === 'runtime.session' && REQUESTS.has(event?.['kind']);
      const usage = fields(event?.['usage']);
      if (!isRequest || !event || !usage) return [];
      const micros = time(record['recorded_at']);
      const conversation = text(fields(record['stream'])?.['id']);
      const key = text(record['source_run_record_id']) ?? text(record['id']);
      if (micros === undefined || !conversation || !key) throw new Error('A request without a time, a conversation or an id');
      const cacheRead = count(usage['cache_read_tokens']) || count(usage['cached_input_tokens']) || count(usage['cached_tokens']);
      const cacheWrite = count(usage['cache_write_tokens']);
      const entry: UsageEntry = {
        key,
        at: micros / 1000,
        // Its published fields do not include the model.
        model: text(event['model']) ?? text(event['model_id']) ?? text(usage['model']) ?? 'Muse, model not named',
        conversation,
        input: Math.max(0, count(usage['input_tokens']) - cacheRead - cacheWrite),
        cacheRead,
        cacheWrite,
        cacheWriteLong: 0,
        output: count(usage['output_tokens']),
        thinking: count(usage['reasoning_tokens']),
        speed: 'standard',
      };
      return hasTokens(entry) ? [entry] : [];
    },
  }),
};
