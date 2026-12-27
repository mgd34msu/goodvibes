/** A branch that Git says it has pushed. */
export interface PrintedPush {
  /** Where to. Git leaves out the name and the password in it. */
  readonly address: string;
  /** As the remote calls it. */
  readonly branch: string;
  /** The beginning of the commit it is at since then. Git doesn't print that of a new branch. */
  readonly commit?: string | undefined;
}

/** Not only at the beginning of a line, since a program may put a word of its own before what a command wrote. */
const GOES_TO = /(?:^|\s)To (\S+)$/;
/** Such as ` * [new branch]      main -> main` or ` + 1a2b3c4...5d6e7f8 main -> main (forced update)`. */
const BRANCH_SENT = /^(?:\* \[new branch\]|(?:\+ )?[0-9a-f]+\.{2,3}([0-9a-f]+)) +\S+ -> (?!refs\/)(\S+)(?: \(.+\))?$/;
/** Also one that was refused or deleted, and a tag. */
const ANY_SENT = /^(?:[*+!=-] |[0-9a-f]+\.\.)/;

/** The branches that Git says it has pushed. It prints the same when it was only to try it. */
export function readPrintedPushes(output: string): readonly PrintedPush[] {
  if (!output.includes(' -> ')) return [];
  const found = new Map<string, PrintedPush>();
  let address: string | undefined;
  for (const line of Bun.stripANSI(output).split('\n')) {
    const text = line.trim();
    const to = GOES_TO.exec(text)?.[1];
    if (to === undefined && ANY_SENT.test(text)) {
      const [, commit, branch] = BRANCH_SENT.exec(text) ?? [];
      if (address !== undefined && branch !== undefined) found.set(`${address} ${branch}`, { address, branch, commit });
    } else {
      address = to;
    }
  }
  return [...found.values()];
}
