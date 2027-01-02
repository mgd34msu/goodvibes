/** The head of a Markdown file: what stands between two lines of `---` at its beginning, one key on each line. */

/** So long can the file of a skill be, in a folder for skills as in a pack. */
export const LONGEST_SKILL_BYTES = 16 * 1024 * 1024;

const BLOCK = /^[|>][-+0-9]*(?:\s+#.*)?$/;
const IN_DOUBLE_QUOTES = /^"[^"\\]*(?:\\[\s\S][^"\\]*)*"$/;
const IN_SINGLE_QUOTES = /^'[^']*(?:''[^']*)*'$/;

/** A whole value between quotes or brackets, with nothing behind it but a remark. */
const CLOSED = /^(?:"[^"\\]*(?:\\[\s\S][^"\\]*)*"|'[^']*(?:''[^']*)*'|\[.*?\])(?=\s+#|$)/;

/** A value without the remark behind it: what follows a `#` after a blank, unless it stands between quotes or brackets. */
export const withoutRemark = (value: string): string => CLOSED.exec(value)?.[0] ?? value.replace(/(?:^|\s)#.*$/, '').trimEnd();

function unquoted(text: string): string {
  if (IN_DOUBLE_QUOTES.test(text)) return text.slice(1, -1).replace(/\\([\s\S])/g, (_, sign: string) => (/[nrt\s]/.test(sign) ? ' ' : sign));
  if (IN_SINGLE_QUOTES.test(text)) return text.slice(1, -1).replaceAll('\'\'', '\'');
  return text;
}

const inOneLine = (lines: readonly string[]): string => lines.join(' ').replace(/\s+/g, ' ').trim();

/**
 * The texts in it by their keys in small letters, each on one line, also those that go on over several lines. What stands
 * below another key is part of that one's text, and lists with a line for each item are not in it.
 */
export function textsInHead(head: string): ReadonlyMap<string, string> {
  const texts = new Map<string, string>();
  const lines = head.split(/\r?\n/);
  const isLeftOut = (line: string): boolean => /^\s*(?:#|$)/.test(line);
  const indentOf = (line: string): number => line.length - line.trimStart().length;
  const indent = indentOf(lines.find((line) => !isLeftOut(line)) ?? '');
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at]!;
    const colon = line.indexOf(':');
    if (isLeftOut(line) || indentOf(line) !== indent || colon === -1) continue;
    const first = line.slice(colon + 1).trim();
    const further: string[] = [];
    while (at + 1 < lines.length && (lines[at + 1]!.trim() === '' || indentOf(lines[at + 1]!) > indent)) further.push(lines[at += 1]!.trim());
    const isBlock = BLOCK.test(first);
    const all = inOneLine(isBlock ? further : [first, ...further]);
    // Without quotes, each of its lines can have a remark of its own
    const written = isBlock ? all : CLOSED.exec(all)?.[0] ?? inOneLine([first, ...further].map(withoutRemark));
    if (!written || (!withoutRemark(first) && written.startsWith('- '))) continue;
    const text = (isBlock ? written : unquoted(written)).trim();
    if (text) texts.set(line.slice(indent, colon).trim().toLowerCase(), text);
  }
  return texts;
}
