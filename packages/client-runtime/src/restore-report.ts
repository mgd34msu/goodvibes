/** What every call that puts files back answers about the files it did not touch although something is known of them. */
export interface RestoreAnswer {
  /** Repositories inside the project, and files in them. */
  readonly leftAlone?: readonly string[] | undefined;
  /** What the checkpoint does not hold and that can have been there all the same. */
  readonly notRemoved?: readonly string[] | undefined;
  /** What no checkpoint holds, because GoodVibes can't read it or commands must not. */
  readonly unreadable?: readonly string[] | undefined;
  /** The other folders of the chat whose checkpoint Git no longer has. */
  readonly gone?: readonly string[] | undefined;
  /** Why only the files went back and not the chat, in a sentence without its period. */
  readonly onlyFiles?: string | undefined;
}

const named = (paths: readonly string[]): string =>
  `${paths.slice(0, 5).join(', ')}${paths.length > 5 ? ` and ${paths.length - 5} more` : ''}`;

/** Says what a rewind left alone, and why. Empty for nothing. */
export function describeLeftAlone({ leftAlone = [], notRemoved = [], unreadable = [], gone = [], onlyFiles }: RestoreAnswer = {}): string {
  return [
    ...(onlyFiles ? [onlyFiles] : []),
    ...(gone.length > 0 ? [`Left as they are, since Git no longer has their checkpoint: ${named(gone)}`] : []),
    ...(unreadable.length > 0 ? [`Left as they are, since GoodVibes can't read them or commands must not: ${named(unreadable)}`] : []),
    ...(leftAlone.length > 0 ? [`Left alone, as part of another repository: ${named(leftAlone)}`] : []),
    ...(notRemoved.length > 0 ? [`Not removed, since the checkpoint can't tell whether they were there: ${named(notRemoved)}`] : []),
  ].join('. ');
}
