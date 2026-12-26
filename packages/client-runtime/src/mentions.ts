/** `@name` in a message names a file, `@"name"` one with spaces in its name. */

/** The name that is being typed at the cursor, with its quote if it has one. None is while the cursor stands in the middle of it. */
export function begunMention(text: string, cursor = text.length): string | undefined {
  if (/^[\p{L}\p{M}\p{N}_./-]/u.test(text.slice(cursor, cursor + 2))) return undefined;
  return /(?:^|\s)@("[^"\n]*|(?!")\S*)$/.exec(text.slice(0, cursor))?.[1];
}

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

/** How a file stands after the `@`. The quote of a folder stays open, for what is in it. */
export const mentionOf = (path: string): string => (/^"|\s/.test(path) ? `"${path}${path.endsWith('/') ? '' : '"'}` : path);

/**
 * For each file that is named in a text the names it could have, longest first: what stands behind one is often no part of
 * it. No path is longer than 4,096 characters.
 */
export function mentionsIn(text: string): readonly (readonly string[])[] {
  return [...text.matchAll(/(?:^|[\s(["'])@(?:"([^"\n]+)"|(\S{1,4096}))/g)].map(([, quoted, plain = '']) => {
    if (quoted) return [quoted];
    const names = [plain, plain.replace(/\p{P}+$/u, '')];
    // `notes.md:12` and `a.ts,@b.ts`.
    const shorter = (name: string): string => name.replace(/[^\p{L}\p{M}\p{N}._/-][\p{L}\p{M}\p{N}._/-]*$/u, '');
    for (let [name, next] = [plain, shorter(plain)]; next !== name; [name, next] = [next, shorter(next)]) names.push(next);
    return [...new Set(names)].filter(Boolean);
  });
}
