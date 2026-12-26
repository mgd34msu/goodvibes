import { PROGRAM_NAMES } from '@goodvibes/contracts';

const NAMES: Readonly<Partial<Record<string, string>>> = { ...PROGRAM_NAMES, acp: 'ACP agent' };

/** What a program is called where it can be chosen. One that a newer service has is shown by its id. */
export const nameOfProgram = (id: string): string => NAMES[id] ?? id;

interface ProgramFound {
  readonly id: string;
  readonly installed?: boolean | undefined;
  readonly authenticated?: boolean | undefined;
  readonly signInUnknown?: boolean | undefined;
}

/** Whether a program can be used as it is, in a word or two. */
export function programState({ id, installed, authenticated, signInUnknown }: ProgramFound): string {
  if (id !== 'native' && !installed) return 'not installed';
  if (authenticated) return 'ready';
  if (signInUnknown) return 'installed';
  return id === 'native' ? 'no key yet' : 'not signed in';
}
