import { mkdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { discardFolder, removeSessionFolder, sessionFolder } from '@goodvibes/sandbox';

/** The bundles that can start commands. */
export type CommandBundleKind = 'plugin' | 'hook-pack';

const homeOf = (dataDir: string, kind: string, id: string): string =>
  join(dataDir, 'plugin-homes', encodeURIComponent(`${kind}-${id}`).replaceAll('.', '%2E'));

/**
 * What the commands of a plugin or hook pack write to outside their project: a home folder of their own, which goes with
 * the plugin, and `/tmp`, which lasts until GoodVibes starts again.
 */
export function pluginFolders(
  ecosystemDir: string | undefined,
  kind: CommandBundleKind,
  id: string,
): { readonly homeFolder?: string; readonly sessionFolder?: string } {
  if (!ecosystemDir) return {};
  const dataDir = dirname(ecosystemDir);
  const home = homeOf(dataDir, kind, id);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const folder = sessionFolder(`${kind}:${id}`, dataDir);
  if (!folder) throw new Error(`Could not make the temporary folder of "${id}".`);
  return { homeFolder: realpathSync(home), sessionFolder: folder };
}

/** Deletes them when the bundle is removed. */
export async function removePluginFolders(dataDir: string, kind: string, id: string): Promise<void> {
  await Promise.all([discardFolder(homeOf(dataDir, kind, id), dataDir), removeSessionFolder(`${kind}:${id}`, dataDir)]);
}
