/** What a provider needs beside its key, such as the region it is used in: what counts of it, and where that comes from. */
import type { ProviderSetting } from '@goodvibes/contracts';
import type { BuiltinProviderSpec } from './provider-catalog.ts';
import { lookupCredential, lookupCredentialAsync } from './wire-shared.ts';

type Env = Readonly<Record<string, string | undefined>>;

const inEnvironment = (env: Env, name: string): string | undefined =>
  (Object.hasOwn(env, name) ? env[name]?.trim() : undefined) || undefined;

/** What was typed in comes before a variable that other programs read as well, and that before the sign-in. */
function inForce(
  { needsToo = [] }: BuiltinProviderSpec,
  env: Env,
  entered: ReadonlyMap<string, string | undefined>,
): readonly ProviderSetting[] {
  return needsToo.map(({ key, label, help, variables, usual, problemOf }): ProviderSetting => {
    const about = { key, label, help };
    const own = entered.get(key);
    if (own) return { ...about, value: own, from: inEnvironment(env, key) ? { variable: key } : 'entered', problem: problemOf(own) };
    for (const variable of variables) {
      const value = inEnvironment(env, variable);
      if (value) return { ...about, value, from: { variable }, problem: problemOf(value) };
    }
    return usual === undefined ? about : { ...about, value: usual, from: 'usual' };
  });
}

export function readSettings(spec: BuiltinProviderSpec, env: Env, read: ((key: string) => string | undefined) | undefined): readonly ProviderSetting[] {
  return inForce(spec, env, new Map((spec.needsToo ?? []).map(({ key }) => [key, lookupCredential(key, env, read)])));
}

export async function readSettingsAsync(
  spec: BuiltinProviderSpec,
  env: Env,
  { secretResolver, secretResolverAsync }: {
    readonly secretResolver?: ((key: string) => string | undefined) | undefined;
    readonly secretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  },
): Promise<readonly ProviderSetting[]> {
  return inForce(spec, env, new Map(await Promise.all((spec.needsToo ?? []).map(
    async ({ key }) => [key, await lookupCredentialAsync(key, env, secretResolverAsync, secretResolver)] as const,
  ))));
}

export const settingOf = (settings: readonly ProviderSetting[], key: string): string | undefined =>
  settings.find((setting) => setting.key === key)?.value;
