/* What commands can't read, or can't write to. A link that a command has put into a repository must not get them there through GoodVibes. */
import { canCommandsWriteTo, hasOsContainmentBackend, isPathAtOrInside, isV4GoodVibesWorktreePath, placesClosedToCommands } from '@goodvibes/sandbox';

let closed: { readonly at: number; readonly places: readonly string[] } | undefined;

/** To find that out takes as long as a short run of Git, and one checkpoint makes ten of them. */
export function closedPlaces(): readonly string[] {
  if (!closed || Math.abs(Date.now() - closed.at) > 1000) closed = { at: Date.now(), places: placesClosedToCommands() };
  return closed.places;
}

/** Whether commands can't read this, given by its real path. Without a sandbox they can read everything. */
export const isClosed = (path: string): boolean =>
  hasOsContainmentBackend() && closedPlaces().some((place) => isPathAtOrInside(path, place)) && !isV4GoodVibesWorktreePath(path);

/** Whether commands can change all that is in this, given by its real path. */
export const isOpenToChanges = (path: string): boolean => !hasOsContainmentBackend() || canCommandsWriteTo(path);
