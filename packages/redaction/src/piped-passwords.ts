import { isSecretContent, nameStrength, standsOutAsSecret } from './credential-names.ts';
import { SHELLS, type StartedProgram } from './started-programs.ts';
import { CODE, type Word } from './shell-words.ts';
import type { Interval } from './spans.ts';

/** What commands write, and which programs read a password from what is written to them: `echo secret | docker login --password-stdin`. */

interface WrittenPart {
  readonly word: Word;
  /** Which part of the word it is. */
  readonly from: number;
  readonly to: number;
  /** Where it begins in the line. */
  readonly at: number;
}

export interface WrittenLine {
  readonly text: string;
  readonly parts: readonly WrittenPart[];
  /** Something else gets it as well, such as a file that may be run. */
  readonly isKept: boolean;
}

/** Only made when a program is found that reads a password from it. */
export type Written = () => readonly WrittenLine[];
export const NOTHING_WRITTEN: Written = () => [];

/** Makes the lines only once, however many programs read them. */
export function once(make: Written): Written {
  let lines: readonly WrittenLine[] | undefined;
  return () => (lines ??= make());
}

/** Which of the lines written to a program are a password, and where in them it stands. */
export interface ReadPassword {
  readonly isFirst: boolean;
  /** The lines may be something else, such as commands: only what looks like a password is one. */
  readonly isUnclear: boolean;
  readonly find: (line: string) => Interval | undefined;
}

const textOf = (word: Word): string => word.value.text;

class LineWriter {
  readonly lines: WrittenLine[] = [];
  private text = '';
  private parts: WrittenPart[] = [];

  endLine(): void {
    this.lines.push({ text: this.text, parts: this.parts, isKept: false });
    this.text = '';
    this.parts = [];
  }

  sign(sign: string): void {
    this.text += sign;
  }

  /** `endRe` finds what ends a line in the word. */
  add(word: Word, from: number, to: number, endRe: RegExp): void {
    const written = textOf(word).slice(from, to);
    let at = 0;
    for (const { index, 0: end } of written.matchAll(endRe)) {
      this.part(word, from + at, from + index);
      this.endLine();
      at = index + end.length;
    }
    this.part(word, from + at, to);
  }

  private part(word: Word, from: number, to: number): void {
    if (from >= to) return;
    this.parts.push({ word, from, to, at: this.text.length });
    this.text += textOf(word).slice(from, to);
  }

  finish(): readonly WrittenLine[] {
    if (this.parts.length > 0) this.endLine();
    return this.lines;
  }
}

const LINE_END_RE = /\n/g;
const WRITTEN_LINE_END_RE = /\n|\\n/g;

/** The lines of `<<EOF` or of `<<< word`. */
export function linesOf(word: Word): readonly WrittenLine[] {
  const writer = new LineWriter();
  writer.add(word, 0, textOf(word).length, LINE_END_RE);
  return writer.finish();
}

function writtenByEcho(words: readonly Word[]): readonly WrittenLine[] {
  const writer = new LineWriter();
  let first = 0;
  while (first < words.length && /^-[neE]+$/.test(textOf(words[first]!))) first += 1;
  const endRe = words.slice(0, first).some((word) => textOf(word).includes('e')) ? WRITTEN_LINE_END_RE : LINE_END_RE;
  for (let i = first; i < words.length; i += 1) {
    if (i > first) writer.sign(' ');
    writer.add(words[i]!, 0, textOf(words[i]!).length, endRe);
  }
  return writer.finish();
}

/** Nobody writes more lines than that with one `printf`. */
const MAX_PRINTED = 10_000;

function writtenByPrintf(words: readonly Word[]): readonly WrittenLine[] {
  const args = words.length > 0 && textOf(words[0]!) === '--' ? words.slice(1) : words;
  const [format] = args;
  if (format === undefined || textOf(format) === '-v') return [];
  const writer = new LineWriter();
  const written = textOf(format);
  const fields = [...written.matchAll(/%(?:%|[-+ #0]*[\d*]*(?:\.[\d*]*)?[A-Za-z])/g)];
  let given = 1;
  do {
    let from = 0;
    for (const { index, 0: field } of fields) {
      writer.add(format, from, index, WRITTEN_LINE_END_RE);
      from = index + field.length;
      if (field === '%%') writer.sign('%');
      else {
        const word = args[given];
        given += 1;
        if (word !== undefined) writer.add(word, 0, textOf(word).length, field.endsWith('b') ? WRITTEN_LINE_END_RE : LINE_END_RE);
      }
    }
    writer.add(format, from, written.length, WRITTEN_LINE_END_RE);
  } while (given > 1 && given < args.length && given * (fields.length + 1) < MAX_PRINTED);
  return writer.finish();
}

/** They write what is written to them, whole or in part. */
const PASSES_ON: ReadonlySet<string> = new Set([
  'cat', 'tac', 'tr', 'base64', 'base32', 'xxd', 'head', 'tail', 'sed', 'awk', 'gawk', 'cut', 'rev', 'sort', 'uniq', 'fold', 'paste', 'jq', 'yq', 'iconv', 'dos2unix', 'pv', 'grep', 'egrep', 'nl', 'xargs',
]);

/** What a command writes that is given `input`. */
export function writtenBy(words: readonly Word[], programs: readonly StartedProgram[], input: Written): Written {
  const last = programs.at(-1);
  if (last === undefined) return NOTHING_WRITTEN;
  const args = words.slice(last.at + 1);
  const { name } = last;
  if (name === 'echo' || name === 'yes') return once(() => writtenByEcho(args));
  if (name === 'printf') return once(() => writtenByPrintf(args));
  if (name === 'tee') return args.every((word) => textOf(word).startsWith('-')) ? input : once(() => input().map((line) => ({ ...line, isKept: true })));
  if (name === 'openssl') return /^(?:base64|enc)$/.test(textOf(args[0] ?? words[0]!)) ? input : NOTHING_WRITTEN;
  if (PASSES_ON.has(name)) return input;
  // `"secret" | docker login --password-stdin` in a shell that writes a text by itself
  const [only] = words;
  if (words.length === 1 && only!.segments.length === 1 && only!.segments[0]!.isQuoted) return once(() => linesOf(only!).map((line) => ({ ...line, isKept: true })));
  return NOTHING_WRITTEN;
}

const wholeLine = (line: string): Interval => ({ start: 0, end: line.length });
/** Finds what the first group of `re` holds, with which it ends. */
const lineWith = (re: RegExp) => (line: string): Interval | undefined => {
  const match = re.exec(line);
  if (match === null) return undefined;
  const end = match.index + match[0].length;
  return { start: end - match[1]!.length, end };
};

const USER_AND_PASSWORD = lineWith(/^[^:]*:(.+)/);
const REDIS_LOGIN = lineWith(/^\s*auth\s+(?:\S+\s+)?(\S+)/i);
/** In what else such a program is given a password: `chpasswd` reads `name:password` on each line. */
const FOUND_IN_LINES: ReadonlyMap<string, (line: string) => Interval | undefined> = new Map([
  ['chpasswd', USER_AND_PASSWORD], ['newusers', lineWith(/^[^:]*:([^:]+)/)],
  ['ftp', lineWith(/^\s*(?:quote\s+)?(?:user\s+\S+|pass)\s+(\S+)/i)], ['lftp', lineWith(/^\s*(?:user|login)\s+\S+\s+(\S+)/i)],
  ['redis-cli', REDIS_LOGIN], ['nc', REDIS_LOGIN], ['ncat', REDIS_LOGIN], ['telnet', REDIS_LOGIN],
]);
/** `user = "name:password"` in the settings that `curl -K -` reads. */
const CURL_LOGIN = lineWith(/^\s*-{0,2}(?:proxy-user|user|u|U)\b[\s=:]*"?[^:"]*:([^"\s]+)/);

/** Programs that read a password without an option that is named like one, and what they are told then. */
const READS_IT: ReadonlyMap<string, RegExp> = new Map([
  ['passwd', /^(?!-\w*[Sluden]\b)/], ['kinit', /^/], ['kpasswd', /^/], ['cryptsetup', /^/], ['vncpasswd', /^/], ['argon2', /^/], ['wpa_passphrase', /^/], ['keepassxc-cli', /^/], ['restic', /^/], ['ecryptfs-add-passphrase', /^/],
  ['smbpasswd', /(?:^| )-\w*s/], ['htpasswd', /(?:^| )-\w*i/], ['veracrypt', /--stdin/], ['mkpasswd', /(?:^| )(?:-\w*s|--stdin|-)(?: |$)/], ['glab', /--stdin/],
  ['pass', /(?:^| )(?:insert|add)(?: |$)/], ['gopass', /(?:^| )insert(?: |$)/], ['secret-tool', /^store /], ['docker', /secret create /], ['podman', /secret create /], ['gh', /secret set (?!.* (?:--body|-b|--env-file))/],
  ['wrangler', /secret put /], ['vercel', /env add /], ['gcloud', /secrets .*--data-file[= ](?:-|\/dev\/stdin)(?: |$)/], ['vault', /(?:^login .*|=)-(?: |$)/], ['doctl', /^auth init/], ['rclone', /^obscure /],
  ['caddy', /^hash-password/], ['wg', /^pubkey/], ['openssl', /^passwd .*-stdin/], ['ansible-vault', /^encrypt_string/], ['kubectl', /create secret .*=(?:-|\/dev\/stdin)(?: |$)/], ['oc', /create secret .*=(?:-|\/dev\/stdin)(?: |$)/],
  ['aws', /secret.*file:\/\/\/dev\/stdin/i], ['az', /secret set .*--file[= ]\/dev\/stdin/],
]);

const NAMED = '(?:pass|token|secret|key|cred|pin(?![a-z]))';
/** `--password-stdin`, `--with-token` */
const READS_STDIN_RE = new RegExp(`^--?(?:[\\w-]*${NAMED}[\\w-]*-stdin(?:=true)?|with-token)$`, 'i');
/** `--passphrase-fd 0`, `--password-file=-`, `-passin stdin` */
export const TAKES_FILE_RE = new RegExp(`^--?(?![\\w-]*pub)[\\w-]*${NAMED}[\\w-]*$`, 'i');
const STDIN_RE = /^(?:-|stdin|fd:0|(?:file:\/\/)?\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/;

function readsByOption(words: readonly Word[]): boolean {
  return words.some((word, i) => {
    const written = textOf(word);
    if (!written.startsWith('-')) return false;
    if (READS_STDIN_RE.test(written)) return true;
    const equals = written.indexOf('=');
    const name = equals === -1 ? written : written.slice(0, equals);
    const value = equals === -1 ? textOf(words[i + 1] ?? word) : written.slice(equals + 1);
    return TAKES_FILE_RE.test(name) && (STDIN_RE.test(value) || (value === '0' && /fd$/i.test(name)));
  });
}

/** They run what is written to them when they are given nothing else to run. */
const RUNS_INPUT_RE = new RegExp(`^(?:${[...SHELLS].join('|')}|ssh|python[\\d.]*|node|bun|deno|perl|ruby|php|psql|mysql|mariadb|sqlite3|mongo|mongosh|cat|)$`);
const KEEPS_INPUT_RE = /^(?:tee|dd|patch|xargs|parallel|at|batch|redis-cli|iptables-restore|debconf-set-selections)$/;

/** Whether a program does something with its input that has to stay in sight: it runs it, or keeps it. */
function usesInput(name: string, args: readonly Word[]): boolean {
  if (KEEPS_INPUT_RE.test(name)) return true;
  const told = args.map(textOf);
  if (told.some((written) => /^(?:-|\/dev\/stdin|-[a-z]*i[a-z]*|--interactive|--stdin|load|import)$/.test(written))) return true;
  return RUNS_INPUT_RE.test(name) && !told.some((written) => /^(?:-[a-zA-Z]*[cef]|--(?:command|execute|eval|file)(?:=.*)?)$/s.test(written)) && (/sql|maria|mongo/.test(name) || told.every((written) => written.startsWith('-')));
}

/** `sudo -S`, `su`: they ask for the password first, and the program behind them reads the rest. */
function asksFirst(words: readonly Word[], programs: readonly StartedProgram[]): boolean {
  return programs.some(({ name, at }, i) => {
    if (name === 'su') return true;
    if (name !== 'sudo') return false;
    return words.slice(at + 1, programs[i + 1]?.at ?? words.length).some((word) => /^(?:-[A-Za-z]*S[A-Za-z]*|--stdin)$/.test(textOf(word)));
  });
}

const READ_OPTIONS_RE = /^-[a-zA-Z]*([a-zA-Z])$/;

/** `read -r USER PASSWORD` */
function readsIntoNames(args: readonly Word[]): readonly ReadPassword[] {
  const names: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const written = textOf(args[i]!);
    const option = READ_OPTIONS_RE.exec(written)?.[1];
    if (option === undefined) names.push(written);
    else if (/[adeinNptu]/.test(option)) i += 1;
  }
  return names.flatMap((name, i) => {
    const strength = nameStrength(name);
    if (strength === undefined) return [];
    const re = new RegExp(`^\\s*(?:\\S+\\s+){${Math.min(i, 20)}}(${i === names.length - 1 ? '.+' : '\\S+'})`);
    const find = (line: string): Interval | undefined => {
      const place = lineWith(re)(line);
      return place !== undefined && isSecretContent(strength, name, line.slice(place.start, place.end)) ? place : undefined;
    };
    return [{ isFirst: true, isUnclear: true, find }];
  });
}

/** Which passwords a command reads from what is written to it. */
export function passwordsReadBy(words: readonly Word[], programs: readonly StartedProgram[]): readonly ReadPassword[] {
  const last = programs.at(-1);
  if (last === undefined || last.name === 'echo' || last.name === 'printf') return [];
  const args = words.slice(last.at + 1);
  if (last.name === 'read') return readsIntoNames(args);
  if (PASSES_ON.has(last.name) && programs.length === 1) return [];
  const found: ReadPassword[] = [];
  if (asksFirst(words, programs)) found.push({ isFirst: true, isUnclear: usesInput(last.name, args), find: wholeLine });
  const told = args.map(textOf).join(' ');
  const find = last.name === 'curl' && /(?:^| )(?:-\w*K|--config)[= ]?(?:-|\/dev\/stdin)(?: |$)/.test(told) ? CURL_LOGIN : FOUND_IN_LINES.get(last.name);
  if (find !== undefined) found.push({ isFirst: false, isUnclear: false, find });
  if ((READS_IT.get(last.name)?.test(told) ?? false) || readsByOption(args)) found.push({ isFirst: false, isUnclear: false, find: wholeLine });
  return found;
}

/** The output of a command is a password: `--password "$(echo secret)"`. */
export const WHOLE_OUTPUT: ReadPassword = { isFirst: false, isUnclear: false, find: wholeLine };
/** It is one if it looks like one: `TOKEN=$(echo ...)`, which may be run later. */
export const UNCLEAR_OUTPUT: ReadPassword = { isFirst: false, isUnclear: true, find: wholeLine };
/** `Authorization: Basic $(echo -n name:password | base64)` */
export const LOGIN_OUTPUT: ReadPassword = { isFirst: false, isUnclear: false, find: (line) => USER_AND_PASSWORD(line) ?? wholeLine(line) };

/** Gives `hide` the parts of what was written that are a password. */
export function hideRead(written: Written, reads: readonly ReadPassword[], hide: (word: Word, from: number, to: number) => void): void {
  if (reads.length === 0) return;
  const lines = written();
  for (const { isFirst, isUnclear, find } of reads) {
    for (const { text, parts, isKept } of isFirst ? lines.slice(0, 1) : lines) {
      const place = find(text);
      if (place === undefined) continue;
      const content = text.slice(place.start, place.end).trim();
      // An answer to a question isn't one
      if (/^(?:y|n|yes|no)$/i.test(content)) continue;
      if ((isUnclear || isKept) && !(/^\S+$/.test(content) && standsOutAsSecret(content.replaceAll(CODE, '')))) continue;
      for (const { word, from, to, at } of parts) {
        const start = Math.max(from, from + place.start - at);
        const end = Math.min(to, from + place.end - at);
        if (start < end) hide(word, start, end);
      }
    }
  }
}

/** Whether a program is known here as one that writes or reads a password. */
export const isPipedProgram = (name: string): boolean => /^(?:echo|printf|yes|read)$/.test(name) || PASSES_ON.has(name) || READS_IT.has(name) || FOUND_IN_LINES.has(name);

/** What `xargs` puts what it is given in place of: `-I{}`, `-I X`. Without it, it stands behind the last word. */
export function placeholderOf(words: readonly Word[]): string | undefined {
  const at = words.findIndex((word) => /^(?:-I|-i|--replace(?:=.*)?$)/.test(textOf(word)));
  if (at === -1) return undefined;
  const written = textOf(words[at]!);
  if (written === '-I') return textOf(words[at + 1] ?? words[at]!);
  return written.replace(/^(?:-I|-i|--replace=?)/, '') || '{}';
}

const names = [...new Set([...READS_IT.keys(), ...FOUND_IN_LINES.keys(), 'su'])].join('|');
/** Whether on a line a program may stand that reads a password from what is written to it. */
export const READS_PASSWORD_RE = new RegExp(`\\b(?:stdin|with-token|fd[= ]?0|sudo|read|xargs|${names})\\b|[= K]-(?![\\w-])`);
