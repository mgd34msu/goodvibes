/** `@name` in a message names a file, `@"name"` one with spaces in its name. */

/** The name that is being typed at the end of a text, with its quote if it has one. */
export const begunMention = (text: string): string | undefined => /(?:^|\s)@("[^"\n]*|(?!")\S*)$/.exec(text)?.[1];

/** The text with the whole name instead of the one that is being typed. That of a folder goes on with what is in it. */
export function completeMention(text: string, name: string): string {
  const begun = begunMention(text);
  return begun === undefined ? text : `${text.slice(0, text.length - begun.length)}${name}${name.endsWith('/') ? '' : ' '}`;
}

/** How a file stands after the `@`. The quote of a folder stays open, for what is in it. */
export const mentionOf = (path: string): string => (/^"|\s/.test(path) ? `"${path}${path.endsWith('/') ? '' : '"'}` : path);

/** For each file that is named in a text the names it could have, longest first: what stands behind one is often no part of it. */
export function mentionsIn(text: string): readonly (readonly string[])[] {
  return [...text.matchAll(/(?:^|\s)@(?:"([^"\n]+)"|(\S+))/g)].map(([, quoted, plain = '']) => {
    if (quoted) return [quoted];
    const names = [plain, plain.replace(/\p{P}+$/u, '')];
    // `notes.md:12` and `a.ts,@b.ts`.
    const shorter = (name: string): string => name.replace(/[^\p{L}\p{M}\p{N}._/-][\p{L}\p{M}\p{N}._/-]*$/u, '');
    for (let [name, next] = [plain, shorter(plain)]; next !== name; [name, next] = [next, shorter(next)]) names.push(next);
    return [...new Set(names)].filter(Boolean);
  });
}
