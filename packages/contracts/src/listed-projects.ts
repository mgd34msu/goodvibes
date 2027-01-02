import type { ProjectRecord } from './core-records.ts';

/** Those on the user's list, with the one that is chosen already. They are offered to choose from and taken where none is named. */
export const listedProjects = (projects: readonly ProjectRecord[], chosenId?: string): readonly ProjectRecord[] => (
  projects.some(({ unlisted }) => unlisted) ? projects.filter(({ id, unlisted }) => !unlisted || id === chosenId) : projects
);

/** For what names no project and can't add one: with none on the list it goes on in those that are off it. */
export function projectsToWorkIn(projects: readonly ProjectRecord[]): readonly ProjectRecord[] {
  const listed = listedProjects(projects);
  return listed.length > 0 ? listed : projects;
}
