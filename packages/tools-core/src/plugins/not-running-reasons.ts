/** Why an installed plugin, skill, hook pack or policy pack does not run. Every screen shows these sentences as they are. */
import { runsOnce } from '@goodvibes/contracts';
import type { BundleManifestV1 } from './bundles.ts';
import type { ResolvedPluginTrust } from './trust.ts';

const asSentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);

export const UNLOADED = 'It was stopped. It runs again when you load it, load all plugins again or start the service again.';
export const SAVING = 'It was stopped, and is still saving what it wants to keep.';
export const ALL_REFUSED_BY_POLICY = 'The managed policy of this computer does not allow any plugins.';
export const REFUSED_BY_POLICY = 'The managed policy of this computer does not allow it.';
export const FOLDER_ELSEWHERE = 'Its folder is not in the folder for installed plugins. Install it again.';

export function filesNotRead(err: unknown): string {
  return `Its files could not be read: ${err instanceof Error ? err.message : String(err)}`;
}

/** For one whose folder now holds something else than was installed. */
export function isSomethingElse({ kind, id }: { readonly kind: string; readonly id: string }): string {
  return `Its goodvibes-bundle.json now says that it is the ${kind} "${id}". Install it again.`;
}

/** For a new version that waits until the one before it has ended. */
export const OLDER_SAVES = 'It begins when the version before it has saved what it wants to keep.';
/** For one that ended for its new version, which was stopped then. */
export const SAVES_FIRST = 'It goes on running when it has saved what it wants to keep.';
export const STOPPED_STARTING = 'It was stopped while it was starting.';
export const WAITS_FOR_ANSWER = 'It asks you something before it begins, and waits for your answer.';
export const oldOneRuns = (why: string): string => `The new version did not start, so the one before it goes on running: ${asSentence(why)}`;
export const noneRuns = (why: string, whyNotOlder: string): string =>
  `The new version did not start: ${asSentence(why)} The one before it did not start again: ${asSentence(whyNotOlder)}`;

/** For one that may not run at all with the trust it has. */
export function notTrusted({ unappliedTier }: Pick<ResolvedPluginTrust, 'unappliedTier'>, { capabilities }: BundleManifestV1): string {
  switch (unappliedTier) {
    case 'files-changed': return 'Its files have changed since its trust was set. Set its trust again to let it run.';
    case 'moved': return 'Its folder has moved since its trust was set. Set its trust again to let it run.';
    case 'unbound': return 'Its trust was set without a record of its files. Set its trust again to let it run.';
    default: return `It is not trusted yet. ${runsOnce(capabilities.runtime)}`;
  }
}

/** Whether `id` names the one that is kept as `key` (`plugin:notes`). Without a kind in front it names all of that name. */
export const isNamed = (key: string, id: string): boolean => key === id || key.endsWith(`:${id}`);
