import type { PluginHookRunResult } from '@goodvibes/tools-core';

const refused = (who: string, reason: string | undefined): Error =>
  new Error(`${who} doesn't allow this.${reason ? ` Its reason: ${reason}` : ''}`);

/** A hook of the user's own, as it is named to them. */
export const hookName = (name: string | undefined): string => (name ? `Your hook "${name}"` : 'One of your hooks');

export const refusedByHook = ({ deniedBy, reason }: { readonly deniedBy?: string | undefined; readonly reason?: string | undefined }): Error =>
  refused(hookName(deniedBy), reason);

/** The plugin that refuses is the last one that was asked. */
export const refusedByPlugin = ({ reason, results }: Pick<PluginHookRunResult, 'reason' | 'results'>): Error =>
  refused(results.length > 0 ? `The plugin "${results.at(-1)!.pluginId}"` : 'A plugin', reason);
