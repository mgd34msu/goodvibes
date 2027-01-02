/** Which program gets to work in `sudo timeout 5 grep …` or `docker exec web grep …`: what stands in front of it only starts it. */

import { consumeSshClusteredFlag, SSH_VALUE_FLAG_CHARS } from './ssh-options.ts';
import type { WrapperSpec } from './walk-types.ts';
import { WRAPPER_SPECS } from './wrapper-specs.ts';

/** These start what stands behind them, with just the words that are there. */
const STARTS_THE_REST = new Set([
  'sudo', 'doas', 'env', 'nohup', 'nice', 'ionice', 'time', 'timeout', 'command', 'setsid', 'stdbuf', 'unbuffer', 'chronic', 'caffeinate', 'taskset', 'chrt',
]);
const SETS_RE = /^[A-Za-z_]\w*=/;
/** With one of these another program can be found under the same name, or more is run than is written there. */
const CHANGES_PROGRAMS_RE = /^(?:PATH|ENV|BASH_ENV|LD_\w+|DYLD_\w+)=/;
/** They edit a file, or only say where a program is. */
const STARTS_NOTHING: Readonly<Record<string, RegExp>> = { sudo: /^(?:-\w*[el]\w*|--(?:edit|list))$/, command: /^-\w*[vV]/ };

const CONTAINERS_RE = /^(?:docker|podman|nerdctl)$/;
const CONTAINER_VALUE_OPTION_RE = /^(?:-[euw]|--(?:env|env-file|user|workdir|detach-keys|index))$/;
const CONTAINER_OPTION_RE = /^(?:-[ditT]+|-[euw].+|--(?:detach|interactive|tty|privileged|no-TTY)|--[\w-]+=.*)$/;

/** Where the program stands that gets to work: 0 when nothing is in front of it. */
export function startsAt(words: readonly string[]): number {
  let at = 0;
  for (let next: number | undefined = at; next !== undefined; next = behind(words, at)) at = next;
  return at;
}

function behind(words: readonly string[], at: number): number | undefined {
  const name = words[at] ?? '';
  const spec = STARTS_THE_REST.has(name) ? WRAPPER_SPECS[name] : undefined;
  const next = spec ? behindOptions(words, at, spec) : name === 'watch' ? behindWatch(words, at, true) : inContainer(words, at);
  return next !== undefined && next < words.length ? next : undefined;
}

function behindOptions(words: readonly string[], from: number, spec: WrapperSpec): number | undefined {
  const name = words[from]!;
  let at = from + 1;
  while (at < words.length) {
    const word = words[at]!;
    if (word === '--') {
      at += 1;
      break;
    }
    if (STARTS_NOTHING[name]?.test(word) || CHANGES_PROGRAMS_RE.test(word)) return undefined;
    if ((name === 'env' || name === 'sudo') && SETS_RE.test(word)) {
      at += 1;
    } else if (word.startsWith('-')) {
      const length = name === 'nice' && /^-\d+$/.test(word) ? 1 : optionLength(word, spec);
      if (length === undefined) return undefined;
      at += length;
    } else {
      break;
    }
  }
  for (let left = spec.positionals ?? 0; left > 0; left -= 1, at += 1) {
    if (spec.positionalPattern && !spec.positionalPattern.test(words[at] ?? '')) return undefined;
  }
  return at;
}

/** How many words an option is, with its value. Nothing for one that isn't known. */
function optionLength(word: string, { valueFlags, chdirFlags, boolLongFlags, optionalLongFlags, boolShortFlags, attachedOptionalFlags }: WrapperSpec): number | undefined {
  const takesValue = (option: string): boolean => valueFlags?.has(option) === true || chdirFlags?.has(option) === true;
  if (word.startsWith('--')) {
    const [option = ''] = word.split('=', 1);
    if (takesValue(option)) return option === word ? 2 : 1;
    return boolLongFlags?.has(word) || optionalLongFlags?.has(option) ? 1 : undefined;
  }
  for (let i = 1; i < word.length; i += 1) {
    const option = `-${word[i]}`;
    if (takesValue(option)) return i + 1 === word.length ? 2 : 1;
    if (attachedOptionalFlags?.has(option)) return 1;
    if (!boolShortFlags?.has(option)) return undefined;
  }
  return 1;
}

/** `watch` gives its words to a shell as one text, and with `-x` it starts them as they are. */
function behindWatch(words: readonly string[], from: number, startsThem: boolean): number | undefined {
  const at = behindOptions(words, from, WRAPPER_SPECS['watch']!);
  const isStarted = words.slice(from + 1, at).some((word) => /^(?:-[a-z]*x[a-z]*|--exec)$/.test(word));
  return isStarted === startsThem ? at : undefined;
}

function inContainer(words: readonly string[], from: number): number | undefined {
  const name = words[from] ?? '';
  if (name === 'kubectl' || name === 'oc') {
    const dashes = words.indexOf('--', from);
    return dashes > 0 && words.slice(from, dashes).includes('exec') ? dashes + 1 : undefined;
  }
  let at = from + 1;
  if (name !== 'docker-compose' && !CONTAINERS_RE.test(name)) return undefined;
  if (name !== 'docker-compose' && words[at] === 'compose') at += 1;
  if (words[at] !== 'exec') return undefined;
  at += 1;
  while (words[at]?.startsWith('-')) {
    if (CONTAINER_VALUE_OPTION_RE.test(words[at]!)) at += 2;
    else if (CONTAINER_OPTION_RE.test(words[at]!)) at += 1;
    else return undefined;
  }
  return at + 1;
}

const ENDS_RE = /^(?:\\;|';'|";")$/;

/** Where the programs stand that `find -exec`, `fd -x` and `xargs` start for each file, and where the words of each end. */
export function startedForEach(words: readonly string[]): ReadonlyArray<readonly [from: number, to: number]> {
  const [program] = words;
  if (program === 'xargs') {
    const from = behindOptions(words, 0, WRAPPER_SPECS['xargs']!);
    return from === undefined ? [] : [[from, words.length]];
  }
  const startsRe = program === 'find' ? /^-(?:exec|ok)(?:dir)?$/ : program === 'fd' ? /^(?:-[xX]|--exec(?:-batch)?)$/ : undefined;
  const found: Array<readonly [number, number]> = [];
  for (let at = 1; startsRe && at < words.length; at += 1) {
    if (!startsRe.test(words[at]!)) continue;
    const from = at + 1;
    at = from;
    while (at < words.length && !ENDS_RE.test(words[at]!) && !(words[at] === '+' && words[at - 1] === '{}')) at += 1;
    found.push([from, at]);
  }
  return found;
}

/** Where the words begin that `bash -c`, `ssh host` or `watch` has a shell read as one text. */
export function shellTextAt(words: readonly string[]): number | undefined {
  const [program = '', first = ''] = words;
  if (/^(?:ba|da|z)?sh$/.test(program)) return words.length === 3 && /^-[a-z]*c$/.test(first) ? 2 : undefined;
  if (program === 'watch') return behindWatch(words, 0, false);
  if (program !== 'ssh') return undefined;
  let at = 1;
  const skipOptions = (): void => {
    while (words[at]?.startsWith('-')) at += consumeSshClusteredFlag(words[at]!, words[at + 1], SSH_VALUE_FLAG_CHARS).consumedNext ? 2 : 1;
  };
  skipOptions();
  at += 1;
  skipOptions();
  return at;
}
