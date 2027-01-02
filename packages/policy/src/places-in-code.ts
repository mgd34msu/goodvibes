/**
 * The files and folders that code in Python, JavaScript, Perl, Ruby or PHP gives to a call that opens, lists, moves or copies
 * something. A place is known as far as it is written out from its start: in the call, in a variable that is set once, or in parts
 * that are put together. What the code only prints, compares or keeps in a list is none.
 */

import { dirname, isAbsolute } from 'node:path';
import { argumentsAt, folderOf, goThrough, isFilledIn, LANGUAGES, openingBefore, readSource, receiverBefore, TooMuch } from './code-deletions.ts';
import { readerOf, setTo, textOf } from './commands-in-code.ts';
import { fullPath } from './deletion-paths.ts';
import { readStringLiteral, splitTopLevelArgs } from './inline-code-inspection.ts';

export interface PlacesInCode {
  readonly named: readonly string[];
  /** Those that are moved or copied with everything in them. */
  readonly taken: readonly string[];
}

interface Code {
  readonly language: string;
  readonly code: string;
  /** Where the script is. */
  readonly path?: string | undefined;
}

/** The start of a place, or all of it. */
interface Known {
  readonly text: string;
  readonly isWhole: boolean;
}

const TAKES_A_FOLDER: ReadonlySet<string> = new Set(['archive', 'copy', 'copytree', 'cp', 'move', 'mv', 'rename', 'renames']);
/** A call with one of these words in its name is given a place. */
const TAKES_A_PLACE: ReadonlySet<string> = new Set([
  ...TAKES_A_FOLDER, 'access', 'chdir', 'children', 'chmod', 'chown', 'connect', 'copy2', 'copyfile', 'database', 'dir', 'entries', 'exist',
  'exists', 'file', 'fopen', 'foreach', 'fwalk', 'genfromtxt', 'glob', 'iglob', 'import', 'include', 'iterdir', 'lines', 'link', 'listdir', 'load', 'loadtxt',
  'lstat', 'makedirs', 'mkdir', 'open', 'opendir', 'path', 'read', 'readdir', 'readfile', 'readlines', 'readlink', 'require', 'rglob', 'save',
  'savetxt', 'scandir', 'stat', 'stream', 'symlink', 'touch', 'truncate', 'walk', 'write',
]);
/** A call that has only these words in its name writes a text, which can look like a place. */
const WRITES_A_TEXT: ReadonlySet<string> = new Set(['append', 'bytes', 'contents', 'file', 'output', 'put', 'sync', 'text', 'write']);
/** It only makes a path of a text. What uses the path counts by itself. */
const MAKES_A_PATH_RE = /^(?:Pure)?(?:Posix|Windows)?Path(?:name)?$/;
const HERE_RE = /^(?:(?:os\.)?getcwd\(\)|(?:pathlib\.)?Path(?:\.cwd)?\(\)|(?:process|Deno)\.cwd\(\)|Dir\.pwd)$/;
const WHERE_THE_SCRIPT_IS_RE = /^(?:__dirname|__DIR__|__dir__|import\.meta\.dir(?:name)?|os\.path\.dirname\((?:os\.path\.(?:abspath|realpath)\(__file__\)|__file__)\)|(?:pathlib\.)?Path\(__file__\)(?:\.(?:resolve|absolute)\(\))?\.parent)$/;
const PUTS_TOGETHER_RE = /^(?:new\s+)?(?:([\s\S]+)\.)?(?:join|resolve|joinpath|abspath|realpath|normpath|normalize|expanduser|fspath|str|\w*Path|Pathname)$/;
const STAYS_THE_SAME_RE = /\.(?:resolve|absolute|expanduser|as_posix|toString)\(\)$/;
/** A place is never written out in more than this. */
const MAX_CHARS = 5_000;

/** What a call is given, each with the name of its setting if it has one. */
type Given = ReadonlyArray<{ readonly setting: string; readonly value: string }>;

/** Which of it can be a place. `words` are those in the name of the call. */
function placesAmong(words: readonly string[], receiver: string, given: Given): readonly string[] {
  if (!words.some((word) => /^(?:append|output|put|write)$/.test(word)) || !words.every((word) => WRITES_A_TEXT.has(word))) return given.map(({ value }) => value);
  const inOrder = given.filter(({ setting }) => !setting);
  // `writeFile('a', text)` and `File.write('a', text)`, but not `file.write(text)`
  const isPlaceFirst = words.includes('file') || (inOrder.length > 1 && !/std(?:out|err)$/i.test(receiver));
  return [
    ...(isPlaceFirst ? inOrder.slice(0, 1) : []),
    ...given.filter(({ setting }) => /file|name|path/i.test(setting)),
  ].map(({ value }) => value);
}

export function placesInCode({ language: languageName, code, path }: Code, startsIn: string, homeDir: string): PlacesInCode {
  const language = LANGUAGES[languageName];
  if (!language) return { named: [], taken: [] };
  const reader = readerOf(code, language, homeDir);
  const { source } = reader;
  const { bare } = source;

  const putTogether = (parts: readonly (Known | undefined)[], between: '' | '/'): Known | undefined => {
    let text: string | undefined;
    for (const part of parts) {
      if (part === undefined) {
        // `'data/' + name`, but not `'data' + name`
        const known = between === '/' ? text : text?.slice(0, text.lastIndexOf('/') + 1);
        return known ? { text: known, isWhole: false } : undefined;
      }
      text = text === undefined || (between === '/' && isAbsolute(part.text)) ? part.text : text + between + part.text;
      if (!part.isWhole) return { text, isWhole: false };
    }
    return text === undefined ? undefined : { text, isWhole: true };
  };

  const splitAt = (text: string, sign: '+' | '/'): readonly string[] => {
    const inside = readSource(text, language);
    const parts: string[] = [];
    let from = 0;
    for (let at = inside.bare.indexOf(sign); at >= 0; at = inside.bare.indexOf(sign, at + 1)) {
      if (openingBefore(inside.brackets, at) !== undefined) continue;
      parts.push(text.slice(from, at));
      from = at + 1;
    }
    return [...parts, text.slice(from)];
  };

  const placeOf = (expr: string, depth = 0): Known | undefined => {
    const text = expr.trim().replace(STAYS_THE_SAME_RE, '');
    if (text === '' || text.length > MAX_CHARS || depth > 6) return undefined;
    goThrough(source, text.length);
    const of = (part: string): Known | undefined => placeOf(part, depth + 1);
    if (HERE_RE.test(text)) return { text: '.', isWhole: true };
    if (WHERE_THE_SCRIPT_IS_RE.test(text)) return { text: path === undefined ? '.' : dirname(path), isWhole: true };
    const whole = textOf(reader, text);
    if (whole !== undefined) return { text: whole, isWhole: true };
    if (/^[A-Za-z_$][\w$]*$/.test(text)) {
      const value = setTo(reader, text);
      return value === undefined ? undefined : of(value);
    }
    const literal = readStringLiteral(text, 0);
    if (literal?.endIndex === text.length && isFilledIn(text, language)) {
      const parts = literal.value.split(language === 'python' ? /\{([^{}]*)\}/ : /[$#]\{([^{}]*)\}/);
      return putTogether(parts.map((part, at) => (at % 2 === 0 ? { text: part, isWhole: true } : of(part))), '');
    }
    for (const sign of language === 'python' ? ['+', '/'] as const : ['+'] as const) {
      const parts = splitAt(text, sign);
      if (parts.length > 1) return putTogether(parts.map(of), sign === '/' ? '/' : '');
    }
    const open = [...readSource(text, language).brackets.closed].find(([, close]) => close === text.length - 1)?.[0];
    if (open === undefined) return undefined;
    const given = text.slice(open + 1, -1);
    if (open === 0) return of(given);
    const [head, receiver] = PUTS_TOGETHER_RE.exec(text.slice(0, open).trimEnd()) ?? [];
    if (head === undefined) return undefined;
    return putTogether([...(head.endsWith('joinpath') && receiver ? [receiver] : []), ...splitTopLevelArgs(given)].map(of), '/');
  };

  const named = new Set<string>();
  const taken = new Set<string>();
  try {
    const cwd = fullPath(startsIn, folderOf(source) ?? '.', homeDir);
    const add = (to: Set<string>, place: Known | undefined): void => {
      if (place?.text.trim() && !/^[a-z][\w+.-]+:\/\/|\n/i.test(place.text)) to.add(fullPath(cwd, place.text, homeDir));
    };
    const calls = language === 'perl' || language === 'ruby' ? /(?<![\w$@%&:])[A-Za-z_]\w*(?![\w$])/g : /(?<![\w$])[A-Za-z_][\w$]*(?=\s*\()/g;
    for (const { 0: name, index } of bare.matchAll(calls)) {
      const words = name.split(/_|(?<=[a-z\d])(?=[A-Z])/).map((word) => word.toLowerCase());
      const before = bare.slice(Math.max(0, index - 200), index);
      // A text has a `replace` as well.
      const isReplace = /(?<![\w$.])os\.$/.test(before) && name === 'replace';
      if ((!isReplace && !words.some((word) => TAKES_A_PLACE.has(word))) || MAKES_A_PATH_RE.test(name) || /\b(?:def|function|class|sub)\s+$/.test(before)) continue;
      const link = /(?:\?\.|\.|::|->)\s*$/.exec(before)?.[0];
      const receiver = link === undefined ? '' : receiverBefore(source, index - link.length);
      const takesAFolder = isReplace || words.some((word) => TAKES_A_FOLDER.has(word));
      const given = (argumentsAt(source, index + name.length) ?? []).map((arg) => {
        const [, setting = '', value = arg] = /^(\w+)\s*=(?![=>~])\s*([\s\S]+)$/.exec(arg) ?? [];
        return { setting, value };
      });
      // `Path('data').read_text()` as well as `open('data')`
      for (const value of [receiver, ...placesAmong(words, receiver, given)]) add(named, placeOf(value));
      if (!takesAFolder) continue;
      const from = words.includes('archive')
        ? given.find(({ setting }) => setting === 'root_dir') ?? given[2]
        : given.length > 1 ? given[0] : undefined;
      const place = placeOf(from?.value ?? receiver);
      // Of `'data/' + name` only what has that name is taken.
      if (place?.isWhole) add(taken, place);
    }
  } catch (err) {
    if (!(err instanceof TooMuch)) throw err;
  }
  return { named: [...named], taken: [...taken] };
}
