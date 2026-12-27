import { isSecretContent, nameStrength } from './credential-names.ts';
import { isEmptyContent, isReference } from './references.ts';
import { startsSentence } from './sentences.ts';
import { QUOTE_IN_QUOTES, type ShellCode } from './shell-code.ts';
import type { RedactionSpan } from './spans.ts';
import { isLetter, type TextScan } from './text-scan.ts';

/**
 * Finds passwords that are given to a program on its command line: `mysql -psecret`, `curl -u name:secret`,
 * `tool --password secret`. The command may stand in a text, in JSON, or as a list of its words (`["sshpass","-p","secret"]`).
 */

interface PasswordOptions {
  readonly programs: string;
  /** The password is the next word, or stands right behind the option. */
  readonly given?: readonly string[];
  /** The password only ever stands right behind the option; the next word is something else. */
  readonly attached?: readonly string[];
  /** Behind the option stands a name and then the password. */
  readonly login?: readonly string[];
  /** What stands between the two. */
  readonly between?: string;
  /** Only from this word on: `docker login -p`, but not `docker run -p`. */
  readonly after?: string;
}

const PASSWORD_OPTIONS: readonly PasswordOptions[] = [
  { programs: 'mysql mysqldump mysqladmin mysqlimport mysqlshow mysqlcheck mysqlslap mysqlbinlog mysqlsh mysqlpump mariadb mariadb-dump mariadb-admin mariadb-import mariadb-check mycli', attached: ['-p'] },
  { programs: 'curl', login: ['-u', '-U', '--user', '--proxy-user'], between: ':' },
  { programs: 'http https ab', login: ['-a', '-A', '--auth'], between: ':' },
  { programs: 'sshpass mongo mongosh mongodump mongorestore mongoimport mongoexport useradd usermod rdesktop', given: ['-p'] },
  { programs: 'docker podman nerdctl buildah skopeo crane helm oc az', given: ['-p'], after: 'login' },
  { programs: 'redis-cli', given: ['-a'] },
  { programs: 'ldapsearch ldapmodify ldapadd ldapdelete ldapwhoami ldappasswd ldapcompare ldapmodrdn', given: ['-w'] },
  { programs: 'zip unzip zipcloak sqlcmd bcp mosquitto_pub mosquitto_sub mosquitto_rr ipmitool', given: ['-P'] },
  { programs: '7z 7za 7zr 7zz', attached: ['-p'] },
  { programs: 'rar unrar', attached: ['-hp', '-p'] },
  { programs: 'ssh-keygen', given: ['-N', '-P'] },
  { programs: 'plink pscp psftp putty', given: ['-pw'] },
  { programs: 'keytool jarsigner', given: ['-storepass', '-keypass', '-srcstorepass', '-srckeypass', '-deststorepass', '-destkeypass', '-new'] },
  { programs: 'openssl', given: ['-k'] },
  { programs: 'openssl', login: ['-pass', '-passin', '-passout'], between: 'pass:' },
  { programs: 'smbclient rpcclient smbget', login: ['-U', '--user'], between: '%' },
  { programs: 'lftp', login: ['-u', '--user'], between: ',' },
  { programs: 'nmcli', given: ['password', 'wifi-sec.psk', '802-11-wireless-security.psk'] },
];

const OPTIONS_BY_PROGRAM: ReadonlyMap<string, readonly PasswordOptions[]> = (() => {
  const byProgram = new Map<string, PasswordOptions[]>();
  for (const options of PASSWORD_OPTIONS) {
    for (const program of options.programs.split(' ')) byProgram.set(program, [...(byProgram.get(program) ?? []), options]);
  }
  return byProgram;
})();

/** Every option above. It is looked for first, because most texts have none. */
const OPTION_RE = /[\s"'](?:-[a-zA-Z]|--(?:user|proxy-user|auth)|password[\s"'\\]|(?:wifi-sec|802-11-wireless-security)\.psk)/g;
/** A word that may be the name of a program. */
const PROGRAM_RE = /\b[a-z7][\w-]{1,18}(?=[ \t"'\\.])/g;
/** So far behind the program its first option stands at most. */
const MAX_OPTION_CHARS = 8_000;

/** `--password`, `--db-password`, `-Password`: the name as it ends, with what may stand between it and its value. */
const NAMED_OPTION_RE = /(?:key|pass|pwd|secret|token|cookie|credential)[\w-]{0,40}(?=[ \t]+[^\s-]|[ \t]*\\\r?\n|\\?["'][ \t\r\n]*,)/gi;
const MAX_NAME_CHARS = 64;
/** No path is longer. */
const MAX_PATH_CHARS = 4_096;

/** In a description of a program this stands for the value: `--password string`, `--token TOKEN`. */
const STANDS_FOR_VALUE_RE = /^(?:string|strings|str|text|value|word|name|path|file|filename|stdin|type|option|options|flag|flags|argument|parameter|switch|instead|[A-Z][A-Z_]*(?:PASSWORD|TOKEN|KEY|SECRET)|PASS|PASSWORD|TOKEN|SECRET|KEY|VALUE|STRING)$/;

const BLANK_RE = /(?:[ \t]|\\\r?\n|\\\\\\n)*/y;
const PLAIN_END_RE = /[\s"'\\]/g;
const COMMAND_END_RE = /[|;]|&(?=[&\s]|$)/y;
const LIST_STEP_RE = /[ \t\r\n]*,[ \t\r\n]*/y;
function matchEnd(re: RegExp, text: string, at: number): number {
  re.lastIndex = at;
  return re.test(text) ? re.lastIndex : -1;
}

interface Word {
  /** The word without quotes that stand around all of it. */
  readonly start: number;
  readonly end: number;
  /** Several blanks stood in front of it, as in the columns of a description. */
  readonly isApart: boolean;
  /** It is an entry of a list, which no shell reads. */
  readonly isListed?: boolean;
}

/**
 * What was read of the commands in a text. Each program on a long line is read to the end of its command, so that the
 * same words come up for all of them: they are read once, and the time grows with the text and not with its square.
 */
class ReadBefore {
  private readonly found = new Map<string, { readonly from: number; readonly to: number }>();
  private readonly places = new Map<string, Set<number>>();
  private readonly wordEnds = new Map<string, Map<number, number>>();
  private tail = { end: -1, start: -1, over: -1 };
  /** The last part that was hidden. */
  hidden = { start: -1, end: -1 };

  /** With `code`, what a shell runs inside of a password stays. */
  constructor(readonly scan: TextScan, readonly code: ShellCode | undefined) {}

  /** The first place from `from` on where `what` stands and `isRight`, or the end of the text. */
  next(what: string, from: number, kind: string, isRight: (at: number) => boolean): number {
    const { text } = this.scan;
    const key = `${kind}${what}`;
    const last = this.found.get(key);
    if (last && from >= last.from && from <= last.to) return last.to;
    let to = text.indexOf(what, from);
    while (to !== -1 && !isRight(to)) to = text.indexOf(what, to + 1);
    if (to === -1) to = text.length;
    this.found.set(key, { from, to });
    return to;
  }

  /** Whether words of this kind are read from this place on for the first time. */
  isNew(kind: string, at: number): boolean {
    const places = this.places.get(kind) ?? new Set<number>();
    if (places.has(at)) return false;
    if (places.size === 0) this.places.set(kind, places);
    places.add(at);
    return true;
  }

  /** Where the words end that were read through these places. */
  endsOf(kind: string): Map<number, number> {
    const ends = this.wordEnds.get(kind) ?? new Map<number, number>();
    if (ends.size === 0) this.wordEnds.set(kind, ends);
    return ends;
  }

  /** The signs that end a command or a sentence, at the end of the word up to `end`: where they start, and where the last one stands that ends the command. */
  tailOf(end: number): { readonly start: number; readonly over: number } {
    if (this.tail.end === end) return this.tail;
    const { text } = this.scan;
    let start = end;
    let over = -1;
    while (start > 0 && /[;|&)`,]/.test(text[start - 1]!)) {
      start -= 1;
      if (over === -1 && /[;|&]/.test(text[start]!)) over = start;
    }
    this.tail = { end, start, over };
    return this.tail;
  }
}

/** Reads the words of a command one after the other. */
class CommandWords {
  /** The quotes the command itself stands in; one of them ends it. */
  private around: readonly string[];
  /** The quote around nothing but the program: `"/opt/my tools/mysql" -psecret`. */
  private readonly aroundProgram: string | undefined;
  private readonly text: string;
  private at: number;
  private isOver = false;

  constructor(private readonly before: ReadBefore, start: number, from: number) {
    const { text } = before.scan;
    this.text = text;
    this.at = from;
    this.around = ['\\"', '"', "'"].filter((quote) => before.scan.isInQuotes(quote, start));
    this.aroundProgram = this.around.find((quote) => {
      if (!/["'\\/]/.test(text[start - 1] ?? '')) return false;
      const nearby = text.slice(Math.max(0, start - MAX_PATH_CHARS), start);
      const at = nearby.lastIndexOf(quote);
      return at !== -1 && /^(?:[^"'\n]*[\\/])?$/.test(nearby.slice(at + quote.length));
    });
  }

  /** Whether an earlier command of this kind was read from here on. */
  isKnown(kind: string): boolean {
    return !this.isOver && !this.before.isNew(`${kind} ${this.around.join(' ')}`, this.at);
  }

  private endsAround(at: number): string | undefined {
    return this.opensInQuotes(at) ? undefined : this.around.find((quote) => this.text.startsWith(quote, at));
  }

  private opensInQuotes(at: number): boolean {
    return this.text.startsWith(QUOTE_IN_QUOTES, at) && this.around.includes("'");
  }

  /** In quotes, as in JSON, the end of a line is written `\n`. */
  private endsLine(at: number): boolean {
    const { text } = this;
    const ch = text[at];
    return ch === '\n' || ch === '\r' || (ch === '\\' && this.around.length > 0 && (text[at + 1] === 'n' || text[at + 1] === 'r'));
  }

  next(): Word | undefined {
    if (this.isOver) return undefined;
    const { text } = this;
    const from = this.at;
    this.at = matchEnd(BLANK_RE, text, from);
    const quote = this.endsAround(this.at);
    if (quote !== undefined) return this.nextInList(quote);
    if (this.at >= text.length || this.endsLine(this.at) || matchEnd(COMMAND_END_RE, text, this.at) !== -1) return this.finish();
    return this.readWord(this.at - from > 1);
  }

  private finish(): undefined {
    this.isOver = true;
    return undefined;
  }

  /** `"curl","-u","name:secret"` */
  private nextInList(quote: string): Word | undefined {
    const { text } = this;
    const behind = this.at + quote.length;
    const step = matchEnd(LIST_STEP_RE, text, behind);
    if (step === -1 || !text.startsWith(quote, step)) {
      if (quote !== this.aroundProgram || !this.around.includes(quote) || !/[ \t]/.test(text[behind] ?? '')) return this.finish();
      this.around = this.around.filter((one) => one !== quote);
      this.at = behind;
      return this.next();
    }
    const start = step + quote.length;
    const end = this.closing(quote, start);
    this.at = end;
    return { start, end, isApart: false, isListed: true };
  }

  private readWord(isApart: boolean): Word {
    const { text } = this;
    const from = this.at;
    const isOption = text[from] === '-';
    const passed: number[] = [];
    const ends = this.before.endsOf(`${isOption} ${this.around.join(' ')}`);
    let i = from;
    let wholeQuote: Word | undefined;
    for (;;) {
      i = this.before.scan.next(PLAIN_END_RE, i);
      if (i >= text.length) break;
      const known = ends.get(i);
      if (known !== undefined && i !== from) {
        i = known;
        break;
      }
      passed.push(i);
      const ch = text[i]!;
      if (ch === ' ' || ch === '\t' || this.endsLine(i) || this.endsAround(i) !== undefined) break;
      if (ch === "'" && this.opensInQuotes(i)) {
        const start = i + QUOTE_IN_QUOTES.length;
        const close = this.before.next(QUOTE_IN_QUOTES, start, 'closing', () => true);
        if (i === from) wholeQuote = { start, end: close, isApart };
        i = Math.min(text.length, close + QUOTE_IN_QUOTES.length);
        continue;
      }
      if (ch === '\\') {
        const next = text[i + 1];
        if (next === '"' || next === "'") {
          const close = this.closing(ch + next, i + 2);
          if (i === from) wholeQuote = { start: i + 2, end: close, isApart };
          i = Math.min(text.length, close + 2);
          continue;
        }
        if (next === '\n' || next === '\r') break;
        i += 2;
        continue;
      }
      if (ch === '"' || (ch === "'" && (isOption || !isLetter(text[i - 1]) || !isLetter(text[i + 1])))) {
        const close = this.closing(ch, i + 1);
        if (i === from) wholeQuote = { start: i + 1, end: close, isApart };
        i = Math.min(text.length, close + 1);
        continue;
      }
      i += 1;
    }
    this.at = Math.min(i, text.length);
    for (const place of passed) ends.set(place, this.at);
    if (wholeQuote !== undefined && this.at <= wholeQuote.end + (text.startsWith(QUOTE_IN_QUOTES, wholeQuote.end) ? QUOTE_IN_QUOTES.length : 2)) return wholeQuote;
    const tail = this.before.tailOf(this.at);
    const end = Math.max(tail.start, Math.min(from + 1, this.at));
    if (tail.over >= end) this.isOver = true;
    return { start: from, end, isApart };
  }

  /** Where the quote closes, or the end of the text. */
  private closing(quote: string, from: number): number {
    const { text } = this;
    // The shell knows no sign that keeps a single quote from closing
    const isPlain = quote === "'" && this.around.length === 0;
    return this.before.next(quote, from, isPlain ? 'plain' : 'closing', (at) => {
      let backslashes = 0;
      while (!isPlain && text[at - 1 - backslashes] === '\\') backslashes += 1;
      return backslashes % 2 === 0;
    });
  }
}

/** Hides the password that begins at `start` in `word`. */
function hide(before: ReadBefore, start: number, word: Word, outSpans: RedactionSpan[]): void {
  if (start >= before.hidden.start && word.end <= before.hidden.end) return;
  const end = before.code === undefined || word.isListed ? word.end : before.code.endOfWord(start, word.end);
  const content = before.scan.text.slice(start, end);
  if (/^["']?\[REDACTED/.test(content) || /^[-"'\\]*$/.test(content) || isEmptyContent(withoutQuotes(content))) return;
  outSpans.push({ start, end, replacement: '[REDACTED]', priority: 60 });
  before.hidden = { start, end: word.end };
}

function withoutQuotes(content: string): string {
  const start = /^\\?["']/.exec(content)?.[0].length ?? 0;
  const end = /["']$/.test(content.slice(-1)) ? content.length - (content.at(-2) === '\\' ? 2 : 1) : content.length;
  return content.slice(start, Math.max(start, end));
}

/** The value of `option`: behind it in the same word, or `next` for the word after it. */
function valueOf(word: string, option: string): number | 'next' | undefined {
  if (word === option) return 'next';
  if (option.startsWith('--')) return word.startsWith(`${option}=`) ? option.length + 1 : undefined;
  if (option.startsWith('-') && word.startsWith(option)) return option.length;
  return undefined;
}

/** Hides the passwords in the command of the program whose name stands from `start` to `end`. */
function readCommand(before: ReadBefore, all: readonly PasswordOptions[], start: number, end: number, outSpans: RedactionSpan[]): void {
  const { text } = before.scan;
  const words = new CommandWords(before, start, text.startsWith('.exe', end) ? end + 4 : end);
  const kind = all.map((options) => PASSWORD_OPTIONS.indexOf(options)).join(' ');
  let active: readonly PasswordOptions[] = all.filter((options) => options.after === undefined);
  while (!words.isKnown(`${kind} ${active.length}`)) {
    const word = words.next();
    if (word === undefined) return;
    const written = text.slice(word.start, Math.min(word.end, word.start + 80));
    // Another program is looked at on its own
    if (OPTIONS_BY_PROGRAM.has(written)) return;
    if (all.some((options) => options.after === written)) active = all;
    if (!written.startsWith('-') && !active.some(({ given }) => given?.includes(written))) continue;
    let following: Word | undefined;
    for (const { given = [], attached = [], login = [], between = ':' } of active) {
      for (const option of [...given, ...attached, ...login]) {
        // `curl -sSu name:secret`
        const isLast = login.includes(option) && option.length === 2 && /^-[A-Za-z]{2,8}$/.test(written) && written.endsWith(option[1]!);
        const value = isLast ? 'next' : valueOf(written, option);
        if (value === undefined || (value === 'next' && attached.includes(option))) continue;
        if (value === 'next') following ??= words.next();
        const held = value === 'next' ? following : { ...word, start: word.start + value };
        if (held === undefined) continue;
        if (!login.includes(option)) hide(before, held.start, held, outSpans);
        else {
          const at = before.next(between, held.start, 'between', () => true);
          if (at + between.length <= held.end) hide(before, at + between.length, held, outSpans);
        }
      }
    }
    if (following !== undefined && OPTIONS_BY_PROGRAM.has(text.slice(following.start, Math.min(following.end, following.start + 80)))) return;
  }
}

function collectProgramSpans(before: ReadBefore, outSpans: RedactionSpan[]): void {
  const { text } = before.scan;
  let from = 0;
  OPTION_RE.lastIndex = 0;
  let word: RegExpExecArray | null | undefined;
  for (let option = OPTION_RE.exec(text); option !== null; option = OPTION_RE.exec(text)) {
    from = Math.max(from, option.index - MAX_OPTION_CHARS);
    if (word === undefined || (word !== null && word.index < from)) {
      PROGRAM_RE.lastIndex = from;
      word = PROGRAM_RE.exec(text);
    }
    if (word === null) return;
    for (; word !== null && word.index < option.index; word = PROGRAM_RE.exec(text)) {
      const end = word.index + word[0].length;
      // `"cd /srv\nmysql -psecret"` in JSON
      const start = text[word.index - 1] === '\\' && /^[nrt]/.test(word[0]) ? word.index + 1 : word.index;
      const options = OPTIONS_BY_PROGRAM.get(text.slice(start, end));
      if (options !== undefined && !/[.@-]/.test(text[start - 1] ?? '')) readCommand(before, options, start, end, outSpans);
    }
    from = option.index;
  }
}

function collectNamedOptionSpans(before: ReadBefore, outSpans: RedactionSpan[]): void {
  const { scan } = before;
  const { text } = scan;
  NAMED_OPTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NAMED_OPTION_RE.exec(text)) !== null) {
    const nameEnd = match.index + match[0].length;
    let start = match.index;
    while (start > 0 && match.index - start < MAX_NAME_CHARS && /[\w-]/.test(text[start - 1]!)) start -= 1;
    const dashes = /^--?(?=[A-Za-z])/.exec(text.slice(start, start + 3))?.[0].length;
    if (dashes === undefined) continue;
    const name = text.slice(start + dashes, nameEnd);
    const strength = nameStrength(name);
    if (strength === undefined) continue;
    const word = new CommandWords(before, start, nameEnd).next();
    if (word === undefined || word.end <= word.start) continue;
    const content = text.slice(word.start, word.end);
    // `unknown options "--password", "--host"`
    if (/^--?[A-Za-z]/.test(content)) continue;
    const isQuoted = /["']/.test(text[word.start - 1] ?? '');
    if (!isQuoted) {
      if (/^[-<>([{|]/.test(content) || STANDS_FOR_VALUE_RE.test(content) || startsSentence(text, word.start)) continue;
      // `--password   Password of the account`
      if (word.isApart && /^[A-Za-z]+$/.test(content) && /^[ \t][A-Za-z]/.test(text.slice(word.end, word.end + 2))) continue;
      // `docker build --secret id=name,src=file`
      if (/^(?:id|type|source|src)=/.test(content)) continue;
    }
    const site = { text, scan, name, nameStart: start + dashes, delimiter: '=', tight: true } as const;
    if (!isQuoted && isReference(site, word.start, word.end)) continue;
    if (isSecretContent(strength, name, content)) hide(before, word.start, word, outSpans);
  }
}

/** `bash -c 'tool --password='\''secret'\'''` */
function collectInnerQuotedSpans(scan: TextScan, outSpans: RedactionSpan[]): void {
  const { text } = scan;
  const opening = `=${QUOTE_IN_QUOTES}`;
  for (let at = text.indexOf(opening); at !== -1;) {
    let nameStart = at;
    while (nameStart > 0 && at - nameStart < MAX_NAME_CHARS && /[\w-]/.test(text[nameStart - 1]!)) nameStart -= 1;
    const start = at + opening.length;
    const close = text.indexOf(QUOTE_IN_QUOTES, start);
    if (close === -1) return;
    const name = text.slice(nameStart, at).replace(/^-+/, '');
    const strength = nameStrength(name);
    const content = text.slice(start, close);
    const isSecret = strength !== undefined && !isEmptyContent(content) && !/^\[REDACTED/.test(content) && isSecretContent(strength, name, content);
    if (isSecret && scan.isInQuotes("'", nameStart)) outSpans.push({ start, end: close, replacement: '[REDACTED]', priority: 60 });
    at = text.indexOf(opening, close + QUOTE_IN_QUOTES.length);
  }
}

/** With `code`, a password ends where something begins that a shell runs. */
export function collectCommandSpans(scan: TextScan, outSpans: RedactionSpan[], code?: ShellCode): void {
  const before = new ReadBefore(scan, code);
  collectProgramSpans(before, outSpans);
  collectNamedOptionSpans(before, outSpans);
  collectInnerQuotedSpans(scan, outSpans);
}
