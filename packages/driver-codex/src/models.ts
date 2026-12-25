/** The models Codex has for the user's account, and their names. */
import { isListedModel, type DriverModelInfo } from '@goodvibes/driver-core';
import { list, record, words, type Fields } from './fields.ts';

/** The id Codex knows a model by: one of its own list as it is, any other without the provider in front. */
export function normalizeCodexModelId(raw: string): string | undefined {
  if (isListedModel('codex', raw)) return raw;
  const cleaned = raw.trim().replace(/^(?:openai-codex|openai)[/:]/i, '').trim();
  return cleaned || undefined;
}

/** Every page of the models Codex has for the account. */
export async function listCodexModels(
  request: (method: string, params: Fields) => Promise<unknown>,
): Promise<readonly DriverModelInfo[]> {
  const models: DriverModelInfo[] = [];
  const read = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = record(await request('model/list', cursor ? { cursor } : {}));
    models.push(...list(page?.['data'] ?? page?.['models']).flatMap(codexModel));
    const next = page?.['nextCursor'];
    cursor = typeof next === 'string' && next && !read.has(next) ? next : undefined;
    if (cursor) read.add(cursor);
  } while (cursor);
  return models;
}

/** A model with the thinking levels it takes. */
function codexModel(value: unknown): readonly DriverModelInfo[] {
  const model = record(value);
  const id = words(model?.['id']) ?? words(model?.['model']);
  if (!id) return [];
  const effortLevels = list(model?.['supportedReasoningEfforts'])
    .map((level) => record(level)?.['reasoningEffort'])
    .filter((level) => typeof level === 'string');
  const { displayName, defaultReasoningEffort: defaultEffort } = model ?? {};
  return [{
    id,
    displayName: typeof displayName === 'string' ? displayName : id,
    ...(effortLevels.length > 0 ? { effortLevels } : {}),
    ...(typeof defaultEffort === 'string' ? { defaultEffort } : {}),
  }];
}
