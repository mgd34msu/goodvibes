import { isSecretContent, nameStrength, standsOutAsSecret } from './credential-names.ts';
import { byProgram, isNoPassword, looksLikeOption, programName, standsForValue } from './password-options.ts';

/** Finds passwords that programs are given without an option: `redis-cli auth secret`, `npm config set TOKEN secret`. */

interface PasswordPlace {
  readonly programs: string;
  /** Only behind such a word. */
  readonly behind?: RegExp;
  /** Which of the words that follow it is: this one, the `last` of one or two, or each one behind a name that says so. */
  readonly place: number | 'last' | 'named';
  /** A name stands in front of it in the same word. */
  readonly between?: string;
  /** Words that don't count. */
  readonly skips?: RegExp;
}

const PLACES: readonly PasswordPlace[] = [
  { programs: 'aws npm pnpm yarn dotnet', behind: /^set$/, place: 'named' },
  { programs: 'git', behind: /^config$/, place: 'named' },
  { programs: 'rclone', behind: /^(?:create|update|password)$/, place: 'named' },
  { programs: 'rclone', behind: /^obscure$/, place: 1 },
  { programs: 'crudini', behind: /^--set$/, place: 'named' },
  { programs: 'consul etcdctl', behind: /^put$/, place: 'named' },
  { programs: 'setx', place: 'named' },
  { programs: 'poetry composer', behind: /^(?:pypi-token|http-basic|bearer|gitlab-token|github-oauth)\./, place: 'last' },
  { programs: 'bundle', behind: /^config$/, place: 1, between: ':' },
  { programs: 'sqlplus', place: 1, between: '/' },
  { programs: 'redis-cli', behind: /^auth$/i, place: 'last' },
  { programs: 'redis-cli', behind: /^(?:set|setex|hset)$/i, place: 'named' },
  { programs: 'mysqladmin mariadb-admin', behind: /^password$/, place: 1 },
  { programs: 'vault cargo', behind: /^login$/, place: 1 },
  { programs: 'ngrok', behind: /^(?:add-)?authtoken$/, place: 1 },
  { programs: 'cloudflared', behind: /^install$/, place: 1 },
  { programs: 'nuget', behind: /^push$/i, place: 2 },
  { programs: 'nuget', behind: /^setapikey$/i, place: 1 },
  { programs: 'wpa_passphrase', place: 2 },
  { programs: 'pdftk', behind: /^(?:user|owner|input)_pw$/, place: 1 },
  { programs: 'qpdf', behind: /^--encrypt$/, place: 1 },
  { programs: 'qpdf', behind: /^--encrypt$/, place: 2 },
  { programs: 'net', behind: /^use$/i, place: 1, skips: /^(?:[a-z]:$|\\|\/|\*)/i },
  { programs: 'net', behind: /^user$/i, place: 2, skips: /^\// },
];

const BY_PROGRAM = byProgram(PLACES);

/** Whether a program of this name may be given a password without an option. */
export const isPlacingProgram = (name: string): boolean => name === 'htpasswd' || BY_PROGRAM.has(name);

const PROGRAM_RE = new RegExp(`\\b[nrt]?(${[...BY_PROGRAM.keys(), 'htpasswd'].join('|')})(?=(?:\\.exe)?[ \\t"'\\\\])`, 'g');

/** Where such programs stand in a text, with a space or quotes behind them. */
export function* placingProgramsIn(text: string): Generator<{ readonly start: number; readonly end: number }> {
  for (const match of text.matchAll(PROGRAM_RE)) {
    const end = match.index + match[0].length;
    const start = end - match[1]!.length;
    const before = text[match.index - 1] ?? '';
    // `"cd /srv\nnpm config set ..."` in JSON
    if (start > match.index ? before === '\\' : !/[.@-]/.test(before)) yield { start, end };
  }
}

export interface PlacedPassword {
  /** Which word it is in. */
  readonly at: number;
  /** Where it begins in it. */
  readonly from: number;
}

/** In a text that may be a sentence, whether the word at `at` may be a password: `cargo login fails without a network`. */
export function mayBePassword(words: readonly string[], at: number): boolean {
  const word = words[at]!;
  return standsOutAsSecret(word) || (at === words.length - 1 && /[A-Za-z\d]/.test(word) && !/^[<>|]|[.,:;!?)]$/.test(word) && !standsForValue(word));
}

const isOption = (word: string): boolean => /^-+$/.test(word) || word.startsWith('--') || looksLikeOption(word);
/** `username=dan` */
const NAMED_VALUE_RE = /^[\w.-]+=[^=]/;

/** `htpasswd -b file name secret`, `htpasswd -nb name secret` */
function placeForHtpasswd(words: readonly string[], program: number): PlacedPassword | undefined {
  let options = '';
  let places = 0;
  for (let at = program + 1; at < words.length; at += 1) {
    const word = words[at]!;
    if (/^-[a-zA-Z\d]+$/.test(word) && places === 0) {
      options += word;
      // `-C 10`: how much work it is to try passwords
      if (/[Cr]$/.test(word)) at += 1;
      continue;
    }
    places += 1;
    if (options.includes('b') && places === (options.includes('n') ? 2 : 3)) return { at, from: 0 };
  }
  return undefined;
}

/** Each word behind a name that says that it is a secret. */
function namedValues(words: readonly string[], from: number): PlacedPassword[] {
  const found: PlacedPassword[] = [];
  for (let at = from; at + 1 < words.length; at += 1) {
    // `//registry.example/:_authToken`, `Db:Password`, `profile.x.aws_secret_access_key`
    const written = /^(?:[\w.@:/-]*[.:/])?(\w[\w-]{0,80})$/.exec(words[at]!)?.[1];
    // `git config alias.token '!./run.sh'` says what runs later
    if (written === undefined || /^alias\./i.test(words[at]!)) continue;
    const name = /^(?:pass|requirepass|masterauth)$/i.test(written) ? 'password' : written;
    const strength = nameStrength(name);
    const value = words[at + 1]!;
    if (strength === undefined || isOption(value) || isNoPassword(() => undefined, name, value) || !isSecretContent(strength, name, value)) continue;
    found.push({ at: at + 1, from: 0 });
    at += 1;
  }
  return found;
}

/**
 * The passwords among the words of a command that only their place shows. The words may also be those of a sentence:
 * `mayBe` says whether such a one may be a password.
 */
export function placedPasswords(words: readonly string[], mayBe: (at: number) => boolean = () => true): readonly PlacedPassword[] {
  const found: PlacedPassword[] = [];
  const add = (one: PlacedPassword): void => {
    if (one.from < words[one.at]!.length && mayBe(one.at)) found.push(one);
  };
  let places: readonly PasswordPlace[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    const name = programName(word);
    if (name === 'htpasswd') {
      const placed = placeForHtpasswd(words, i);
      if (placed !== undefined) add(placed);
      return found;
    }
    const own = BY_PROGRAM.get(name);
    if (own !== undefined) places = own;
    for (const { behind, place, between, skips } of places) {
      if (behind === undefined ? own === undefined : own !== undefined || !behind.test(word)) continue;
      if (place === 'named') {
        namedValues(words, i + 1).forEach(add);
        return found;
      }
      if (between !== undefined) {
        const at = words.findIndex((one, j) => j > i && !one.includes('://') && /^[\w.-]+$/.test(one.slice(0, Math.max(0, one.indexOf(between)))));
        if (at !== -1) add({ at, from: words[at]!.indexOf(between) + 1 });
        return found;
      }
      const directly: number[] = [];
      for (let at = i + 1; at < words.length && directly.length < 3 && !isOption(words[at]!); at += 1) {
        if (skips?.test(words[at]!) !== true) directly.push(at);
      }
      if (place === 'last') {
        if (directly.length > 0 && directly.length < 3) add({ at: directly.at(-1)!, from: 0 });
        continue;
      }
      const at = directly[place - 1];
      if (at !== undefined) {
        if (!NAMED_VALUE_RE.test(words[at]!)) add({ at, from: 0 });
        continue;
      }
      // Options stand between them, of which it isn't known whether they take a value.
      for (let later = i + 1; later < words.length; later += 1) {
        if (!isOption(words[later]!) && !NAMED_VALUE_RE.test(words[later]!) && standsOutAsSecret(words[later]!)) add({ at: later, from: 0 });
      }
      return found;
    }
  }
  return found;
}
