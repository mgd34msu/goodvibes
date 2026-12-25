/** Claude Code: a file of JSON lines for each conversation, below the `projects` folder. */
import { basename, join } from 'node:path';
import { count, fields, hasTokens, text, time, type Fields, type UsageEntry } from './entry.ts';
import type { LineReader } from './readers.ts';

/** Claude Code's own remarks, for which no model was asked. */
const NO_MODEL = '<synthetic>';

function tokensOf(usage: Fields): Pick<UsageEntry, 'input' | 'cacheRead' | 'cacheWrite' | 'cacheWriteLong' | 'output' | 'thinking' | 'speed'> {
  return {
    input: count(usage['input_tokens']),
    cacheRead: count(usage['cache_read_input_tokens']),
    cacheWrite: count(usage['cache_creation_input_tokens']),
    cacheWriteLong: count(fields(usage['cache_creation'])?.['ephemeral_1h_input_tokens']),
    output: count(usage['output_tokens']),
    thinking: count(fields(usage['output_tokens_details'])?.['thinking_tokens']),
    speed: usage['speed'] === 'fast' ? 'fast' : 'standard',
  };
}

export const claudeCodeRecords: LineReader = {
  version: 1,
  folders: (root) => [join(root, 'projects')],
  isRecord: (name) => name.endsWith('.jsonl'),
  parser: (path, state) => {
    // The shell's folder changes as it goes from one to another. The project is where the conversation began.
    let folder = state || undefined;
    return {
      state: () => folder ?? '',
      read: (line) => {
        if (!line.includes('"usage"') || !line.includes('"assistant"')) return [];
        const entry = fields(JSON.parse(line.toString('utf8')));
        const message = fields(entry?.['message']);
        const usage = fields(message?.['usage']);
        const model = text(message?.['model']);
        if (entry?.['type'] !== 'assistant' || !usage || !model || model === NO_MODEL) return [];
        const at = time(entry['timestamp']);
        if (at === undefined) throw new Error('A request without a time');
        folder ??= text(entry['cwd']);
        const id = text(message?.['id']) ?? text(entry['uuid']) ?? `${path}:${at}`;
        const key = `${id} ${text(entry['requestId']) ?? ''}`;
        const shared = { at, folder, conversation: text(entry['sessionId']) ?? basename(path, '.jsonl') };
        const cost = entry['costUSD'];
        const request: UsageEntry = {
          ...shared, ...tokensOf(usage), key, model, ...(typeof cost === 'number' && cost >= 0 ? { cost } : {}),
        };
        const steps = Array.isArray(usage['iterations']) ? usage['iterations'].map(fields) : [];
        const advice = steps.flatMap((step, index): UsageEntry[] => {
          const advisor = step?.['type'] === 'advisor_message' ? text(step['model']) : undefined;
          return step && advisor ? [{ ...shared, ...tokensOf(step), key: `${key} advisor ${index}`, model: advisor }] : [];
        });
        return [request, ...advice].filter(hasTokens);
      },
    };
  },
};
