import { walkShellCommand } from './command-walk.ts';

/**
 * For tests: what is told to every `curl` that a command starts, wherever in the command it stands, and what of the command can't
 * be read. `curl` stands for any program that has to be found before it runs.
 */
export function curlsIn(command: string, cwd: string): { readonly told: readonly string[]; readonly unreadReasons: readonly string[] } {
  const { programs, unreadReasons } = walkShellCommand(command, { cwd, readScripts: true });
  return { told: programs.flatMap(({ program, args }) => (program === 'curl' ? args : [])), unreadReasons };
}
