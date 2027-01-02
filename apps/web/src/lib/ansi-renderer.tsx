import type { CSSProperties, ReactNode } from 'react';

export interface AnsiSegment {
  readonly text: string;
  readonly fg?: string | undefined;
  readonly bg?: string | undefined;
  readonly bold?: boolean | undefined;
  readonly dim?: boolean | undefined;
  readonly italic?: boolean | undefined;
  readonly underline?: boolean | undefined;
  readonly inverse?: boolean | undefined;
}

const ANSI_16: readonly string[] = [
  '#1e293b', '#ef4444', '#22c55e', '#eab308', '#3b82f6', '#a855f7', '#06b6d4', '#e2e8f0',
  '#64748b', '#f87171', '#4ade80', '#facc15', '#60a5fa', '#c084fc', '#22d3ee', '#f8fafc',
];

function ansi256ToHex(n: number): string {
  if (n < 0 || n > 255) return '#e2e8f0';
  if (n < 16) return ANSI_16[n] ?? '#e2e8f0';
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return `rgb(${v},${v},${v})`;
  }
  const idx = n - 16;
  const r = Math.floor(idx / 36);
  const g = Math.floor((idx % 36) / 6);
  const b = idx % 6;
  const step = (v: number): number => (v === 0 ? 0 : 55 + v * 40);
  return `rgb(${step(r)},${step(g)},${step(b)})`;
}

// Every other control sequence of a terminal: titles and device texts, cursor moves and modes, character sets and the keypad
const NON_SGR_ESCAPE_RE = /\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[(?![\d;:]*m)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-Z\\^-~]/g;
const SGR_TOKEN_RE = /\x1b\[([\d;:]*)m/g;

/** The codes of one part between semicolons. With colons, it holds a whole color or a kind of underline. */
function codesOf(part: string): readonly number[] {
  const codes = part.split(':').map((code) => Number.parseInt(code || '0', 10));
  if (codes.length === 1) return codes;
  if (codes[0] === 4) return [codes[1] === 0 ? 24 : 4];
  // Before the three numbers of a color can stand the color space, which is mostly left empty
  return codes[1] === 2 && codes.length > 5 ? [codes[0]!, 2, ...codes.slice(3, 6)] : codes;
}

/** Parse ANSI SGR escape codes into styled plain-text segments (safe, zero HTML). */
export function parseAnsiSegments(input: string): AnsiSegment[] {
  const cleaned = input.replace(NON_SGR_ESCAPE_RE, '').replace(/\r\n/g, '\n').replace(/\r/g, '');
  const segments: AnsiSegment[] = [];
  let fg: string | undefined;
  let bg: string | undefined;
  let bold = false;
  let dim = false;
  let italic = false;
  let underline = false;
  let inverse = false;

  const pushText = (text: string): void => {
    if (!text) return;
    segments.push({
      text,
      ...(fg ? { fg } : {}),
      ...(bg ? { bg } : {}),
      ...(bold ? { bold: true } : {}),
      ...(dim ? { dim: true } : {}),
      ...(italic ? { italic: true } : {}),
      ...(underline ? { underline: true } : {}),
      ...(inverse ? { inverse: true } : {}),
    });
  };

  let lastIndex = 0;
  SGR_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SGR_TOKEN_RE.exec(cleaned)) !== null) {
    if (match.index > lastIndex) {
      pushText(cleaned.slice(lastIndex, match.index));
    }
    lastIndex = match.index + match[0].length;
    const rawParams = match[1] ?? '';
    const codes = rawParams.split(';').flatMap(codesOf);
    for (let i = 0; i < codes.length; i += 1) {
      const c = codes[i] ?? 0;
      if (c === 0) {
        fg = undefined;
        bg = undefined;
        bold = false;
        dim = false;
        italic = false;
        underline = false;
        inverse = false;
      } else if (c === 1) bold = true;
      else if (c === 2) dim = true;
      else if (c === 3) italic = true;
      else if (c === 4) underline = true;
      else if (c === 7) inverse = true;
      else if (c === 22) { bold = false; dim = false; }
      else if (c === 23) italic = false;
      else if (c === 24) underline = false;
      else if (c === 27) inverse = false;
      else if (c >= 30 && c <= 37) fg = ANSI_16[c - 30];
      else if (c === 39) fg = undefined;
      else if (c >= 40 && c <= 47) bg = ANSI_16[c - 40];
      else if (c === 49) bg = undefined;
      else if (c >= 90 && c <= 97) fg = ANSI_16[c - 90 + 8];
      else if (c >= 100 && c <= 107) bg = ANSI_16[c - 100 + 8];
      else if (c === 38 || c === 48 || c === 58) {
        // 58 is the color of the underline alone, which is not shown
        const mode = codes[i + 1];
        if (mode === 5 && codes[i + 2] !== undefined) {
          const col = ansi256ToHex(codes[i + 2]!);
          if (c === 38) fg = col; else if (c === 48) bg = col;
          i += 2;
        } else if (mode === 2 && codes[i + 4] !== undefined) {
          const r = Math.max(0, Math.min(255, codes[i + 2]!));
          const g = Math.max(0, Math.min(255, codes[i + 3]!));
          const b = Math.max(0, Math.min(255, codes[i + 4]!));
          const col = `rgb(${r},${g},${b})`;
          if (c === 38) fg = col; else if (c === 48) bg = col;
          i += 4;
        }
      }
    }
  }
  if (lastIndex < cleaned.length) {
    pushText(cleaned.slice(lastIndex));
  }
  return segments;
}

/** The text of a note without its colors, which are those of the terminal's own theme, and without empty lines around it. */
export const plainNote = (text: string): string =>
  parseAnsiSegments(text).map((segment) => segment.text).join('').replace(/^\n+|\s+$/g, '');

/** Whether a color is black or white, or nearly: in the light or in the dark colors of the page nobody could read it. */
function shadeOf(color: string): 'black' | 'white' | undefined {
  const parts = color.startsWith('#') ? [1, 3, 5].map((at) => Number.parseInt(color.slice(at, at + 2), 16)) : (color.match(/\d+/g) ?? []).map(Number);
  return Math.max(...parts) < 64 ? 'black' : Math.min(...parts) > 215 ? 'white' : undefined;
}

export function AnsiText(props: { readonly text: string }): ReactNode {
  const segments = parseAnsiSegments(props.text);
  return (
    <>
      {segments.map((seg, idx) => {
        const style: CSSProperties = {};
        const [given, effBg] = seg.inverse ? [seg.bg, seg.fg ?? '#e2e8f0'] : [seg.fg, seg.bg];
        const shade = effBg && shadeOf(effBg);
        // Black and white have the color of the text around them, and what has a color only behind it can be read on that.
        const readable = given && (effBg ? !shade || shadeOf(given) !== shade : !shadeOf(given)) ? given : undefined;
        const effFg = readable ?? (shade === 'black' ? '#e2e8f0' : seg.inverse || shade === 'white' ? '#0b0e14' : undefined);
        if (effFg) style.color = effFg;
        if (effBg) style.backgroundColor = effBg;
        if (seg.bold) style.fontWeight = 700;
        if (seg.dim) style.opacity = 0.65;
        if (seg.italic) style.fontStyle = 'italic';
        if (seg.underline) style.textDecoration = 'underline';
        return Object.keys(style).length > 0
          ? <span key={idx} style={style}>{seg.text}</span>
          : <span key={idx}>{seg.text}</span>;
      })}
    </>
  );
}
