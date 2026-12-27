/**
 * Commands may write in the folder around a project, so they could put a link in the place of the project's folder.
 * GoodVibes itself is in no sandbox: it would read and write wherever that link leads. So of every folder the user has
 * added it is known where it led then, and it is only used where it leads there still, or to a place that is open to
 * commands anyway.
 */
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { otherBrowserFolders } from './browser-profiles.ts';
import {
  browsersToCome,
  closedInHome,
  collectRelocatedSensitiveEnvPaths,
  HARNESS_PROFILES,
  isPathAtOrInside,
  isPathEqual,
  isPathStrictlyInside,
  listGoodVibesProductHomes,
  movedProfiles,
  realPathsOf,
  resolveRealOrParent,
} from './paths.ts';
import { runLaterPlaces } from './run-later.ts';
import { foldersOfPerson } from './session-folder.ts';

export interface ProjectPlaces {
  /** The folders the user has added, each with the place it led to then. */
  readonly led: ReadonlyMap<string, string>;
  /** The folder with the worktrees that GoodVibes has made. */
  readonly worktrees: string;
  /** False while the commands of GoodVibes' own agent run without a sandbox: they can write wherever a link leads. */
  readonly isAgentContained: () => boolean;
}

const known = new Set<ProjectPlaces>();

/** The service calls this at its start. The answer takes it back. */
export function useProjectPlaces(places: ProjectPlaces): () => void {
  known.add(places);
  return () => { known.delete(places); };
}

/** What is known of the places just now, to hand it on to a thread. */
export type PlacesNow = readonly (Omit<ProjectPlaces, 'isAgentContained'> & { readonly isAgentContained: boolean })[];

export const projectPlacesNow = (): PlacesNow =>
  [...known].map(({ led, worktrees, isAgentContained }) => ({ led, worktrees, isAgentContained: isAgentContained() }));

/** For a thread, which knows of no places itself. They take the place of those it was told before. */
export function takeProjectPlaces(places: PlacesNow): void {
  known.clear();
  for (const { led, worktrees, isAgentContained } of places) known.add({ led, worktrees, isAgentContained: () => isAgentContained });
}

/** The folders that the user has added, by the paths they are known by and where they led then. */
export const addedFolders = (): readonly string[] => [...known].flatMap(({ led }) => [...led].flat());

function realHomeFolder(): string {
  const home = process.env['HOME']?.trim() || homedir();
  return home ? resolveRealOrParent(home) : '';
}

const alsoReal = (paths: readonly string[]): readonly string[] => [...new Set([...paths, ...realPathsOf(paths)])];

/** `butProfiles`: see `canCommandsWriteTo`. */
function closedPlaces(realHome: string, butProfiles = false): readonly string[] {
  return alsoReal([
    ...(realHome ? closedInHome(realHome).filter((sub) => !butProfiles || sub !== HARNESS_PROFILES).map((sub) => join(realHome, sub)) : []),
    ...listGoodVibesProductHomes(realHome),
    ...[...collectRelocatedSensitiveEnvPaths(realHome), ...(butProfiles ? [] : movedProfiles(realHome)), ...otherBrowserFolders(realHome, [])].map(({ path }) => path),
  ]);
}

/** What no command can read, by the paths these places are known by and by their real ones. */
export function placesClosedToCommands(realHome = realHomeFolder()): readonly string[] {
  return closedPlaces(realHome);
}

/**
 * Whether a command of a session may write to everything in this folder, or to this file. It is given by its real path.
 * `butProfiles`: apart from what GoodVibes keeps for other programs. The person may have moved that there with a link.
 */
export function canCommandsWriteTo(folder: string, { butProfiles = false }: { readonly butProfiles?: boolean } = {}): boolean {
  const realHome = realHomeFolder();
  if (!foldersOfPerson(realHome).some((open) => isPathAtOrInside(folder, open))) return false;
  const system = process.platform === 'darwin' ? 'macos' : 'linux';
  const closed = [
    ...closedPlaces(realHome, butProfiles),
    ...browsersToCome(realHome, system),
    ...alsoReal(runLaterPlaces(realHome, system).map(({ path }) => path)),
  ];
  return !closed.some((place) => isPathAtOrInside(folder, place) || isPathAtOrInside(place, folder));
}

/** The folder of the user's that this one is or lies in, and where it led when it was added. Without `added`: a worktree. */
function addedFolder({ led, worktrees }: ProjectPlaces, folder: string): { readonly added?: string; readonly place: string; readonly then: string } | undefined {
  let found: { readonly added?: string; readonly place: string; readonly then: string } | undefined;
  for (const [added, then] of led) {
    for (const place of [added, then]) {
      if (place.length > (found?.place.length ?? 0) && isPathAtOrInside(folder, place)) found = { added, place, then };
    }
  }
  const realWorktrees = resolveRealOrParent(worktrees);
  for (const all of [worktrees, realWorktrees]) {
    if (!isPathStrictlyInside(folder, all)) continue;
    const name = relative(all, folder).split('/')[0] ?? '';
    const place = join(all, name);
    if (place.length > (found?.place.length ?? 0)) found = { place, then: join(realWorktrees, name) };
  }
  return found;
}

/**
 * Why nothing may be done in a folder of the user's: it leads somewhere else than when it was added. `real`: where it leads.
 * `isContained`: whether what is done in it is done for a program in a sandbox; without it, as GoodVibes' own agent is.
 */
export function whyNotThere(folder: string, real: string, isContained?: boolean): Error | undefined {
  if (known.size === 0 || isPathEqual(resolve(folder), real)) return undefined;
  for (const places of known) {
    // Asked for every file of a search: mostly it is the project itself, which leads where it led.
    const itself = places.led.get(resolve(folder));
    if (itself !== undefined && isPathAtOrInside(real, itself)) continue;
    const found = addedFolder(places, resolve(folder));
    if (!found || isPathAtOrInside(real, found.then)) continue;
    const { added, place, then } = found;
    const inside = relative(place, resolve(folder));
    // A link inside the project, and not the project itself, leads there. Asked from where the project was, so that it can't
    // be exchanged in between.
    if (added !== undefined && inside && isPathEqual(resolveRealOrParent(join(then, inside)), real)) continue;
    const isOpen = !real.split('/').includes('.git') && canCommandsWriteTo(real);
    if (isOpen || !(isContained ?? places.isAgentContained())) continue;
    if (added === undefined) {
      return new Error(`"${resolve(folder)}" is in a worktree that GoodVibes has made, but a link in it leads to "${real}" now. A command may have put it there, so nothing is read, changed or started there. Delete the link, or go on in a new chat.`);
    }
    return new Error(
      `"${added}" leads to "${real}" now, ${added === then ? 'through a link that was not there when it was added' : `and it led to "${then}" when it was added`}. A command may have changed that, so nothing is read, changed or started there. If it is right, add the folder again as a project (in a terminal: goodvibes trust "${added}"), and GoodVibes uses the new place.`,
    );
  }
  return undefined;
}

/** Throws when nothing may be done in this folder, see `whyNotThere`. */
export function assertLeadsWhereAdded(folder: string, real: string, isContained?: boolean): void {
  const why = whyNotThere(folder, real, isContained);
  if (why) throw why;
}
