/** Where blocks of code begin and end in Markdown, for everything that shows, keeps or reads out a reply. */

/** The line that begins a block of code. */
export interface CodeFence {
  /** Its signs. The line that ends the block has at least as many of them. */
  readonly mark: string;
  /** What stands behind them: the language, and sometimes the name of a file. */
  readonly info: string;
  /** What stands in front of them on the same line, such as the number of a list. */
  readonly lead: string;
  /** How far the code is moved to the right. */
  readonly indent: number;
  /** How many quotes the code stands in. */
  readonly quotes: number;
}

const QUOTES_RE = /^(?: {0,3}> ?)+/;
/** Behind three backticks no other may follow: that is code within a line. */
const FENCE_RE = /^((?:[ \t]*(?:[-*+]|\d{1,9}[.)])(?=[ \t]))*[ \t]*)(`{3,}(?=[^`]*$)|~{3,})([^]*)$/;

export function codeFence(line: string): CodeFence | undefined {
  const quote = QUOTES_RE.exec(line)?.[0] ?? '';
  const found = FENCE_RE.exec(quote ? line.slice(quote.length) : line);
  if (!found) return undefined;
  const before = found[1]!;
  return {
    mark: found[2]!,
    info: found[3]!.trim(),
    lead: before.trim() ? quote + before : '',
    indent: before.length,
    quotes: quote.split('>').length - 1,
  };
}

const quotesOf = (fence: CodeFence): RegExp => new RegExp(`^(?: {0,3}> ?){1,${fence.quotes}}`, 'gm');

/** The signs a line of code consists of, if they are those of the block's end. */
function marksOf(line: string, fence: CodeFence): string {
  const text = (fence.quotes > 0 ? line.replace(quotesOf(fence), '') : line).trim();
  return text.startsWith(fence.mark[0]!) && text === fence.mark[0]!.repeat(text.length) ? text : '';
}

/** Whether an open block of code ends `with` this line, or ended `before` it because the quote is over in which it stood. */
export function endsCode(line: string, fence: CodeFence): 'with' | 'before' | undefined {
  if (fence.quotes > 0 && !QUOTES_RE.test(line)) return 'before';
  return marksOf(line, fence).length >= fence.mark.length ? 'with' : undefined;
}

/** Whether a line that is still being written may become the one that ends the block. */
export const mayEndCode = (line: string, fence: CodeFence): boolean => marksOf(line, fence) !== '';

/** Lines of a block without what they are moved to the right by and without the signs of a quote. */
export function codeOf(lines: string, fence: CodeFence): string {
  const text = fence.quotes > 0 ? lines.replace(quotesOf(fence), '') : lines;
  return fence.indent > 0 ? text.replace(new RegExp(`^[ \\t]{1,${fence.indent}}`, 'gm'), '') : text;
}

export interface CodeBlock {
  /** In small letters; empty when none is named. */
  readonly lang: string;
  /** What stands behind the language, such as the name of a file. */
  readonly note: string;
  readonly code: string;
  /** Its last line has come. */
  readonly isWhole: boolean;
}

export function codeBlocks(markdown: string): CodeBlock[] {
  if (!markdown.includes('```') && !markdown.includes('~~~')) return [];
  const blocks: CodeBlock[] = [];
  let open: { readonly fence: CodeFence; readonly lines: string[] } | undefined;
  const take = (isWhole: boolean): void => {
    if (!open) return;
    const { fence, lines } = open;
    const [lang = ''] = fence.info.split(/\s/, 1);
    blocks.push({ lang: lang.toLowerCase(), note: fence.info.slice(lang.length).trim(), code: codeOf(lines.join('\n'), fence), isWhole });
    open = undefined;
  };
  for (const line of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    const end = open && endsCode(line, open.fence);
    if (end) take(true);
    if (end === 'with') continue;
    if (open) {
      open.lines.push(line);
      continue;
    }
    const fence = codeFence(line);
    if (fence) open = { fence, lines: [] };
  }
  take(false);
  return blocks;
}
