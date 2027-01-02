import type { ProjectRecord } from './core-records.ts';

/** Those on the user's list, with the one that is chosen already. They are offered to choose from and taken where none is named. */
export const listedProjects = (projects: readonly ProjectRecord[], chosenId?: string): readonly ProjectRecord[] => (
  projects.some(({ unlisted }) => unlisted) ? projects.filter(({ id, unlisted }) => !unlisted || id === chosenId) : projects
);
