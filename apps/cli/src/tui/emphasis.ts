/**
 * Bold and italic text in one line of Markdown. Only the stars that make text bold or italic go away. Replies are also
 * full of stars that mean something else, such as `2*3*4`, `*.ts`, `src/**`, `COUNT(*)` or `a * b`, and those stay.
 */
import { ansiBold, ansiItalic } from './themes.ts';

type Emphasis = 'bold' | 'italic';

interface Stars {
  readonly start: number;
  readonly end: number;
  readonly before: string;
  readonly after: string;
  readonly isInWord: boolean;
  readonly canOpen: boolean;
  readonly canClose: boolean;
  /** Stars that are text. */
  plain: number;
  readonly closes: Emphasis[];
  readonly opens: Emphasis[];
}

/** A star, or one that a backslash marks as text. */
const STARS_RE = /\\\*|\*+/g;
const SPACE_RE = /\s/;
const PUNCTUATION_RE = /[\p{P}\p{S}]/u;
const WORD_RE = /\w/;
/** `\0` stands for code or a link. */
const WORD_OR_CODE_RE = /[\w\0]/;
/** Opening marks further back than this many are text. */
const MAX_OPEN = 64;

function readStars(text: string, start: number, end: number): Stars {
  const before = /.$/su.exec(text.slice(Math.max(0, start - 2), start))?.[0] ?? ' ';
  const after = String.fromCodePoint(text.codePointAt(end) ?? 32);
  const isInWord = WORD_OR_CODE_RE.test(before) && WORD_OR_CODE_RE.test(after);
  const isPlain = (before === '/' && (after === '/' || after === '.')) // src/**/*.ts
    || (/[([{"'“‘]/.test(before) && /[)\]}"'”’]/.test(after)); // COUNT(*), "*"
  const isProductOrPattern = /[)\]]/.test(before) || /[,;:)\]}]/.test(after) // (a)*(b), src/*, lib/*
    || (end - start === 1 && (isInWord || after === '.' || after === '/')); // 2*3, *.ts, */5
  return {
    start,
    end,
    before,
    after,
    isInWord,
    canOpen: !isPlain && !isProductOrPattern && !SPACE_RE.test(after) && !(PUNCTUATION_RE.test(after) && WORD_RE.test(before)),
    canClose: !isPlain && !SPACE_RE.test(before) && !(PUNCTUATION_RE.test(before) && WORD_RE.test(after)),
    plain: end - start,
    closes: [],
    opens: [],
  };
}

function belongTogether(text: string, open: Stars, close: Stars): boolean {
  if (open.plain !== close.plain && open.plain < 3 && close.plain < 3) return false; // **kwargs and a*
  // Markdown's own rule for stars that could both open and close.
  const openSize = open.end - open.start;
  const closeSize = close.end - close.start;
  if ((open.canClose || close.canOpen) && (openSize + closeSize) % 3 === 0 && (openSize % 3 !== 0 || closeSize % 3 !== 0)) return false;
  if (open.after === '/' && close.before === '/') return false; // **/dist/**
  // Part of a word, as in **R**ead, but not 2**8 and 2**10.
  if (open.isInWord && close.isInWord) return false;
  return !(open.isInWord || close.isInWord) || !SPACE_RE.test(text.slice(open.end, close.start));
}

/** `colorOn` false drops the marks without drawing the text any other way. `done` holds what each `\0number\0` stands for. */
export function formatEmphasis(text: string, colorOn: boolean, done: readonly string[] = []): string {
  const fill = (part: string): string => part.replace(/\0(\d+)\0/g, (_m, i: string) => done[Number(i)] ?? '');
  if (!text.includes('*')) return fill(text);

  const found: (Stars | { readonly start: number; readonly end: number; readonly isEscaped: true })[] = [];
  const open: Stars[] = [];
  for (const match of text.matchAll(STARS_RE)) {
    const start = match.index;
    const end = start + match[0].length;
    if (match[0].startsWith('\\')) {
      found.push({ start, end, isEscaped: true });
      continue;
    }
    const stars = readStars(text, start, end);
    found.push(stars);
    while (stars.canClose && stars.plain > 0) {
      const at = open.findLastIndex((o) => belongTogether(text, o, stars));
      if (at < 0) break;
      const opener = open[at]!;
      const size = opener.plain > 1 && stars.plain > 1 ? 2 : 1;
      const kind: Emphasis = size === 2 ? 'bold' : 'italic';
      opener.opens.push(kind);
      stars.closes.push(kind);
      opener.plain -= size;
      stars.plain -= size;
      open.length = opener.plain > 0 ? at + 1 : at;
    }
    if (stars.canOpen && stars.plain > 0) {
      open.push(stars);
      if (open.length > MAX_OPEN) open.shift();
    }
  }

  const active: Record<Emphasis, number> = { bold: 0, italic: 0 };
  const draw = (part: string): string => {
    if (!part) return '';
    const italic = active.italic > 0 ? ansiItalic(part, colorOn) : part;
    return active.bold > 0 ? ansiBold(italic, colorOn) : italic;
  };
  let out = '';
  let same = ''; // Text in the style that is active now.
  const drawSame = (): void => {
    // Code and links end every style, so the text around them is drawn piece by piece.
    for (const piece of same.split(/(\0\d+\0)/)) out += draw(fill(piece));
    same = '';
  };
  let from = 0;
  for (const stars of found) {
    same += text.slice(from, stars.start);
    from = stars.end;
    if ('isEscaped' in stars) {
      same += '*';
      continue;
    }
    if (stars.closes.length > 0) drawSame();
    for (const kind of stars.closes) active[kind] -= 1;
    same += '*'.repeat(stars.plain);
    if (stars.opens.length > 0) drawSame();
    for (const kind of stars.opens) active[kind] += 1;
  }
  same += text.slice(from);
  drawSame();
  return out;
}
