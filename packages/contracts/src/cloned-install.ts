/** What runs by itself in an installation. The watches are those of files and those of the checks of a branch. */
export const COPIED_PARTS = ['assistant', 'schedules', 'watches', 'channels'] as const;
export type CopiedPart = (typeof COPIED_PARTS)[number];

/** An installation that was copied from one that goes on, and what came with it and runs by itself. */
export interface CopiedHome {
  /** What runs here now, so on both computers. */
  readonly running: readonly CopiedPart[];
  /** What the user has stopped here and can start again. */
  readonly stopped: readonly CopiedPart[];
  /** The user has not said yet whether what runs may do so on both. */
  readonly isOpen: boolean;
}

const NAMES: Readonly<Record<CopiedPart, string>> = { assistant: 'assistant', schedules: 'schedules', watches: 'watches', channels: 'chat listeners' };

/** One sentence, or two where only a part of it runs here. */
export function copiedHomeText({ running, stopped }: CopiedHome): string {
  const parts = COPIED_PARTS.filter((part) => [...running, ...stopped].includes(part));
  const all = new Intl.ListFormat('en').format(parts.map((part) => NAMES[part]));
  if (running.length > 0 && stopped.length > 0) {
    return `This is a copy of another installation. Of its ${all}, some run on both computers, the others are stopped here.`;
  }
  const isOne = parts.length === 1 && parts[0] === 'assistant';
  return `This is a copy of another installation, and its ${all} ${running.length > 0 ? `${isOne ? 'runs' : 'run'} on both computers` : `${isOne ? 'is' : 'are'} stopped here`}.`;
}

/** What is said once it is done, without the last full stop. */
export const COPIED_HOME_SAID = {
  stop: 'Stopped here. The other computer goes on',
  run: 'Both computers go on',
} as const;
