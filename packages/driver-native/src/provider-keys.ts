/** Where the keys of the providers are read, and which servers the providers are asked at. */
import type { OutsideKey } from '@goodvibes/contracts';
import type { BuiltinProviderSpec } from './provider-catalog.ts';

type Env = Readonly<Record<string, string | undefined>>;

export const AWS_KEYS = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'] as const;

export interface KeySources {
  readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  readonly secretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  /** What is known of a key that another password manager keeps. A list doesn't wait for that one. */
  readonly outsideKey?: ((name: string) => OutsideKey | undefined) | undefined;
}

/** The address that is set for a provider where GoodVibes was started. */
export function addressSet({ baseUrlEnv, altBaseUrlEnv }: Pick<BuiltinProviderSpec, 'baseUrlEnv' | 'altBaseUrlEnv'>, env: Env): string | undefined {
  for (const variable of [baseUrlEnv, altBaseUrlEnv]) {
    const address = variable !== undefined && Object.hasOwn(env, variable) ? env[variable]?.trim() : undefined;
    if (address) return address;
  }
  return undefined;
}

export const addressOf = (spec: BuiltinProviderSpec, env: Env): string => addressSet(spec, env) ?? spec.defaultBaseUrl;
