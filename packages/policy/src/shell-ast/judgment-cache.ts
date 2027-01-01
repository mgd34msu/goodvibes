/**
 * What was found out while one command is judged, above all where the links in a path lead. The same few folders come up in every
 * line and in every check, and each look at the disk takes longer than the rest of the work on that line.
 */
export class Memory extends Map<string, Map<string, unknown>> {
  /** Set while everything else stands still for the work on the command, which then has to break off when it takes long. */
  isInHaste = false;
  /** Something on the disk was looked at past `lookAtDisk`, so nobody can tell later whether that is still the same. */
  hasLookedPast = false;
  private before: Memory | undefined;

  /** For the next command. It often starts the same scripts, and how those are read doesn't have to be found out again. */
  forNext(): Memory {
    const next = new Memory();
    this.before = undefined;
    next.before = this;
    return next;
  }

  /** What the command before this one found out about the same text. */
  fromBefore(question: string, about: string): unknown {
    return this.before && OF_A_TEXT_RE.test(question) ? this.before.get(question)?.get(about) : undefined;
  }
}

/** The answers to these follow from the text alone, whatever is around it or on the disk. */
const OF_A_TEXT_RE = /^(?:tree|tokens|other readings)(?: |$)/;

let memory: Memory | undefined;

export const isInHaste = (): boolean => memory?.isInHaste === true;

/** For each look at the disk that can come up in a check and isn't one of `lookAtDisk`. */
export function noteLookPast(): void {
  if (memory) memory.hasLookedPast = true;
}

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
  const found = (memory.fromBefore(question, about) as T | undefined) ?? find();
  answers.set(about, found);
  return found;
}
