/** The decision model as it is set: where it is, its fallbacks, and the key each of them gets. */
import {
  isAtServerOf,
  type DecisionFormat,
  type DecisionModelInput,
  type DecisionModelKey,
  type DecisionModelSettings,
  type DecisionTarget,
  type DecisionTargetInput,
  type KeyPlace,
} from '@goodvibes/contracts';
import {
  DECISION_MODEL_PROFILES,
  DEFAULT_MODEL,
  endpointKind,
  HOSTED_BASE_URL,
  isJudgmentAdapterKind,
  type JudgmentAdapterKind,
  type JudgmentEndpoint,
} from '@goodvibes/judgment';
import type { EventSink } from '@goodvibes/kernel';
import { serverKeyPart } from '@goodvibes/policy';
import { assertSafeServiceBaseUrlResolved, ONLY_TO_SAVE } from '@goodvibes/sandbox';
import type { EncryptedSecretsStore } from '@goodvibes/secrets';

/** Which servers there is a key for. */
export const DECISION_KEYS_SETTING = 'local.decision.keys';
/** Names the one key had up to 4.4, as a variable or in the store. An earlier one counts more. */
const FORMER_KEY_NAMES = ['GOODVIBES_DECISION_API_KEY', 'TYPESAFE_API_KEY'] as const;

interface VariableKey {
  readonly servers: readonly string[];
  /** The address that was a variable too: both belong together. */
  readonly setWith?: string | undefined;
}

interface KnownKeys {
  /** The servers a key was stored for. The name of a stored key may not say which one it is. */
  readonly stored: readonly string[];
  readonly variables: Readonly<Record<string, VariableKey>>;
  /** When a key with a former name was stored that has been looked at. */
  readonly seen: Readonly<Record<string, number>>;
  /** Those of them that are stored by their server as well now. */
  readonly copied: readonly string[];
  /** Where the main one was when it was last looked at. */
  readonly mainAt?: string | undefined;
}

type Stored = Readonly<Record<string, unknown>>;

const textOf = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const isRecord = (value: unknown): value is Stored => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isWebAddress = (typed: string): boolean => /^https?:\/\/[^/]/i.test(typed) && URL.canParse(typed);
const variableOf = (name: string): string | undefined => process.env[name]?.trim() || undefined;
const keyNameFor = (address: string): string => `decision.key:${serverKeyPart(address)}`;

/** The key of this variable goes to one more server. */
const withServer = (variables: KnownKeys['variables'], name: string, address: string): KnownKeys['variables'] =>
  ({ ...variables, [name]: { ...variables[name], servers: [...variables[name]?.servers ?? [], address] } });

/** What is stored for a format. Without it the address says which of the servers for decisions it is. */
const ADAPTERS: Readonly<Record<DecisionFormat, JudgmentAdapterKind | undefined>> = { decision: undefined, laya: 'laya', openai: 'openai-logprobs' };

export const adapterOf = (stored: unknown): JudgmentAdapterKind | undefined => (isJudgmentAdapterKind(stored) ? stored : undefined);
const formatOf = (stored: unknown): DecisionFormat => (stored === 'laya' ? 'laya' : stored === 'openai-logprobs' ? 'openai' : 'decision');

/** One written by hand stays as long as the address and the format do. */
function adapterFor({ address, format }: Pick<DecisionTargetInput, 'address' | 'format'>, before?: { readonly address: string; readonly adapter: unknown }): JudgmentAdapterKind | undefined {
  return before?.address === address.trim() && formatOf(before.adapter) === format ? adapterOf(before.adapter) : ADAPTERS[format];
}

/** A server the way it is asked. */
export function decisionEndpoint(
  baseURL: string,
  apiKey: string,
  adapter: JudgmentAdapterKind | undefined,
  authentication: 'bearer' | 'none' = apiKey ? 'bearer' : 'none',
): JudgmentEndpoint {
  // Laya answers with a name of its own, whichever of its models was asked.
  const responseModels = adapter === 'laya' ? DECISION_MODEL_PROFILES.find((profile) => profile.adapter === adapter)?.responseModels : undefined;
  return {
    kind: endpointKind(baseURL),
    baseURL,
    apiKey,
    authentication,
    ...(adapter !== undefined ? { adapter } : {}),
    ...(responseModels !== undefined ? { responseModels } : {}),
  };
}

/** The fallbacks as they are stored, with the fields a setting written by hand may have. */
export function storedFallbacks(sink: EventSink): readonly Stored[] {
  const stored = sink.getSetting<unknown>('decision.fallbacks', []);
  return Array.isArray(stored) ? stored.filter((one): one is Stored => isRecord(one) && textOf(one['baseUrl']) !== '') : [];
}

function usualTarget(): DecisionModelSettings['usual'] {
  return { address: variableOf('TYPESAFE_BASE_URL') ?? HOSTED_BASE_URL, model: variableOf('TYPESAFE_DEFAULT_MODEL') ?? DEFAULT_MODEL };
}

export class DecisionModel {
  constructor(
    private readonly sink: EventSink,
    private readonly secrets: EncryptedSecretsStore,
  ) {}

  settings(): DecisionModelSettings {
    const lowStakes = this.lowStakes();
    const { stored, variables } = this.known();
    const keys: readonly DecisionModelKey[] = [
      ...stored.filter((address) => this.secrets.has(keyNameFor(address))).map((address) => ({ address })),
      ...FORMER_KEY_NAMES.flatMap((variable) => (variableOf(variable) ? variables[variable]?.servers ?? [] : []).map((address) => ({ address, variable }))),
    ];
    return {
      main: { address: this.text('decision.baseUrl'), model: this.text('decision.model'), format: formatOf(this.text('decision.adapter')) },
      usual: usualTarget(),
      hosted: HOSTED_BASE_URL,
      fallbacks: storedFallbacks(this.sink).map((stored) => {
        const keyName = textOf(stored['secretKey']);
        return {
          address: textOf(stored['baseUrl']),
          model: textOf(stored['model']),
          format: formatOf(stored['adapter']),
          ...(keyName ? { keyName } : {}),
        };
      }),
      ...(lowStakes.address ? { lowStakes } : {}),
      keys,
    };
  }

  /** Where the key for the server of an address is. */
  keyFor(address: string): KeyPlace | undefined {
    if (!isWebAddress(address)) return undefined;
    const { stored, variables } = this.known();
    const isForIt = (server: string): boolean => isAtServerOf(address, server);
    const name = [address, ...stored.filter(isForIt)].map(keyNameFor).find((one) => this.secrets.has(one));
    if (name !== undefined) return { name, isVariable: false };
    const variable = FORMER_KEY_NAMES.find((one) => variableOf(one) && variables[one]?.servers.some(isForIt));
    return variable && { name: variable, isVariable: true };
  }

  /**
   * Up to 4.4 there was one key, with one of two names, for whichever address was set. It is for the servers it is
   * sent to when it is seen first, also when somebody stores one by such a name later.
   */
  adoptKeys(): void {
    const { main, usual, fallbacks, lowStakes } = this.settings();
    const address = main.address || usual.address;
    const asksHosted = [...fallbacks, ...(lowStakes ? [lowStakes] : [])]
      .some((target) => target.keyName === undefined && isAtServerOf(target.address, HOSTED_BASE_URL));
    const servers = [...new Set([address, ...(asksHosted ? [HOSTED_BASE_URL] : [])])].filter(isWebAddress);
    if (servers.length === 0) return;

    const storedAt = new Map(this.secrets.list().map(({ key, updatedAt }) => [key, updatedAt]));
    const setWith = variableOf('TYPESAFE_BASE_URL');
    const before = this.known();
    let known = before;
    let isFound = false;
    for (const name of FORMER_KEY_NAMES) {
      const isSet = variableOf(name) !== undefined;
      const variable = known.variables[name];
      if (isSet && (!variable || (setWith !== undefined && setWith !== variable.setWith))) {
        known = { ...known, variables: { ...known.variables, [name]: { servers: variable && setWith ? [setWith] : servers, setWith } } };
      }
      const at = storedAt.get(name);
      if (at !== undefined && at > (known.seen[name] ?? 0)) {
        const value = isFound || isSet ? undefined : this.secrets.get(name);
        if (value) {
          for (const server of servers) this.put(server, value);
          known = { ...known, stored: [...known.stored, ...servers], copied: [...known.copied.filter((one) => one !== name), name] };
        }
        known = { ...known, seen: { ...known.seen, [name]: at } };
      }
      isFound ||= isSet || at !== undefined;
    }
    if (known !== before) this.remember(known);
    if (isWebAddress(address)) this.followMain(address);
  }

  /** The address of the main one can also be changed outside of its form, or where GoodVibes is started: its key goes along. */
  private followMain(address: string): void {
    const { mainAt } = this.known();
    if (mainAt !== undefined && isAtServerOf(address, mainAt)) return;
    const place = mainAt === undefined || this.keyFor(address) ? undefined : this.keyFor(mainAt);
    const value = place && !place.isVariable ? this.secrets.get(place.name) : undefined;
    if (value !== undefined) this.put(address, value);
    const { stored, variables, ...known } = this.known();
    this.remember({
      ...known,
      stored: value === undefined ? stored : [...stored, address],
      variables: place?.isVariable ? withServer(variables, place.name, address) : variables,
      mainAt: new URL(address).origin,
    });
  }

  /** Call when the version before can't come back any more: it looks for its key under the former name. */
  dropFormerKeys(): void {
    const known = this.known();
    if (known.copied.length === 0) return;
    const isNamed = (name: string): boolean => this.text('embeddings.secretKey') === name
      || storedFallbacks(this.sink).some((stored) => textOf(stored['secretKey']) === name);
    const done = known.copied.filter((name) => !isNamed(name));
    for (const name of done) this.secrets.delete(name);
    this.remember({ ...known, copied: known.copied.filter((name) => !done.includes(name)) });
  }

  /** Stores the addresses with their keys in one step. Hands over the settings that changed. */
  async save(input: DecisionModelInput): Promise<ReadonlyMap<string, unknown>> {
    const { main, fallbacks, lowStakes } = input;
    const targets = [...(main ? [main] : []), ...(fallbacks ?? []), ...(lowStakes ? [lowStakes] : [])];
    await Promise.all(targets.map(({ address }) => address.trim()).filter(Boolean).map(checkAddress));
    if (fallbacks?.some(({ address }) => !address.trim())) throw new Error('A fallback has no address.');

    const changed = new Map<string, unknown>([
      ...(main ? this.targetToStore(main, 'decision.baseUrl', 'decision.model', 'decision.adapter') : []),
      ...(lowStakes ? this.targetToStore(lowStakes, 'decision.lowStakesBaseUrl', 'decision.lowStakesModel', 'decision.lowStakesAdapter') : []),
      ...(fallbacks ? [['decision.fallbacks', this.fallbacksToStore(fallbacks)]] as const : []),
    ]);
    const given = new Map<string, { readonly address: string; readonly key: string | undefined }>();
    for (const target of targets) {
      if (target.key === undefined) continue;
      const address = target.address.trim() || usualTarget().address;
      const key = target.key?.trim() || undefined;
      const other = given.get(keyNameFor(address));
      if (other && other.key !== key) throw new Error(`Two different keys were typed for ${new URL(address).host}.`);
      given.set(keyNameFor(address), { address, key });
    }
    // With another address and nothing said about the key, the one it had goes along.
    let { variables } = this.known();
    for (const { address: typed, key, keyFrom } of targets) {
      const address = typed.trim() || usualTarget().address;
      if (key !== undefined || !keyFrom || given.has(keyNameFor(address)) || this.keyFor(address)) continue;
      const place = this.keyFor(keyFrom);
      if (place?.isVariable) variables = withServer(variables, place.name, address);
      else if (place) given.set(keyNameFor(address), { address, key: this.secrets.get(place.name) });
    }

    const before = new Map<string, string | undefined>();
    try {
      let { stored } = this.known();
      for (const { address, key } of given.values()) {
        const names = [address, ...stored.filter((server) => isAtServerOf(address, server))].map(keyNameFor);
        for (const name of new Set(names)) if (!before.has(name)) before.set(name, this.secrets.get(name));
        stored = stored.filter((server) => !isAtServerOf(address, server));
        for (const name of new Set(names)) if (this.secrets.has(name)) this.secrets.delete(name);
        if (key === undefined) continue;
        this.put(address, key);
        stored = [...stored, address];
      }
      this.sink.db.transaction(() => {
        for (const [setting, value] of changed) this.sink.setSetting(setting, value);
        const mainAt = main && (main.address.trim() || usualTarget().address);
        this.remember({ ...this.known(), stored, variables, ...(mainAt && isWebAddress(mainAt) ? { mainAt: new URL(mainAt).origin } : {}) });
      })();
    } catch (error) {
      for (const [name, value] of before) {
        if (value !== undefined) this.secrets.set(name, value, 'daemon-needed');
        else if (this.secrets.has(name)) this.secrets.delete(name);
      }
      throw error;
    }
    return changed;
  }

  /** What would be asked for a target as it is typed, without storing it. */
  toAsk({ address, model, format }: DecisionTargetInput): { readonly address: string; readonly model: string; readonly adapter: JudgmentAdapterKind | undefined } {
    const usual = usualTarget();
    const before = [
      { address: this.text('decision.baseUrl'), adapter: this.text('decision.adapter') },
      { address: this.text('decision.lowStakesBaseUrl'), adapter: this.text('decision.lowStakesAdapter') },
      ...storedFallbacks(this.sink).map((stored) => ({ address: textOf(stored['baseUrl']), adapter: stored['adapter'] })),
    ].find((one) => one.address === address.trim());
    return { address: address.trim() || usual.address, model: model.trim() || usual.model, adapter: adapterFor({ address, format }, before) };
  }

  private targetToStore(target: DecisionTargetInput, address: string, model: string, adapter: string): ReadonlyArray<readonly [setting: string, value: unknown]> {
    const kept = adapterFor(target, { address: this.text(address), adapter: this.text(adapter) });
    return [[address, target.address.trim()], [model, target.model.trim()], [adapter, kept ?? null]];
  }

  /** What the form doesn't show of a fallback stays, as long as it is the same one. */
  private fallbacksToStore(wanted: readonly DecisionTargetInput[]): readonly Stored[] {
    const before = [...storedFallbacks(this.sink)];
    return wanted.map((target) => {
      const { address, model, key, keyFrom } = target;
      const at = [address.trim(), keyFrom].map((place) => before.findIndex((one) => textOf(one['baseUrl']) === place)).find((found) => found >= 0);
      const [same] = at === undefined ? [] : before.splice(at, 1);
      const { secretKey, authentication, adapter: known, model: _, ...others }: Stored = same ?? {};
      const adapter = adapterFor(target, same && { address: textOf(same['baseUrl']), adapter: known });
      return {
        ...others,
        ...(key === undefined && secretKey !== undefined ? { secretKey } : {}),
        ...(key === undefined && authentication !== undefined ? { authentication } : {}),
        ...(adapter !== undefined ? { adapter } : {}),
        baseUrl: address.trim(),
        ...(model.trim() ? { model: model.trim() } : {}),
      };
    });
  }

  private put(address: string, key: string): void {
    this.secrets.set(`decision.key:${serverKeyPart(address)}`, key, 'daemon-needed');
  }

  private known(): KnownKeys {
    const saved = this.sink.getSetting<unknown>(DECISION_KEYS_SETTING, null);
    const { stored = [], variables = {}, seen = {}, copied = [], mainAt } = (isRecord(saved) ? saved : {}) as Partial<KnownKeys>;
    return { stored, variables, seen, copied, mainAt };
  }

  private remember({ stored, ...known }: KnownKeys): void {
    this.sink.setSetting(DECISION_KEYS_SETTING, { ...known, stored: [...new Set(stored.map((address) => new URL(address).origin))] });
  }

  private lowStakes(): DecisionTarget {
    return { address: this.text('decision.lowStakesBaseUrl'), model: this.text('decision.lowStakesModel'), format: formatOf(this.text('decision.lowStakesAdapter')) };
  }

  private text(setting: string): string {
    return textOf(this.sink.getSetting<unknown>(setting, null));
  }
}

/** A name that nobody knows at the moment is no reason to refuse the address: each question looks it up and checks it again. */
export async function checkAddress(address: string): Promise<void> {
  if (!isWebAddress(address) || new URL(address).search || new URL(address).hash) throw new Error(`"${address}" is not a web address. Example: http://localhost:8080`);
  await assertSafeServiceBaseUrlResolved(address, 'the address of the decision model', ONLY_TO_SAVE);
}
