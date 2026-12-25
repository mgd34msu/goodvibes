import { isSecretContent, nameStrength } from './credential-names.ts';
import { isEmptyContent, isReference } from './references.ts';
import { startsSentence } from './sentences.ts';
import type { RedactionSpan } from './spans.ts';
import type { TextScan } from './text-scan.ts';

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

/** In a description of a program this stands for the value: `--password string`, `--token TOKEN`. */
const STANDS_FOR_VALUE_RE = /^(?:string|strings|str|text|value|word|name|path|file|filename|stdin|type|option|options|flag|flags|argument|parameter|switch|instead|[A-Z][A-Z_]*(?:PASSWORD|TOKEN|KEY|SECRET)|PASS|PASSWORD|TOKEN|SECRET|KEY|VALUE|STRING)$/;

const BLANK_RE = /(?:[ \t]|\\\r?\n|\\\\\\n)*/y;
const PLAIN_RE = /[^\s"'\\]+/y;
const COMMAND_END_RE = /[|;]|&(?=[&\s]|$)/y;
const LIST_STEP_RE =/[ \t\r\n]*,[ \t\r\n]*/y;

function matchEnd(re: RegExp, text: string, at: number): number {
  re.lastIndex = at;
  return re.test(text) ? re.lastIndex : -1;
}

function isLetter(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z]/.test(ch);
}

interface Word {
  /** The word without quotes that stand around all of it. */
  readonly start: number;
  readonly end: number;
  /** Several blanks stood in front of it, as in the columns of a description. */
  readonly isApart: boolean;
}

/** Reads the words of a command one after the other. */
class CommandWords {
  /** The quotes the command itself stands in; one of them ends it. */
  private readonly around: readonly string[];
  private at: number;
  private isOver = false;

  constructor(private readonly text: string, scan: TextScan, start: number, from: number) {
    this.at = from;
    const isOpen = (quote: '"' | "'", escaped: boolean): boolean => scan.quotesBefore(escaped ? `\\${quote}` : quote, start, (i) =>
      (escaped || text[i - 1] !== '\\') && !(quote === "'" && isLetter(text[i - 1]) && isLetter(text[i + 1]))) % 2 === 1;
    this.around = [...(isOpen('"', false) ? ['"'] : []), ...(isOpen("'", false) ? ["'"] : []), ...(isOpen('"', true) ? ['\\"'] : [])];
  }

  private endsAround(at: number): string | undefined {
    return this.around.find((quote) => this.text.startsWith(quote, at));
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
    const step = matchEnd(LIST_STEP_RE, text, this.at + quote.length);
    if (step === -1 || !text.startsWith(quote, step)) return this.finish();
    const start = step + quote.length;
    const end = this.closing(quote, start);
    this.at = end;
    return { start, end, isApart: false };
  }

  private readWord(isApart: boolean): Word {
    const { text } = this;
    const from = this.at;
    let i = from;
    let wholeQuote: Word | undefined;
    for (;;) {
      PLAIN_RE.lastIndex = i;
      if (PLAIN_RE.test(text)) i = PLAIN_RE.lastIndex;
      if (i >= text.length) break;
      const ch = text[i]!;
      if (ch === ' ' || ch === '\t' || this.endsLine(i) || this.endsAround(i) !== undefined) break;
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
      if (ch === '"' || (ch === "'" && !(text[from] !== '-' && isLetter(text[i - 1]) && isLetter(text[i + 1])))) {
        const close = this.closing(ch, i + 1);
        if (i === from) wholeQuote = { start: i + 1, end: close, isApart };
        i = Math.min(text.length, close + 1);
        continue;
      }
      i += 1;
    }
    this.at = Math.min(i, text.length);
    if (wholeQuote !== undefined && this.at <= wholeQuote.end + 2) return wholeQuote;
    let end = this.at;
    while (end > from + 1 && /[;|&)`,]/.test(text[end - 1]!)) {
      if (/[;|&]/.test(text[end - 1]!)) this.isOver = true;
      end -= 1;
    }
    return { start: from, end, isApart };
  }

  /** Where the quote closes, or the end of the text. */
  private closing(quote: string, from: number): number {
    const { text } = this;
    for (let at = text.indexOf(quote, from); at !== -1; at = text.indexOf(quote, at + 1)) {
      let backslashes = 0;
      while (text[at - 1 - backslashes] === '\\') backslashes += 1;
      if (backslashes % 2 === 0 || (quote === "'" && this.around.length === 0)) return at;
    }
    return text.length;
  }
}

function hide(text: string, start: number, end: number, outSpans: RedactionSpan[]): void {
  const content = text.slice(start, end);
  if (/^["']?\[REDACTED/.test(content) || /^[-"'\\]*$/.test(content) || isEmptyContent(content.replace(/^\\?["']|\\?["']$/g, ''))) return;
  outSpans.push({ start, end, replacement: '[REDACTED]', priority: 60 });
}

/** The value of `option`: behind it in the same word, or `next` for the word after it. */
function valueOf(word: string, option: string): number | 'next' | undefined {
  if (word === option) return 'next';
  if (option.startsWith('--')) return word.startsWith(`${option}=`) ? option.length + 1 : undefined;
  if (option.startsWith('-') && word.startsWith(option)) return option.length;
  return undefined;
}

/** Hides the passwords in the command of the program whose name stands from `start` to `end`. */
function readCommand(scan: TextScan, all: readonly PasswordOptions[], start: number, end: number, outSpans: RedactionSpan[]): void {
  const { text } = scan;
  const words = new CommandWords(text, scan, start, text.startsWith('.exe', end) ? end + 4 : end);
  let active = all.filter((options) => options.after === undefined);
  for (let word = words.next(); word !== undefined; word = words.next()) {
    const written = text.slice(word.start, Math.min(word.end, word.start + 80));
    // Another program is looked at on its own, so that no text is read twice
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
        const held = value === 'next' ? following : { start: word.start + value, end: word.end };
        if (held === undefined) continue;
        if (!login.includes(option)) hide(text, held.start, held.end, outSpans);
        else {
          const at = text.slice(held.start, held.end).indexOf(between);
          if (at !== -1) hide(text, held.start + at + between.length, held.end, outSpans);
        }
      }
    }
    if (following !== undefined && OPTIONS_BY_PROGRAM.has(text.slice(following.start, Math.min(following.end, following.start + 80)))) return;
  }
}

function collectProgramSpans(scan: TextScan, outSpans: RedactionSpan[]): void {
  const { text } = scan;
  let from = 0;
  OPTION_RE.lastIndex = 0;
  for (let option = OPTION_RE.exec(text); option !== null; option = OPTION_RE.exec(text)) {
    PROGRAM_RE.lastIndex = Math.max(from, option.index - MAX_OPTION_CHARS);
    for (let word = PROGRAM_RE.exec(text); word !== null && word.index < option.index; word = PROGRAM_RE.exec(text)) {
      const end = word.index + word[0].length;
      // `"cd /srv\nmysql -psecret"` in JSON
      const start = text[word.index - 1] === '\\' && /^[nrt]/.test(word[0]) ? word.index + 1 : word.index;
      const options = OPTIONS_BY_PROGRAM.get(text.slice(start, end));
      if (options !== undefined && !/[.@-]/.test(text[start - 1] ?? '')) readCommand(scan, options, start, end, outSpans);
    }
    from = option.index;
  }
}

function collectNamedOptionSpans(scan: TextScan, outSpans: RedactionSpan[]): void {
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
    const words = new CommandWords(text, scan, start, nameEnd);
    const word = words.next();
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
    if (isSecretContent(strength, name, content)) hide(text, word.start, word.end, outSpans);
  }
}

export function collectCommandSpans(scan: TextScan, outSpans: RedactionSpan[]): void {
  collectProgramSpans(scan, outSpans);
  collectNamedOptionSpans(scan, outSpans);
}
