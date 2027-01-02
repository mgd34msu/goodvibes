/** Sets a provider up with its key, given with `/login` or `goodvibes auth set`, or asked for line by line. */
import { storeKeys, type GoodVibesClient } from '@goodvibes/client-runtime';
import { onlyMissing, providerKeyLine, providerSettingLine, typedSecret, type KeyPlace, type ListedKeys, type ProviderAccess, type ProviderSetting } from '@goodvibes/contracts';
import type { LineTerminal } from './program-login.ts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

type Client = Pick<GoodVibesClient, 'call'>;

export interface KeyedProvider {
  readonly id: string;
  readonly name: string;
  /** What its key is stored under. */
  readonly keyName: string;
  readonly isConfigured: boolean;
  /** A model server on this computer, which needs no key. */
  readonly isLocal: boolean;
  /** What it needs beside its key. */
  readonly settings: readonly ProviderSetting[];
  readonly access?: ProviderAccess | undefined;
  readonly keyPlace?: KeyPlace | undefined;
}

interface ListedProvider {
  readonly id: string;
  readonly displayName?: string | undefined;
  readonly name?: string | undefined;
  readonly configured: boolean;
  readonly localOnly?: boolean | undefined;
  readonly apiKeyEnv?: string | undefined;
  /** For a proxy or a model server of one's own. */
  readonly keySecret?: string | undefined;
  readonly settings?: readonly ProviderSetting[] | undefined;
  readonly access?: ProviderAccess | undefined;
  readonly keyPlace?: KeyPlace | undefined;
}

/** The provider of this ID, when there is one and it takes a key. */
export async function keyedProvider(client: Client, id: string): Promise<KeyedProvider | undefined> {
  const wanted = id.toLowerCase();
  const answer = await client.call<{ readonly providers?: readonly ListedProvider[] } | null>('providers.list', {});
  const found = answer?.providers?.find((provider) => provider.id.toLowerCase() === wanted);
  const keyName = found?.keySecret ?? found?.apiKeyEnv;
  if (!found || !keyName) return undefined;
  const { displayName, name, configured, localOnly, settings = [], access, keyPlace } = found;
  return { id: found.id, name: displayName ?? name ?? found.id, keyName, isConfigured: configured, isLocal: localOnly === true, settings, access, keyPlace };
}

/** What a stored key goes by that is named as that of a provider, as in `goodvibes auth delete openai`, or by its own name. */
export async function storedKeyName(client: Client, typed: string): Promise<string> {
  const [{ secrets }, provider] = await Promise.all([client.call<ListedKeys>('secrets.list', {}), keyedProvider(client, typed)]);
  const isStored = (name: string): boolean => secrets.some(({ key }) => key === name);
  return provider && (isStored(provider.keyName) || !isStored(typed)) ? provider.keyName : typed;
}

/** Stores what was given for the provider, by the names it is stored under. Gives how the provider stands with it, in a line. */
export async function storeForProvider(client: Client, { id, name, keyName }: KeyedProvider, given: Readonly<Record<string, string>>): Promise<string> {
  const note = await storeKeys((method, params) => client.call(method, params), given);
  const now = await keyedProvider(client, id).catch(() => undefined);
  const missing = now && onlyMissing(now);
  return [
    `The ${Object.hasOwn(given, keyName) ? 'key for' : 'settings of'} ${name} ${Object.hasOwn(given, keyName) ? 'is' : 'are'} stored encrypted.`,
    now?.isConfigured ? `${name} is set up.` : missing && `${missing}.`,
    note,
  ].filter(Boolean).join(' ');
}

/** Asks for the key, and for what else is missing. */
export async function setUpProviderInLines(client: Client, provider: KeyedProvider, terminal: LineTerminal): Promise<void> {
  const { name, keyName, settings, access, keyPlace } = provider;
  const say = (text: string): void => terminal.write(`${sanitizeDisplayText(text)}\n`);
  await terminal.untilStopped(async (signal) => {
    say(access || keyPlace ? providerKeyLine(provider, keyName) : 'The key is stored encrypted. Leave this empty to change nothing.');
    const key = await terminal.ask(`the key for ${sanitizeDisplayText(name)}`, { isHidden: true, signal });
    if (signal.aborted) return;
    const given: Record<string, string> = {};
    const typedKey = typedSecret(key ?? '');
    if (typedKey) given[keyName] = typedKey;
    for (const setting of typedKey || access ? settings : []) {
      if (setting.value !== undefined && setting.problem === undefined) continue;
      say([setting.help, providerSettingLine(setting)].filter(Boolean).join(' '));
      const text = (await terminal.ask(sanitizeDisplayText(setting.label), { signal }))?.trim();
      if (signal.aborted) return;
      if (text) given[setting.key] = text;
    }
    say(Object.keys(given).length > 0 ? await storeForProvider(client, provider, given) : 'Nothing was stored.');
  });
}
