/** What stands behind the name of a slash command, with its spaces and lines as they were typed. */
export interface TypedLine {
  readonly typed?: string | undefined;
}

/** What stands behind the first `count` words of a command, as it was typed. */
export function typedAfter({ typed }: TypedLine, args: readonly string[], count = 0): string {
  const text = (typed ?? args.join(' ')).trim();
  return text.slice(new RegExp(`^(?:\\S+\\s*){0,${count}}`).exec(text)?.[0].length);
}

/** A path that ends the command. It may stand in quotes, but needs none when there are spaces in it. */
export const typedPath = (line: TypedLine, args: readonly string[], count = 0): string =>
  typedAfter(line, args, count).replace(/^(["'])(.*)\1$/s, '$2');

/** The words of what was typed, with what stands in quotes as one: `--command "sleep 5"` has two, and `name="A B"` is one. */
export function wordsWithQuotes(typed: string): string[] {
  return Array.from(
    typed.matchAll(/([^\s"'=]+=)?(["'])(.*?)\2(?=\s|$)|\S+/gs),
    (match) => (match[2] === undefined ? match[0] : `${match[1] ?? ''}${match[3] ?? ''}`),
  );
}

/** The two texts of `<title> :: <text>`, or nothing when one of them is missing. */
export function titleAndText(typed: string): { readonly title: string; readonly text: string } | undefined {
  const at = typed.indexOf('::');
  const title = typed.slice(0, Math.max(0, at)).trim().replace(/\s+/g, ' ');
  const text = typed.slice(at + 2).trim();
  return title && text ? { title, text } : undefined;
}
