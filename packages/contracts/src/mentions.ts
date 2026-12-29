/**
 * `@name` in a message names a file, `@"name"` one with spaces in its name. In quotes `\"` stands for a quotation mark,
 * `\\` for a backslash, and `\u000a` for a sign that ends a line or can't be seen.
 */

/** Control characters, and the ones that end a line or turn the direction of a text. */
const UNSEEN = '\\x00-\\x1f\\x7f-\\x9f\\u2028-\\u202e\\u2066-\\u2069';
const HAS_UNSEEN = new RegExp(`[${UNSEEN}]`);
const EACH_UNSEEN = new RegExp(`[${UNSEEN}]`, 'g');
const NEEDS_QUOTES = new RegExp(`^"|[\\s${UNSEEN}]`);

/** How a file stands after the `@`. The quote of a folder stays open, for what is in it. */
export function mentionOf(path: string): string {
  if (!NEEDS_QUOTES.test(path)) return path;
  const name = path.replace(/["\\]/g, '\\$&').replace(EACH_UNSEEN, (sign) => `\\u${sign.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return `"${name}${path.endsWith('/') ? '' : '"'}`;
}

/** How a file stands in a list: with its name, or as it is written after the `@` when not all of that can be seen. */
export const listedAs = (path: string): string => (HAS_UNSEEN.test(path) ? mentionOf(path) : path);

/** Which file of a list is marked first: behind the whole name of a folder the first one in it, as the folder stands there already. */
export function firstMarked(files: readonly string[], begun: string): number {
  if (!begun.endsWith('/')) return 0;
  const folder = files.find((path) => mentionOf(path) === begun);
  return folder === undefined ? 0 : Math.max(0, files.findIndex((path) => path !== folder && path.startsWith(folder)));
}

/** The name for what stands in quotes. A backslash at the end is the beginning of a sign that is still being typed. */
const unquoted = (written: string): string =>
  written.replace(/\\(?:u([\da-fA-F]{4})|(["\\])|$)/g, (_, code?: string, sign = '') => (code ? String.fromCharCode(parseInt(code, 16)) : sign));

/** Where a name in quotes ends that begins at `start`: at its second quote, or at the end of the line. Behind `end` when that is within a sign. */
function endOfQuoted(text: string, start: number, end = text.length): number {
  let at = start;
  while (at < end && text[at] !== '"' && text[at] !== '\n') at += text[at] === '\\' && /["\\]/.test(text[at + 1] ?? '') ? 2 : 1;
  return at;
}

/** What is typed of a name at the cursor, as it stands there, with its quote if it has one. None is while the cursor stands in the middle of it. */
export function begunMention(text: string, cursor = text.length): string | undefined {
  if (/^[\p{L}\p{M}\p{N}_./\\-]/u.test(text.slice(cursor, cursor + 2))) return undefined;
  const lineStart = text.slice(0, cursor).lastIndexOf('\n') + 1;
  const line = text.slice(lineStart, cursor);
  for (const { index, 0: { length } } of line.matchAll(/(?:^|\s)@"/g)) {
    const start = index + length;
    const end = endOfQuoted(text, lineStart + start, cursor);
    if (end >= cursor) return end === cursor ? line.slice(start - 1) : undefined;
  }
  return /(?:^|\s)@((?!")\S*)$/.exec(line)?.[1];
}

/** The part of a file's name that is typed there. */
export const typedName = (begun: string): string => (begun.startsWith('"') ? unquoted(begun.slice(1)) : begun);

/** The text with the whole name instead of the one that is being typed, and the cursor behind it. That of a folder goes on with what is in it. */
export function completeMention(text: string, cursor: number, name: string): { readonly text: string; readonly cursor: number } {
  const begun = begunMention(text, cursor);
  if (begun === undefined) return { text, cursor };
  const before = `${text.slice(0, cursor - begun.length)}${name}`;
  const after = text.slice(cursor);
  if (name.endsWith('/')) return { text: `${before}${after}`, cursor: before.length };
  // The end of the quote and a blank can be there already.
  return { text: `${before} ${after.replace(begun.startsWith('"') ? /^"? ?/ : /^ ?/, '')}`, cursor: before.length + 1 };
}

/** What a name without quotes could be, longest first: what stands behind it is often no part of it. */
function namesIn(plain: string): readonly string[] {
  const names = [plain, plain.replace(/\p{P}+$/u, '')];
  // `notes.md:12` and `a.ts,@b.ts`.
  const shorter = (name: string): string => name.replace(/[^\p{L}\p{M}\p{N}._/-][\p{L}\p{M}\p{N}._/-]*$/u, '');
  for (let [name, next] = [plain, shorter(plain)]; next !== name; [name, next] = [next, shorter(next)]) names.push(next);
  return [...new Set(names)].filter(Boolean);
}

export interface Mention {
  /** The names it could have, the likeliest first. */
  readonly names: readonly string[];
  /** Where its `@` stands. */
  readonly start: number;
  /** Where it ends when it is in quotes. */
  readonly quotedEnd?: number;
}

/** Each file that is named in a text, so that a very long one can be gone through in steps. No path is longer than 4,096 characters. */
export function* eachMention(text: string): Generator<Mention, void> {
  const name = /\S{1,4096}/y;
  // Most long texts have no `@` or few, and those are found at once.
  for (let start = text.indexOf('@'), next = 0; start >= 0; start = text.indexOf('@', next)) {
    next = start + 1;
    if (start > 0 && !/[\s(["']/.test(text[start - 1]!)) continue;
    name.lastIndex = next;
    const plain = name.exec(text)?.[0];
    if (plain === undefined) continue;
    const quoted = next + 1;
    const end = plain.startsWith('"') ? endOfQuoted(text, quoted) : quoted;
    // What the next one begins behind is no part of this one.
    if (end > quoted && text[end] === '"') {
      const written = text.slice(quoted, end);
      next = end + 2;
      // Somebody who typed it may have meant each backslash as it is.
      yield { names: [...new Set([unquoted(written), written])], start, quotedEnd: end + 1 };
    } else {
      next += plain.length + 1;
      yield { names: namesIn(plain), start };
    }
  }
}

/** For each file that is named in a text the names it could have, the likeliest first. */
export const mentionsIn = (text: string): readonly (readonly string[])[] => [...eachMention(text)].map(({ names }) => names);

/** The part of a name that could be nothing else. */
const SURE_NAME = /^(?!https?:)[\p{L}\p{M}\p{N}._/-]*[\p{L}\p{M}\p{N}]/iu;

/** Where the files stand that are named in a text, from the `@` to the end of the name. `known` are names that are files. */
export function mentionPlaces(text: string, known: ReadonlySet<string>): ReadonlyArray<{ readonly start: number; readonly end: number }> {
  return [...eachMention(text)].flatMap(({ names, start, quotedEnd }) => {
    if (quotedEnd !== undefined) return [{ start, end: quotedEnd }];
    const name = names.find((one) => known.has(one)) ?? SURE_NAME.exec(names[0] ?? '')?.[0];
    return name === undefined ? [] : [{ start, end: start + 1 + name.length }];
  });
}
