import { isSecretContent, nameStrength, type NameStrength } from './credential-names.ts';
import { activeBehind, givenPasswords, isNoPassword, looksLikeOption, namingProgram, OPTIONS_BY_PROGRAM, programName, standsForValue, strengthOfOption, type PasswordOptions } from './password-options.ts';
import {
  hideRead, isPipedProgram, linesOf, LOGIN_OUTPUT, NOTHING_WRITTEN, once, passwordsReadBy, placeholderOf, READS_PASSWORD_RE, TAKES_FILE_RE, UNCLEAR_OUTPUT, WHOLE_OUTPUT, writtenBy,
  type ReadPassword, type Written,
} from './piped-passwords.ts';
import { mayBePassword, placedPasswords } from './placed-passwords.ts';
import { isEmptyContent } from './references.ts';
import { startsSentence } from './sentences.ts';
import { isKnownStarter, startedPrograms, SHELLS, TAKES_COMMAND, type StartedProgram } from './started-programs.ts';
import { CODE, ShellReader, SourceText, type Command, type CommandList, type RunningPart, type Word } from './shell-words.ts';
import type { Interval, RedactionSpan } from './spans.ts';

/**
 * Finds the passwords in commands that are read as a shell reads them, however their quotes stand in each other:
 * `x="$(mysql --password "secret")"`, `bash -c 'tool --password '\''secret'\'''`. What runs stays: `$(...)` is no password.
 */

const textOf = (word: Word): string => word.value.text;

const isKnownProgram = (name: string): boolean => isKnownStarter(name) || OPTIONS_BY_PROGRAM.has(name) || isPipedProgram(name);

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

function runsBetween(runs: readonly RunningPart[], from: number, to: number): readonly RunningPart[] {
  let lo = 0;
  let hi = runs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (runs[mid]!.at < from) lo = mid + 1;
    else hi = mid;
  }
  let end = lo;
  while (end < runs.length && runs[end]!.at < to) end += 1;
  return runs.slice(lo, end);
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
    const runs = runsBetween(value.runs, from, to).map(({ at, lists }) => ({ at: at - from, lists }));
    yield new SourceText(text.slice(from, to), [{ at: 0, start: from, end: to, isExact: true }], value, runs);
  }
}

/** `"TOKEN=...; ./run.sh"` as one word: something may run it that isn't known here. `env "TOKEN=..."` and `-e "TOKEN=..."` only name a value. */
function isLikeCommand({ value, segments }: Word, name: string, before: Word | undefined): boolean {
  if (name.startsWith('-') || !segments[0]!.isQuoted || segments[0]!.to < name.length || !/[\s;|&<>]/.test(value.text)) return false;
  return before === undefined || !/^(?:-(?![a-zA-Z]*c$).+|export|env|set|declare|local)$/.test(textOf(before));
}

/** Only in such a text a password can be given to a program. */
const mayBeCommand = (text: string): boolean => /\s/.test(text) && (/\s-|[|<`]|\$\(/.test(text) || text.includes(CODE));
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

  /** What the commands in `$(...)` write, and which of them write a password. */
  private readonly outputs = new Map<CommandList, Written>();
  private readonly wanted: { readonly list: CommandList; readonly read: ReadPassword }[] = [];
  private readonly wasHidden = new Map<Written, Set<ReadPassword['find']>>();
  /** What `xargs` puts in place of what. */
  private fromInput: { readonly placeholder: string | undefined; readonly input: Written } | undefined;

  /** Reads the commands in a text that are given `input`, and says what they write. */
  readText(source: SourceText, place: Place, input: Written = NOTHING_WRITTEN): Written {
    if (place.depth > MAX_TEXTS_IN_TEXTS) return NOTHING_WRITTEN;
    return this.readList(new ShellReader(source, { isSure: place.isSure, depth: place.depth }).readAll(), place, input);
  }

  readList(list: CommandList, place: Place, input: Written = NOTHING_WRITTEN): Written {
    const outputs: Written[] = [];
    for (const pipeline of list) {
      let written = input;
      for (const command of pipeline) written = this.readCommand(command, place, written);
      if (written !== NOTHING_WRITTEN) outputs.push(written);
    }
    if (outputs.length < 2) return outputs[0] ?? NOTHING_WRITTEN;
    return once(() => outputs.flatMap((output) => output()));
  }

  /** When everything is read: hides what is written in place of a password. */
  finish(): void {
    for (let next = this.wanted.pop(); next !== undefined; next = this.wanted.pop()) {
      const output = this.outputs.get(next.list);
      if (output !== undefined) this.hideWritten(output, [next.read]);
    }
  }

  private hideWritten(written: Written, reads: readonly ReadPassword[]): void {
    let hidden = this.wasHidden.get(written);
    if (hidden === undefined) this.wasHidden.set(written, (hidden = new Set()));
    const more = reads.filter(({ find }) => !hidden.has(find));
    for (const { find, isFirst, isUnclear } of more) if (!isFirst && !isUnclear) hidden.add(find);
    hideRead(written, more, (word, from, to) => this.hide(word, from, to));
  }

  private readCommand(command: Command, place: Place, piped: Written): Written {
    const { words: all, inner, input: given, inputList } = command;
    // In a text something may stand in front of a command: `ran echo ...`
    const words = place.isSure ? all : all.slice(Math.max(0, all.findIndex((word) => isKnownProgram(programName(textOf(word))))));
    const programs = startedPrograms(words, isKnownProgram);
    const commands = commandTexts(words, programs);
    const last = all.at(-1);
    if (place.isSure && last !== undefined) this.running.ends.push(last.value.parent!.inWhole(last.start, last.end).end);
    let input = piped;
    if (given !== undefined) input = once(() => linesOf(given));
    else if (inputList !== undefined) input = this.readList(inputList, place);
    else if (command.readsFile === true) input = NOTHING_WRITTEN;
    if (!searches(words, programs)) {
      if (input !== NOTHING_WRITTEN) {
        this.hideWritten(input, passwordsReadBy(words, programs));
        const xargs = programs.find(({ name }) => name === 'xargs');
        if (xargs !== undefined) this.fromInput = { placeholder: placeholderOf(words.slice(xargs.at + 1)), input };
      }
      this.readOptions(all, place);
      const written = all.map(textOf);
      const mayBe = (at: number): boolean => all[at]!.segments[0]?.isQuoted === true || mayBePassword(written, at);
      for (const { at, from } of placedPasswords(written, place.isSure ? undefined : mayBe)) this.hideGiven(all[at]!, from, place);
      this.fromInput = undefined;
    }
    const outputs = all.map((word) => this.readInWord(word, place, commands.has(word), input)).filter((output) => output !== NOTHING_WRITTEN);
    if (given !== undefined) this.readInput(given, place, takesCommands(words, programs));
    if (inner !== undefined) outputs.push(this.readList(inner, place, input));
    else if (outputs.length === 0) outputs.push(writtenBy(words, programs, input));
    if (command.writesElsewhere === true) return NOTHING_WRITTEN;
    return outputs.length === 1 ? outputs[0]! : once(() => outputs.flatMap((output) => output()));
  }

  private readRunning(word: Word, place: Place): void {
    for (const { at, lists } of word.runs) {
      // Read already, when the word stands in another one
      if (lists.some((list) => this.outputs.has(list))) continue;
      if (place.isSure) this.running.starts.push(word.value.inWhole(at, at + 1).start);
      for (const list of lists) this.outputs.set(list, this.readList(list, { ...place, readsOptions: true }));
      // `Authorization: Basic $(echo ...)`
      const scheme = /\b(basic|bearer|token)\s+$/i.exec(textOf(word).slice(Math.max(0, at - 24), at))?.[1];
      if (scheme !== undefined) this.want(lists, /basic/i.test(scheme) ? LOGIN_OUTPUT : WHOLE_OUTPUT);
    }
  }

  private want(lists: readonly CommandList[], read: ReadPassword): void {
    for (const list of lists) this.wanted.push({ list, read });
  }

  /** What runs in a word, and commands that stand in it as text. Returns what it writes when it is a command itself. */
  private readInWord(word: Word, place: Place, isCommand: boolean, input: Written): Written {
    this.readRunning(word, place);
    const depth = place.depth + 1;
    if (isCommand) return this.readText(word.value, { ...place, depth }, input);
    for (const part of quotedParts(word)) {
      if (mayBeCommand(part.text)) this.readText(part, { ...place, isSure: false, depth });
    }
    return NOTHING_WRITTEN;
  }

  /** `<<< "..."`, or the lines of `<<EOF` */
  private readInput(input: Word, place: Place, isCommand: boolean): void {
    this.readRunning(input, place);
    if (isCommand || mayBeCommand(textOf(input))) this.readText(input.value, { ...place, isSure: place.isSure && isCommand, depth: place.depth + 1 });
  }

  private readOptions(words: readonly Word[], place: Place): void {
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
      active = activeBehind(written, active, all);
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
        // `--password-file <(echo ...)`
        if (behind !== undefined && textOf(behind) === CODE && TAKES_FILE_RE.test(written)) this.wantOutput(behind, 0, 1, WHOLE_OUTPUT);
        const strength = strengthOfOption(option);
        if (strength === undefined) continue;
        if (this.isFromInput(behind, 0)) this.hideWritten(this.fromInput!.input, [WHOLE_OUTPUT]);
        else if (behind !== undefined && this.isPasswordOf(option, strength, behind, program, place)) this.hideGiven(behind, 0, place);
        continue;
      }
      // `--password=...`, `DB_PASSWORD=...`
      const joined = /^-{0,2}([A-Za-z_][\w.-]{0,80}?)\+?=/.exec(written);
      if (joined === null || isLikeCommand(word, joined[0], words[i - 1])) continue;
      const { length } = joined[0];
      const isOption = written.startsWith('-');
      if (isOption && written.slice(length) === CODE && TAKES_FILE_RE.test(written.slice(0, length - 1))) this.wantOutput(word, length, length + 1, WHOLE_OUTPUT);
      const strength = nameStrength(joined[1]!);
      const content = written.slice(length);
      if (strength === undefined || isNoPassword(() => program, joined[1]!, content) || !isSecretContent(strength, joined[1]!, content.replaceAll(CODE, ''))) continue;
      this.hideGiven(word, length, place.isSure ? place : { ...place, readsOptions: false }, isOption ? WHOLE_OUTPUT : UNCLEAR_OUTPUT);
    }
  }

  /** Whether `xargs` puts what it is given there. */
  private isFromInput(word: Word | undefined, from: number): boolean {
    if (this.fromInput === undefined) return false;
    const { placeholder } = this.fromInput;
    return placeholder === undefined ? word === undefined : word !== undefined && textOf(word).includes(placeholder, from);
  }

  /** Whether the word behind an option is the password. */
  private isPasswordOf(name: string, strength: NameStrength, word: Word, program: string | undefined, { isSure }: Place): boolean {
    const content = textOf(word);
    const isQuoted = word.segments[0]?.isQuoted ?? false;
    if (looksLikeOption(content) && !(isSure && isQuoted)) return false;
    if (isNoPassword(() => program, name, content)) return false;
    if (!isQuoted && (/^[<([{|]/.test(content) || standsForValue(content) || /^(?:id|type|source|src)=/.test(content))) return false;
    if (!isSure && !isQuoted) {
      const { text } = word.value.parent!;
      // `--password   Password of the account`
      if (startsSentence(text, word.start) || (/^[A-Za-z]+$/.test(content) && /[ \t]{2}$/.test(text.slice(Math.max(0, word.start - 2), word.start)))) return false;
    }
    return isSecretContent(strength, name, content.replaceAll(CODE, ''));
  }

  private hideGiven(word: Word, from: number, { readsOptions }: Place, output: ReadPassword = WHOLE_OUTPUT): void {
    const { length } = textOf(word);
    if (from >= length) return;
    if (this.isFromInput(word, from)) this.hideWritten(this.fromInput!.input, [WHOLE_OUTPUT]);
    this.wantOutput(word, from, length, output);
    if (!readsOptions && !this.found.has(word.value.inWhole(from, from + 1).start)) {
      const { from: first, start, end } = word.segments[segmentAt(word, from)]!;
      if (first !== from || !this.found.has(word.value.parent!.inWhole(start, end).start)) return;
    }
    this.hide(word, from, length);
  }

  /** What the commands write that run in this part of the word is a password. */
  private wantOutput({ runs }: Word, from: number, to: number, read: ReadPassword): void {
    for (const { lists } of runsBetween(runs, from, to)) this.want(lists, read);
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
  finder.finish();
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
const SUBSTITUTION_RE = /[$<]\(|`/g;
const GIVES_INPUT_RE = /\||<<|<\s?<\(/g;
const NAMES_PASSWORD_RE = new RegExp(`pass|pwd|secret|token|key|cookie|credential|authorization|(?<![\\w-])(?:${[...OPTIONS_BY_PROGRAM.keys()].join('|')})(?![\\w-])`, 'i');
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

/** Where the commands begin that a line such as `} | chpasswd` ends, or the line itself. */
function startOfGroup(text: string, start: number): number {
  const sign = /^[ \t]*([})])/.exec(text.slice(start, start + 200))?.[1];
  const open = sign === undefined ? -1 : text.lastIndexOf(sign === '}' ? '{' : '(', start);
  return open === -1 ? start : text.lastIndexOf('\n', open) + 1;
}

/** Where a password was found that may go on in other quotes: `-psecret'and more'`, `"secret"more`. */
function mayGoOn(text: string, { start, end, quotePrefix }: RedactionSpan): boolean {
  const inside = text.slice(start + (quotePrefix?.length ?? 0), end - (quotePrefix?.length ?? 0));
  const next = text[end] ?? '';
  // `--password=one,two`
  if ((next === ',' || next === ':') && /(?:^|[\s(])--[\w-]{1,80}=$/.test(text.slice(Math.max(0, start - 90), start))) return true;
  return /["'\\]/.test(next) || /["'\\]/.test(inside) || (quotePrefix !== undefined && /[^\s;&|<>()[\]{},.:`]/.test(next));
}

/**
 * `--password=\$ecret`, `PASSWORD=\ secret`, `-p\\\"secret`: what stands behind a name and begins with a sign that means something to a shell.
 * A text that stands in several others can have thousands of backslashes in a row, which are gone through once.
 */
const ESCAPED_START_RE = /(?<!\\)(?:\\+(?=[!$;&|<>()#*?~ ]|'\\'')|\\{3,}(?="))/g;

/**
 * Finds the passwords in a text that isn't a command itself but may hold some, on the lines where reading its words one
 * after the other isn't enough. `outSpans` holds what was found by that.
 */
export function collectShellSpansInLines(text: string, outSpans: RedactionSpan[]): void {
  const places: number[] = [];
  for (const span of outSpans) if (mayGoOn(text, span)) places.push(span.start);
  SUBSTITUTION_RE.lastIndex = 0;
  for (let match = SUBSTITUTION_RE.exec(text); match !== null; match = SUBSTITUTION_RE.exec(text)) {
    const { index } = match;
    const { start, end } = lineAround(text, index);
    const rest = text.slice(index, end);
    if (/"|\b(?:echo|printf)\b/.test(rest) && (NAMES_PASSWORD_RE.test(rest) || NAMES_PASSWORD_RE.test(text.slice(Math.max(start, index - 100), index)))) places.push(index);
    SUBSTITUTION_RE.lastIndex = end;
  }
  GIVES_INPUT_RE.lastIndex = 0;
  for (let match = GIVES_INPUT_RE.exec(text); match !== null; match = GIVES_INPUT_RE.exec(text)) {
    const { index } = match;
    const { start, end } = lineAround(text, index);
    if (READS_PASSWORD_RE.test(text.slice(start, end))) {
      const group = startOfGroup(text, start);
      places.push(group === start ? Math.max(index, end - 1) : group);
    }
    GIVES_INPUT_RE.lastIndex = end;
  }
  const found = new Set(outSpans.map(({ start }) => start));
  for (const { index } of text.matchAll(ESCAPED_START_RE)) {
    if (!/[\w-][= ]$|[\s"']-[a-zA-Z]$|\w:$/.test(text.slice(Math.max(0, index - 3), index)) || !NAMES_PASSWORD_RE.test(text.slice(Math.max(0, index - 80), index))) continue;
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
  finder.finish();
}
