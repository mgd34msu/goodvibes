/** Programs that print nothing: what `$(test -d x && echo /)` comes to is `/` and nothing else. */

type PrintsNothing = (args: readonly string[]) => boolean;

const isAsked = (option: RegExp): PrintsNothing => (args) => args.some((arg) => option.test(arg));
const isQuiet = isAsked(/^(?:-[a-zA-Z]*q[a-zA-Z]*|--(?:quiet|silent))$/);
const isToSayIt = isAsked(/^(?:-[a-zA-Z]*v[a-zA-Z]*|--(?:verb|help|vers|debug)\w*)$/);
const isToSayChanges = isAsked(/^(?:-[a-zA-Z]*c[a-zA-Z]*|--ch\w*)$/);
const forEach = (names: readonly string[], when: PrintsNothing): ReadonlyArray<readonly [string, PrintsNothing]> => names.map((name) => [name, when]);

const PRINTS_NOTHING = new Map<string, PrintsNothing>([
  ...forEach(['[', 'test', 'true', 'false', ':', 'sleep', 'wait', 'touch', 'truncate', 'sync', 'unlink', 'mkfifo', 'mknod'], () => true),
  // These only say what they do when they are asked to.
  ...forEach(['mkdir', 'rmdir', 'rm', 'mv', 'cp', 'ln', 'install'], (args) => !isToSayIt(args)),
  ...forEach(['chmod', 'chown', 'chgrp'], (args) => !isToSayIt(args) && !isToSayChanges(args)),
  ...forEach(['grep', 'egrep', 'fgrep'], isQuiet),
  ['cmp', (args) => args.includes('-s') || isQuiet(args)],
  ['shopt', ([first = '', ...others]) => /^-[a-z]*[suq]/.test(first) && others.length > 0],
  ['umask', ([first = '']) => /^[^-]/.test(first)],
  ['ulimit', (args) => /^(?:\d+|unlimited|hard|soft)$/.test(args.at(-1) ?? '')],
  ['kill', (args) => args.length > 0 && !args.some((arg) => /^-(?:[lL]|-list|-table)/.test(arg))],
]);

/** They start another program and print nothing themselves. */
const STARTS_ANOTHER = new Set(['sudo', 'doas', 'env', 'nice', 'ionice', 'timeout', 'time', 'stdbuf', 'chrt', 'taskset', 'setpriv', 'busybox', 'toybox']);
const IS_NO_PROGRAM_RE = /^(?:-|\w+=|[\d.]+[a-z]?$)/;

/** One in another folder than those of the system can be any. */
const programOf = (word: string): string => /^(?:(?:\/usr)?\/bin\/)?([^/]*)$/.exec(word)?.[1]?.toLowerCase() ?? '';

/** Whether a program prints nothing when it is given that. */
export function printsNothing(given: string, args: readonly string[]): boolean {
  let name = programOf(given);
  let from = 0;
  for (let at = 0; STARTS_ANOTHER.has(name); at += 1) {
    const arg = args[at];
    if (arg === undefined) return false;
    if (IS_NO_PROGRAM_RE.test(arg)) continue;
    const next = programOf(arg);
    if (PRINTS_NOTHING.has(next) || STARTS_ANOTHER.has(next)) [name, from] = [next, at + 1];
    // Right behind an option stands its value.
    else if (!args[at - 1]?.startsWith('-')) return false;
  }
  return PRINTS_NOTHING.get(name)?.(from === 0 ? args : args.slice(from)) ?? false;
}
