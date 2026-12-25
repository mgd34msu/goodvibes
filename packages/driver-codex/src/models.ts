/** The models Codex has for the user's account, and what can be set for each. */
import { SPEED_OPTION, type ModelChoice } from '@goodvibes/contracts';
import { isListedModel, thinkingOption, type DriverModelInfo, type ModelOption } from '@goodvibes/driver-core';
import { list, record, words, type Fields } from './fields.ts';

export type CodexRequest = (method: string, params: Fields, timeoutMs?: number) => Promise<unknown>;

/** The option of Codex that says what it does for work on security. */
export const CYBER_OPTION = 'cyberAccess';
/** What Codex calls its normal speed. */
export const STANDARD_TIER = 'default';

const CONFIG_TIMEOUT_MS = 3_000;

/** The id Codex knows a model by: one of its own list as it is, any other without the provider in front. */
export function normalizeCodexModelId(raw: string): string | undefined {
  if (isListedModel('codex', raw)) return raw;
  const cleaned = raw.trim().replace(/^(?:openai-codex|openai)[/:]/i, '').trim();
  return cleaned || undefined;
}

export interface CodexOffer {
  readonly models: readonly DriverModelInfo[];
  /** The one Codex takes by itself. */
  readonly defaultModel?: string | undefined;
  /** How Codex shall sum up its thinking, as the user's settings of Codex say. */
  readonly summary?: string | undefined;
}

/** The user's own settings of Codex, with those of a project's folder; undefined when Codex does not say them. */
export async function readCodexConfig(request: CodexRequest, cwd?: string): Promise<Fields | undefined> {
  const answer = await request('config/read', cwd === undefined ? {} : { cwd }, CONFIG_TIMEOUT_MS).catch(() => undefined);
  return record(record(answer)?.['config']);
}

/** The models of the account with their options, as the user's settings of Codex have them by default. */
export async function readCodexModels(request: CodexRequest, userConfig = readCodexConfig(request)): Promise<CodexOffer> {
  const entries = await listEntries(request);
  const config = await userConfig;
  const hasPrograms = entries.some((entry) => accessPrograms(entry).length > 1);
  // Codex can be told not to use them with an API key.
  const hasNone = hasPrograms
    && record(config?.['features'])?.['api_key_cyber_access_programs'] === false
    && record(record(await request('account/read', {}).catch(() => undefined))?.['account'])?.['type'] === 'apiKey';
  const isDefault = (entry: Fields): boolean => entry['isDefault'] === true;
  return {
    models: entries.flatMap((entry) => codexModel(entry, config, hasNone)),
    defaultModel: words(config?.['model']) ?? entries.filter(isDefault).map(modelId)[0],
    summary: words(config?.['model_reasoning_summary']),
  };
}

/** Every page of the list. */
async function listEntries(request: CodexRequest): Promise<readonly Fields[]> {
  const entries: Fields[] = [];
  const read = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = record(await request('model/list', cursor ? { cursor } : {}));
    for (const entry of list(page?.['data'] ?? page?.['models'])) {
      const model = record(entry);
      if (model) entries.push(model);
    }
    const next = page?.['nextCursor'];
    cursor = typeof next === 'string' && next && !read.has(next) ? next : undefined;
    if (cursor) read.add(cursor);
  } while (cursor);
  return entries;
}

function modelId(entry: Fields): string | undefined {
  return words(entry['id']) ?? words(entry['model']);
}

function codexModel(entry: Fields, config: Fields | undefined, hasNoPrograms: boolean): readonly DriverModelInfo[] {
  const id = modelId(entry);
  if (!id) return [];
  const { displayName } = entry;
  const options: ModelOption[] = [
    ...thinking(entry, config),
    ...speed(entry, config),
    ...(hasNoPrograms ? [] : cyberAccess(entry, config)),
  ];
  return [{ id, displayName: typeof displayName === 'string' ? displayName : id, options }];
}

function thinking(entry: Fields, config: Fields | undefined): readonly ModelOption[] {
  const levels = list(entry['supportedReasoningEfforts']).flatMap((level) => {
    const { reasoningEffort: id, description } = record(level) ?? {};
    return typeof id === 'string' ? [{ id, description: words(description) ?? '' }] : [];
  });
  // The user's settings can name a level that this model does not have.
  const own = levels.find(({ id }) => id === config?.['model_reasoning_effort'])?.id;
  return thinkingOption(levels.map(({ id }) => id), {
    default: own ?? words(entry['defaultReasoningEffort']),
    descriptions: new Map(levels.map(({ id, description }) => [id, description])),
  });
}

/** Whether a tier is the fast one: its id has been both, and a newer one can say so in its name only. */
function isFastTier(id: string, name: string): boolean {
  return id === 'fast' || id === 'priority' || /\bfast\b/i.test(name);
}

function speed(entry: Fields, config: Fields | undefined): readonly ModelOption[] {
  const named = list(entry['serviceTiers']).flatMap((value): Fields[] => {
    const tier = record(value);
    return tier ? [tier] : [];
  });
  const tiers = named.length > 0 ? named : list(entry['additionalSpeedTiers']).map((id): Fields => ({ id }));
  const choices = tiers.flatMap((tier): ModelChoice[] => {
    const id = words(tier['id']);
    if (!id || id === STANDARD_TIER) return [];
    const name = words(tier['name']) ?? `${id.charAt(0).toUpperCase()}${id.slice(1)}`;
    const description = words(tier['description']);
    return [{ id, name, ...(description ? { description } : {}), ...(isFastTier(id, name) ? { isFast: true } : {}) }];
  });
  if (choices.length === 0) return [];
  const known = (id: string | undefined): string | undefined => {
    if (id === undefined) return undefined;
    if (id === STANDARD_TIER || choices.some((choice) => choice.id === id)) return id;
    return id === 'fast' || id === 'priority' ? choices.find(({ isFast }) => isFast)?.id : undefined;
  };
  // Without the user's settings nobody knows which one runs by itself.
  const byItself = config
    ? known(words(config['service_tier'])) ?? known(words(entry['defaultServiceTier'])) ?? STANDARD_TIER
    : undefined;
  return [{
    id: SPEED_OPTION,
    name: 'Speed',
    kind: 'choice',
    choices: [{ id: STANDARD_TIER, name: 'Standard' }, ...choices],
    ...(byItself ? { default: byItself } : {}),
  }];
}

const PROGRAM_NAMES: Readonly<Record<string, string>> = {
  standard: 'Standard',
  daybreakBlue: 'Daybreak Blue',
  daybreakRed: 'Daybreak Red',
};

function accessPrograms(entry: Fields): readonly string[] {
  return list(record(entry['availableAccessPrograms'])?.['cyber']).filter((id) => typeof id === 'string');
}

/** Only an account that was admitted to one of the programs has a choice here. */
function cyberAccess(entry: Fields, config: Fields | undefined): readonly ModelOption[] {
  const programs = accessPrograms(entry);
  if (!programs.some((id) => id !== 'standard')) return [];
  const wanted = config?.['daybreak'] === true ? ['daybreakBlue', 'daybreakRed', 'standard'] : ['standard'];
  const byItself = config ? wanted.find((id) => programs.includes(id)) : undefined;
  return [{
    id: CYBER_OPTION,
    name: 'Cyber access',
    description: 'What Codex does for work on security.',
    kind: 'choice',
    choices: programs.map((id) => ({ id, name: PROGRAM_NAMES[id] ?? id })),
    ...(byItself ? { default: byItself } : {}),
  }];
}
