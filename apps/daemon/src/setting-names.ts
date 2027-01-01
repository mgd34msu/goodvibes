/** The settings that can be changed by name, so that a misspelled one is refused instead of being kept without any effect. */
import { z } from 'zod';
import {
  AnsweringModelsSchema,
  DRIVER_IDS,
  effortSettingKey,
  HISTORY_AS_TEXT,
  modelSettingKey,
  OWN_AGENT_SWITCHES,
  PROGRAM_SWITCHES,
  ProgramServerSchema,
  PURCHASE_WAIT,
  SCHEDULES_AND_WATCHERS,
  SPEECH_LANGUAGE_SETTING,
  SPEECH_SERVERS_SETTING,
  SpeechServerSchema,
  USAGE_SWITCHES,
  VOICE_SETTINGS,
  type ProgramSwitch,
} from '@goodvibes/contracts';
import { JUDGMENT_ADAPTER_KINDS } from '@goodvibes/judgment';
import { EVENT_RETENTION_SETTING_KEYS } from './daemon-storage.ts';
import { ALLOWED_ORIGINS_SETTING, TUNNEL_HOSTNAME_SETTING } from './remote-origins.ts';
import { LANGUAGE, LIST, listOf, numberOf, oneOf, shapedAs, SWITCH, TEXT, type SettingKind } from './setting-values.ts';

/** `settings.set` itself says what these can hold. */
const SAID_WHERE_IT_IS_SET = [
  'agent.maxToolRounds',
  'autonomy.level',
  'decision.baseUrl', 'decision.fallbacks', 'decision.lowStakesBaseUrl', 'decision.model',
  'drivers.default', 'drivers.providers',
  'embeddings.apiKeyOrigin', 'embeddings.apiKeyProvider', 'embeddings.baseUrl',
  'modules.enabled',
  'permissions.mode',
  'power.defaultLeaseTtlMs', 'power.inhibitMode', 'power.maxLeaseTtlMs', 'power.mode', 'power.workInhibitMaxMinutes',
  'remote.stepUpScope',
  'update.releasesUrl',
  ALLOWED_ORIGINS_SETTING,
  TUNNEL_HOSTNAME_SETTING,
  HISTORY_AS_TEXT.key,
  PURCHASE_WAIT.key,
  ...Object.values(EVENT_RETENTION_SETTING_KEYS),
  ...DRIVER_IDS.flatMap((id) => [modelSettingKey(id), effortSettingKey(id)]),
];

const MINUTES = 'a number of minutes above 0, such as 10';
const ADAPTER = oneOf(JUDGMENT_ADAPTER_KINDS);

const KNOWN: ReadonlyMap<string, SettingKind | undefined> = new Map<string, SettingKind | undefined>([
  ...SAID_WHERE_IT_IS_SET.map((name) => [name, undefined] as const),
  ...[
    ...PROGRAM_SWITCHES, ...OWN_AGENT_SWITCHES, ...USAGE_SWITCHES, SCHEDULES_AND_WATCHERS,
  ].map(({ key, values }: ProgramSwitch) => [key, values ? oneOf([values.off, values.on]) : SWITCH] as const),
  ['auth.defaultProvider', TEXT],
  ['cloudflare.accessAppAud', TEXT],
  ['cloudflare.accessOwnerEmails', LIST],
  ['cloudflare.accessTeamDomain', TEXT],
  ['cloudflare.autoStart', SWITCH],
  ['context.autoCompactThreshold', numberOf('a percentage from 1 to 100, such as 80', { most: 100, sign: '%' })],
  ['daemon.localSessionAutoLogin', SWITCH],
  ['decision.adapter', ADAPTER],
  ['decision.lowStakesAdapter', ADAPTER],
  ['decision.lowStakesModel', TEXT],
  ['decision.timeoutMs', numberOf('a number of milliseconds from 2000 to 120000', { least: 2_000, most: 120_000 })],
  ['display.showThinking', SWITCH],
  ['display.showUsage', SWITCH],
  ['display.theme', TEXT],
  ['drivers.mcpServers', shapedAs(z.array(ProgramServerSchema), 'a list, such as [{"driverId": "codex", "name": "docs", "leftOut": true}]')],
  ['embeddings.dimensions', numberOf('a whole number from 1 to 16384, such as 1024', { most: 16_384, isWhole: true })],
  ['embeddings.model', TEXT],
  ['embeddings.provider', oneOf(['openai', 'openai-compatible', 'gemini', 'mistral', 'ollama'])],
  [EVENT_RETENTION_SETTING_KEYS.archiveEnabled, SWITCH],
  ['model.fallbackChain', LIST],
  ['owner.profileMarkdown', TEXT],
  ['plugins.catalog.trustedPublisherFingerprints', LIST],
  ['plugins.devHotReload', SWITCH],
  ['power.allowOnBattery', SWITCH],
  ['power.inhibitWhileWorking', SWITCH],
  ['power.keepAwake', SWITCH],
  ['power.remoteEnabled', SWITCH],
  ['promptCache.extended1hTtl', SWITCH],
  ['promptCache.warming.budgetAlertUsd', numberOf('a number of dollars above 0, such as 5')],
  ['promptCache.warming.intervalMinutes', numberOf(MINUTES)],
  ['promptCache.warming.maxIdleWindowMinutes', numberOf(MINUTES)],
  ['providers.localEndpoints', listOf(shapedAs(
    z.array(z.union([z.string().trim().min(1), z.object({ baseUrl: z.string().trim().min(1) }).passthrough()])),
    'a list of addresses, such as ["http://192.168.1.5:8000/v1"]',
  ))],
  ['remote.relayEnabled', SWITCH],
  ['remote.relayLabel', TEXT],
  ['remote.relayUrl', TEXT],
  ['remote.requireStepUpForMutations', SWITCH],
  ['remote.stepUpRpId', TEXT],
  ['remote.trustProxy', SWITCH],
  ['routing.tierModels', shapedAs(
    z.object({ fast: z.string().nullish(), standard: z.string().nullish(), deep: z.string().nullish() }).strict(),
    'the models for fast, standard and deep, such as {"fast": "<model>", "deep": "<model>"}',
  )],
  ['safety.sandbox', SWITCH],
  ['usage.leftOutModels', LIST],
  [SPEECH_LANGUAGE_SETTING, LANGUAGE],
  [SPEECH_SERVERS_SETTING, shapedAs(z.array(SpeechServerSchema), 'a list, such as [{"id": "server-1f2e3d", "name": "Mine", "address": "http://192.168.1.5:8000"}]')],
  [VOICE_SETTINGS.listener, TEXT],
  [VOICE_SETTINGS.writer, TEXT],
  [VOICE_SETTINGS.writingModel, TEXT],
  [VOICE_SETTINGS.reader, TEXT],
  [VOICE_SETTINGS.readingModel, TEXT],
  [VOICE_SETTINGS.voice, TEXT],
  [VOICE_SETTINGS.speed, numberOf('a number from 0.5 to 2', { least: 0.5, most: 2 })],
  [VOICE_SETTINGS.answering, shapedAs(AnsweringModelsSchema, 'the model for each program, such as {"native": {"model": "<model>", "effort": "low"}}')],
  [VOICE_SETTINGS.early, SWITCH],
]);

/** What a program was last set to for its models, and what a plugin keeps for itself under its own name. */
const ITS_OWN = /^(?:drivers\.[a-z0-9][a-z0-9:._-]*\.options|plugins\.[^.]+\..+)$/;

/** How many letters have to be changed, added or left out to get from one name to the other. */
function lettersBetween(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, at) => at);
  for (const [i, letter] of [...a].entries()) {
    const next = [i + 1];
    for (let j = 0; j < b.length; j++) {
      next.push(Math.min(next[j]! + 1, row[j + 1]! + 1, row[j]! + (letter === b[j] ? 0 : 1)));
    }
    row = next;
  }
  return row[b.length]!;
}

/** The only setting with a word like the last one of this name, such as `autonomy.level` for `permissions.autonmy`. */
function withWordLike(typed: string): string | undefined {
  const word = typed.slice(typed.lastIndexOf('.') + 1);
  const names = [...KNOWN.keys()].filter((name) => name.toLowerCase().split('.').some((other) => lettersBetween(word, other) <= word.length / 4));
  return names.length === 1 ? names[0] : undefined;
}

/** What was given for a setting, as it is kept. Null stands for nothing chosen. */
export function settingValue(key: string, given: unknown): unknown {
  const kind = KNOWN.get(key);
  if (!kind || given === null) return given;
  const value = kind.read(given);
  if (value === undefined) throw new Error(`${key} must be ${kind.expects}.`);
  return value;
}

/**
 * What is stored already, or comes from another machine, as `settingValue` would keep it. Up to 4.7.1 a word such as "off"
 * was stored as it was typed, and counted for nothing. What the setting doesn't understand stays as it is.
 */
export function valueInItsKind(key: string, stored: unknown): unknown {
  const value = stored === null ? undefined : KNOWN.get(key)?.read(stored);
  return value === undefined ? stored : value;
}

/** Why there is no such setting, with the name that was probably meant; undefined when there is one. */
export function whyUnknownSetting(key: string): string | undefined {
  if (KNOWN.has(key) || (ITS_OWN.test(key) && !key.startsWith('plugins.catalog.'))) return undefined;
  const typed = key.trim().toLowerCase();
  const [nearest] = [...KNOWN.keys()]
    .map((name) => ({ name, letters: lettersBetween(typed, name.toLowerCase()) }))
    .sort((a, b) => a.letters - b.letters);
  const isNear = nearest && nearest.letters <= Math.max(2, Math.floor(typed.length / 3));
  const meant = withWordLike(typed) ?? (isNear ? nearest.name : undefined);
  return `GoodVibes has no setting named "${key}".${meant ? ` Did you mean "${meant}"?` : ''}`;
}
