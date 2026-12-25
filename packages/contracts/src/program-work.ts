const MAX_NAMED_WORK = 3;

/** The first names of a program's background work and how many more there are; empty when it gave none. */
export function nameProgramWork(work: readonly string[]): string {
  const more = work.length - MAX_NAMED_WORK;
  return work.slice(0, MAX_NAMED_WORK).join(', ') + (more > 0 ? ` and ${more} more` : '');
}
