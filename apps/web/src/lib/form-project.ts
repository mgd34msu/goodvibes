/** The project that something new belongs to while it is being filled in on a page. */
import { useLayoutEffect } from 'react';
import { projectsToChoose } from '@goodvibes/client-runtime';
import type { ProjectRecord } from '@goodvibes/contracts';
import { usePlaceState } from './page-state.ts';

/**
 * It is the open one, `open`, until something is typed. From then on it stays the same, also when a chat of another project is
 * opened before the form is sent. `choose` is for one that is picked by hand, and that stays until `onSent`.
 */
export function useProjectOfForm<T>(name: string, open: T, isBegun: boolean): readonly [project: T, choose: (project: T) => void, onSent: () => void] {
  const [{ project, isChosen }, keep] = usePlaceState<{ readonly project: T; readonly isChosen: boolean }>(name, { project: open, isChosen: false });
  // Also when the page is opened again
  useLayoutEffect(() => {
    if (!isBegun && !isChosen) keep((now) => (now.project === open ? now : { project: open, isChosen: false }));
  }, [open]);
  return [
    project ?? open,
    (chosen) => keep({ project: chosen, isChosen: true }),
    () => keep((now) => ({ ...now, isChosen: false })),
  ];
}

/** Where something new can go. */
export interface FormPlace {
  /** That of the project, or the folder when it isn't the one of a project. */
  readonly id: string;
  readonly text: string;
  /** Missing for a folder that is of none. */
  readonly projectId: string | undefined;
  readonly folder: string;
}

/** The projects of the list, and those of `chosen`, by their ID or folder. */
export function projectPlaces(projects: readonly ProjectRecord[], ...chosen: readonly (string | undefined)[]): readonly FormPlace[] {
  const offered = projectsToChoose(projects, ...chosen);
  const counts = new Map<string, number>();
  for (const { name } of offered) counts.set(name, (counts.get(name) ?? 0) + 1);
  return offered.map(({ id, name, path }) => ({ id, text: counts.get(name) === 1 ? `In ${name}` : `In ${name} (${path})`, projectId: id, folder: path }));
}

/** With the worktrees that chats work in and that are meant here. */
export function folderPlaces(projects: readonly ProjectRecord[], meant: readonly (Pick<FormPlace, 'projectId' | 'folder'> | undefined)[]): readonly FormPlace[] {
  const places = [...projectPlaces(projects, ...meant.map((place) => place?.folder))];
  for (const place of meant) {
    if (!place || places.some(({ folder }) => folder === place.folder)) continue;
    const project = projects.find(({ id }) => id === place.projectId)?.name;
    const name = place.folder.split(/[\\/]/).findLast(Boolean) ?? place.folder;
    places.push({ ...place, id: place.folder, text: project === undefined ? `In ${name}` : `In ${project}, worktree ${name}` });
  }
  return places;
}
