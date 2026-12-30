import { DRIVER_IDS, PROGRAM_NAMES, type DriverId } from '@goodvibes/contracts';

const NAMES: Readonly<Partial<Record<string, string>>> = { ...PROGRAM_NAMES, acp: 'ACP agent' };

/** What a program is called where it can be chosen. One that a newer service has is shown by its id. */
export const nameOfProgram = (id: string): string => NAMES[id] ?? id;

interface ProgramFound {
  readonly id: string;
  readonly installed?: boolean | undefined;
  readonly authenticated?: boolean | undefined;
  readonly signInUnknown?: boolean | undefined;
}

const isAbsent = ({ id, installed }: ProgramFound): boolean => id !== 'native' && !installed;

/** What a program still needs before it can be used, in a word or two. Nothing for one that can be used as it is. */
export function programState(program: ProgramFound): string | undefined {
  const { id, authenticated, signInUnknown } = program;
  if (isAbsent(program)) return 'not installed';
  if (authenticated || signInUnknown) return undefined;
  return id === 'native' ? 'no key yet' : 'not signed in';
}

/** Whether a program is known not to be on the computer of GoodVibes. Nothing is known until the service has looked for them. */
export const isNotInstalled = (programs: readonly ProgramFound[], id: string): boolean =>
  programs.some((program) => program.id === id && isAbsent(program));

/** What a list to choose from says of a program. With `mayWorkElsewhere` only what this computer lacks: the other machine can have it. */
export function stateInList(programs: readonly ProgramFound[], id: string, mayWorkElsewhere = false): string | undefined {
  if (mayWorkElsewhere) return isNotInstalled(programs, id) ? 'not installed here' : undefined;
  const program = programs.find((found) => found.id === id);
  return program && programState(program);
}

/** The same with the name of the program before it. */
export function programInList(programs: readonly ProgramFound[], id: string, mayWorkElsewhere = false): string {
  const state = stateInList(programs, id, mayWorkElsewhere);
  return state === undefined ? nameOfProgram(id) : `${nameOfProgram(id)} (${state})`;
}

/** Whose name or id a typed text is. */
export const programCalled = (typed: string): DriverId | undefined => {
  const wanted = typed.trim().toLowerCase();
  return DRIVER_IDS.find((id) => id === wanted || nameOfProgram(id).toLowerCase() === wanted);
};

/** Said when a chat has got this program. */
export function chatNowUses(programs: readonly ProgramFound[], id: string): string {
  const isAcp = id === 'acp';
  const absent = `, ${isAcp ? 'and none is' : 'which is not'} installed on the computer of GoodVibes`;
  return `This chat now uses ${isAcp ? 'an ACP agent' : nameOfProgram(id)}${isNotInstalled(programs, id) ? absent : ''}`;
}

/** Said when something is to begin with a program that isn't there. */
export const notInstalled = (id: string): string =>
  `${id === 'acp' ? 'No ACP agent is installed' : `${nameOfProgram(id)} is not installed`}. Choose another program.`;
