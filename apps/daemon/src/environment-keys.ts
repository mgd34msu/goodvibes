/** Which keys are taken from the environment GoodVibes was started with, whatever is stored under their names. */
import type { NativeAgentDriver } from '@goodvibes/driver-native';
import type { GitHubForgeService } from '@goodvibes/forge-github';
import type { EventSink } from '@goodvibes/kernel';
import { SEARCH_KEYS } from '@goodvibes/tools-core';
import { storedFallbacks } from './decision-model.ts';
import type { DaemonPluginHost } from './plugin-loader.ts';

interface KeyReaders {
  readonly nativeDriver: Pick<NativeAgentDriver, 'keyNames'> | undefined;
  readonly pluginHost: Pick<DaemonPluginHost, 'providerKeyNames'>;
  readonly github: Pick<GitHubForgeService, 'variableInUse'>;
  readonly sink: EventSink;
}

export const isInEnvironment = (name: string): boolean => Object.hasOwn(process.env, name) && Boolean(process.env[name]?.trim());

/**
 * Those read with `secrets.resolveRef(name)`, which takes a variable first. For GitLab, mail, the messengers, speech and
 * all the others the stored one counts, so they are not here.
 */
export function namesInEnvironment({ nativeDriver, pluginHost, github, sink }: KeyReaders): readonly string[] {
  const names = new Set<unknown>([
    ...(nativeDriver?.keyNames() ?? []),
    ...pluginHost.providerKeyNames(),
    ...storedFallbacks(sink).map((fallback) => fallback['secretKey']),
    ...SEARCH_KEYS,
    'EMBEDDINGS_API_KEY',
    'GITHUB_WEBHOOK_SECRET',
  ]);
  const ofGitHub = github.variableInUse();
  return [
    ...[...names].flatMap((name) => (typeof name === 'string' && isInEnvironment(name) ? [name] : [])),
    ...(ofGitHub ? [ofGitHub] : []),
  ];
}
