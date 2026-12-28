import { programName } from './password-options.ts';
import type { Word } from './shell-words.ts';

/** Which programs a command starts, one behind the other: `sudo -u dan docker exec -i db mysql ...`. */

/** What starts another program, with the letters of its options that take a value, and how many words stand in front of the program. */
const STARTERS: ReadonlyMap<string, readonly [string, number]> = new Map<string, readonly [string, number]>([
  ['sudo', ['ugpCDRTUrth', 0]], ['doas', ['uC', 0]], ['env', ['uSC', 0]], ['nohup', ['', 0]], ['setsid', ['', 0]], ['command', ['', 0]], ['builtin', ['', 0]], ['exec', ['a', 0]],
  ['time', ['fo', 0]], ['nice', ['n', 0]], ['ionice', ['cnp', 0]], ['chrt', ['', 1]], ['taskset', ['', 1]], ['stdbuf', ['ioe', 0]], ['timeout', ['ks', 1]], ['xargs', ['InPLsdaE', 0]],
  ['ssh', ['bcDEeFIiJLlmOopQRSWw', 1]], ['busybox', ['', 0]], ['unbuffer', ['', 0]], ['chroot', ['', 1]], ['flock', ['wE', 1]], ['strace', ['oePpsu', 0]], ['watch', ['n', 0]],
]);
const LONG_WITH_VALUE: ReadonlySet<string> = new Set([
  '--user', '--group', '--host', '--prompt', '--chdir', '--chroot', '--role', '--type', '--close-from', '--command-timeout', '--other-user', '--unset', '--signal', '--kill-after', '--adjustment',
  '--class', '--classdata', '--interval', '--max-args', '--max-procs', '--delimiter', '--arg-file', '--output', '--error', '--input', '--timeout',
]);
/** They run a program in another place: `docker exec -i db mysql ...`. */
const RUNS_ELSEWHERE: ReadonlySet<string> = new Set(['docker', 'podman', 'nerdctl', 'docker-compose', 'kubectl', 'oc', 'lxc', 'incus', 'machinectl', 'nsenter', 'distrobox', 'toolbox', 'limactl', 'flatpak', 'crictl']);
export const SHELLS: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish']);
/** They are given a command as a text: `su dan -c '...'`. */
export const TAKES_COMMAND: ReadonlySet<string> = new Set(['su', 'runuser', 'script', 'flock', 'sg']);
const ASSIGNED_RE = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/;

export const isKnownStarter = (name: string): boolean => SHELLS.has(name) || STARTERS.has(name) || TAKES_COMMAND.has(name);

export interface StartedProgram {
  /** Its name without its folder. Empty when a whole command stands there as one word: `ssh host "ls -l"`. */
  readonly name: string;
  /** Which word it is. */
  readonly at: number;
}

const textOf = (word: Word): string => word.value.text;

/** Behind the options that start at `from`. */
function behindOptions(words: readonly Word[], from: number, valued: string): number {
  let i = from;
  for (; i < words.length; i += 1) {
    const written = textOf(words[i]!);
    if (written === '--') return i + 1;
    if (!/^-./.test(written)) return i;
    if (written.startsWith('--')) i += LONG_WITH_VALUE.has(written) ? 1 : 0;
    // `-Su root`
    else if (written.length < 12 && [...written.slice(1)].findIndex((letter) => valued.includes(letter)) === written.length - 2) i += 1;
  }
  return i;
}

/** The programs of a command from the first to the last. `isKnown`: whether a word behind `docker exec` is the program. */
export function startedPrograms(words: readonly Word[], isKnown: (name: string) => boolean): readonly StartedProgram[] {
  const programs: StartedProgram[] = [];
  let at = 0;
  const passAssigned = (): void => {
    while (at < words.length && ASSIGNED_RE.test(textOf(words[at]!))) at += 1;
  };
  for (passAssigned(); at < words.length;) {
    const written = textOf(words[at]!);
    const name = /\s/.test(written) ? '' : programName(written);
    programs.push({ name, at });
    const starter = STARTERS.get(name);
    if (starter !== undefined) {
      at = behindOptions(words, at + 1, starter[0]);
      passAssigned();
      at += starter[1];
      continue;
    }
    if (!RUNS_ELSEWHERE.has(name)) break;
    let next = at + 1;
    while (next < words.length && !/^(?:exec|run|--)$/.test(textOf(words[next]!))) next += 1;
    next += 1;
    while (next < words.length && (/\s/.test(textOf(words[next]!)) || !isKnown(programName(textOf(words[next]!))))) next += 1;
    if (next >= words.length) break;
    at = next;
  }
  return programs;
}
