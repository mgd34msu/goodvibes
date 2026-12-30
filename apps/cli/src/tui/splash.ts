import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { sanitizeDisplayText, stripAllAnsi } from './ansi-sanitize.ts';
import { centerDisplay, getDisplayWidth, graphemeDisplayWidth, segmentGraphemes, truncateDisplay, wrapAnsiLine } from './width.ts';

/**
 * GoodVibes vaporwave splash banner.
 *
 * The splash wordmark gradient (`#00ffff` -> `#d000ff`) is protected as part of the GoodVibes
 * brand mark: identical across themes and modes, never routed through theme tokens.
 */
export const ART_LINES = [
  ' ██████╗    ██████╗    ██████╗   ██████╗   ██╗   ██╗  ██╗  ██████╗   ███████╗  ███████╗',
  '██╔════╝   ██╔═══██╗  ██╔═══██╗  ██╔══██╗  ██║   ██║  ██║  ██╔══██╗  ██╔════╝  ██╔════╝',
  '██║  ███╗  ██║   ██║  ██║   ██║  ██║  ██║  ██║   ██║  ██║  ██████╔╝  █████╗    ███████╗',
  '██║   ██║  ██║   ██║  ██║   ██║  ██║  ██║  ╚██╗ ██╔╝  ██║  ██╔══██╗  ██╔══╝    ╚════██║',
  '╚██████╔╝  ╚██████╔╝  ╚██████╔╝  ██████╔╝   ╚████╔╝   ██║  ██████╔╝  ███████╗  ███████║',
  ' ╚═════╝    ╚═════╝    ╚═════╝   ╚═════╝     ╚═══╝    ╚═╝  ╚═════╝   ╚══════╝  ╚══════╝',
] as const;

export const COMPACT_ART_LINES = [
  '◆  G O O D V I B E S  ◆',
] as const;

export const ART_WIDTH = Math.max(...ART_LINES.map((line) => getDisplayWidth(line)));
export const TOP_BORDER = '━'.repeat(ART_WIDTH);
export const SEPARATOR = '━'.repeat(ART_WIDTH);
export const TAGLINE = '[ ｇｏｏｄ ｖｉｂｅｓ ・ Ａ Ｉ ・ いい雰囲気 ]';

export const SPLASH_GRADIENT = Object.freeze({ start: '#00ffff', end: '#d000ff' } as const);

export interface SplashOptions {
  readonly workingDir?: string | undefined;
  readonly model?: string | undefined;
  readonly provider?: string | undefined;
  readonly toolCount?: number | undefined;
  readonly lastSessionId?: string | undefined;
  /** What to write here. */
  readonly about?: string | undefined;
  readonly version?: string | undefined;
  readonly hint?: string | undefined;
  readonly noColor?: boolean | undefined;
  readonly isLightTheme?: boolean | undefined;
}

export interface RgbColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export function parseHexRgb(hex: string): RgbColor {
  const clean = hex.replace(/^#/, '');
  const num = Number.parseInt(clean, 16);
  return {
    r: (num >> 16) & 0xff,
    g: (num >> 8) & 0xff,
    b: num & 0xff,
  };
}

export function interpolateHexRgb(startHex: string, endHex: string, factor: number): RgbColor {
  const f = Math.max(0, Math.min(1, factor));
  const a = parseHexRgb(startHex);
  const b = parseHexRgb(endHex);
  return {
    r: Math.round(a.r + (b.r - a.r) * f),
    g: Math.round(a.g + (b.g - a.g) * f),
    b: Math.round(a.b + (b.b - a.b) * f),
  };
}

export function collapseHome(dir: string, env: Readonly<Record<string, string | undefined>> = process.env): string {
  const home = (env['HOME'] ?? '').replace(/\/+$/, '');
  if (!home) return dir;
  if (dir === home) return '~';
  return dir.startsWith(`${home}/`) ? `~${dir.slice(home.length)}` : dir;
}

function versionLine(version: string): string {
  return `　✦　v${sanitizeDisplayText(version)}　█　terminal AI assistant　█　自動コード　✦`;
}

function metaLine(text: string, columns: number): string {
  const safe = stripAllAnsi(text).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ').trim();
  return centerDisplay(truncateDisplay(safe, Math.max(0, columns)), columns);
}

export interface SplashLineSpec {
  readonly text: string;
  readonly style: 'gradient' | 'meta' | 'hint' | 'blank';
}

/** Build plain centered splash rows plus semantic styling kind for each row. */
export function buildSplashLines(
  columns: number,
  opts: SplashOptions = {},
  env: Readonly<Record<string, string | undefined>> = process.env,
): SplashLineSpec[] {
  const version = opts.version ?? GOODVIBES_VERSION;
  const useCompact = columns < ART_WIDTH;
  const compactBorder = '━'.repeat(Math.max(16, Math.min(columns - 2, 48)));
  const rows: SplashLineSpec[] = useCompact
    ? [
        { text: centerDisplay(compactBorder, columns), style: 'gradient' },
        ...COMPACT_ART_LINES.map((l) => ({ text: centerDisplay(truncateDisplay(l, columns), columns), style: 'gradient' as const })),
        { text: centerDisplay(compactBorder, columns), style: 'gradient' },
        { text: centerDisplay(truncateDisplay(TAGLINE, columns), columns), style: 'gradient' },
        { text: centerDisplay(truncateDisplay(versionLine(version), columns), columns), style: 'meta' },
        { text: '', style: 'blank' },
      ]
    : [
        { text: centerDisplay(TOP_BORDER, columns), style: 'gradient' },
        ...ART_LINES.map((line) => ({ text: centerDisplay(line, columns), style: 'gradient' as const })),
        { text: centerDisplay(SEPARATOR, columns), style: 'gradient' },
        { text: centerDisplay(TAGLINE, columns), style: 'gradient' },
        { text: centerDisplay(versionLine(version), columns), style: 'meta' },
        { text: '', style: 'blank' },
      ];

  const contextBits: string[] = [];
  const safeModel = opts.model ? sanitizeDisplayText(opts.model) : '';
  const safeProvider = opts.provider ? sanitizeDisplayText(opts.provider) : '';
  if (safeModel) {
    contextBits.push(safeProvider ? `${safeModel} (${safeProvider})` : safeModel);
  } else if (safeProvider) {
    contextBits.push(safeProvider);
  }
  if (typeof opts.toolCount === 'number') {
    contextBits.push(`${opts.toolCount} tool${opts.toolCount === 1 ? '' : 's'}`);
  }
  if (contextBits.length > 0) {
    rows.push({ text: metaLine(contextBits.join('  ·  '), columns), style: 'meta' });
  }
  if (opts.workingDir) {
    rows.push({ text: metaLine(sanitizeDisplayText(collapseHome(opts.workingDir, env)), columns), style: 'meta' });
  }
  if (opts.lastSessionId) {
    rows.push({ text: metaLine('↩ Your last chat is in the menu, under Chats', columns), style: 'meta' });
  }
  if (opts.about) {
    for (const line of wrapAnsiLine(sanitizeDisplayText(opts.about), Math.max(1, columns - 4))) rows.push({ text: metaLine(line, columns), style: 'meta' });
  }
  if (contextBits.length > 0 || opts.workingDir || opts.lastSessionId || opts.about) {
    rows.push({ text: '', style: 'blank' });
  }
  const hintText = opts.hint !== undefined
    ? sanitizeDisplayText(opts.hint)
    : 'Ctrl+K menu  /  ? help  /  F2 agents';
  rows.push({ text: metaLine(hintText, columns), style: 'hint' });
  return rows;
}

/** Paint a single horizontal gradient row from `#00ffff` to `#d000ff` across its non-padding span. */
function paintGradientRow(line: string, bold = true): string {
  const trimmedStart = line.length - line.trimStart().length;
  const content = line.trim();
  if (!content) return line;
  const totalWidth = Math.max(1, getDisplayWidth(content));
  let out = ' '.repeat(trimmedStart);
  let col = 0;
  for (const g of segmentGraphemes(content)) {
    const cp = g.codePointAt(0) ?? 32;
    const cw = cp === 0x3000 ? 2 : graphemeDisplayWidth(g);
    if (g === ' ') {
      out += ' ';
    } else {
      const factor = totalWidth > 1 ? col / (totalWidth - 1) : 0;
      const rgb = interpolateHexRgb(SPLASH_GRADIENT.start, SPLASH_GRADIENT.end, factor);
      out += `\x1b[${bold ? '1;' : ''}38;2;${rgb.r};${rgb.g};${rgb.b}m${g}`;
    }
    col += Math.max(1, cw);
  }
  return `${out}\x1b[0m`;
}

/**
 * Render the GoodVibes vaporwave gradient splash as ANSI rows ready for the
 * compositor viewport (or inline banner). Respects `NO_COLOR` and `TERM=dumb` cleanly.
 */
export function renderSplashAnsi(
  columns: number,
  opts: SplashOptions = {},
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  const noColor = Boolean(opts.noColor || env['NO_COLOR'] || env['TERM'] === 'dumb');
  const specs = buildSplashLines(Math.max(20, columns), opts, env);
  const isLight = Boolean(opts.isLightTheme);
  const metaCode = isLight ? '\x1b[38;5;238m' : '';
  const hintCode = isLight ? '\x1b[38;5;242m' : '\x1b[38;2;161;159;172m';
  return specs.map((spec) => {
    if (spec.style === 'blank') return '';
    if (noColor) return spec.text;
    if (spec.style === 'gradient') return paintGradientRow(spec.text, true);
    if (spec.style === 'hint') return `${hintCode}${spec.text}\x1b[0m`;
    if (isLight) return `${metaCode}${spec.text}\x1b[0m`;
    return paintGradientRow(spec.text, false);
  });
}
