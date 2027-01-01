/** The settings that can be changed by name, so that a misspelled one is refused instead of being kept without any effect. */
import {
  DRIVER_IDS,
  effortSettingKey,
  HISTORY_AS_TEXT,
  modelSettingKey,
  OWN_AGENT_SWITCHES,
  PROGRAM_SWITCHES,
  PURCHASE_WAIT,
  SCHEDULES_AND_WATCHERS,
  SPEECH_LANGUAGE_SETTING,
  SPEECH_SERVERS_SETTING,
  USAGE_SWITCHES,
  VOICE_SETTINGS,
} from '@goodvibes/contracts';
import { EVENT_RETENTION_SETTING_KEYS } from './daemon-storage.ts';
import { ALLOWED_ORIGINS_SETTING, TUNNEL_HOSTNAME_SETTING } from './remote-origins.ts';

const KNOWN: ReadonlySet<string> = new Set([
  'agent.maxToolRounds',
  'auth.defaultProvider',
  'autonomy.level',
  'cloudflare.accessAppAud', 'cloudflare.accessOwnerEmails', 'cloudflare.accessTeamDomain', 'cloudflare.autoStart',
  'context.autoCompactThreshold',
  'daemon.localSessionAutoLogin',
  'decision.adapter', 'decision.baseUrl', 'decision.fallbacks', 'decision.model', 'decision.secretKey', 'decision.timeoutMs',
  'decision.lowStakesAdapter', 'decision.lowStakesBaseUrl', 'decision.lowStakesModel',
  'display.showThinking', 'display.showUsage', 'display.theme',
  'drivers.default', 'drivers.mcpServers', 'drivers.providers',
  'embeddings.apiKeyOrigin', 'embeddings.apiKeyProvider', 'embeddings.baseUrl', 'embeddings.dimensions', 'embeddings.model',
  'embeddings.provider', 'embeddings.secretKey',
  'model.fallbackChain',
  'modules.enabled',
  'owner.profileMarkdown',
  'permissions.mode',
  'plugins.catalog.trustedPublisherFingerprints', 'plugins.devHotReload',
  'power.allowOnBattery', 'power.defaultLeaseTtlMs', 'power.inhibitMode', 'power.inhibitWhileWorking', 'power.keepAwake',
  'power.maxLeaseTtlMs', 'power.mode', 'power.remoteEnabled', 'power.workInhibitMaxMinutes',
  'promptCache.enabled', 'promptCache.extended1hTtl', 'promptCache.extendedTtl',
  'promptCache.warming.budgetAlertUsd', 'promptCache.warming.intervalMinutes', 'promptCache.warming.maxIdleWindowMinutes',
  'providers.localEndpoints',
  'remote.relayEnabled', 'remote.relayLabel', 'remote.relayUrl', 'remote.requireStepUpForMutations', 'remote.stepUpRpId', 'remote.stepUpScope',
  'remote.trustProxy',
  'routing.tierModels',
  'safety.sandbox',
  'update.releasesUrl',
  'usage.leftOutModels',
  'voice.wake.enabled',
  ALLOWED_ORIGINS_SETTING,
  TUNNEL_HOSTNAME_SETTING,
  HISTORY_AS_TEXT.key,
  PURCHASE_WAIT.key,
  SPEECH_LANGUAGE_SETTING,
  SPEECH_SERVERS_SETTING,
  ...Object.values(VOICE_SETTINGS),
  ...Object.values(EVENT_RETENTION_SETTING_KEYS),
  ...[...PROGRAM_SWITCHES, ...OWN_AGENT_SWITCHES, ...USAGE_SWITCHES, SCHEDULES_AND_WATCHERS].map(({ key }) => key),
  ...DRIVER_IDS.flatMap((id) => [modelSettingKey(id), effortSettingKey(id)]),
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
  const names = [...KNOWN].filter((name) => name.toLowerCase().split('.').some((other) => lettersBetween(word, other) <= word.length / 4));
  return names.length === 1 ? names[0] : undefined;
}

/** Why there is no such setting, with the name that was probably meant; undefined when there is one. */
export function whyUnknownSetting(key: string): string | undefined {
  if (KNOWN.has(key) || (ITS_OWN.test(key) && !key.startsWith('plugins.catalog.'))) return undefined;
  const typed = key.trim().toLowerCase();
  const [nearest] = [...KNOWN]
    .map((name) => ({ name, letters: lettersBetween(typed, name.toLowerCase()) }))
    .sort((a, b) => a.letters - b.letters);
  const isNear = nearest && nearest.letters <= Math.max(2, Math.floor(typed.length / 3));
  const meant = withWordLike(typed) ?? (isNear ? nearest.name : undefined);
  return `GoodVibes has no setting named "${key}".${meant ? ` Did you mean "${meant}"?` : ''}`;
}
