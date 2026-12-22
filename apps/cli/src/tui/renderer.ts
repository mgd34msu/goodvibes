import {
  AUTONOMY_LEVEL_SPECS,
  permissionModeToAutonomyLevel,
  type ApprovalRecord,
  type AutonomyLevel,
  type FleetNodeRecord,
  type PermissionMode,
  type QueuedMessageRecord,
  type ToolActivitySummary,
} from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { sanitizeDisplayText, stripAllAnsi } from './ansi-sanitize.ts';
import {
  detectRasterImageMagicFromBase64,
  MAX_INLINE_IMAGE_BASE64_BYTES,
  MAX_INLINE_IMAGE_BATCH_BASE64_BYTES,
  MAX_INLINE_IMAGES_PER_BATCH,
  normalizeAllowedRasterMediaType,
  renderInlineImage,
  sanitizeImageAlt,
  type InlineImagePayload,
} from './inline-images.ts';
import { renderMermaidBlock } from './mermaid.ts';
import { type Line } from './cell-grid.ts';
import { highlightCodeLinesRegex, SyntaxHighlighter, syntaxRoleStyle, type RoleLine } from './syntax-highlighter.ts';
import { ansiBold, ansiDim, ansiItalic, ansiWrap, isLightTuiTheme, resolveTuiTheme, type TuiThemePalette } from './themes.ts';
import { getDisplayWidth, truncateDisplay, wrapAnsiLine } from './width.ts';

function lineCellsToAnsi(line: Line, colorOn: boolean): string {
  let out = '';
  let activeLink: string | undefined;
  for (const c of line) {
    if (c.char === '') continue;
    if (c.link !== activeLink) {
      if (activeLink) out += '\x1b]8;;\x1b\\';
      if (c.link && colorOn) out += `\x1b]8;;${c.link}\x1b\\`;
      activeLink = colorOn ? c.link : undefined;
    }
    if (colorOn && c.fg) {
      const code = hexToFgAnsi(c.fg, c.italic);
      out += code ? `${code}${c.char}\x1b[0m` : c.char;
    } else {
      out += c.char;
    }
  }
  if (activeLink) out += '\x1b]8;;\x1b\\';
  return out.trimEnd();
}

export interface RenderMarkdownOptions {
  readonly syntaxHighlighter?: SyntaxHighlighter | undefined;
  readonly accessible?: boolean | undefined;
  /** When `true`, emit raw inline image escapes (only for linear/non-compositor output). */
  readonly inlineImages?: boolean | undefined;
  /** Out-of-band callback invoked for image payloads so full-screen compositors never shred APC/OSC 1337 into cells. */
  readonly onInlineImage?: ((payload: InlineImagePayload) => void) | undefined;
}

const DEFAULT_SYNTAX_HIGHLIGHTER = new SyntaxHighlighter();

function hexToFgAnsi(hex: string, italic = false): string {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  if (/^\d{1,3}$/.test(clean)) {
    const idx = Math.max(0, Math.min(255, Number.parseInt(clean, 10)));
    return `${italic ? '\x1b[3m' : ''}\x1b[38;5;${idx}m`;
  }
  if (clean.length !== 6) return '';
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return '';
  return `${italic ? '\x1b[3m' : ''}\x1b[38;2;${r};${g};${b}m`;
}

function roleLineToAnsi(line: RoleLine, theme: TuiThemePalette): string {
  if (!theme.accent) return line.map((t) => stripAllAnsi(t.text)).join('');
  const light = isLightTuiTheme(theme);
  return line
    .map((tok) => {
      const safeText = stripAllAnsi(tok.text);
      if (!safeText) return '';
      const style = syntaxRoleStyle(tok.role, light);
      const code = hexToFgAnsi(style.fg, Boolean(style.italic));
      return code ? `${code}${safeText}\x1b[0m` : safeText;
    })
    .join('');
}

const DATA_IMAGE_RE = /^!\[([^\]]*)\]\(data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)\)\s*$/;

export interface TuiStatusBarInfo {
  readonly driverId: string;
  readonly model?: string | undefined;
  readonly permissionMode: PermissionMode;
  readonly autonomyLevel?: AutonomyLevel | undefined;
  readonly themeId: string;
  readonly gitBranch?: string | undefined;
  readonly activeFleetCount: number;
  readonly pendingApprovals: number;
  readonly queuedCount: number;
  readonly columns?: number | undefined;
}

export function getTerminalWidth(explicitColumns?: number): number {
  const raw = explicitColumns ?? process.stdout.columns ?? 80;
  return Math.max(40, Math.min(120, raw - 2));
}

/** Render a persistent compact ANSI status bar with contextual key hints. */
export function renderStatusBar(info: TuiStatusBarInfo, theme: TuiThemePalette = resolveTuiTheme(info.themeId)): string {
  const colorOn = Boolean(theme.accent);
  const width = getTerminalWidth(info.columns);
  const effectiveAutonomy = info.autonomyLevel ?? permissionModeToAutonomyLevel(info.permissionMode);
  const autonomySpec = AUTONOMY_LEVEL_SPECS.find((s) => s.level === effectiveAutonomy);
  const autonomyLabel = autonomySpec?.label ?? effectiveAutonomy;
  const autonomyColor = effectiveAutonomy === 'yolo' ? theme.danger : effectiveAutonomy === 'high' || effectiveAutonomy === 'max' ? theme.warning : theme.accent;
  const safeDriver = sanitizeDisplayText(info.driverId);
  const safeModel = info.model ? sanitizeDisplayText(info.model) : '';
  const safeBranch = info.gitBranch ? sanitizeDisplayText(info.gitBranch) : '';
  const parts = [
    ansiWrap(theme.accent, '◆ GoodVibes v4'),
    ansiBold(`${safeDriver}${safeModel ? `:${safeModel}` : ''}`, colorOn),
    `autonomy:${ansiWrap(autonomyColor, sanitizeDisplayText(autonomyLabel))}`,
    `mode:${ansiWrap(theme.warning, sanitizeDisplayText(info.permissionMode))}`,
    ...(safeBranch ? [`git:${ansiWrap(theme.success, safeBranch)}`] : []),
    ...(info.activeFleetCount > 0 ? [`fleet:${ansiWrap(theme.accent, String(info.activeFleetCount))}`] : []),
    ...(info.pendingApprovals > 0 ? [`approvals:${ansiWrap(theme.danger, String(info.pendingApprovals))}`] : []),
    ...(info.queuedCount > 0 ? [`queued:${ansiWrap(theme.accent, String(info.queuedCount))}`] : []),
  ];
  const bar = parts.join(ansiWrap(theme.border, ' │ '));
  const hints = info.pendingApprovals > 0
    ? ansiWrap(theme.warning, 'Keys: y once · a session · w workspace · n deny · Ctrl+K palette')
    : ansiWrap(theme.muted, 'Ctrl+K Palette · Ctrl+R History · Shift+Tab Mode · Ctrl+O Fleet · /help');
  return `${ansiWrap(theme.border, '─'.repeat(width))}\n${bar}\n${hints}\n${ansiWrap(theme.border, '─'.repeat(width))}\n`;
}

/** Render a human-readable ANSI tool activity card (never spurious [REDACTED]). */
export function renderToolCard(tool: ToolActivitySummary, theme: TuiThemePalette = resolveTuiTheme()): string {
  const glyph =
    tool.status === 'running'
      ? ansiWrap(theme.accent, '◌')
      : tool.status === 'done'
        ? ansiWrap(theme.success, '✓')
        : ansiWrap(theme.danger, '✗');
  const duration = tool.finishedAt ? ansiWrap(theme.muted, ` (${Math.max(0, tool.finishedAt - tool.startedAt)}ms)`) : '';
  const safeLabel = sanitizeDisplayText(tool.label);
  const detail = tool.detail ? `\n    ${ansiWrap(theme.muted, sanitizeDisplayText(redactLocalText(tool.detail)).slice(0, 180))}` : '';
  const error = tool.error ? `\n    ${ansiWrap(theme.danger, sanitizeDisplayText(redactLocalText(tool.error)).slice(0, 180))}` : '';
  return `  ${glyph} ${ansiWrap(theme.code, safeLabel)}${duration}${detail}${error}\n`;
}

function wrapApprovalTextLines(raw: string, maxWidth: number, maxLines: number): { readonly lines: string[]; readonly truncated: boolean } {
  const safeWidth = Math.max(20, maxWidth);
  const redacted = redactLocalText(raw).replace(/\r\n?/g, '\n');
  const out: string[] = [];
  let truncated = false;
  for (const part of redacted.split('\n')) {
    const clean = sanitizeDisplayText(part).trim();
    if (!clean) continue;
    const wrapped = wrapAnsiLine(clean, safeWidth);
    for (const seg of wrapped) {
      if (!seg.trim()) continue;
      if (out.length >= maxLines) {
        truncated = true;
        break;
      }
      out.push(seg);
    }
    if (truncated) break;
  }
  return { lines: out, truncated };
}

/** Render an inline terminal approval prompt with single-key shortcuts (`y`/`a`/`w`/`n`). */
export function renderApprovalCard(approval: ApprovalRecord, theme: TuiThemePalette = resolveTuiTheme()): string {
  const width = getTerminalWidth();
  const innerW = Math.max(24, width - 4);
  const title = '─ Approval Required ';
  const border = ansiWrap(theme.warning, `┌${title}${'─'.repeat(Math.max(4, width - title.length - 2))}┐`);
  const footer = ansiWrap(theme.warning, `└${'─'.repeat(Math.max(4, width - 2))}┘`);
  const safeToolName = sanitizeDisplayText(approval.toolName);
  const safeRiskClass = sanitizeDisplayText(approval.riskClass);
  const headerLine = `│ ${ansiWrap(theme.warning, `[${safeRiskClass}]`)} ${ansiWrap(theme.warning, truncateDisplay(safeToolName, Math.max(12, innerW - safeRiskClass.length - 4)))}`;
  const summaryWrapped = wrapApprovalTextLines(approval.summary, innerW, 8);
  const summaryLines = summaryWrapped.lines.map((line) => `│ ${line}`);
  if (summaryWrapped.truncated) {
    summaryLines.push(`│ ${ansiWrap(theme.muted, '… (summary truncated)')}`);
  }
  const summaryBlock = summaryLines.join('\n');
  let detailBlock = '';
  if (approval.detail && approval.detail.trim().length > 0) {
    const detailWrapped = wrapApprovalTextLines(approval.detail, innerW, 20);
    const detailLines = detailWrapped.lines.map((line) => `│ ${ansiWrap(theme.muted, line)}`);
    if (detailWrapped.truncated) {
      detailLines.push(`│ ${ansiWrap(theme.muted, '… (detail truncated)')}`);
    }
    detailBlock = `${detailLines.join('\n')}\n`;
  }
  let networkBlock = '';
  const destSuffix = approval.detectedDestinations && approval.detectedDestinations.length > 0
    ? ` · Destinations: ${approval.detectedDestinations.join(', ')}`
    : '';
  if (approval.networkIsolated) {
    const netWrapped = wrapApprovalTextLines(`Network isolated by default${destSuffix}`, innerW, 4);
    networkBlock = `${netWrapped.lines.map((line) => `│ ${ansiWrap(theme.accent, line)}`).join('\n')}\n`;
  } else if (approval.networkIsolationUnavailable) {
    const netWrapped = wrapApprovalTextLines(
      `External agent / unconfined host — GoodVibes cannot isolate network for this command${destSuffix}`,
      innerW,
      4,
    );
    networkBlock = `${netWrapped.lines.map((line) => `│ ${ansiWrap(theme.warning, line)}`).join('\n')}\n`;
  }
  const onceLabel = approval.networkIsolated ? 'once (offline)' : 'once';
  const keys = `│ [${ansiWrap(theme.success, 'y')}] ${onceLabel}  [${ansiWrap(theme.accent, 'a')}] session  [${ansiWrap(theme.accent, 'w')}] workspace  [${ansiWrap(theme.danger, 'n')}] deny  (instant keypress)`;
  return `\n${border}\n${headerLine}\n${summaryBlock ? `${summaryBlock}\n` : ''}${detailBlock}${networkBlock}${keys}\n${footer}\n`;
}

/** Render live queued follow-up messages visibly below the stream. */
export function renderQueuedTray(items: readonly QueuedMessageRecord[], theme: TuiThemePalette = resolveTuiTheme()): string {
  if (items.length === 0) return '';
  const lines = items.map((q, idx) => `  ${ansiWrap(theme.accent, `#${idx + 1}`)} ${sanitizeDisplayText(q.content).slice(0, 100)}`);
  return `\n${ansiWrap(theme.accent, `▸ Queued Follow-Ups (${items.length})`)}\n${lines.join('\n')}\n`;
}

/** Lightweight linear-time ANSI syntax highlighter for fenced code lines (delegates to O(N) scanner). */
function highlightCodeLine(raw: string, lang: string, theme: TuiThemePalette): string {
  const safeRaw = stripAllAnsi(raw);
  if (!theme.accent) return safeRaw;
  const roleLine = highlightCodeLinesRegex(safeRaw, lang)[0];
  return roleLine ? roleLineToAnsi(roleLine, theme) : ansiWrap(theme.code, safeRaw);
}

function isTableRow(line: string): boolean {
  const t = line.trim();
  return t.startsWith('|') && t.endsWith('|') && t.length >= 3;
}

function isTableSeparator(line: string): boolean {
  const t = line.trim();
  return /^\|[\s:-]+(?:\|[\s:-]+)*\|$/.test(t);
}

function splitTableCells(line: string): string[] {
  return line.trim().slice(1, -1).split('|').map((c) => sanitizeDisplayText(c));
}

function renderMarkdownTable(rows: readonly string[], theme: TuiThemePalette): string[] {
  const parsed = rows.filter((r) => !isTableSeparator(r)).map(splitTableCells);
  if (parsed.length === 0) return [];
  let colCount = 0;
  for (const r of parsed) {
    if (r.length > colCount) colCount = r.length;
  }
  const widths = Array.from({ length: colCount }, (_, ci) => {
    let maxW = 3;
    for (const r of parsed) {
      const w = getDisplayWidth(r[ci] ?? '');
      if (w >= 36) {
        maxW = 36;
        break;
      }
      if (w > maxW) maxW = w;
    }
    return maxW;
  });
  const top = ansiWrap(theme.border, `┌${widths.map((w) => '─'.repeat(w + 2)).join('┬')}┐`);
  const sep = ansiWrap(theme.border, `├${widths.map((w) => '─'.repeat(w + 2)).join('┼')}┤`);
  const bot = ansiWrap(theme.border, `└${widths.map((w) => '─'.repeat(w + 2)).join('┴')}┘`);
  const colorOn = Boolean(theme.accent);
  const out = [top];
  parsed.forEach((cells, rowIdx) => {
    const rendered = widths.map((w, ci) => {
      const rawCell = cells[ci] ?? '';
      const clipped = getDisplayWidth(rawCell) > w ? truncateDisplay(rawCell, w) : rawCell;
      const pad = ' '.repeat(Math.max(0, w - getDisplayWidth(clipped)));
      const cell = `${clipped}${pad}`;
      return rowIdx === 0 ? ` ${ansiBold(cell, colorOn)} ` : ` ${cell} `;
    });
    out.push(`${ansiWrap(theme.border, '│')}${rendered.join(ansiWrap(theme.border, '│'))}${ansiWrap(theme.border, '│')}`);
    if (rowIdx === 0 && parsed.length > 1) out.push(sep);
  });
  out.push(bot);
  return out;
}

function formatMarkdownProseLine(raw: string, theme: TuiThemePalette, width: number): string {
  const safeRaw = stripAllAnsi(raw);
  const colorOn = Boolean(theme.accent);
  const headingMatch = /^(#{1,6})\s+(.*)$/.exec(safeRaw);
  if (headingMatch) return ansiWrap(theme.heading, headingMatch[2]!);
  if (/^[-*_]{3,}\s*$/.test(safeRaw)) return ansiWrap(theme.border, '─'.repeat(Math.min(width, 72)));
  let line = safeRaw;
  if (line.startsWith('> ')) {
    line = `${ansiWrap(theme.accent, '▎')} ${ansiDim(line.slice(2), colorOn)}`;
  } else if (/^\s*[-*]\s+/.test(line)) {
    line = line.replace(/^(\s*)[-*]\s+/, `$1${ansiWrap(theme.accent, '•')} `);
  }
  return line
    .replace(/`([^`]+)`/g, (_m, c: string) => ansiWrap(theme.code, c))
    .replace(/\*\*([^*]+)\*\*/g, (_m, b: string) => ansiBold(b, colorOn))
    .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, (_m, it: string) => ansiItalic(it, colorOn));
}

/** Render styled terminal Markdown (headings, tables, tree-sitter highlighted code blocks, ASCII Mermaid, inline images, inline styles, bullets). */
export function renderMarkdownAnsi(
  markdown: string,
  theme: TuiThemePalette = resolveTuiTheme(),
  columns?: number,
  options?: RenderMarkdownOptions,
): string {
  const width = getTerminalWidth(columns);
  const highlighter = options?.syntaxHighlighter ?? DEFAULT_SYNTAX_HIGHLIGHTER;
  const lines = markdown.split('\n');
  const out: string[] = [];
  let inCodeFence = false;
  let codeLang = 'code';
  let codeBuf: string[] = [];
  let codeBufChars = 0;
  let tableBuf: string[] = [];
  let tableBufChars = 0;

  const flushTable = (): void => {
    if (tableBuf.length === 0) return;
    if (tableBuf.length >= 2 && tableBuf.some(isTableSeparator)) {
      const renderedRows = renderMarkdownTable(tableBuf, theme);
      for (const row of renderedRows) out.push(row);
    } else {
      for (const r of tableBuf) out.push(formatMarkdownProseLine(r, theme, width));
    }
    tableBuf = [];
    tableBufChars = 0;
  };

  const flushCodeFence = (): void => {
    const rawLines = codeBuf;
    const source = rawLines.join('\n');
    codeBuf = [];
    codeBufChars = 0;
    if (codeLang === 'mermaid') {
      const renderedDiagram = renderMermaidBlock(rawLines, Math.max(20, width - 2));
      if (renderedDiagram) {
        const colorOn = Boolean(theme.accent);
        out.push(ansiWrap(theme.border, `┌─ mermaid ${'─'.repeat(Math.max(4, width - 12))}`));
        for (const diagLine of renderedDiagram) {
          out.push(`${ansiWrap(theme.border, '│')} ${lineCellsToAnsi(diagLine, colorOn)}`);
        }
        out.push(ansiWrap(theme.border, `└${'─'.repeat(Math.max(4, width - 2))}`));
        return;
      }
    }
    out.push(ansiWrap(theme.border, `┌─ ${codeLang} ${'─'.repeat(Math.max(4, width - codeLang.length - 5))}`));
    const roleLines = highlighter.highlightOrFallback(source, codeLang, false);
    for (const roleLine of roleLines) {
      out.push(`${ansiWrap(theme.border, '│')} ${roleLineToAnsi(roleLine, theme)}`);
    }
    out.push(ansiWrap(theme.border, `└${'─'.repeat(Math.max(4, width - 2))}`));
  };

  let inlineImageCount = 0;
  let inlineImageBytes = 0;
  for (const raw of lines) {
    const fenceMatch = /^```(.*)$/.exec(raw.trimStart());
    if (fenceMatch) {
      flushTable();
      if (!inCodeFence) {
        inCodeFence = true;
        codeLang = sanitizeDisplayText(fenceMatch[1] ?? '').toLowerCase().split(/\s+/)[0] || 'code';
        codeBuf = [];
        codeBufChars = 0;
      } else {
        inCodeFence = false;
        flushCodeFence();
      }
      continue;
    }
    if (inCodeFence) {
      if (codeBuf.length < MAX_STREAM_BLOCK_LINES && codeBufChars + raw.length <= MAX_STREAM_BLOCK_CHARS) {
        codeBuf.push(raw);
        codeBufChars += raw.length;
      }
      continue;
    }
    if (isTableRow(raw)) {
      tableBuf.push(raw);
      tableBufChars += raw.length;
      if (tableBuf.length >= MAX_STREAM_BLOCK_LINES || tableBufChars >= MAX_STREAM_BLOCK_CHARS) {
        flushTable();
      }
      continue;
    }
    flushTable();
    const imgMatch = DATA_IMAGE_RE.exec(sanitizeDisplayText(raw).trim());
    if (imgMatch) {
      const alt = sanitizeImageAlt(imgMatch[1]);
      const declaredMedia = normalizeAllowedRasterMediaType(imgMatch[2]);
      const rawB64 = imgMatch[3]!;
      const detectedMedia = declaredMedia ? detectRasterImageMagicFromBase64(rawB64) : null;
      const withinBatchCap =
        declaredMedia !== null
        && detectedMedia === declaredMedia
        && rawB64.length <= MAX_INLINE_IMAGE_BASE64_BYTES
        && inlineImageCount < MAX_INLINE_IMAGES_PER_BATCH
        && inlineImageBytes + rawB64.length <= MAX_INLINE_IMAGE_BATCH_BASE64_BYTES;
      if (withinBatchCap) {
        const payload: InlineImagePayload = { base64: rawB64, mediaType: declaredMedia, alt };
        if (!options?.accessible && options?.onInlineImage) {
          inlineImageCount += 1;
          inlineImageBytes += rawB64.length;
          options.onInlineImage(payload);
          out.push(ansiWrap(theme.muted, `[Image: ${alt}]`));
        } else if (!options?.accessible && options?.inlineImages === true) {
          const seq = renderInlineImage(payload, { accessible: false });
          if (seq.startsWith('\x1b')) {
            inlineImageCount += 1;
            inlineImageBytes += rawB64.length;
            out.push(seq);
          } else {
            out.push(ansiWrap(theme.muted, `[Image: ${alt}]`));
          }
        } else {
          out.push(ansiWrap(theme.muted, `[Image: ${alt}]`));
        }
      } else {
        out.push(ansiWrap(theme.muted, `[Image: ${alt}]`));
      }
      continue;
    }
    out.push(formatMarkdownProseLine(raw, theme, width));
  }
  if (inCodeFence) {
    inCodeFence = false;
    flushCodeFence();
  }
  flushTable();
  return out.join('\n');
}

const MAX_STREAM_LINE_BUFFER_CHARS = 256 * 1024;
const MAX_STREAM_BLOCK_LINES = 2000;
const MAX_STREAM_BLOCK_CHARS = 512 * 1024;

/** Stateful line-buffered streaming ANSI Markdown renderer for live TUI turns. */
export class StreamingMarkdownRenderer {
  private buffer = '';
  private inCodeFence = false;
  private codeLang = 'code';
  private codeBuf: string[] = [];
  private codeBufChars = 0;
  private mermaidBuf: string[] = [];
  private mermaidBufChars = 0;
  private tableBuf: string[] = [];
  private tableBufChars = 0;
  private inlineImageCount = 0;
  private inlineImageBytes = 0;

  constructor(
    private readonly getTheme: () => TuiThemePalette,
    private readonly columns?: number,
    private readonly options?: RenderMarkdownOptions,
  ) {}

  reset(): void {
    this.buffer = '';
    this.inCodeFence = false;
    this.codeLang = 'code';
    this.codeBuf = [];
    this.codeBufChars = 0;
    this.mermaidBuf = [];
    this.mermaidBufChars = 0;
    this.tableBuf = [];
    this.tableBufChars = 0;
    this.inlineImageCount = 0;
    this.inlineImageBytes = 0;
  }

  private renderCompleteLine(raw: string): string {
    const theme = this.getTheme();
    const width = getTerminalWidth(this.columns);
    const fenceMatch = /^```(.*)$/.exec(raw.trimStart());
    if (fenceMatch) {
      const prefix = this.flushTable(theme, width);
      if (!this.inCodeFence) {
        this.inCodeFence = true;
        this.codeLang = sanitizeDisplayText(fenceMatch[1] ?? '').toLowerCase().split(/\s+/)[0] || 'code';
        this.codeBuf = [];
        this.codeBufChars = 0;
        if (this.codeLang === 'mermaid') {
          this.mermaidBuf = [];
          this.mermaidBufChars = 0;
          return prefix;
        }
        return `${prefix}${ansiWrap(theme.border, `┌─ ${this.codeLang} ${'─'.repeat(Math.max(4, width - this.codeLang.length - 5))}`)}\n`;
      }
      this.inCodeFence = false;
      if (this.codeLang === 'mermaid') {
        const lines = this.mermaidBuf;
        this.mermaidBuf = [];
        this.mermaidBufChars = 0;
        const rendered = renderMermaidBlock(lines, Math.max(20, width - 2));
        if (rendered) {
          const colorOn = Boolean(theme.accent);
          const body = rendered.map((l) => `${ansiWrap(theme.border, '│')} ${lineCellsToAnsi(l, colorOn)}`).join('\n');
          return `${prefix}${ansiWrap(theme.border, `┌─ mermaid ${'─'.repeat(Math.max(4, width - 12))}`)}\n${body}\n${ansiWrap(theme.border, `└${'─'.repeat(Math.max(4, width - 2))}`)}\n`;
        }
        const fallbackBody = lines.map((l) => `${ansiWrap(theme.border, '│')} ${highlightCodeLine(l, 'mermaid', theme)}`).join('\n');
        return `${prefix}${ansiWrap(theme.border, `┌─ mermaid ${'─'.repeat(Math.max(4, width - 12))}`)}\n${fallbackBody}\n${ansiWrap(theme.border, `└${'─'.repeat(Math.max(4, width - 2))}`)}\n`;
      }
      if (this.codeBuf.length > 0) {
        const highlighter = this.options?.syntaxHighlighter ?? DEFAULT_SYNTAX_HIGHLIGHTER;
        highlighter.highlight(this.codeBuf.join('\n'), this.codeLang, false);
        this.codeBuf = [];
        this.codeBufChars = 0;
      }
      return `${prefix}${ansiWrap(theme.border, `└${'─'.repeat(Math.max(4, width - 2))}`)}\n`;
    }
    if (this.inCodeFence) {
      if (this.codeLang === 'mermaid') {
        if (this.mermaidBuf.length < MAX_STREAM_BLOCK_LINES && this.mermaidBufChars + raw.length <= MAX_STREAM_BLOCK_CHARS) {
          this.mermaidBuf.push(raw);
          this.mermaidBufChars += raw.length;
        }
        return '';
      }
      if (this.codeBuf.length < MAX_STREAM_BLOCK_LINES && this.codeBufChars + raw.length <= MAX_STREAM_BLOCK_CHARS) {
        this.codeBuf.push(raw);
        this.codeBufChars += raw.length;
      }
      const highlighter = this.options?.syntaxHighlighter ?? DEFAULT_SYNTAX_HIGHLIGHTER;
      const roleLine = highlighter.highlightOrFallback(raw, this.codeLang, true)[0];
      const styled = roleLine ? roleLineToAnsi(roleLine, theme) : highlightCodeLine(raw, this.codeLang, theme);
      return `${ansiWrap(theme.border, '│')} ${styled}\n`;
    }
    if (isTableRow(raw)) {
      this.tableBuf.push(raw);
      this.tableBufChars += raw.length;
      if (this.tableBuf.length >= MAX_STREAM_BLOCK_LINES || this.tableBufChars >= MAX_STREAM_BLOCK_CHARS) {
        return this.flushTable(theme, width);
      }
      return '';
    }
    const prefix = this.flushTable(theme, width);
    const imgMatch = DATA_IMAGE_RE.exec(sanitizeDisplayText(raw).trim());
    if (imgMatch) {
      const alt = sanitizeImageAlt(imgMatch[1]);
      const declaredMedia = normalizeAllowedRasterMediaType(imgMatch[2]);
      const rawB64 = imgMatch[3]!;
      const detectedMedia = declaredMedia ? detectRasterImageMagicFromBase64(rawB64) : null;
      const withinBatchCap =
        declaredMedia !== null
        && detectedMedia === declaredMedia
        && rawB64.length <= MAX_INLINE_IMAGE_BASE64_BYTES
        && this.inlineImageCount < MAX_INLINE_IMAGES_PER_BATCH
        && this.inlineImageBytes + rawB64.length <= MAX_INLINE_IMAGE_BATCH_BASE64_BYTES;
      if (withinBatchCap) {
        const payload: InlineImagePayload = { base64: rawB64, mediaType: declaredMedia, alt };
        if (!this.options?.accessible && this.options?.onInlineImage) {
          this.inlineImageCount += 1;
          this.inlineImageBytes += rawB64.length;
          this.options.onInlineImage(payload);
          return `${prefix}${ansiWrap(theme.muted, `[Image: ${alt}]`)}\n`;
        }
        if (!this.options?.accessible && this.options?.inlineImages === true) {
          const seq = renderInlineImage(payload, { accessible: false });
          if (seq.startsWith('\x1b')) {
            this.inlineImageCount += 1;
            this.inlineImageBytes += rawB64.length;
            return `${prefix}${seq}\n`;
          }
          return `${prefix}${ansiWrap(theme.muted, `[Image: ${alt}]`)}\n`;
        }
      }
      return `${prefix}${ansiWrap(theme.muted, `[Image: ${alt}]`)}\n`;
    }
    return `${prefix}${formatMarkdownProseLine(raw, theme, width)}\n`;
  }

  private flushTable(theme: TuiThemePalette, width: number): string {
    if (this.tableBuf.length === 0) return '';
    const rows = this.tableBuf;
    this.tableBuf = [];
    this.tableBufChars = 0;
    if (rows.length >= 2 && rows.some(isTableSeparator)) {
      return `${renderMarkdownTable(rows, theme).join('\n')}\n`;
    }
    return `${rows.map((r) => formatMarkdownProseLine(r, theme, width)).join('\n')}\n`;
  }

  push(delta: string): string {
    this.buffer += delta;
    let output = '';
    while (true) {
      const nl = this.buffer.indexOf('\n');
      if (nl === -1) break;
      const line = this.buffer.slice(0, nl).replace(/\r$/, '');
      this.buffer = this.buffer.slice(nl + 1);
      output += this.renderCompleteLine(line);
    }
    // Bound newline-less streaming line buffer so pathological inputs cannot grow memory unboundedly
    while (this.buffer.length >= MAX_STREAM_LINE_BUFFER_CHARS) {
      const forced = this.buffer.slice(0, MAX_STREAM_LINE_BUFFER_CHARS).replace(/\r$/, '');
      this.buffer = this.buffer.slice(MAX_STREAM_LINE_BUFFER_CHARS);
      output += this.renderCompleteLine(forced);
    }
    return output;
  }

  /** Return live preview lines for incomplete buffered text / pending Markdown table rows (never containing raw newlines). */
  peekPendingLines(): string[] {
    const out: string[] = [];
    for (const row of this.tableBuf) {
      for (const part of row.replace(/\r/g, '').split('\n')) out.push(part);
    }
    for (const row of this.mermaidBuf) {
      for (const part of row.replace(/\r/g, '').split('\n')) out.push(part);
    }
    if (this.buffer.length > 0) {
      for (const part of this.buffer.replace(/\r/g, '').split('\n')) out.push(part);
    }
    return out;
  }

  flush(): string {
    const theme = this.getTheme();
    const width = getTerminalWidth(this.columns);
    let output = '';
    if (this.buffer.length > 0) {
      const tail = this.buffer.replace(/\r$/, '');
      this.buffer = '';
      output += this.renderCompleteLine(tail);
    }
    output += this.flushTable(theme, width);
    if (this.inCodeFence) {
      this.inCodeFence = false;
      if (this.codeLang === 'mermaid') {
        if (this.mermaidBuf.length > 0) {
          const lines = this.mermaidBuf;
          this.mermaidBuf = [];
          this.mermaidBufChars = 0;
          const rendered = renderMermaidBlock(lines, Math.max(20, width - 2));
          const colorOn = Boolean(theme.accent);
          const body = rendered
            ? rendered.map((l) => `${ansiWrap(theme.border, '│')} ${lineCellsToAnsi(l, colorOn)}`).join('\n')
            : lines.map((l) => `${ansiWrap(theme.border, '│')} ${highlightCodeLine(l, 'mermaid', theme)}`).join('\n');
          output += `${ansiWrap(theme.border, `┌─ mermaid ${'─'.repeat(Math.max(4, width - 12))}`)}\n${body}\n${ansiWrap(theme.border, `└${'─'.repeat(Math.max(4, width - 2))}`)}\n`;
        }
      } else {
        this.codeBuf = [];
        this.codeBufChars = 0;
        output += `${ansiWrap(theme.border, `└${'─'.repeat(Math.max(4, width - 2))}`)}\n`;
      }
    }
    this.codeBuf = [];
    this.codeBufChars = 0;
    this.mermaidBuf = [];
    this.mermaidBufChars = 0;
    this.tableBuf = [];
    this.tableBufChars = 0;
    return output;
  }
}

/** Render the toggleable Agent / Autonomy & Fleet cockpit modal inside the TUI. */
export function renderAgentCockpitPane(
  open: boolean,
  nodes: readonly FleetNodeRecord[],
  extras?: {
    readonly approvals?: readonly ApprovalRecord[] | undefined;
    readonly theme?: TuiThemePalette | undefined;
    readonly columns?: number | undefined;
  },
): string {
  if (!open) return '[Agent/Autonomy cockpit collapsed]\n';
  const theme = extras?.theme ?? resolveTuiTheme();
  const width = getTerminalWidth(extras?.columns);
  const title = '─ Agent / Autonomy & Fleet Cockpit ';
  const header = `${ansiWrap(theme.accent, `┌${title}${'─'.repeat(Math.max(4, width - title.length - 2))}┐`)}\n`;
  const body = nodes.length === 0
    ? '│ No active subagents or external harnesses running.\n'
    : nodes.map((n) => `│ ${n.status === 'running' ? ansiWrap(theme.success, '●') : ansiWrap(theme.muted, '○')} ${sanitizeDisplayText(n.label)} [${sanitizeDisplayText(n.status)}] (${sanitizeDisplayText(n.driverId ?? n.kind)})`).join('\n') + '\n';
  const approvals = extras?.approvals ?? [];
  const appBlock = approvals.length > 0
    ? `│ ${ansiWrap(theme.warning, `Pending Approvals (${approvals.length}):`)} ${approvals.map((a) => `${sanitizeDisplayText(a.id)}:${sanitizeDisplayText(a.toolName)}`).join(', ')}\n`
    : '';
  const footer = `${ansiWrap(theme.accent, `└${'─'.repeat(Math.max(4, width - 2))}┘`)}\n`;
  return `${header}${body}${appBlock}${footer}`;
}
