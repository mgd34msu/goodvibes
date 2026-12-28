/** What the next Python script of a chat is told when the variables of the ones before it are gone. */
import type { ChatMemory } from '../chat-memory.ts';

const WHY_GONE = {
  /** Kept as soon as there are variables, since nobody can say it once the computer has gone off. */
  restart: 'GoodVibes was started again',
  memory: 'the memory of this computer was running out',
  folders: 'the folders of this chat have changed',
  rights: 'what this chat may do has changed',
  stopped: 'one of them was stopped',
  ended: 'their Python program has ended',
  rewound: 'the chat was taken back to an earlier message',
  branch: 'the chat goes on from another branch',
  copied: 'they stayed in the chat that this one is a copy of',
  moved: 'they do not go along when a chat is moved or saved',
} as const;
export type WhyGone = keyof typeof WHY_GONE;

/** A chat has two Python programs, as one that was started without the network can't get it later. */
export type PythonProgram = 'online' | 'offline';

const NAME = 'variables';
const reasonOf = (kept: string): string => (Object.hasOwn(WHY_GONE, kept) ? WHY_GONE[kept as WhyGone] : WHY_GONE.restart);

/** For a chat whose other program still has some: `scripts` is how many have run since that one had all of them. */
export function partlyGone(why: WhyGone, scripts: number | undefined): string {
  if (scripts === undefined) return `[Some variables of earlier Python scripts are gone, because ${WHY_GONE[why]}.]`;
  return `[The variables are as they were before the last ${scripts === 1 ? 'Python script' : `${scripts} Python scripts`}, because ${WHY_GONE[why]}.]`;
}

/** The same for the script that was running then. */
export function partlyGoneNow(scripts: number | undefined): string {
  if (scripts === undefined) return 'Some variables of this Python session are gone.';
  return `The variables of this Python session are as they were before ${scripts === 1 ? 'this script' : `its last ${scripts} scripts`}.`;
}

const inWords = new Intl.ListFormat('en-US', { type: 'conjunction' });
const ofEarlier = (names: readonly string[] | undefined): string => `${names ? inWords.format(names.map((name) => `\`${name}\``)) : 'the variables'} of the earlier scripts`;

/** `names` are the variables that had to stay where they are. None: a thread is still working on them. Undefined: all of them. */
export function ranWithoutNetwork(names: readonly string[] | undefined): string {
  const why = names?.length === 0
    ? 'a thread of an earlier script without access is still working on its variables'
    : `${ofEarlier(names)} without access can't be passed on to one with access`;
  return `[This script ran without access to the network, because ${why}.]`;
}

/** `names` are the variables that a script uses and doesn't have. Undefined: all of them. `from`: the program that has them. */
export function notPassedOn(names: readonly string[] | undefined, from: PythonProgram): string[] {
  if (names?.length === 0) return [];
  const [had, has] = from === 'online' ? ['with', 'without'] : ['without', 'with'];
  return [`[This script does not have ${ofEarlier(names)} ${had} access to the network, because ${names?.length === 1 ? 'it' : 'they'} can't be passed on to one ${has} access.]`];
}

/** Whether a chat has variables is kept, so that the next script hears of it whatever has ended them. */
export class PythonVariables {
  constructor(private readonly memory: ChatMemory) {}

  /** Before a script runs. `areThere`: a program of the chat still has the variables. */
  scriptBegins(sessionId: string, areThere: boolean): string[] {
    try {
      const kept = this.memory.list(sessionId, 'python');
      if (areThere && kept.length > 0) return [];
      this.memory.keep(sessionId, 'python', [
        ...kept.map(({ name }) => ({ name, value: undefined })),
        { name: NAME, value: 'restart' satisfies WhyGone },
      ]);
      return kept.slice(0, 1).map(({ value }) => `[The variables of earlier Python scripts are gone, because ${reasonOf(value)}.]`);
    } catch {
      // The script runs all the same.
      return [];
    }
  }

  gone(sessionId: string, why: WhyGone): void {
    this.keep(sessionId, why);
  }

  /** The script that ran then has said so in its own result. */
  goneAsSaid(sessionId: string): void {
    this.keep(sessionId, undefined);
  }

  private keep(sessionId: string, value: WhyGone | undefined): void {
    try {
      this.memory.keep(sessionId, 'python', [{ name: NAME, value }]);
    } catch {
      // GoodVibes is stopping, or the disk is full. What was kept before still says that they are gone.
    }
  }
}
