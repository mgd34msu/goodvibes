/** What the next Python script of a chat is told when the variables of the ones before it are gone. */
import type { ChatMemory, ItemToKeep } from '../chat-memory.ts';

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

const SCRIPTS_OF: Readonly<Record<string, string>> = {
  online: 'the Python scripts that could use the network',
  offline: 'the Python scripts without access to the network',
};

const reasonOf = (kept: string): string => (Object.hasOwn(WHY_GONE, kept) ? WHY_GONE[kept as WhyGone] : WHY_GONE.restart);

/** Which programs of a chat have variables is kept, so that the next script hears of it whatever has ended them. */
export class PythonVariables {
  constructor(private readonly memory: ChatMemory) {}

  /** Before a script runs in `program`. `withVariables` are the programs of the chat that still have theirs. */
  scriptBegins(sessionId: string, program: PythonProgram, withVariables: ReadonlySet<string>): string[] {
    try {
      const gone = this.memory.list(sessionId, 'python').filter(({ name }) => !withVariables.has(name));
      const changes: ItemToKeep[] = gone.map(({ name }) => ({ name, value: undefined }));
      if (!withVariables.has(program)) changes.push({ name: program, value: 'restart' satisfies WhyGone });
      if (changes.length > 0) this.memory.keep(sessionId, 'python', changes);
      const isAll = withVariables.size === 0 && new Set(gone.map(({ value }) => value)).size === 1;
      const said = isAll ? gone.slice(0, 1) : gone;
      return said.map(({ name, value }) => `[The variables of ${(isAll ? undefined : SCRIPTS_OF[name]) ?? 'earlier Python scripts'} are gone, because ${reasonOf(value)}.]`);
    } catch {
      // The script runs all the same.
      return [];
    }
  }

  gone(sessionId: string, program: PythonProgram, why: WhyGone): void {
    this.keep(sessionId, program, why);
  }

  /** The script that ran then has said so in its own result. */
  goneAsSaid(sessionId: string, program: PythonProgram): void {
    this.keep(sessionId, program, undefined);
  }

  private keep(sessionId: string, name: string, value: string | undefined): void {
    try {
      this.memory.keep(sessionId, 'python', [{ name, value }]);
    } catch {
      // GoodVibes is stopping, or the disk is full. What was kept before still says that they are gone.
    }
  }
}
