import {
  AUTONOMY_LEVEL_SPECS,
  codeFence,
  codeOf,
  cutAt,
  endsCode,
  firstChars,
  mayEndCode,
  openStep,
  permissionModeToAutonomyLevel,
  shownMessage,
  type ApprovalRecord,
  type AutonomyLevel,
  type CodeFence,
  type FleetNodeRecord,
  type PermissionMode,
  type QueuedMessageRecord,
  type ToolActivitySummary,
} from '@goodvibes/contracts';
import {
  AGENT_WORDS, approvalChangeTitle, approvalChoices, approvalDetailLabel, approvalKind, approvalNetworkText, approvalReasonText, approvalSummary, askerElsewhere,
  changeRows, nameOfProgram, stateWords,
} from '@goodvibes/client-runtime';
import { formatQuestionLines, QUESTION_HINT } from '../plugin-ui-events.ts';
import { sanitizeDisplayText, stripAllAnsi } from './ansi-sanitize.ts';
import { approvalDetailLines, changeRowInColour } from './approval-details.ts';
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
import { formatMarkdownInline, isTableRow, isTableSeparator, renderMarkdownTable, type MarkdownRow } from './markdown-table.ts';
import { renderMermaidBlock } from './mermaid.ts';
import { type Line } from './cell-grid.ts';
import { paintReplyCode, paintReplyCodeLine, paintReplyCodeWaiting, paintReplyDrawing, type CodeLook, type ReplyCodeRow } from './code-rows.ts';
import { highlightCodeLinesRegex, SyntaxHighlighter, syntaxRoleStyle, type RoleLine } from './syntax-highlighter.ts';
import { ansiBold, ansiDim, ansiWrap, getThemeTokens, isLightTuiTheme, resolveTuiTheme, type TuiThemePalette } from './themes.ts';
import { truncateDisplay, wrapAnsiLine } from './width.ts';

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
  /**
   * For the full-screen transcript, where code is drawn as numbered rows and long code can be
   * folded: whether the code with this id was unfolded. Printed output keeps its frames.
   */
  readonly isCodeOpen?: ((id: string) => boolean) | undefined;
  /** The terminal's own background, once it has said what that is. */
  readonly terminalBg?: (() => string | undefined) | undefined;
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

/** What answers and how freely it works, in words for a screen reader. */
export function statusInWords(info: TuiStatusBarInfo): string {
  const level = info.autonomyLevel ?? permissionModeToAutonomyLevel(info.permissionMode);
  const program = info.driverId === 'native' ? undefined : nameOfProgram(info.driverId);
  const model = [program, info.model].filter(Boolean).join(', ');
  return sanitizeDisplayText([
    ...(model ? [`Model: ${model}.`] : []),
    `Autonomy: ${AUTONOMY_LEVEL_SPECS.find((spec) => spec.level === level)?.label ?? level}.`,
    ...(info.gitBranch ? [`Branch: ${info.gitBranch}.`] : []),
    ...(info.activeFleetCount > 0 ? [`Agents at work: ${info.activeFleetCount}.`] : []),
    ...(info.pendingApprovals > 0 ? [`Waits for you: ${info.pendingApprovals}.`] : []),
    ...(info.queuedCount > 0 ? [`Queued messages: ${info.queuedCount}.`] : []),
  ].join(' '));
}

/** Render a persistent compact ANSI status bar with contextual key hints. */
export function renderStatusBar(info: TuiStatusBarInfo, theme: TuiThemePalette = resolveTuiTheme(info.themeId)): string {
  const colorOn = Boolean(theme.accent);
  const width = getTerminalWidth(info.columns);
  const effectiveAutonomy = info.autonomyLevel ?? permissionModeToAutonomyLevel(info.permissionMode);
  const autonomySpec = AUTONOMY_LEVEL_SPECS.find((s) => s.level === effectiveAutonomy);
  const autonomyLabel = autonomySpec?.label ?? effectiveAutonomy;
  const autonomyColor = effectiveAutonomy === 'yolo' ? theme.danger : effectiveAutonomy === 'high' || effectiveAutonomy === 'max' ? theme.warning : theme.accent;
  const program = info.driverId === 'native' ? undefined : nameOfProgram(info.driverId);
  const answers = sanitizeDisplayText([program, info.model].filter(Boolean).join(', '));
  const safeBranch = info.gitBranch ? sanitizeDisplayText(info.gitBranch) : '';
  const parts = [
    ansiWrap(theme.accent, '◆ GoodVibes v4'),
    ...(answers ? [ansiBold(answers, colorOn)] : []),
    `autonomy: ${ansiWrap(autonomyColor, sanitizeDisplayText(autonomyLabel))}`,
    ...(safeBranch ? [`branch ${ansiWrap(theme.success, safeBranch)}`] : []),
    ...(info.activeFleetCount > 0 ? [`agents at work: ${ansiWrap(theme.accent, String(info.activeFleetCount))}`] : []),
    ...(info.pendingApprovals > 0 ? [`waits for you: ${ansiWrap(theme.danger, String(info.pendingApprovals))}`] : []),
    ...(info.queuedCount > 0 ? [`queued: ${ansiWrap(theme.accent, String(info.queuedCount))}`] : []),
  ];
  const bar = parts.join(ansiWrap(theme.border, ' │ '));
  const hints = info.pendingApprovals > 0
    ? ansiWrap(theme.warning, 'Keys: y once · a this chat · w this project · n deny · d details · Ctrl+K search and actions')
    : ansiWrap(theme.muted, 'Ctrl+K search and actions · Ctrl+R what you wrote · Shift+Tab autonomy · Ctrl+O fleet · /help');
  return `${ansiWrap(theme.border, '─'.repeat(width))}\n${bar}\n${hints}\n${ansiWrap(theme.border, '─'.repeat(width))}\n`;
}

/** Render a human-readable ANSI tool activity card. */
export function renderToolCard(tool: ToolActivitySummary, theme: TuiThemePalette = resolveTuiTheme()): string {
  const glyph =
    tool.status === 'running'
      ? ansiWrap(theme.accent, '◌')
      : openStep(tool) ? ansiWrap(theme.muted, '○')
      : tool.status === 'done'
        ? ansiWrap(theme.success, '✓')
        : ansiWrap(theme.danger, '✗');
  const duration = tool.finishedAt ? ansiWrap(theme.muted, ` (${Math.max(0, tool.finishedAt - tool.startedAt)}ms)`) : '';
  const safeLabel = sanitizeDisplayText(tool.label);
  const detail = tool.detail && tool.detail !== tool.error ? `\n    ${ansiWrap(theme.muted, firstChars(sanitizeDisplayText(tool.detail), 180))}` : '';
  const error = tool.error ? `\n    ${ansiWrap(theme.danger, firstChars(sanitizeDisplayText(tool.error), 180))}` : '';
  return `  ${glyph} ${ansiWrap(theme.code, safeLabel)}${duration}${detail}${error}\n`;
}

function wrapApprovalTextLines(raw: string, maxWidth: number, maxLines: number): { readonly lines: string[]; readonly truncated: boolean } {
  const safeWidth = Math.max(20, maxWidth);
  const out: string[] = [];
  let truncated = false;
  for (const part of raw.split(/\r\n?|\n/)) {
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

/** So many lines of a change stand on the card. */
const CHANGE_ROWS = 20;

/** Render an inline terminal approval prompt with single-key shortcuts (`y`/`a`/`w`/`n`/`d`). */
export function renderApprovalCard(
  approval: ApprovalRecord,
  theme: TuiThemePalette = resolveTuiTheme(),
  questionHint = QUESTION_HINT,
  questionIndex = 0,
  /** Without a frame, for a screen reader. */
  isPlain = false,
  /** The name of the chat it comes from, when that is another one. */
  askedIn?: string,
): string {
  const width = getTerminalWidth();
  const innerW = Math.max(24, width - 4);
  const side = isPlain ? '' : '│ ';
  const title = approval.askedBy ? `${sanitizeDisplayText(approval.askedBy)} asks` : 'Approval Required';
  const border = ansiWrap(theme.warning, isPlain ? title : `┌─ ${title} ${'─'.repeat(Math.max(4, width - title.length - 5))}┐`);
  const footer = isPlain ? '' : `${ansiWrap(theme.warning, `└${'─'.repeat(Math.max(4, width - 2))}┘`)}\n`;
  const safeToolName = sanitizeDisplayText(approval.toolName);
  const safeKind = sanitizeDisplayText(approvalKind(approval));
  const headerLine = `${side}${ansiWrap(theme.warning, `[${safeKind}]`)} ${ansiWrap(theme.warning, truncateDisplay(safeToolName, Math.max(12, innerW - safeKind.length - 4)))}`;
  // A question card lists the question that is answered next; the others follow as each is answered.
  const question = approval.questions?.[questionIndex];
  // Whatever is typed at a question is its answer, so no key can show the rest of it: it is printed whole.
  const atMost = (count: number): number => (question ? Infinity : count);
  const summaryWrapped = question
    ? { lines: formatQuestionLines(approval, questionIndex).flatMap((line) => wrapAnsiLine(line, innerW)), truncated: false }
    : wrapApprovalTextLines(approvalSummary(approval), innerW, 8);
  const summaryLines = summaryWrapped.lines.map((line) => `${side}${line}`);
  if (summaryWrapped.truncated) {
    summaryLines.push(`${side}${ansiWrap(theme.muted, '… (summary truncated)')}`);
  }
  const summaryBlock = summaryLines.join('\n');
  let detailBlock = '';
  if (approval.detail && approval.detail.trim().length > 0) {
    const labelled = approval.detailKind
      ? `${approvalDetailLabel(approval.detailKind)}: ${approval.detail}`
      : approval.detail;
    const detailWrapped = wrapApprovalTextLines(labelled, innerW, atMost(20));
    const detailLines = detailWrapped.lines.map((line) => `${side}${ansiWrap(theme.muted, line)}`);
    if (detailWrapped.truncated) {
      detailLines.push(`${side}${ansiWrap(theme.muted, '… (detail truncated)')}`);
    }
    detailBlock = `${detailLines.join('\n')}\n`;
  }
  const changeTitle = approvalChangeTitle(approval);
  if (approval.change && changeTitle) {
    const rows = changeRows(approval.change.text).filter(({ kind }) => kind !== 'context');
    const shown = rows.slice(0, CHANGE_ROWS).map((row) => truncateDisplay(changeRowInColour(theme, isPlain)(row), innerW));
    if (shown.length < rows.length || approval.change.leftOut) shown.push(ansiWrap(theme.muted, '… (d shows all of it)'));
    detailBlock += `${[sanitizeDisplayText(changeTitle), ...shown].map((line) => `${side}${line}`).join('\n')}\n`;
  }
  const asker = askedIn ?? askerElsewhere(approval);
  for (const extra of [
    ...(asker ? [`Asked in: ${sanitizeDisplayText(asker)}${askedIn ? '. Enter on an empty line puts it away.' : ''}`] : []),
    ...(approval.folder ? [`Folder: ${approval.folder}`] : []),
    ...(approval.reason ? [approvalReasonText(approval)!] : []),
  ]) {
    detailBlock += `${wrapApprovalTextLines(extra, innerW, atMost(4)).lines.map((line) => `${side}${ansiWrap(theme.muted, line)}`).join('\n')}\n`;
  }
  const networkText = approvalNetworkText(approval);
  const networkColor = approval.networkIsolated ? theme.accent : theme.warning;
  const networkBlock = networkText
    ? `${wrapApprovalTextLines(networkText, innerW, atMost(4)).lines.map((line) => `${side}${ansiWrap(networkColor, line)}`).join('\n')}\n`
    : '';
  const coversBlock = approval.covers
    ? `${wrapApprovalTextLines(`Longer answers cover: ${approval.covers}`, innerW, atMost(4)).lines.map((line) => `${side}${ansiWrap(theme.muted, line)}`).join('\n')}\n`
    : '';
  const keys = `${side}${question ? questionHint : approvalKeys(approval, theme, askedIn !== undefined)}`;
  return `\n${border}\n${headerLine}\n${summaryBlock ? `${summaryBlock}\n` : ''}${detailBlock}${networkBlock}${coversBlock}${keys}\n${footer}`;
}

/** The keys that answer it, and the one for all that it says. */
function approvalKeys(approval: ApprovalRecord, theme: TuiThemePalette, isOfOther: boolean): string {
  const which = isOfOther ? 'that' : 'this';
  const choices = approvalChoices(approval);
  const onceLabel = approval.networkIsolated ? 'once (offline)' : 'once';
  return [
    ...(choices.includes('once') ? [`[${ansiWrap(theme.success, 'y')}] ${onceLabel}`] : []),
    ...(approval.networkIsolated ? [`[${ansiWrap(theme.success, 'o')}] once (online)`] : []),
    ...(choices.includes('session') ? [`[${ansiWrap(theme.accent, 'a')}] ${which} chat`] : []),
    ...(choices.includes('workspace') ? [`[${ansiWrap(theme.accent, 'w')}] ${which} project`] : []),
    ...(choices.includes('always') ? [`[${ansiWrap(theme.accent, 'A')}] always`] : []),
    `[${ansiWrap(theme.danger, 'n')}] deny`,
    `[${ansiWrap(theme.muted, 'd')}] details`,
  ].join('  ');
}

/** All that an approval says, and its keys once more, because the card has scrolled away by then. `isPlain`: for a screen reader. */
export function renderApprovalDetails(approval: ApprovalRecord, theme: TuiThemePalette = resolveTuiTheme(), isPlain = false, askedIn?: string): string {
  return `\n${approvalDetailLines(approval, changeRowInColour(theme, isPlain), askedIn).join('\n')}\n\n${approvalKeys(approval, theme, askedIn !== undefined)}\n`;
}

/** Render live queued follow-up messages visibly below the stream. */
export function renderQueuedTray(items: readonly QueuedMessageRecord[], theme: TuiThemePalette = resolveTuiTheme()): string {
  if (items.length === 0) return '';
  const lines = items.map((q, idx) => `  ${ansiWrap(theme.accent, `#${idx + 1}`)} ${firstChars(sanitizeDisplayText(shownMessage(q)), 100)}`);
  return `\n${ansiWrap(theme.accent, `▸ Waiting to Be Sent (${items.length})`)}\n${lines.join('\n')}\n`;
}

/** Lightweight linear-time ANSI syntax highlighter for fenced code lines (delegates to O(N) scanner). */
function highlightCodeLine(raw: string, lang: string, theme: TuiThemePalette): string {
  const safeRaw = stripAllAnsi(raw);
  if (!theme.accent) return safeRaw;
  const roleLine = highlightCodeLinesRegex(safeRaw, lang)[0];
  return roleLine ? roleLineToAnsi(roleLine, theme) : ansiWrap(theme.code, safeRaw);
}

const lineRow = (text: string): MarkdownRow => ({ text });

/** Rows for plain output, where nothing can be clicked or selected. */
const printedRows = (rows: readonly MarkdownRow[]): string[] => rows.filter((r) => !r.opens).map((r) => r.text);

const rowsToText = (rows: readonly MarkdownRow[]): string => printedRows(rows).map((text) => `${text}\n`).join('');

/** The columns a table may fill: all of the caller's, or the terminal's less the transcript's margins. */
export function getTableWidth(columns?: number): number {
  return Math.max(20, columns ?? (process.stdout.columns ?? 80) - 4);
}

/** A run of `|…|` lines: a box once its header line is there, plain text until then. */
function renderTableLines(rows: readonly string[], theme: TuiThemePalette, width: number, columns?: number, repeatsHeader = false): MarkdownRow[] {
  return rows.length >= 2 && rows.some(isTableSeparator)
    ? renderMarkdownTable(rows, theme, getTableWidth(columns), repeatsHeader ? { repeatsHeader, whole: undefined } : undefined)
    : rows.map((r) => lineRow(formatMarkdownProseLine(r, theme, width)));
}

const codeRow = (row: ReplyCodeRow): MarkdownRow => ({ text: row.line.map((c) => c.char).join('').trimEnd(), code: row });

/** Where code ends, in line with the times of tool calls. */
export const getCodeWidth = (columns?: number): number => getTableWidth(columns) - 1;

export function codeLook(theme: TuiThemePalette, options?: RenderMarkdownOptions): CodeLook {
  return {
    tokens: getThemeTokens(theme),
    isLight: isLightTuiTheme(theme),
    terminalBg: options?.terminalBg?.(),
    highlighter: options?.syntaxHighlighter ?? DEFAULT_SYNTAX_HIGHLIGHTER,
  };
}

/** The language a block of code names, as its label. */
export const codeLabel = (fence: CodeFence): string => sanitizeDisplayText(firstChars(fence.info, 1_000)).toLowerCase().split(/\s+/)[0] || 'code';

/** A longer Mermaid diagram shows as the text it is. */
const MAX_DIAGRAM_LINES = 2_000;

/** A whole block of code. `unfinished` code is about to change, so its colours are worked out the quick way. */
function renderCodeBlock(
  lines: readonly string[],
  lang: string,
  theme: TuiThemePalette,
  columns: number | undefined,
  options: RenderMarkdownOptions | undefined,
  unfinished = false,
): MarkdownRow[] {
  const width = getTerminalWidth(columns);
  const diagram = lang === 'mermaid' && lines.length <= MAX_DIAGRAM_LINES ? renderMermaidBlock(lines, Math.max(20, width - 2)) : null;
  if (options?.isCodeOpen) {
    const look = codeLook(theme, options);
    const codeWidth = getCodeWidth(columns);
    const rows = diagram
      ? paintReplyDrawing(diagram, lang, codeWidth, look)
      : paintReplyCode(lines.join('\n'), lang, codeWidth, unfinished ? { ...look, highlighter: undefined } : look, options.isCodeOpen);
    return rows.map(codeRow);
  }
  const bar = ansiWrap(theme.border, '│');
  const highlighter = options?.syntaxHighlighter ?? DEFAULT_SYNTAX_HIGHLIGHTER;
  const body = diagram
    ? diagram.map((line) => lineCellsToAnsi(line, Boolean(theme.accent)))
    : highlighter.highlightOrFallback(lines.join('\n'), lang, unfinished).map((line) => roleLineToAnsi(line, theme));
  return [
    lineRow(ansiWrap(theme.border, `┌─ ${lang} ${'─'.repeat(Math.max(4, width - lang.length - 5))}`)),
    ...body.map((text) => lineRow(`${bar} ${text}`)),
    lineRow(ansiWrap(theme.border, `└${'─'.repeat(Math.max(4, width - 2))}`)),
  ];
}

export function formatMarkdownProseLine(raw: string, theme: TuiThemePalette, width: number): string {
  const safeRaw = stripAllAnsi(raw);
  const colorOn = Boolean(theme.accent);
  const headingMatch = /^(#{1,6})\s+(.*)$/.exec(safeRaw);
  if (headingMatch) return ansiWrap(theme.heading, formatMarkdownInline(headingMatch[2]!, theme).replaceAll('\x1b[0m', `\x1b[0m${theme.heading}`));
  if (/^[-*_]{3,}\s*$/.test(safeRaw)) return ansiWrap(theme.border, '─'.repeat(Math.min(width, 72)));
  let line = safeRaw;
  const quote = /^(?: {0,3}> ?)+/.exec(line)?.[0];
  if (quote) {
    const quoted = formatMarkdownInline(line.slice(quote.length), theme).replaceAll('\x1b[0m', '\x1b[0m\x1b[2m');
    return `${ansiWrap(theme.accent, '▎'.repeat(quote.split('>').length - 1))} ${ansiDim(quoted, colorOn)}`;
  }
  if (/^\s*[-*]\s+/.test(line)) {
    line = line.replace(/^(\s*)[-*]\s+(?:\[([ xX])\]\s+)?/, (_m, indent: string, box: string | undefined) => {
      const mark = box === undefined ? ansiWrap(theme.accent, '•') : box === ' ' ? ansiWrap(theme.muted, '○') : ansiWrap(theme.success, '✓');
      return `${indent}${mark} `;
    });
  }
  return formatMarkdownInline(line, theme);
}

/** Render styled terminal Markdown (headings, tables, tree-sitter highlighted code blocks, ASCII Mermaid, inline images, inline styles, bullets). */
export function renderMarkdownAnsi(
  markdown: string,
  theme: TuiThemePalette = resolveTuiTheme(),
  columns?: number,
  options?: RenderMarkdownOptions,
): string {
  return printedRows(renderMarkdownRows(markdown, theme, columns, options)).join('\n');
}

/** {@link renderMarkdownAnsi} row by row, with what each table row copies as. */
export function renderMarkdownRows(
  markdown: string,
  theme: TuiThemePalette,
  columns?: number,
  options?: RenderMarkdownOptions,
): MarkdownRow[] {
  const width = getTerminalWidth(columns);
  const lines = markdown.split('\n');
  const rows: MarkdownRow[] = [];
  const out = { push: (text: string): void => { rows.push(lineRow(text)); } };
  let fence: CodeFence | undefined;
  let codeLang = 'code';
  let codeBuf: string[] = [];
  let tableBuf: string[] = [];

  const flushTable = (): void => {
    if (tableBuf.length === 0) return;
    for (const row of renderTableLines(tableBuf, theme, width, columns)) rows.push(row);
    tableBuf = [];
  };

  const flushCodeFence = (unfinished: boolean): void => {
    const source = codeBuf;
    codeBuf = [];
    for (const row of renderCodeBlock(source, codeLang, theme, columns, options, unfinished)) rows.push(row);
  };

  let inlineImageCount = 0;
  let inlineImageBytes = 0;
  for (const raw of lines) {
    if (fence) {
      const end = endsCode(raw, fence);
      if (!end) codeBuf.push(codeOf(raw, fence));
      else flushCodeFence(false);
      if (end !== 'before') {
        if (end) fence = undefined;
        continue;
      }
    }
    fence = codeFence(raw);
    if (fence) {
      flushTable();
      if (fence.lead) out.push(formatMarkdownProseLine(fence.lead, theme, width));
      codeLang = codeLabel(fence);
      continue;
    }
    if (isTableRow(raw)) {
      tableBuf.push(raw);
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
  if (fence) flushCodeFence(true);
  flushTable();
  return rows;
}

const MAX_STREAM_LINE_BUFFER_CHARS = 256 * 1024;
/** A table that gets longer than this while it arrives is drawn in parts, each under the header. */
const MAX_TABLE_PART_LINES = 2000;
const MAX_TABLE_PART_CHARS = 512 * 1024;

/** Stateful line-buffered streaming ANSI Markdown renderer for live TUI turns. */
export class StreamingMarkdownRenderer {
  private buffer = '';
  /** Of the block of code that is open. */
  private fence: CodeFence | undefined;
  private codeLang = 'code';
  private codeBuf: string[] = [];
  private codeRowsDrawn = 0;
  private mermaidBuf: string[] = [];
  private tableBuf: string[] = [];
  private tableBufChars = 0;
  /** The header of a table of which a part is drawn already. */
  private tableHeader: readonly string[] | undefined;
  private pendingTable: {
    readonly source: readonly string[];
    readonly count: number;
    /** Width and colours it was drawn with. */
    readonly look: string;
    readonly rows: readonly MarkdownRow[];
  } | undefined;
  private inlineImageCount = 0;
  private inlineImageBytes = 0;

  constructor(
    private readonly getTheme: () => TuiThemePalette,
    private readonly columns?: number,
    private readonly options?: RenderMarkdownOptions,
  ) {}

  reset(): void {
    this.buffer = '';
    this.fence = undefined;
    this.codeLang = 'code';
    this.codeBuf = [];
    this.mermaidBuf = [];
    this.tableBuf = [];
    this.tableBufChars = 0;
    this.tableHeader = undefined;
    this.inlineImageCount = 0;
    this.inlineImageBytes = 0;
  }

  private renderCompleteLine(raw: string): MarkdownRow[] {
    const theme = this.getTheme();
    const width = getTerminalWidth(this.columns);
    if (this.fence) {
      const end = endsCode(raw, this.fence);
      if (end === 'with') return this.endCode(theme, width);
      if (end === 'before') return [...this.endCode(theme, width), ...this.renderCompleteLine(raw)];
      const line = codeOf(raw, this.fence);
      if (this.codeLang === 'mermaid') {
        this.mermaidBuf.push(line);
        return [];
      }
      this.codeBuf.push(line);
      if (this.options?.isCodeOpen) {
        const rows = paintReplyCodeLine(line, this.codeBuf.length, this.codeLang, getCodeWidth(this.columns), codeLook(theme, this.options));
        this.codeRowsDrawn += rows.length;
        return rows.map(codeRow);
      }
      const highlighter = this.options?.syntaxHighlighter ?? DEFAULT_SYNTAX_HIGHLIGHTER;
      const roleLine = highlighter.highlightOrFallback(line, this.codeLang, true)[0];
      const styled = roleLine ? roleLineToAnsi(roleLine, theme) : highlightCodeLine(line, this.codeLang, theme);
      return [lineRow(`${ansiWrap(theme.border, '│')} ${styled}`)];
    }
    this.fence = codeFence(raw);
    if (this.fence) {
      const rows = this.flushTable(theme, width);
      if (this.fence.lead) rows.push(lineRow(formatMarkdownProseLine(this.fence.lead, theme, width)));
      this.codeLang = codeLabel(this.fence);
      this.codeBuf = [];
      this.mermaidBuf = [];
      this.codeRowsDrawn = 0;
      if (this.codeLang === 'mermaid' || this.options?.isCodeOpen) return rows;
      return [...rows, lineRow(ansiWrap(theme.border, `┌─ ${this.codeLang} ${'─'.repeat(Math.max(4, width - this.codeLang.length - 5))}`))];
    }
    if (isTableRow(raw)) {
      this.tableBuf.push(raw);
      this.tableBufChars += raw.length;
      if (this.tableBuf.length < MAX_TABLE_PART_LINES && this.tableBufChars < MAX_TABLE_PART_CHARS) return [];
      const header = this.tableHeader ?? this.tableBuf.slice(0, this.tableBuf.findIndex(isTableSeparator) + 1);
      const rows = this.flushTable(theme, width);
      this.tableHeader = header;
      return rows;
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
          return [...prefix, lineRow(ansiWrap(theme.muted, `[Image: ${alt}]`))];
        }
        if (!this.options?.accessible && this.options?.inlineImages === true) {
          const seq = renderInlineImage(payload, { accessible: false });
          if (seq.startsWith('\x1b')) {
            this.inlineImageCount += 1;
            this.inlineImageBytes += rawB64.length;
            return [...prefix, lineRow(seq)];
          }
        }
      }
      return [...prefix, lineRow(ansiWrap(theme.muted, `[Image: ${alt}]`))];
    }
    return [...prefix, lineRow(formatMarkdownProseLine(raw, theme, width))];
  }

  /** What is left to draw once a block of code is whole, or its reply has ended. */
  private endCode(theme: TuiThemePalette, width: number): MarkdownRow[] {
    this.fence = undefined;
    const code = this.codeBuf;
    const mermaid = this.mermaidBuf;
    this.codeBuf = [];
    this.mermaidBuf = [];
    if (this.codeLang === 'mermaid') return renderCodeBlock(mermaid, 'mermaid', theme, this.columns, this.options);
    if (this.options?.isCodeOpen) {
      return code.length > 0 ? renderCodeBlock(code, this.codeLang, theme, this.columns, this.options).slice(this.codeRowsDrawn) : [];
    }
    // Its colours are ready by the time the whole reply is drawn again.
    if (code.length > 0) (this.options?.syntaxHighlighter ?? DEFAULT_SYNTAX_HIGHLIGHTER).highlight(code.join('\n'), this.codeLang, false);
    return [lineRow(ansiWrap(theme.border, `└${'─'.repeat(Math.max(4, width - 2))}`))];
  }

  private flushTable(theme: TuiThemePalette, width: number): MarkdownRow[] {
    const { tableHeader: header, tableBuf: rows } = this;
    this.tableHeader = undefined;
    if (rows.length === 0) return [];
    this.tableBuf = [];
    this.tableBufChars = 0;
    return renderTableLines([...(header ?? []), ...rows], theme, width, this.columns, header !== undefined);
  }

  push(delta: string): string {
    return rowsToText(this.pushRows(delta));
  }

  pushRows(delta: string): MarkdownRow[] {
    this.buffer += delta;
    const output: MarkdownRow[] = [];
    while (true) {
      const nl = this.buffer.indexOf('\n');
      if (nl === -1) break;
      const line = this.buffer.slice(0, nl).replace(/\r$/, '');
      this.buffer = this.buffer.slice(nl + 1);
      for (const row of this.renderCompleteLine(line)) output.push(row);
    }
    // Bound newline-less streaming line buffer so pathological inputs cannot grow memory unboundedly
    while (this.buffer.length >= MAX_STREAM_LINE_BUFFER_CHARS) {
      const end = cutAt(this.buffer, MAX_STREAM_LINE_BUFFER_CHARS);
      const forced = this.buffer.slice(0, end).replace(/\r$/, '');
      this.buffer = this.buffer.slice(end);
      for (const row of this.renderCompleteLine(forced)) output.push(row);
    }
    return output;
  }

  private drawsPendingCode(): boolean {
    if (!this.fence || this.codeLang === 'mermaid' || !this.options?.isCodeOpen) return false;
    return !this.buffer.trim() || endsCode(this.buffer, this.fence) !== 'before';
  }

  /** The line of code still arriving, or how much more has arrived than is shown. */
  peekPendingCode(): readonly MarkdownRow[] {
    if (!this.fence || !this.drawsPendingCode()) return [];
    const look = codeLook(this.getTheme(), this.options);
    const width = getCodeWidth(this.columns);
    const line = this.buffer.replace(/\r/g, '');
    const next = !line || mayEndCode(line, this.fence) ? []
      : paintReplyCodeLine(codeOf(line, this.fence), this.codeBuf.length + 1, this.codeLang, width, look);
    return [...next, ...paintReplyCodeWaiting(this.codeBuf.length, width, look)].map(codeRow);
  }

  /** The table still arriving, drawn as far as it has come. */
  peekPendingTable(): readonly MarkdownRow[] {
    if (this.tableBuf.length === 0) return [];
    const theme = this.getTheme();
    const width = getTableWidth(this.columns);
    const look = `${width} ${Object.values(theme).join(' ')}`;
    const last = this.pendingTable;
    // Asked for on every frame; drawn again only when a row arrived or the look changed.
    if (last && last.source === this.tableBuf && last.count === this.tableBuf.length && last.look === look) return last.rows;
    // Its link comes once the table is whole.
    const shown = [...(this.tableHeader ?? []), ...this.tableBuf];
    const rows = renderTableLines(shown, theme, getTerminalWidth(this.columns), this.columns).filter((r) => !r.opens);
    this.pendingTable = { source: this.tableBuf, count: this.tableBuf.length, look, rows };
    return rows;
  }

  /** Return live preview lines for incomplete buffered text (never containing raw newlines). */
  peekPendingLines(): string[] {
    const out: string[] = [];
    for (const row of this.mermaidBuf) {
      for (const part of row.replace(/\r/g, '').split('\n')) out.push(part);
    }
    if (this.buffer.length > 0 && !this.drawsPendingCode()) {
      for (const part of this.buffer.replace(/\r/g, '').split('\n')) out.push(part);
    }
    return out;
  }

  flush(): string {
    const theme = this.getTheme();
    const width = getTerminalWidth(this.columns);
    const output: MarkdownRow[] = [];
    if (this.buffer.length > 0) {
      const tail = this.buffer.replace(/\r$/, '');
      this.buffer = '';
      for (const row of this.renderCompleteLine(tail)) output.push(row);
    }
    for (const row of this.flushTable(theme, width)) output.push(row);
    if (this.fence && (this.codeLang !== 'mermaid' || this.mermaidBuf.length > 0)) output.push(...this.endCode(theme, width));
    this.fence = undefined;
    this.codeBuf = [];
    this.mermaidBuf = [];
    this.tableBuf = [];
    this.tableBufChars = 0;
    this.tableHeader = undefined;
    return rowsToText(output);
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
  if (!open) return 'The fleet is no longer shown.\n';
  const theme = extras?.theme ?? resolveTuiTheme();
  const width = getTerminalWidth(extras?.columns);
  const title = '─ Fleet ';
  const header = `${ansiWrap(theme.accent, `┌${title}${'─'.repeat(Math.max(4, width - title.length - 2))}┐`)}\n`;
  const body = nodes.length === 0
    ? '│ No agent is at work.\n'
    : nodes.map((n) => `│ ${n.status === 'running' ? ansiWrap(theme.success, '●') : ansiWrap(theme.muted, '○')} ${sanitizeDisplayText(n.label)} [${sanitizeDisplayText(stateWords(n.status))}] (${sanitizeDisplayText(n.driverId ? nameOfProgram(n.driverId) : AGENT_WORDS[n.kind])})`).join('\n') + '\n';
  const approvals = extras?.approvals ?? [];
  const appBlock = approvals.length > 0
    ? `│ ${ansiWrap(theme.warning, `Waiting for your answer (${approvals.length}):`)} ${approvals.map((a) => `${sanitizeDisplayText(a.id)}:${sanitizeDisplayText(a.toolName)}`).join(', ')}\n`
    : '';
  const footer = `${ansiWrap(theme.accent, `└${'─'.repeat(Math.max(4, width - 2))}┘`)}\n`;
  return `${header}${body}${appBlock}${footer}`;
}
