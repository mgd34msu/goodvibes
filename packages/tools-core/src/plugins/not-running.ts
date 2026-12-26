/** Why an installed plugin, skill, hook pack or policy pack does not run. Every screen shows these sentences as they are. */
import type { ResolvedPluginTrust } from './trust.ts';

export const UNLOADED = 'It was unloaded. It runs again when you load it, reload all plugins or start the service again.';
export const ALL_REFUSED_BY_POLICY = 'The managed policy of this computer allows no plugins.';
export const REFUSED_BY_POLICY = 'The managed policy of this computer does not allow it.';
export const FOLDER_ELSEWHERE = 'Its folder is not in the folder for installed plugins. Install it again.';

export function filesNotRead(err: unknown): string {
  return `Its files could not be read: ${err instanceof Error ? err.message : String(err)}`;
}

/** For one that may not run at all with the trust it has. */
export function notTrusted({ unappliedTier }: Pick<ResolvedPluginTrust, 'unappliedTier'>): string {
  switch (unappliedTier) {
    case 'files-changed': return 'Its files have changed since its trust was set. Set its trust again to let it run.';
    case 'moved': return 'Its folder has moved since its trust was set. Set its trust again to let it run.';
    case 'unbound': return 'Its trust was set without a record of its files. Set its trust again to let it run.';
    default: return 'It is not trusted yet. It runs once it is limited or trusted.';
  }
}
