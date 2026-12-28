import { isSecretContent, nameStrength, type NameStrength } from './credential-names.ts';
import { givenPasswords, isNoPassword, namingProgram, OPTIONS_BY_PROGRAM, programName, standsForValue, strengthOfOption, type PasswordOptions } from './password-options.ts';
import { isEmptyContent } from './references.ts';
import { startsSentence } from './sentences.ts';
import { isKnownStarter, startedPrograms, SHELLS, TAKES_COMMAND, type StartedProgram } from './started-programs.ts';
import { CODE, ShellReader, SourceText, type Command, type CommandList, type Word } from './shell-words.ts';
import type { Interval, RedactionSpan } from './spans.ts';

/**
 * Finds the passwords in commands that are read as a shell reads them, however their quotes stand in each other:
 * `x="$(mysql --password "secret")"`, `bash -c 'tool --password '\''secret'\'''`. What runs stays: `$(...)` is no password.
 */

const textOf = (word: Word): string => word.value.text;

const isKnownProgram = (name: string): boolean => isKnownStarter(name) || OPTIONS_BY_PROGRAM.has(name);

/** The words that are commands themselves: `mysql -psecret` in `bash -c 'mysql -psecret'`. */
function commandTexts(words: readonly Word[], programs: readonly StartedProgram[]): ReadonlySet<Word> {
  const texts = new Set<Word>();
  const last = programs.at(-1);
  if (last === undefined) return texts;
  const behind = (at: number, optionRe: RegExp): void => {
    const option = words.findIndex((word, i) => i > at && optionRe.test(textOf(word)));
    const given = option === -1 ? undefined : words[option + (textOf(words[option + 1] ?? words[0]!) === '--' ? 2 : 1)];
    if (given !== undefined) texts.add(given);
  };
  if (SHELLS.has(last.name)) behind(last.at, /^-[a-zA-Z]*c$/);
  if (last.name === 'eval') for (const word of words.slice(last.at + 1)) texts.add(word);
  // `su dan -c '...'`
  const taking = programs.findLast(({ name }) => TAKES_COMMAND.has(name));
  if (taking !== undefined) behind(taking.at, /^(?:-[a-z]*c|--command)$/);
  // `ssh host "mysql -psecret"`
  if (last.name === '' && programs.length > 1) texts.add(words[last.at]!);
  return texts;
}

/** Whether a program runs what is written into it: `bash -s`, `ssh host`. */
function takesCommands(words: readonly Word[], programs: readonly StartedProgram[]): boolean {
  const last = programs.at(-1);
  if (last === undefined || !SHELLS.has(last.name)) return last?.name === 'ssh';
  const given = words.slice(last.at + 1).map(textOf);
  return given.includes('-s') || given.every((option) => option.startsWith('-') && !/^-[a-zA-Z]*c$/.test(option));
}

const SEARCH_RE = /^(?:[ezf]?grep|rg|ag|ack|sed|awk|git)$/;

/** `rg -- "--password" src`: what looks like an option is what is looked for. */
function searches(words: readonly Word[], programs: readonly StartedProgram[]): boolean {
  const last = programs.at(-1);
  if (last === undefined || !SEARCH_RE.test(last.name)) return false;
  return last.name !== 'git' || words.slice(last.at + 1).some((word) => textOf(word) === 'grep');
}

/** Which of the segments of a word holds the sign at `at`. */
function segmentAt({ segments }: Word, at: number): number {
  let lo = 0;
  let hi = segments.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (segments[mid]!.from <= at) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Where a part of a word stands in the text. When it goes over several pairs of quotes, they are a part of it. */
function placeOf(word: Word, start: number, end: number): Interval {
  const first = word.segments[segmentAt(word, start)]!;
  const last = word.segments[segmentAt(word, end - 1)]!;
  const inside = word.value.inWhole(start, end);
  if (first === last) return inside;
  const outside = word.value.parent!.inWhole(first.start, last.end);
  return { start: first.from === start ? outside.start : inside.start, end: last.to === end ? outside.end : inside.end };
}

/** The parts of a word that stand in quotes, each with all of them that follow each other: `'it'\''s'`. */
function* quotedParts({ value, segments }: Word): Generator<SourceText> {
  const { text } = value;
  const goesOn = (i: number): boolean => i < segments.length && (segments[i]!.isQuoted || text.slice(segments[i]!.from, segments[i]!.to) === CODE);
  for (let i = 0; i < segments.length; i += 1) {
    if (!segments[i]!.isQuoted) continue;
    const { from } = segments[i]!;
    while (goesOn(i + 1)) i += 1;
    const { to } = segments[i]!;
    yield new SourceText(text.slice(from, to), [{ at: 0, start: from, end: to, isExact: true }], value);
  }
}

/** `"TOKEN=...; ./run.sh"` as one word: something may run it that isn't known here. `env "TOKEN=..."` and `-e "TOKEN=..."` only name a value. */
function isLikeCommand({ value, segments }: Word, name: string, before: Word | undefined): boolean {
  if (name.startsWith('-') || !segments[0]!.isQuoted || segments[0]!.to < name.length || !/[\s;|&<>]/.test(value.text)) return false;
  return before === undefined || !/^(?:-(?![a-zA-Z]*c$).+|export|env|set|declare|local)$/.test(textOf(before));
}

/** Only in such a text a password can be given to a program. */
const mayBeCommand = (text: string): boolean => /\s/.test(text) && /\s-|[|<`]|\$\(/.test(text);
/** More than quotes in quotes can hold. */
const MAX_TEXTS_IN_TEXTS = 40;

interface Place {
  /** A shell runs it. Otherwise it may be a sentence. */
  readonly isSure: boolean;
  /** Whether the options of the programs are looked at here as well, and not only those in `$(...)`. */
  readonly readsOptions: boolean;
  readonly depth: number;
}

/** Where what runs begins and ends, all measured against the text as it was given. */
export interface RunningParts {
  /** Where a `$(...)` begins. */
  readonly starts: number[];
  /** Where a command ends. */
  readonly ends: number[];
}

class PasswordFinder {
  /** Only of what a shell runs for sure. */
  readonly running: RunningParts = { starts: [], ends: [] };

  /** `found`: where passwords begin that were found already, of which the rest is still looked for. */
  constructor(private readonly outSpans: RedactionSpan[], private readonly found: ReadonlySet<number> = new Set()) {}

  readText(source: SourceText, place: Place): void {
    if (place.depth > MAX_TEXTS_IN_TEXTS) return;
    this.readList(new ShellReader(source, { isSure: place.isSure, depth: place.depth }).readAll(), place);
  }

  readList(list: CommandList, place: Place): void {
    for (const pipeline of list) {
      for (const command of pipeline) this.readCommand(command, place);
    }
  }

  private readCommand(command: Command, place: Place): void {
    const { words, inner, input, inputList } = command;
    const programs = startedPrograms(words, isKnownProgram);
    const commands = commandTexts(words, programs);
    const last = words.at(-1);
    if (place.isSure && last !== undefined) this.running.ends.push(last.value.parent!.inWhole(last.start, last.end).end);
    if (!searches(words, programs)) this.readOptions(words, place);
    for (const word of words) this.readInWord(word, place, commands.has(word));
    if (inner !== undefined) this.readList(inner, place);
    if (inputList !== undefined) this.readList(inputList, place);
    if (input !== undefined) this.readInput(input, place, takesCommands(words, programs));
  }

  private readRunning(word: Word, place: Place): void {
    if (place.isSure) for (const at of word.runsAt) this.running.starts.push(word.value.inWhole(at, at + 1).start);
    for (const list of word.lists) this.readList(list, { ...place, readsOptions: true });
  }

  /** What runs in a word, and commands that stand in it as text. */
  private readInWord(word: Word, place: Place, isCommand: boolean): void {
    this.readRunning(word, place);
    const depth = place.depth + 1;
    if (isCommand) this.readText(word.value, { ...place, depth });
    else {
      for (const part of quotedParts(word)) {
        if (mayBeCommand(part.text)) this.readText(part, { ...place, isSure: false, depth });
      }
    }
  }

  /** `<<< "..."`, or the lines of `<<EOF` */
  private readInput(input: Word, place: Place, isCommand: boolean): void {
    this.readRunning(input, place);
    if (isCommand || mayBeCommand(textOf(input))) this.readText(input.value, { ...place, isSure: place.isSure && isCommand, depth: place.depth + 1 });
  }

  private readOptions(words: readonly Word[], place: Place): void {
    if (!place.readsOptions && this.found.size === 0) return;
    let all: readonly PasswordOptions[] = [];
    let active = all;
    let program: string | undefined;
    for (let i = 0; i < words.length; i += 1) {
      const word = words[i]!;
      const written = textOf(word);
      const name = programName(written);
      program = namingProgram(name) ?? program;
      const own = OPTIONS_BY_PROGRAM.get(name);
      if (own !== undefined) {
        all = own;
        active = own.filter(({ after }) => after === undefined);
        continue;
      }
      if (all.some(({ after }) => after === written)) active = all;
      const behind = words[i + 1];
      for (const { from, between } of givenPasswords(written, active)) {
        const held = from === 'next' ? behind : word;
        if (held === undefined) continue;
        let start = from === 'next' ? 0 : from;
        if (between !== undefined) {
          const at = textOf(held).indexOf(between, start);
          if (at === -1) continue;
          start = at + between.length;
        }
        this.hideGiven(held, start, place);
      }
      const option = /^--?([A-Za-z][\w-]{0,80})$/.exec(written)?.[1];
      if (option !== undefined) {
        const strength = behind === undefined ? undefined : strengthOfOption(option);
        if (strength !== undefined && this.isPasswordOf(option, strength, behind!, program, place)) this.hideGiven(behind!, 0, place);
        continue;
      }
      // `--password=...`, `DB_PASSWORD=...`
      const joined = place.isSure || this.found.size > 0 ? /^-{0,2}([A-Za-z_][\w.-]{0,80}?)\+?=/.exec(written) : null;
      if (joined === null || isLikeCommand(word, joined[0], words[i - 1])) continue;
      const strength = nameStrength(joined[1]!);
      const content = written.slice(joined[0].length);
      if (strength === undefined || isNoPassword(() => program, joined[1]!, content) || !isSecretContent(strength, joined[1]!, content.replaceAll(CODE, ''))) continue;
      this.hideGiven(word, joined[0].length, place.isSure ? place : { ...place, readsOptions: false });
    }
  }

  /** Whether the word behind an option is the password. */
  private isPasswordOf(name: string, strength: NameStrength, word: Word, program: string | undefined, { isSure }: Place): boolean {
    const content = textOf(word);
    const isQuoted = word.segments[0]?.isQuoted ?? false;
    if (/^--?[A-Za-z]/.test(content) && !(isSure && isQuoted)) return false;
    if (isNoPassword(() => program, name, content)) return false;
    if (!isQuoted && (/^[<([{|]/.test(content) || standsForValue(content) || /^(?:id|type|source|src)=/.test(content))) return false;
    if (!isSure && !isQuoted) {
      const { text } = word.value.parent!;
      // `--password   Password of the account`
      if (startsSentence(text, word.start) || (/^[A-Za-z]+$/.test(content) && /[ \t]{2}$/.test(text.slice(Math.max(0, word.start - 2), word.start)))) return false;
    }
    return isSecretContent(strength, name, content.replaceAll(CODE, ''));
  }

  private hideGiven(word: Word, from: number, { readsOptions }: Place): void {
    const { length } = textOf(word);
    if (from >= length) return;
    if (!readsOptions && !this.found.has(word.value.inWhole(from, from + 1).start)) {
      const { from: first, start, end } = word.segments[segmentAt(word, from)]!;
      if (first !== from || !this.found.has(word.value.parent!.inWhole(start, end).start)) return;
    }
    this.hide(word, from, length);
  }

  /** Hides a part of a word, but for what is only known when the command runs. */
  private hide(word: Word, from: number, to: number): void {
    const written = textOf(word);
    if (isEmptyContent(written.slice(from, to).replaceAll(CODE, ''))) return;
    for (let start = from; start < to;) {
      const code = written.indexOf(CODE, start);
      const end = code === -1 || code > to ? to : code;
      const content = written.slice(start, end);
      if (/[^\s"'\\-]/.test(content) && !content.startsWith('[REDACTED')) this.outSpans.push({ ...placeOf(word, start, end), replacement: '[REDACTED]', priority: 60 });
      start = end + 1;
    }
  }
}

/** Without one of these, no password is given to a program. */
const WORTH_READING_RE = /[\s"'][-/]|=|[|<]/;

/** Finds the passwords in a text that a shell runs, and says where in it something begins or ends that runs. */
export function collectShellSpans(text: string, outSpans: RedactionSpan[]): RunningParts {
  const finder = new PasswordFinder(outSpans);
  if (WORTH_READING_RE.test(text)) finder.readText(new SourceText(text), { isSure: true, readsOptions: true, depth: 0 });
  finder.running.starts.sort((a, b) => a - b);
  finder.running.ends.sort((a, b) => a - b);
  return finder.running;
}

function firstFrom(sorted: readonly number[], at: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! < at) lo = mid + 1;
    else hi = mid;
  }
  return sorted[lo] ?? Infinity;
}

/** Where a value from `start` to `end` ends at the latest, because the next command begins there. */
export function endBeforeCode({ starts, ends }: RunningParts, start: number, end: number): number {
  return Math.min(end, firstFrom(starts, start), firstFrom(ends, start + 1));
}

/** `$(...)` and backticks, in which quotes stand for themselves. */
const SUBSTITUTION_RE = /\$\(|`/g;
const NAMES_PASSWORD_RE = new RegExp(`pass|pwd|secret|token|key|cookie|credential|(?<![\\w-])(?:${[...OPTIONS_BY_PROGRAM.keys()].join('|')})(?![\\w-])`, 'i');
const GOES_ON_RE = /(?:\\|\||&&)[ \t\r]*$/;

/** The line at `at`, with those in front of it and behind it that belong to the same command. */
function lineAround(text: string, at: number): Interval {
  let start = text.lastIndexOf('\n', at - 1) + 1;
  while (start > 0) {
    const before = text.lastIndexOf('\n', start - 2) + 1;
    if (start < 2 || !GOES_ON_RE.test(text.slice(Math.max(before, start - 9), start - 1))) break;
    start = before;
  }
  for (let from = at; ;) {
    const end = text.indexOf('\n', from);
    if (end === -1) return { start, end: text.length };
    if (!GOES_ON_RE.test(text.slice(Math.max(start, end - 8), end))) return { start, end };
    from = end + 1;
  }
}

/** Where a password was found that may go on in other quotes: `-psecret'and more'`, `"secret"more`. */
function mayGoOn(text: string, { start, end, quotePrefix }: RedactionSpan): boolean {
  const inside = text.slice(start + (quotePrefix?.length ?? 0), end - (quotePrefix?.length ?? 0));
  const next = text[end] ?? '';
  // `--password=one,two`
  if ((next === ',' || next === ':') && /(?:^|[\s(])--[\w-]{1,80}=$/.test(text.slice(Math.max(0, start - 90), start))) return true;
  return /["'\\]/.test(next) || /["'\\]/.test(inside) || (quotePrefix !== undefined && /[^\s;&|<>()[\]{},.:`]/.test(next));
}

/** `--password=\$ecret`, `PASSWORD=\ secret`: what stands behind a name and begins with a sign that means something to a shell. */
const ESCAPED_START_RE = /\\+(?=[!$;&|<>()#*?~ ]|'\\'')/g;

/**
 * Finds the passwords in a text that isn't a command itself but may hold some, on the lines where reading its words one
 * after the other isn't enough. `outSpans` holds what was found by that.
 */
export function collectShellSpansInLines(text: string, outSpans: RedactionSpan[]): void {
  const places: number[] = [];
  for (const span of outSpans) if (mayGoOn(text, span)) places.push(span.start);
  SUBSTITUTION_RE.lastIndex = 0;
  for (let match = SUBSTITUTION_RE.exec(text); match !== null; match = SUBSTITUTION_RE.exec(text)) {
    const { end } = lineAround(text, match.index);
    const rest = text.slice(match.index, end);
    if (rest.includes('"') && NAMES_PASSWORD_RE.test(rest)) places.push(match.index);
    SUBSTITUTION_RE.lastIndex = end;
  }
  const found = new Set(outSpans.map(({ start }) => start));
  for (const { index } of text.matchAll(ESCAPED_START_RE)) {
    if (!/[\w-][= ]$/.test(text.slice(Math.max(0, index - 2), index)) || !NAMES_PASSWORD_RE.test(text.slice(Math.max(0, index - 80), index))) continue;
    found.add(index);
    places.push(index);
  }
  if (places.length === 0) return;
  const source = new SourceText(text);
  const finder = new PasswordFinder(outSpans, found);
  let readTo = 0;
  for (const at of places.sort((a, b) => a - b)) {
    if (at < readTo) continue;
    const { list, end } = new ShellReader(source, { isSure: false }).readLine(lineAround(text, at).start, at);
    finder.readList(list, { isSure: false, readsOptions: false, depth: 0 });
    readTo = end;
  }
}
