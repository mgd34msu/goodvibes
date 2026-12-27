/**
 * What was found out while one command is judged, above all where the links in a path lead. The same few folders come up in every
 * line and in every check, and each look at the disk takes longer than the rest of the work on that line.
 */
export class Memory extends Map<string, Map<string, unknown>> {
  /** Set while everything else stands still for the work on the command, which then has to break off when it takes long. */
  isInHaste = false;
}

let memory: Memory | undefined;

export const isInHaste = (): boolean => memory?.isInHaste === true;

/** What is found out in `run` is known until `run` is over. Work that is done in several steps hands in the same memory each time. */
export function remembering<T>(run: () => T, own: Memory = memory ?? new Memory()): T {
  const before = memory;
  memory = own;
  try {
    return run();
  } finally {
    memory = before;
  }
}

/** `question` and `about` together have to name what is asked completely. An error isn't kept. */
export function remembered<T>(question: string, about: string, find: () => T): T {
  if (!memory) return find();
  const answers = memory.get(question) ?? new Map<string, unknown>();
  if (answers.size === 0) memory.set(question, answers);
  const known = answers.get(about);
  if (known !== undefined) return known as T;
  const found = find();
  answers.set(about, found);
  return found;
}
