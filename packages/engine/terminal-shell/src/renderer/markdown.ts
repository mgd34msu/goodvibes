import { requireDefined } from '@goodvibes/engine/platform/platform/utils';
import { createStyledCell } from '@goodvibes/engine/platform/platform/types/grid';
import type { Line, Cell } from '@goodvibes/engine/platform/platform/types';
import { safeTerminalLink } from '../ansi-sanitize.js';
import { stringToLine } from './string-to-line.js';
import { renderCodeBlock } from './code-block.js';
import { renderMermaidBlock } from './mermaid.js';
import { expandTabs, getDisplayWidth } from '@goodvibes/engine/platform/platform/utils/terminal-width';
import { activeTheme, activeTokens } from './theme.js';
import { renderInlineMarkdown, type InlineToken } from './markdown-inline.js';
import { isLikelyTableHeaderRow, isLikelyTableSeparatorRow, renderTable } from './markdown-table.js';

// Re-exported so existing importers of renderInlineMarkdown keep working after
// the tokenizer moved to markdown-inline.ts (see that module's header).
export { renderInlineMarkdown, type InlineToken };

// Transcript tokens are read live per render (const T = activeTheme() at the top
// of each render function below) so a dark→light repaint re-resolves with no
// module reload. See theme.ts's active-mode runtime note.

export interface MarkdownRenderOptions {
  codeBlockLineNumbers?: boolean;
  /** When true, suppresses tree-sitter parse scheduling for streaming code blocks. */
  isStreaming?: boolean;
}

/**
 * renderMarkdown - Parse markdown text into styled Line[].
 * Thin wrapper over renderMarkdownTracked for callers that don't need code-block metadata.
 */
/** Column where markdown prose starts (the Measurements table's text column). */
export const MARKDOWN_TEXT_COL = 5;
/** Columns kept clear on the right: wrapped prose ends at width-6 or earlier. */
const MARKDOWN_RIGHT_GUTTER = 5;

export function renderMarkdown(text: string, width: number, options: MarkdownRenderOptions = {}): Line[] {
  return renderMarkdownTracked(text, width, options).lines;
}

export interface CodeBlockSpan {
  /** Line offset from the start of renderMarkdown output where this block begins. */
  startOffset: number;
  /** Number of rendered lines occupied by this code block. */
  lineCount: number;
  /** Raw source lines inside the fence (no fence markers). */
  rawContent: string;
}

/**
 * renderMarkdownTracked - Same as renderMarkdown but also returns metadata
 * about every code block encountered, keyed by their line offset in the output.
 * Used by ConversationManager to register code blocks in the blockRegistry.
 */
export function renderMarkdownTracked(
  text: string,
  width: number,
  options: MarkdownRenderOptions = {},
): { lines: ReturnType<typeof renderMarkdown>; codeBlocks: CodeBlockSpan[] } {
  const T = activeTheme();
  const lines: ReturnType<typeof renderMarkdown> = [];
  const codeBlocks: CodeBlockSpan[] = [];
  const rawLines = text.split('\n');

  let inCodeBlock = false;
  let codeBlockLang = '';
  let codeBlockLines: string[] = [];
  let fenceChar = '`';
  let fenceIndent = 0;
  let fenceLength = 3;
  // Prose starts at column 5 (the Measurements table's text column, the
  // same column user-message and composer text use) and wraps before
  // width-5, so the right edge never reaches a fill's padding band.
  const indent = MARKDOWN_TEXT_COL;
  const contentWidth = Math.max(1, width - MARKDOWN_RIGHT_GUTTER - indent);
  const tk = activeTokens();

  // Code blocks, tables, block quotes and rules get exactly one blank row
  // above and below, whatever the source had. `openBlock` trims the blank
  // rows already emitted to one; `blankAfter` owes one blank row to whatever
  // comes next (and swallows extra source blanks until then).
  const isBlankLine = (line: Line): boolean => line.every((c) => c.char === ' ' || c.char === '');
  let blankAfter = false;
  let inQuote = false;
  const openBlock = (): void => {
    blankAfter = false;
    while (lines.length > 0 && isBlankLine(lines[lines.length - 1]!)) lines.pop();
    if (lines.length > 0) lines.push(stringToLine('', width));
  };
  const closeBlock = (): void => { blankAfter = true; };
  const beforeContent = (): void => {
    if (blankAfter) {
      lines.push(stringToLine('', width));
      blankAfter = false;
    }
  };

  for (let i = 0; i < rawLines.length; i++) {
    const original = requireDefined(rawLines[i]);
    // Prose is laid out cell by cell, where a tab has no width; code keeps
    // its tabs (a copied block must paste back unchanged).
    const raw = expandTabs(original);

    // Open fence: a backtick fence's info text may hold no backtick, so a line
    // such as "```code``` text" is an inline span, not an opener.
    const fenceMatch = raw.match(/^(\s*)(`{3,}|~{3,})(.*)$/);
    const opensFence = fenceMatch !== null && !(requireDefined(fenceMatch[2]).startsWith('`') && requireDefined(fenceMatch[3]).includes('`'));
    if (fenceMatch && opensFence && !inCodeBlock) {
      if (inQuote) { inQuote = false; closeBlock(); }
      inCodeBlock = true;
      fenceIndent = requireDefined(fenceMatch[1]).length;
      fenceChar = requireDefined(requireDefined(fenceMatch[2])[0]); // '`' or '~'
      fenceLength = requireDefined(fenceMatch[2]).length;
      codeBlockLang = requireDefined(fenceMatch[3]).trim().split(/\s+/)[0] ?? '';
      codeBlockLines = [];
      continue;
    }
    if (inCodeBlock) {
      // Close fence: same char, same or less indentation, at least as many
      // chars as the opener, nothing after them. A shorter run or one with an
      // info string ("```js") is content, so a fenced example nested in a
      // longer fence stays inside it.
      const closeFenceRe = new RegExp(`^\\s{0,${fenceIndent}}${fenceChar === '`' ? '`' : '~'}{${fenceLength},}\\s*$`);
      if (closeFenceRe.test(raw)) {
        openBlock();
        const blockStart = lines.length;
        const mermaidRendered = !options.isStreaming && codeBlockLang.toLowerCase() === 'mermaid'
          ? renderMermaidBlock(codeBlockLines, width)
          : null;
        const rendered = mermaidRendered ?? renderCodeBlock(codeBlockLines, codeBlockLang, width, {
          showLineNumbers: options.codeBlockLineNumbers ?? true,
          isStreaming: options.isStreaming ?? false,
        });
        codeBlocks.push({
          startOffset: blockStart,
          lineCount: rendered.length,
          rawContent: codeBlockLines.join('\n'),
        });
        lines.push(...rendered);
        closeBlock();
        inCodeBlock = false;
        codeBlockLang = '';
        codeBlockLines = [];
        fenceChar = '`';
        fenceIndent = 0;
        fenceLength = 3;
      } else {
        codeBlockLines.push(original);
      }
      continue;
    }

    if (raw.trim() === '') {
      if (inQuote) { inQuote = false; closeBlock(); }
      if (blankAfter) continue; // the owed blank row is emitted before the next content
      lines.push(stringToLine('', width));
      continue;
    }

    const isQuoteLine = /^> ?/.test(raw);
    if (inQuote && !isQuoteLine) { inQuote = false; closeBlock(); }
    const isRule = /^[-*_]{3,}$/.test(raw.trim());
    const isTableStart = raw.includes('|') && i + 1 < rawLines.length && isLikelyTableHeaderRow(raw) && isLikelyTableSeparatorRow(requireDefined(rawLines[i + 1]));
    if (!isQuoteLine && !isRule && !isTableStart) beforeContent();

    // Headings (levels one to six) keep their own case and carry no rule
    // rows; the heading color and weight are what mark them.
    const heading = raw.match(/^#{1,6} (.+)/)?.[1];
    if (heading !== undefined) {
      // A heading is a block: one blank row above (unless it opens the
      // message) and one below.
      openBlock();
      lines.push(...compositeInlineLine(' '.repeat(indent), renderInlineMarkdown(heading).map((tok) => (
        tok.type === 'text' ? { ...tok, style: { ...tok.style, fg: tk.markdownHeading, bold: true } } : tok
      )), width, {}, indent));
      closeBlock();
      continue;
    }

    const taskMatch = raw.match(/^(\s*)[-*] \[([ xX])\] (.+)/);
    if (taskMatch) {
      const listIndent = Math.floor(requireDefined(taskMatch[1]).length / 2);
      const checked = taskMatch[2] !== ' ';
      const bulletX = indent + listIndent * 2;
      const textStartX = bulletX + 4;
      const checkbox = checked ? '\u2611 ' : '\u2610 ';
      const rendered = renderInlineMarkdown(requireDefined(taskMatch[3]));
      const prefix = ' '.repeat(bulletX) + checkbox;
      const style = checked ? { fg: activeTokens().textMuted, strikethrough: true } : {};
      lines.push(...compositeInlineLine(prefix, rendered, width, { fg: checked ? T.checkboxChecked : activeTokens().text, ...style }, textStartX));
      continue;
    }

    const ulMatch = raw.match(/^(\s*)[-*] (.+)/);
    if (ulMatch) {
      const listIndent = Math.floor(requireDefined(ulMatch[1]).length / 2);
      const bulletX = indent + listIndent * 2;
      const textStartX = bulletX + 2;
      const rendered = renderInlineMarkdown(requireDefined(ulMatch[2]));
      const prefix = ' '.repeat(bulletX) + '• ';
      lines.push(...compositeInlineLine(prefix, rendered, width, { fg: tk.textMuted, bold: false }, textStartX));
      continue;
    }

    const olMatch = raw.match(/^(\s*)(\d+)\. (.+)/);
    if (olMatch) {
      const listIndent = Math.floor(requireDefined(olMatch[1]).length / 2);
      const numStr = olMatch[2] + '. ';
      const bulletX = indent + listIndent * 2;
      const textStartX = bulletX + numStr.length;
      const rendered = renderInlineMarkdown(requireDefined(olMatch[3]));
      const prefix = ' '.repeat(bulletX) + numStr;
      lines.push(...compositeInlineLine(prefix, rendered, width, { fg: tk.textMuted, bold: false }, textStartX));
      continue;
    }

    if (isRule) {
      openBlock();
      lines.push(stringToLine(' '.repeat(indent) + '─'.repeat(contentWidth), width, { fg: tk.markdownHorizontalRule }));
      closeBlock();
      continue;
    }

    const bqMatch = raw.match(/^> ?(.*)/);
    if (bqMatch) {
      if (!inQuote) { openBlock(); inQuote = true; }
      // The thin bar runs down every wrapped row of the quote, and the text
      // keeps the quote color and italic on every row.
      const rendered = renderInlineMarkdown(requireDefined(bqMatch[1])).map((tok) => (
        tok.type === 'text' ? { ...tok, style: { fg: tk.markdownBlockQuote, italic: true, ...tok.style } } : tok
      ));
      const prefix = ' '.repeat(indent) + '│ ';
      lines.push(...compositeInlineLine(prefix, rendered, width, { fg: tk.markdownBlockQuote }, indent + 2, prefix));
      continue;
    }

    if (isTableStart) {
      openBlock();
      const tableRows: string[] = [];
      let j = i;
      while (j < rawLines.length && requireDefined(rawLines[j]).includes('|')) {
        tableRows.push(expandTabs(requireDefined(rawLines[j])));
        j++;
      }
      i = j - 1;
      lines.push(...renderTable(tableRows, width, indent, MARKDOWN_RIGHT_GUTTER));
      closeBlock();
      continue;
    }

    const rendered = renderInlineMarkdown(raw);
    lines.push(...compositeInlineLine(' '.repeat(indent), rendered, width, {}, indent));
  }

  if (inCodeBlock && codeBlockLines.length > 0) {
    openBlock();
    const blockStart = lines.length;
    const rendered = renderCodeBlock(codeBlockLines, codeBlockLang, width, {
      showLineNumbers: options.codeBlockLineNumbers ?? true,
      isStreaming: options.isStreaming ?? false,
    });
    codeBlocks.push({
      startOffset: blockStart,
      lineCount: rendered.length,
      rawContent: codeBlockLines.join('\n'),
    });
    lines.push(...rendered);
  }

  return { lines, codeBlocks };
}

/**
 * compositeInlineLine - Convert a prefix + InlineTokens into Line[], applying word wrap.
 * Builds cells directly from token styles.
 */
function compositeInlineLine(
  prefix: string,
  tokens: InlineToken[],
  width: number,
  prefixStyle: Partial<Cell>,
  textStartX: number,
  /** Drawn on every wrapped row after the first (a block quote's bar); blank when omitted. */
  continuationPrefix?: string,
): Line[] {
  const T = activeTheme();
  const tk = activeTokens();
  const lines: Line[] = [];

  // Flatten tokens to [char, style] pairs
  type StyledChar = { char: string; style: Partial<Cell> };
  const chars: StyledChar[] = [];

  for (const token of tokens) {
    const cleanText = token.text.replace(/[\x00-\x1f\x7f-\x9f]/g, '');
    if (token.type === 'text') {
      for (const ch of cleanText) chars.push({ char: ch, style: token.style });
    } else if (token.type === 'code') {
      for (const ch of cleanText) chars.push({ char: ch, style: { fg: tk.markdownCode } });
    } else if (token.type === 'link') {
      // Resolve URL: if url is empty or relative, treat as text; if it's a file path, use file:// protocol
      const resolvedUrl = safeTerminalLink(token.url);
      for (const ch of cleanText) chars.push({ char: ch, style: { fg: T.link, underline: true, link: resolvedUrl || undefined } });
    }
  }

  // Wrap before the right gutter so text keeps clear of the screen edge.
  const availW = width - MARKDOWN_RIGHT_GUTTER - textStartX;
  if (availW <= 0) return lines;

  let lineChars: StyledChar[] = [];
  let lineW = 0;
  // What the wrap took out before the next row: a break space, or nothing inside a long word.
  let pendingJoin = ' ';

  const flushLine = (isFirst: boolean) => {
    const line = new Array(width).fill(null).map(() => createStyledCell(' ')) as Cell[];
    // Write prefix on first line
    const rowPrefix = isFirst ? prefix : continuationPrefix;
    if (rowPrefix !== undefined) {
      let px = 0;
      for (const ch of rowPrefix) {
        const cw = getDisplayWidth(ch);
        if (cw <= 0) continue;
        if (px + cw > width) break;
        line[px] = createStyledCell(ch, { fg: prefixStyle.fg ?? '', bg: prefixStyle.bg ?? '', bold: prefixStyle.bold ?? false, dim: prefixStyle.dim ?? false, underline: prefixStyle.underline ?? false, italic: prefixStyle.italic ?? false, strikethrough: prefixStyle.strikethrough ?? false });
        if (cw === 2 && px + 1 < width) line[px + 1] = { ...requireDefined(line[px]), char: '' };
        px += cw;
      }
    } else {
      // indent-only for continuation lines
      for (let x = 0; x < textStartX && x < width; x++) {
        line[x] = createStyledCell(' ');
      }
    }
    // A wrapped row continues the logical line above: its prefix (a quote's bar,
    // the indent) is decoration, and the copy joins it with what the wrap took out.
    if (!isFirst) {
      for (let x = 0; x < textStartX && x < width; x++) line[x] = { ...requireDefined(line[x]), chrome: true };
      if (width > 0) line[0] = { ...requireDefined(line[0]), wrapJoin: pendingJoin };
    }
    pendingJoin = ' ';
    // Write content chars
    let cx = textStartX;
    for (const sc of lineChars) {
      const cw = getDisplayWidth(sc.char);
      if (cw <= 0) continue;
      if (cx + cw > width) break;
      line[cx] = createStyledCell(sc.char, sc.style);
      if (cw === 2 && cx + 1 < width) line[cx + 1] = { ...requireDefined(line[cx]), char: '' };
      cx += cw;
    }
    lines.push(line);
    lineChars = [];
    lineW = 0;
  };

  // Word-aware line breaking: accumulate words, break at spaces
  let isFirstLine = true;
  let wordChars: StyledChar[] = [];
  let wordW = 0;

  const flushWord = () => {
    // If the word doesn't fit on the current line, wrap first
    if (lineW > 0 && lineW + wordW > availW) {
      flushLine(isFirstLine);
      isFirstLine = false;
    }
    // If a single word is wider than availW, force-break it character by character
    if (wordW > availW) {
      for (const sc of wordChars) {
        const cw = getDisplayWidth(sc.char);
        if (lineW + cw > availW && lineW > 0) {
          // The next row goes on inside the word: nothing was taken out.
          const breaksWord = lineChars.length > 0 && lineChars[lineChars.length - 1]!.char !== ' ';
          flushLine(isFirstLine);
          if (breaksWord) pendingJoin = '';
          isFirstLine = false;
        }
        lineChars.push(sc);
        lineW += cw;
      }
    } else {
      lineChars.push(...wordChars);
      lineW += wordW;
    }
    wordChars = [];
    wordW = 0;
  };

  for (const sc of chars) {
    const cw = getDisplayWidth(sc.char);
    if (sc.char === ' ') {
      // Space: flush current word, then add the space
      flushWord();
      if (lineW + cw > availW && lineW > 0) {
        // The row is full: this space is the break itself and is consumed by
        // it, so the next row starts at the text column, not one to the right.
        flushLine(isFirstLine);
        isFirstLine = false;
        continue;
      }
      // A wrapped row never opens with a break space (a run of spaces that
      // straddles a break). The first row keeps its leading spaces.
      if (!isFirstLine && lineW === 0) continue;
      lineChars.push(sc);
      lineW += cw;
    } else {
      // Non-space: accumulate into current word
      wordChars.push(sc);
      wordW += cw;
    }
  }
  // Flush remaining word
  if (wordChars.length > 0) flushWord();
  if (lineChars.length > 0 || isFirstLine) {
    flushLine(isFirstLine);
  }

  return lines;
}
