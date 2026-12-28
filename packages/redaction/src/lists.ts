import { types as utilTypes } from 'node:util';
import { collectCommandSpans } from './commands.ts';
import { standsOutAsSecret } from './credential-names.ts';
import { isLongNumber } from './exact-json.ts';
import { programName } from './password-options.ts';
import { isPlacingProgram } from './placed-passwords.ts';
import { ShellCode } from './shell-code.ts';
import { applySpans, mergeSpans, type RedactionSpan } from './spans.ts';
import { SHELLS, TAKES_COMMAND } from './started-programs.ts';
import { TextScan } from './text-scan.ts';

/**
 * Finds passwords in a list, where only the entry in front says that they are one: behind their option
 * (`["--password", "..."]`, `["curl", "-u", "dan:..."]`), in a list of pairs (`[["Authorization", "..."]]`), or behind their
 * name among others (`["Host", "...", "X-Api-Key", "..."]`).
 */

const HIDDEN = '[REDACTED]';

/** Without one of these, no password is given to a program. */
const OPTION_RE = /^-{1,2}[A-Za-z]|^(?:password|(?:wifi-sec|802-11-wireless-security)\.psk)$/;
const NAME_RE = /^([\w.-]{1,64}):?$/;
const HEADER_NAME_RE = /^(?:(?:proxy-)?authorization|(?:set-)?cookie)$/i;

interface ListOptions {
  /** Whether a field of this name with this value would be hidden. */
  readonly isSecret: (name: string, value: string) => boolean;
  /** The program that is started with the list, where it stands beside it: `{ command: 'curl', args: [...] }`. */
  readonly program?: string | undefined;
}

/** What the entries hold, or `undefined` when code would have to run to read one of them. */
function entriesOf(list: readonly unknown[]): readonly unknown[] | undefined {
  if (utilTypes.isProxy(list)) return undefined;
  const entries: unknown[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const place = Object.getOwnPropertyDescriptor(list, i);
    if (place === undefined || !('value' in place)) return undefined;
    entries.push(place.value);
  }
  return entries;
}

/** The text of an entry that is a word or a number. */
function wordOf(entry: unknown): string | undefined {
  if (typeof entry === 'string') return entry;
  return typeof entry === 'number' || isLongNumber(entry) ? JSON.stringify(entry) : undefined;
}

/** A text that a shell runs, so that all that runs in it has to stay in sight. */
export class ShellText {
  constructor(readonly text: string) {}
}

/** The list with the entry marked that a shell runs: `["bash", "-c", "..."]`. `program` is started with it. */
export function markShellText(list: readonly unknown[], program?: string): readonly unknown[] {
  const entries = entriesOf(list);
  if (entries === undefined) return list;
  const isShell = (word: string): boolean => {
    const name = programName(word);
    return SHELLS.has(name) || TAKES_COMMAND.has(name);
  };
  let hasShell = program !== undefined && isShell(program.trim().split(/\s+/).at(-1) ?? '');
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (typeof entry !== 'string') return list;
    if (hasShell && /^-[a-zA-Z]*c$/.test(entry)) {
      const at = entries[i + 1] === '--' ? i + 2 : i + 1;
      const command = entries[at];
      return typeof command === 'string' ? entries.with(at, new ShellText(command)) : list;
    }
    hasShell ||= isShell(entry);
  }
  return list;
}

/** The words of a command with the passwords that are given behind an option hidden. */
function hideInWords(words: readonly string[]): readonly string[] {
  if (!words.some((word) => OPTION_RE.test(word) || isPlacingProgram(programName(word)))) return words;
  const spans: RedactionSpan[] = [];
  const scan = new TextScan(JSON.stringify(words), true);
  collectCommandSpans(scan, spans, new ShellCode(scan));
  if (spans.length === 0) return words;
  spans.sort((a, b) => a.start - b.start);
  let next = 0;
  let end = 0;
  return words.map((word) => {
    // Each word stands in quotes behind a bracket or a comma.
    const start = end + 2;
    const written = JSON.stringify(word).slice(1, -1);
    end = start + written.length + 1;
    let hidden: RedactionSpan | undefined;
    for (; next < spans.length && spans[next]!.start < end; next += 1) {
      // What ends earlier is in a command that is one word of the list, and is hidden when that word is looked through.
      if (spans[next]!.end === end - 1) hidden ??= spans[next];
    }
    if (hidden === undefined) return word;
    const before = JSON.parse(`"${written.slice(0, hidden.start - start)}"`) as string;
    return applySpans(word, mergeSpans(word, [{ ...hidden, start: before.length, end: word.length }]));
  });
}

/** A list of names with their values, or `undefined` when it is another one. */
function pairsIn(entries: readonly unknown[]): ReadonlyArray<readonly [string, unknown]> | undefined {
  const pairs: Array<readonly [string, unknown]> = [];
  for (const entry of entries) {
    const pair = Array.isArray(entry) ? entriesOf(entry) : undefined;
    if (pair?.length !== 2 || typeof pair[0] !== 'string') return undefined;
    pairs.push([pair[0], pair[1]]);
  }
  return pairs;
}

function isSecretPair([name, value]: readonly [string, unknown], { isSecret }: ListOptions): boolean {
  const word = wordOf(value);
  if (word === '' || (word === undefined && !Array.isArray(value))) return false;
  return isSecret(name.replace(/:$/, ''), word ?? '');
}

/** Whether `value` is the secret of the name in front of it. Both may also be ordinary words: `["grep", "password", "src"]`. */
function belongsToName(name: string | undefined, value: string, { isSecret }: ListOptions): boolean {
  const written = NAME_RE.exec(name ?? '')?.[1];
  if (written === undefined) return false;
  const isValue = standsOutAsSecret(value) || (HEADER_NAME_RE.test(written) && /\S[\s=]+\S/.test(value));
  return isValue && isSecret(written, value);
}

/** The list with the passwords in it hidden, or the list itself when there are none. */
export function hidePasswordsInList(list: readonly unknown[], options: ListOptions): readonly unknown[] {
  const entries = entriesOf(list);
  if (entries === undefined || entries.length === 0) return list;
  const pairs = pairsIn(entries);
  if (pairs !== undefined) {
    const hidden = pairs.map((pair) => isSecretPair(pair, options));
    return hidden.includes(true) ? pairs.map((pair, i) => (hidden[i] ? [pair[0], HIDDEN] : entries[i])) : list;
  }
  if (!entries.some((entry) => typeof entry === 'string')) return list;
  const words = entries.map(wordOf);
  const before = options.program === undefined ? [] : [options.program];
  const shown = hideInWords([...before, ...words.map((word) => word ?? '')]).slice(before.length);
  let isChanged = false;
  const out = entries.map((entry, i) => {
    const word = words[i];
    if (word === undefined) return entry;
    const isValue = typeof entry === 'string' && belongsToName(words[i - 1], word, options);
    if (!isValue && shown[i] === word) return entry;
    isChanged = true;
    return isValue || typeof entry !== 'string' ? HIDDEN : shown[i];
  });
  return isChanged ? out : list;
}
