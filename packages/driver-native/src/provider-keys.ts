/**
 * To which servers the keys of the providers go. Where GoodVibes is started, a variable can name another address for a
 * provider: a key that is set there goes along, and one that is saved goes to no server but the one it was saved for.
 */
import {
  isKeyFor,
  keyIsForOther,
  serverIn,
  serversIn,
  type Destination,
  type KeyDestinations,
  type OutsideKey,
} from '@goodvibes/contracts';
import { BUILTIN_PROVIDERS, SIGN_IN_PROVIDERS, type BuiltinProviderSpec } from './provider-catalog.ts';

type Env = Readonly<Record<string, string | undefined>>;

export const AWS_KEYS = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'] as const;

/** Where the keys are read. */
export interface KeySources {
  readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  readonly secretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  /** What is known of a key that another password manager keeps. A list doesn't wait for that one. */
  readonly outsideKey?: ((name: string) => OutsideKey | undefined) | undefined;
  /** The servers that a saved key was saved for. */
  readonly savedFor?: ((name: string) => string | undefined) | undefined;
}

interface Address {
  readonly address: string;
  /** Missing for the usual one. */
  readonly variable?: string | undefined;
}

/** The address that is set for a provider where GoodVibes was started. */
export function addressSet({ baseUrlEnv, altBaseUrlEnv }: Pick<BuiltinProviderSpec, 'baseUrlEnv' | 'altBaseUrlEnv'>, env: Env): Address | undefined {
  for (const variable of [baseUrlEnv, altBaseUrlEnv]) {
    const address = variable !== undefined && Object.hasOwn(env, variable) ? env[variable]?.trim() : undefined;
    if (address) return { address, variable };
  }
  return undefined;
}

export const addressOf = (spec: BuiltinProviderSpec, env: Env): string => addressSet(spec, env)?.address ?? spec.defaultBaseUrl;

/** The names of the keys that are sent to the address of a provider. The one of GitHub Copilot isn't: it goes to GitHub, which says where the models are. */
function keysSentTo({ id, apiKeyEnv, altApiKeyEnv }: BuiltinProviderSpec): readonly string[] {
  if (id === 'github-copilot') return [];
  const isAtAmazon = id === 'amazon-bedrock' || id === 'amazon-bedrock-mantle';
  return [apiKeyEnv, altApiKeyEnv, ...(isAtAmazon ? [...AWS_KEYS, 'AWS_SESSION_TOKEN'] : [])].filter((name) => name !== undefined);
}

export const PROVIDER_KEYS_SENT_TO: KeyDestinations = (() => {
  const all = new Map<string, readonly Destination[]>();
  for (const spec of BUILTIN_PROVIDERS) {
    const { id, baseUrlEnv, altBaseUrlEnv, defaultBaseUrl } = spec;
    if (baseUrlEnv === undefined) continue;
    const to: Destination = {
      address: baseUrlEnv,
      names: altBaseUrlEnv === undefined ? undefined : [baseUrlEnv, altBaseUrlEnv],
      usual: defaultBaseUrl,
      isVariable: true,
      // Its models are always listed by Amazon.
      alsoToUsual: id === 'amazon-bedrock' ? true : undefined,
    };
    for (const name of keysSentTo(spec)) all.set(name, [...(all.get(name) ?? []), to]);
  }
  return all;
})();

/**
 * Whether a key may go to the own server of its provider, whatever address is set for the models: there a search, or
 * the numbers by which texts are compared, are asked for with it. One that is saved for another server may not.
 */
export function mayGoToUsual(name: string, env: Env, savedFor: NonNullable<KeySources['savedFor']>): boolean {
  const all = PROVIDER_KEYS_SENT_TO.get(name);
  if (!all || env[name]?.trim()) return true;
  const isFor = savedFor(name);
  return all.some(({ usual }) => usual !== undefined && isKeyFor(usual, isFor));
}

/** There is a key, but not for the server that would be asked. The message is a sentence. */
export class KeyForOtherServerError extends Error {
  constructor(problem: string) {
    super(problem);
    this.name = 'KeyForOtherServerError';
  }
}

/** Reads the keys of a provider as if those that are for another server weren't there, and says which one was left out. */
export class KeysOfProvider implements KeySources {
  /** The first that was left out, and why. */
  keptBack: { readonly name: string; readonly problem: string } | undefined;
  readonly secretResolver: KeySources['secretResolver'];
  readonly secretResolverAsync: KeySources['secretResolverAsync'];
  readonly outsideKey: KeySources['outsideKey'];
  private readonly names: readonly string[];

  constructor(
    private readonly spec: BuiltinProviderSpec,
    private readonly env: Env,
    private readonly sources: KeySources,
    private readonly goesTo: Address = addressSet(spec, env) ?? { address: spec.defaultBaseUrl },
  ) {
    this.names = keysSentTo(spec);
    const { secretResolver, secretResolverAsync, outsideKey } = sources;
    this.secretResolver = secretResolver && ((name) => (this.mayGo(name) ? secretResolver(name) : undefined));
    this.secretResolverAsync = secretResolverAsync && (async (name) => (this.mayGo(name) ? secretResolverAsync(name) : undefined));
    this.outsideKey = outsideKey && ((name) => (this.mayGo(name) ? outsideKey(name) : undefined));
  }

  private mayGo(name: string): boolean {
    const { address, variable } = this.goesTo;
    // What is no address is asked nothing.
    if (!this.names.includes(name) || this.env[name]?.trim() || !URL.canParse(address)) return true;
    const isFor = this.sources.savedFor?.(name);
    const goesTo = serverIn(address);
    if (isFor === undefined || isKeyFor(goesTo, isFor)) return true;
    const who = this.spec.displayName;
    this.keptBack ??= { name, problem: keyIsForOther({ who, isSignIn: SIGN_IN_PROVIDERS.has(this.spec.id), isFor: serversIn(isFor).join(' and '), goesTo, variable }) };
    return false;
  }

  /** For when none of the others is there either. */
  assertNoneKeptBack(): void {
    if (this.keptBack) throw new KeyForOtherServerError(this.keptBack.problem);
  }
}
