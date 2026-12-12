import type { ApprovalRecord, AutonomyLevel, FleetNodeRecord, PermissionMode, QueuedMessageRecord } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import {
  composeLayers,
  DiffEngine,
  probeTermCaps,
  stringToLine,
  TerminalBuffer,
  type Line,
  type SurfaceLayer,
  type TerminalCapabilities,
} from './cell-grid.ts';
import { ComposerBuffer } from './composer.ts';
import { filterPickerItems, type PickerItem } from './palette.ts';
import {
  createTerminalLifecycle,
  TERM_ALT_ENTER,
  TERM_ALT_EXIT,
  TERM_CLEAR_VIEWPORT,
  TERM_CURSOR_SHOW,
  TERM_FOCUS_DISABLE,
  TERM_FOCUS_ENABLE,
  TERM_KEYBOARD_EXT_DISABLE,
  TERM_KEYBOARD_EXT_ENABLE,
  TERM_MOUSE_DISABLE,
  TERM_MOUSE_ENABLE,
  TERM_PASTE_DISABLE,
  TERM_PASTE_ENABLE,
  type TerminalLifecycleController,
} from './selection-clipboard.ts';
import { renderSplashAnsi, type SplashOptions } from './splash.ts';
import { ansiBold, ansiWrap, resolveTuiTheme, type TuiThemePalette } from './themes.ts';
import { fitDisplayWidth, getDisplayWidth, stripAnsi, truncateDisplay, wrapAnsiLine } from './width.ts';

export const SYNC_OUTPUT_START = '\x1b[?2026h';
export const SYNC_OUTPUT_END = '\x1b[?2026l';
export const ALT_SCREEN_ENTER = `${TERM_ALT_ENTER}${TERM_CLEAR_VIEWPORT}${TERM_KEYBOARD_EXT_ENABLE}${TERM_PASTE_ENABLE}${TERM_FOCUS_ENABLE}${TERM_MOUSE_ENABLE}`;
export const ALT_SCREEN_LEAVE = `${TERM_MOUSE_DISABLE}${TERM_FOCUS_DISABLE}${TERM_PASTE_DISABLE}${TERM_KEYBOARD_EXT_DISABLE}${TERM_CURSOR_SHOW}${TERM_ALT_EXIT}`;

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

export type TerminalEvent =
  | { readonly kind: 'paste'; readonly text: string }
  | { readonly kind: 'mouse_wheel'; readonly direction: 'up' | 'down' }
  | {
      readonly kind: 'mouse_down' | 'mouse_drag' | 'mouse_up';
      readonly col: number; // 0-based terminal column
      readonly row: number; // 0-based terminal row
      readonly button: number; // 0=left, 1=middle, 2=right
      readonly shift?: boolean | undefined;
      readonly alt?: boolean | undefined;
      readonly ctrl?: boolean | undefined;
    }
  | {
      readonly kind: 'key';
      readonly name: string;
      readonly char?: string | undefined;
      readonly ctrl?: boolean | undefined;
      readonly alt?: boolean | undefined;
      readonly shift?: boolean | undefined;
    };

/**
 * Stateful raw-stdin ANSI sequence & bracketed-paste decoder.
 * Correctly handles paste chunks split across multiple `data` events.
 */
export class TerminalInputDecoder {
  private pending = '';
  private inPaste = false;
  private pasteBuf = '';

  feed(chunk: string): TerminalEvent[] {
    const events: TerminalEvent[] = [];
    let data = this.pending + chunk;
    this.pending = '';

    while (data.length > 0) {
      if (this.inPaste) {
        const endIdx = data.indexOf('\x1b[201~');
        if (endIdx === -1) {
          // Keep last 5 chars in case end marker spans chunks
          const keep = Math.min(5, data.length);
          this.pasteBuf += data.slice(0, data.length - keep);
          this.pending = data.slice(data.length - keep);
          break;
        }
        this.pasteBuf += data.slice(0, endIdx);
        events.push({ kind: 'paste', text: this.pasteBuf });
        this.pasteBuf = '';
        this.inPaste = false;
        data = data.slice(endIdx + 6);
        continue;
      }

      if (data.startsWith('\x1b[200~')) {
        this.inPaste = true;
        this.pasteBuf = '';
        data = data.slice(6);
        continue;
      }

      if (data[0] === '\x1b') {
        // SGR mouse event: \x1b[<btn;col;row[Mm]
        const mouseMatch = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(data);
        if (mouseMatch) {
          const rawBtn = Number.parseInt(mouseMatch[1]!, 10);
          const col = Math.max(0, Number.parseInt(mouseMatch[2]!, 10) - 1);
          const row = Math.max(0, Number.parseInt(mouseMatch[3]!, 10) - 1);
          const suffix = mouseMatch[4]!;
          const baseBtn = rawBtn & 0b11;
          const isWheel = (rawBtn & 64) !== 0;
          const isMotion = (rawBtn & 32) !== 0;
          if (isWheel) {
            if ((rawBtn & 1) === 0) events.push({ kind: 'mouse_wheel', direction: 'up' });
            else events.push({ kind: 'mouse_wheel', direction: 'down' });
          } else {
            const kind = suffix === 'm' ? 'mouse_up' : isMotion ? 'mouse_drag' : 'mouse_down';
            events.push({
              kind,
              col,
              row,
              button: baseBtn,
              shift: (rawBtn & 4) !== 0,
              alt: (rawBtn & 8) !== 0,
              ctrl: (rawBtn & 16) !== 0,
            });
          }
          data = data.slice(mouseMatch[0].length);
          continue;
        }
        // Standard or private CSI sequence (allows optional ?, >, = prefix bytes)
        const csiMatch = /^\x1b\[([0-9;?=>]*)([A-Za-z~])/.exec(data);
        if (csiMatch) {
          const params = csiMatch[1] ?? '';
          const final = csiMatch[2]!;
          data = data.slice(csiMatch[0].length);
          if (final === 'Z') {
            events.push({ kind: 'key', name: 'tab', shift: true });
          } else if (final === 'A') {
            events.push({ kind: 'key', name: 'up', alt: params.includes(';3'), ctrl: params.includes(';5'), shift: params.includes(';2') });
          } else if (final === 'B') {
            events.push({ kind: 'key', name: 'down', alt: params.includes(';3'), ctrl: params.includes(';5'), shift: params.includes(';2') });
          } else if (final === 'C') {
            events.push({ kind: 'key', name: 'right', alt: params.includes(';3'), ctrl: params.includes(';5'), shift: params.includes(';2') });
          } else if (final === 'D') {
            events.push({ kind: 'key', name: 'left', alt: params.includes(';3'), ctrl: params.includes(';5'), shift: params.includes(';2') });
          } else if (final === 'H') {
            events.push({ kind: 'key', name: 'home', ctrl: params.includes(';5') });
          } else if (final === 'F') {
            events.push({ kind: 'key', name: 'end', ctrl: params.includes(';5') });
          } else if (final === '~') {
            if (params === '3') events.push({ kind: 'key', name: 'delete' });
            else if (params === '5') events.push({ kind: 'key', name: 'pageup' });
            else if (params === '6') events.push({ kind: 'key', name: 'pagedown' });
            else if (params === '1' || params === '7') events.push({ kind: 'key', name: 'home' });
            else if (params === '4' || params === '8') events.push({ kind: 'key', name: 'end' });
            else if (params === '12') events.push({ kind: 'key', name: 'f2' });
            else if (params === '27;2;13') events.push({ kind: 'key', name: 'return', shift: true });
            else if (params === '27;3;13') events.push({ kind: 'key', name: 'return', alt: true });
          } else if (final === 'u' && params === '13;2') {
            // Kitty keyboard protocol Shift+Enter
            events.push({ kind: 'key', name: 'return', shift: true });
          } else if (final === 'u' && params === '13;3') {
            events.push({ kind: 'key', name: 'return', alt: true });
          }
          continue;
        }
        // SS3 sequences (\x1bO<ch>: application-mode arrows, F2, Home, End, or split \x1bO)
        if (data.startsWith('\x1bO')) {
          if (data.length < 3) {
            this.pending = data;
            break;
          }
          const ch = data[2]!;
          if (ch === 'A') events.push({ kind: 'key', name: 'up' });
          else if (ch === 'B') events.push({ kind: 'key', name: 'down' });
          else if (ch === 'C') events.push({ kind: 'key', name: 'right' });
          else if (ch === 'D') events.push({ kind: 'key', name: 'left' });
          else if (ch === 'Q') events.push({ kind: 'key', name: 'f2' });
          else if (ch === 'H') events.push({ kind: 'key', name: 'home' });
          else if (ch === 'F') events.push({ kind: 'key', name: 'end' });
          data = data.slice(3);
          continue;
        }
        // Alt+Enter (\x1b\r or \x1b\n)
        if (data.length >= 2 && (data[1] === '\r' || data[1] === '\n')) {
          events.push({ kind: 'key', name: 'return', alt: true });
          data = data.slice(2);
          continue;
        }
        // Alt+<letter>
        if (data.length >= 2 && /^[a-zA-Z]$/.test(data[1]!)) {
          events.push({ kind: 'key', name: data[1]!.toLowerCase(), alt: true });
          data = data.slice(2);
          continue;
        }
        // Standalone Escape
        if (data.length === 1) {
          events.push({ kind: 'key', name: 'escape' });
          break;
        }
        // Incomplete CSI sequence at end of chunk — buffer for next chunk
        if (data.startsWith('\x1b[') && data.length < 16) {
          this.pending = data;
          break;
        }
        events.push({ kind: 'key', name: 'escape' });
        data = data.slice(1);
        continue;
      }

      const code = data.charCodeAt(0);
      if (code === 13) {
        events.push({ kind: 'key', name: 'return' });
        data = data.slice(1);
      } else if (code === 10) {
        // Ctrl+J / LF newline
        events.push({ kind: 'key', name: 'j', ctrl: true });
        data = data.slice(1);
      } else if (code === 9) {
        events.push({ kind: 'key', name: 'tab' });
        data = data.slice(1);
      } else if (code === 127 || code === 8) {
        events.push({ kind: 'key', name: 'backspace' });
        data = data.slice(1);
      } else if (code >= 1 && code <= 26) {
        const letter = String.fromCharCode(code + 96);
        events.push({ kind: 'key', name: letter, ctrl: true });
        data = data.slice(1);
      } else {
        const cp = data.codePointAt(0)!;
        const ch = String.fromCodePoint(cp);
        events.push({ kind: 'key', name: ch, char: ch });
        data = data.slice(ch.length);
      }
    }

    return events;
  }
}

export interface CompositorHeaderState {
  readonly driverId: string;
  readonly model?: string | undefined;
  readonly permissionMode: PermissionMode;
  readonly autonomyLevel?: AutonomyLevel | undefined;
  readonly gitBranch?: string | undefined;
  readonly activeFleetCount: number;
  readonly pendingApprovals: number;
  readonly queuedCount: number;
  readonly turnRunning: boolean;
  readonly statusMessage?: string | undefined;
}

export interface CompositorModalState {
  readonly kind: 'picker' | 'shortcuts' | 'surface';
  readonly title: string;
  readonly placeholder?: string | undefined;
  readonly query: string;
  readonly items: readonly PickerItem[];
  readonly selectedIndex: number;
  readonly bodyLines?: readonly string[] | undefined;
  readonly surfaceLayer?: SurfaceLayer | undefined;
}

export interface CompositorSearchState {
  readonly active: boolean;
  readonly query: string;
  readonly matchIndex: number;
}

export interface CompositorRenderState {
  readonly header: CompositorHeaderState;
  readonly splash: SplashOptions;
  readonly transcriptLines: readonly string[];
  /** Optional pre-painted typed Work Tree `Line[]` rows appended to the transcript viewport. */
  readonly workTreeLines?: readonly Line[] | undefined;
  readonly composer: ComposerBuffer;
  readonly pendingApproval?: ApprovalRecord | undefined;
  readonly queued: readonly QueuedMessageRecord[];
  readonly fleetPaneOpen: boolean;
  readonly fleetNodes: readonly FleetNodeRecord[];
  readonly modal?: CompositorModalState | null | undefined;
  readonly search?: CompositorSearchState | undefined;
  readonly theme: TuiThemePalette;
  readonly noColor?: boolean | undefined;
  readonly isLightTheme?: boolean | undefined;
  readonly terminalBg?: string | undefined;
  readonly terminalFg?: string | undefined;
  readonly extraLayers?: readonly SurfaceLayer[] | undefined;
  /** Runs BEFORE modal `composeLayers` so selection highlights never bleed over modals. */
  readonly preModalTransformGrid?: ((
    grid: TerminalBuffer,
    meta: { readonly transcriptStartRow: number; readonly transcriptHeight: number; readonly scrollTop: number; readonly historyLength: number },
  ) => void) | undefined;
  readonly transformGrid?: ((grid: TerminalBuffer) => void) | undefined;
}

export interface CursorPosition {
  readonly row: number; // 1-based terminal row
  readonly col: number; // 1-based terminal col
  readonly visible: boolean;
}

export interface ScreenFrame {
  readonly rows: string[];
  readonly grid: TerminalBuffer;
  readonly historyLines: readonly Line[];
  readonly transcriptStartRow: number;
  readonly transcriptHeight: number;
  readonly scrollTop: number;
  readonly cols: number;
  readonly height: number;
  readonly cursor: CursorPosition;
  readonly scrollOffset: number;
  readonly maxScrollOffset: number;
  readonly searchMatchCount: number;
}

/** Highlight case-insensitive search hits on a plain or ANSI-stripped transcript row. */
function highlightSearchRow(line: string, query: string, isCurrentMatch: boolean, noColor: boolean): string {
  if (!query) return line;
  const plain = stripAnsi(line);
  const lower = plain.toLowerCase();
  const qLower = query.toLowerCase();
  const idx = lower.indexOf(qLower);
  if (idx === -1) return line;
  if (noColor) {
    return `${plain.slice(0, idx)}[${plain.slice(idx, idx + query.length)}]${plain.slice(idx + query.length)}`;
  }
  const open = isCurrentMatch ? '\x1b[1;30;43m' : '\x1b[7m';
  let out = '';
  let pos = 0;
  while (pos < plain.length) {
    const hit = lower.indexOf(qLower, pos);
    if (hit === -1) {
      out += plain.slice(pos);
      break;
    }
    out += plain.slice(pos, hit);
    out += `${open}${plain.slice(hit, hit + query.length)}\x1b[0m`;
    pos = hit + query.length;
  }
  return out;
}

function singleLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ');
}

/**
 * Pure frame builder: computes the exact full-screen row array, viewport scroll clamping,
 * search highlights, centered vaporwave splash, pinned header/footer, and modal overlay.
 */
export function buildScreenFrame(
  colsRaw: number,
  heightRaw: number,
  state: CompositorRenderState,
  scrollOffsetRaw: number,
  spinnerTick = 0,
): ScreenFrame {
  const cols = Math.max(40, colsRaw);
  const height = Math.max(12, heightRaw);
  const theme = state.theme;
  const noColor = Boolean(state.noColor || !theme.accent);
  const colorOn = !noColor;

  const AUTONOMY_ORDER: readonly AutonomyLevel[] = ['off', 'low', 'medium', 'high', 'max', 'yolo'];
  const renderAutonomyDial = (lvl: AutonomyLevel | undefined): string => {
    if (!lvl) return `mode:${ansiWrap(theme.warning, state.header.permissionMode)}`;
    const idx = AUTONOMY_ORDER.indexOf(lvl);
    const bar = AUTONOMY_ORDER.map((_, i) => (i <= idx ? '━' : '┄')).join('');
    const label = lvl === 'yolo' ? 'YOLO!' : lvl === 'off' ? 'off(plan)' : lvl;
    const styledLabel = lvl === 'yolo'
      ? ansiWrap(theme.danger, ansiBold(label, colorOn))
      : ansiWrap(theme.warning, label);
    return `autonomy:[${ansiWrap(lvl === 'yolo' ? theme.danger : theme.accent, bar)}] ${styledLabel}`;
  };

  // 1. Build Pinned Header (2 rows)
  const spinGlyph = state.header.turnRunning
    ? ansiWrap(theme.accent, `${SPINNER_FRAMES[spinnerTick % SPINNER_FRAMES.length]} `)
    : ansiWrap(theme.accent, '◆ ');
  const headerParts = [
    `${spinGlyph}${ansiBold('GoodVibes v4', colorOn)}`,
    ansiBold(`${state.header.driverId}${state.header.model ? `:${state.header.model}` : ''}`, colorOn),
    renderAutonomyDial(state.header.autonomyLevel),
    ...(state.header.gitBranch ? [`git:${ansiWrap(theme.success, state.header.gitBranch)}`] : []),
    ...(state.header.activeFleetCount > 0 ? [`fleet:${ansiWrap(theme.accent, String(state.header.activeFleetCount))}`] : []),
    ...(state.header.pendingApprovals > 0 ? [`approvals:${ansiWrap(theme.danger, String(state.header.pendingApprovals))}`] : []),
    ...(state.header.queuedCount > 0 ? [`queued:${ansiWrap(theme.accent, String(state.header.queuedCount))}`] : []),
  ];
  const headerRow1 = fitDisplayWidth(` ${headerParts.join(ansiWrap(theme.border, ' │ '))}`, cols);
  const headerRule = ansiWrap(theme.border, '─'.repeat(cols));
  const headerRows = [headerRow1, headerRule];

  // 2. Build Pinned Footer (approval bar + queued tray + fleet drawer + search bar + composer box + hints)
  const footerPreRows: string[] = [];

  if (state.fleetPaneOpen) {
    const title = '─ Agent / Autonomy & Fleet Cockpit ';
    footerPreRows.push(ansiWrap(theme.accent, `┌${title}${'─'.repeat(Math.max(2, cols - title.length - 2))}┐`));
    if (state.fleetNodes.length === 0) {
      footerPreRows.push(fitDisplayWidth(`${ansiWrap(theme.accent, '│')} ${ansiWrap(theme.muted, 'No active subagents or external harnesses running.')}`, cols));
    } else {
      for (const n of state.fleetNodes.slice(0, 4)) {
        const dot = n.status === 'running' ? ansiWrap(theme.success, '●') : ansiWrap(theme.muted, '○');
        const line = `${ansiWrap(theme.accent, '│')} ${dot} ${singleLine(n.label)} [${n.status}] (${n.driverId ?? n.kind})`;
        footerPreRows.push(fitDisplayWidth(line, cols));
      }
    }
    footerPreRows.push(ansiWrap(theme.accent, `└${'─'.repeat(Math.max(2, cols - 2))}┘`));
  }

  if (state.pendingApproval) {
    const a = state.pendingApproval;
    const summary = truncateDisplay(singleLine(redactLocalText(a.summary)), Math.max(16, cols - 32));
    footerPreRows.push(
      fitDisplayWidth(
        ` ${ansiWrap(theme.warning, '▲ Approval:')} ${ansiBold(a.toolName, colorOn)} (${a.riskClass}) — ${summary}`,
        cols,
      ),
    );
    footerPreRows.push(
      fitDisplayWidth(
        `   [${ansiWrap(theme.success, 'y')}] once  [${ansiWrap(theme.accent, 'a')}] session  [${ansiWrap(theme.accent, 'w')}] workspace  [${ansiWrap(theme.danger, 'n')}] deny`,
        cols,
      ),
    );
  }

  if (state.queued.length > 0) {
    const preview = state.queued
      .slice(0, 2)
      .map((q, i) => `#${i + 1} ${truncateDisplay(q.content.replace(/\s+/g, ' '), 36)}`)
      .join(' · ');
    footerPreRows.push(
      fitDisplayWidth(` ${ansiWrap(theme.accent, `▸ Queued (${state.queued.length}):`)} ${preview}`, cols),
    );
  }

  // Composer box (up to 4 visible lines inside border)
  const composerInnerWidth = Math.max(12, cols - 6);
  const wrappedComposer = state.composer.renderWrappedLines(composerInnerWidth);
  const maxComposerLines = Math.min(4, Math.max(1, height - headerRows.length - footerPreRows.length - 6));
  let visibleStart = 0;
  if (wrappedComposer.cursorRow >= maxComposerLines) {
    visibleStart = wrappedComposer.cursorRow - maxComposerLines + 1;
  }
  const visibleComposerLines = wrappedComposer.lines.slice(visibleStart, visibleStart + maxComposerLines);
  const composerBoxRows: string[] = [];
  const topLabel = state.header.turnRunning ? '─ Type follow-up (queued) or Esc to cancel ' : '─ Prompt (Enter send · Shift+Enter newline · Alt+E $EDITOR) ';
  composerBoxRows.push(
    ansiWrap(theme.border, `╭${truncateDisplay(topLabel, Math.max(4, cols - 2))}${'─'.repeat(Math.max(0, cols - 2 - getDisplayWidth(truncateDisplay(topLabel, Math.max(4, cols - 2)))))}╮`),
  );
  visibleComposerLines.forEach((line, idx) => {
    const prefix = idx === 0 && visibleStart === 0 ? ansiWrap(theme.accent, '❯') : ansiWrap(theme.muted, '·');
    const content = line.length === 0 && idx === 0 && state.composer.isEmpty()
      ? ansiWrap(theme.muted, 'Ask GoodVibes anything, @file to attach, or Ctrl+K for commands...')
      : line;
    const inner = fitDisplayWidth(content, composerInnerWidth);
    composerBoxRows.push(`${ansiWrap(theme.border, '│')} ${prefix} ${inner} ${ansiWrap(theme.border, '│')}`);
  });
  composerBoxRows.push(ansiWrap(theme.border, `╰${'─'.repeat(Math.max(2, cols - 2))}╯`));

  // Search bar or hint line
  const statusNotice = state.header.statusMessage ? ` ${ansiWrap(theme.warning, truncateDisplay(singleLine(state.header.statusMessage), Math.floor(cols / 2)))} │ ` : ' ';
  const defaultHint = state.pendingApproval
    ? ansiWrap(theme.warning, 'Keys: y once · a session · w workspace · n deny · Ctrl+K palette')
    : ansiWrap(theme.muted, 'Ctrl+K Palette · Ctrl+R History · Ctrl+F Search · Shift+Tab Mode · F2 Fleet · ? Help');
  const hintRow = fitDisplayWidth(`${statusNotice}${defaultHint}`, cols);

  const searchBarHeight = state.search?.active ? 1 : 0;
  const footerTotalHeight = footerPreRows.length + searchBarHeight + composerBoxRows.length + 1;

  // 3. Build Scrollable Viewport (either centered vaporwave splash OR transcript + search + scrollback)
  const viewportHeight = Math.max(3, height - headerRows.length - footerTotalHeight);
  const viewportRows: string[] = [];
  const viewportCellLines: Line[] = [];
  const historyLines: Line[] = [];
  let clampedScroll = 0;
  let maxScroll = 0;
  let scrollTop = 0;
  let searchMatchCount = 0;
  let searchStatusRow = '';
  const hasTranscript = state.transcriptLines.length > 0 || (state.workTreeLines?.length ?? 0) > 0;

  if (!hasTranscript) {
    const splashRows = renderSplashAnsi(cols, { ...state.splash, noColor });
    const topPad = Math.max(0, Math.floor((viewportHeight - splashRows.length) / 2));
    for (let i = 0; i < topPad && viewportRows.length < viewportHeight; i += 1) {
      viewportRows.push(' '.repeat(cols));
      viewportCellLines.push(stringToLine('', { width: cols, chrome: true }));
    }
    for (const row of splashRows) {
      if (viewportRows.length >= viewportHeight) break;
      const fitted = fitDisplayWidth(row, cols);
      viewportRows.push(fitted);
      viewportCellLines.push(stringToLine(fitted, { width: cols, chrome: true }));
    }
    while (viewportRows.length < viewportHeight) {
      viewportRows.push(' '.repeat(cols));
      viewportCellLines.push(stringToLine('', { width: cols, chrome: true }));
    }
  } else {
    interface WrappedTranscriptRow {
      readonly text: string;
      readonly line: Line;
    }
    const wrappedTranscript: WrappedTranscriptRow[] = [];
    const innerCols = Math.max(20, cols - 2);
    for (const rawLine of state.transcriptLines) {
      const plainRaw = stripAnsi(rawLine);
      const isCodeBorder = /^[┌└]─/.test(plainRaw);
      const isCodeBody = plainRaw.startsWith('│ ');
      const segs = wrapAnsiLine(rawLine, innerCols);
      segs.forEach((seg, segIdx) => {
        const text = ` ${seg}`;
        const cellLine = stringToLine(text, {
          width: cols,
          chrome: isCodeBorder,
          verbatim: isCodeBody,
          ...(segIdx > 0 && !isCodeBody && !isCodeBorder ? { wrapJoin: ' ' as const } : {}),
        });
        if (cellLine[0]) cellLine[0].chrome = true;
        if (isCodeBody) {
          if (cellLine[1]) cellLine[1].chrome = true;
          if (cellLine[2]) cellLine[2].chrome = true;
        }
        wrappedTranscript.push({ text, line: cellLine });
      });
    }

    if (state.workTreeLines && state.workTreeLines.length > 0) {
      for (const wtLine of state.workTreeLines) {
        const plain = wtLine.map((c) => c.char).join('').trimEnd();
        wrappedTranscript.push({ text: fitDisplayWidth(plain, cols), line: wtLine });
      }
    }

    for (const entry of wrappedTranscript) {
      historyLines.push(entry.line);
    }

    const searchQuery = state.search?.active ? state.search.query.trim() : '';
    const matchLineIndices: number[] = [];
    if (searchQuery) {
      const qLower = searchQuery.toLowerCase();
      wrappedTranscript.forEach((entry, idx) => {
        if (stripAnsi(entry.text).toLowerCase().includes(qLower)) {
          matchLineIndices.push(idx);
        }
      });
      searchMatchCount = matchLineIndices.length;
    }

    maxScroll = Math.max(0, wrappedTranscript.length - viewportHeight);
    clampedScroll = Math.max(0, Math.min(maxScroll, scrollOffsetRaw));

    const activeMatchLine = searchMatchCount > 0 && state.search
      ? matchLineIndices[((state.search.matchIndex % searchMatchCount) + searchMatchCount) % searchMatchCount]
      : undefined;

    if (activeMatchLine !== undefined) {
      const targetOffsetFromBottom = Math.max(0, Math.min(maxScroll, wrappedTranscript.length - 1 - activeMatchLine - Math.floor(viewportHeight / 2)));
      clampedScroll = targetOffsetFromBottom;
    }

    const endIndex = wrappedTranscript.length - clampedScroll;
    const startIndex = Math.max(0, endIndex - viewportHeight);
    scrollTop = startIndex;
    const slice = wrappedTranscript.slice(startIndex, endIndex);

    for (let i = 0; i < slice.length; i += 1) {
      const absIdx = startIndex + i;
      const item = slice[i]!;
      if (searchQuery) {
        const rendered = fitDisplayWidth(highlightSearchRow(item.text, searchQuery, absIdx === activeMatchLine, noColor), cols);
        viewportRows.push(rendered);
        viewportCellLines.push(stringToLine(rendered, { width: cols }));
      } else {
        viewportRows.push(fitDisplayWidth(item.text, cols));
        viewportCellLines.push(item.line);
      }
    }
    while (viewportRows.length < viewportHeight) {
      viewportRows.push(' '.repeat(cols));
      viewportCellLines.push(stringToLine('', { width: cols, chrome: true }));
    }

    if (clampedScroll > 0 && viewportRows.length > 0) {
      const pillPlain = ` ↓ Back to bottom (${clampedScroll} line${clampedScroll === 1 ? '' : 's'} below · End) `;
      const pill = noColor ? pillPlain : `\x1b[1;30;46m${pillPlain}\x1b[0m`;
      const padLeft = Math.max(0, cols - getDisplayWidth(pillPlain) - 1);
      const pillRow = fitDisplayWidth(`${' '.repeat(padLeft)}${pill}`, cols);
      viewportRows[viewportRows.length - 1] = pillRow;
      viewportCellLines[viewportCellLines.length - 1] = stringToLine(pillRow, { width: cols, chrome: true });
    }
  }

  if (state.search?.active) {
    const matchInfo = state.search.query.trim()
      ? searchMatchCount > 0
        ? `${((state.search.matchIndex % searchMatchCount) + searchMatchCount) % searchMatchCount + 1}/${searchMatchCount}`
        : '0/0'
      : 'type to search';
    searchStatusRow = fitDisplayWidth(
      ` ${ansiWrap(theme.accent, 'Search (Ctrl+F):')} ${state.search.query}  ${ansiWrap(theme.muted, `[${matchInfo} · Enter next · Esc close]`)}`,
      cols,
    );
  }

  // Assemble full screen rows
  const rows: string[] = [
    ...headerRows,
    ...viewportRows,
    ...footerPreRows,
    ...(state.search?.active ? [searchStatusRow] : []),
    ...composerBoxRows,
    hintRow,
  ];
  while (rows.length < height) rows.push(' '.repeat(cols));
  if (rows.length > height) rows.length = height;

  // Compute hardware cursor inside composer box (1-based)
  const composerFirstContentRow = headerRows.length + viewportRows.length + footerPreRows.length + searchBarHeight + 2; // +1 border, +1 1-based
  const cursorVisibleRow = Math.max(0, Math.min(visibleComposerLines.length - 1, wrappedComposer.cursorRow - visibleStart));
  let cursor: CursorPosition = {
    row: Math.min(height, composerFirstContentRow + cursorVisibleRow),
    col: Math.min(cols - 2, 5 + wrappedComposer.cursorCol), // "│ ❯ " = 4 cols, +1 1-based
    visible: !state.modal && !state.search?.active,
  };

  // Populate 2D typed Cell-grid from base screen rows (before modal overlay so dimming works cleanly!)
  const grid = new TerminalBuffer(cols, height);
  const transcriptStartRow = headerRows.length;
  const transcriptHeight = viewportRows.length;
  for (let y = 0; y < height; y += 1) {
    if (y >= transcriptStartRow && y < transcriptStartRow + transcriptHeight) {
      const vpLine = viewportCellLines[y - transcriptStartRow];
      grid.blitLine(y, vpLine ?? stringToLine(rows[y] ?? '', { width: cols }));
    } else {
      grid.blitLine(y, stringToLine(rows[y] ?? '', { width: cols, chrome: true }));
    }
  }

  // Apply pre-modal transforms (e.g. text selection highlight) BEFORE modals dim/cover the grid
  state.preModalTransformGrid?.(grid, {
    transcriptStartRow,
    transcriptHeight,
    scrollTop,
    historyLength: historyLines.length,
  });

  // 4. Overlay Centered Modal Layer if active (both on `rows` for string callers AND as dimmed `SurfaceLayer` on `grid`)
  const layersToCompose: SurfaceLayer[] = [...(state.extraLayers ?? [])];
  if (state.modal) {
    const modal = state.modal;
    if (modal.kind === 'surface' && modal.surfaceLayer) {
      layersToCompose.push(modal.surfaceLayer);
      cursor = { row: 1, col: 1, visible: false };
    } else {
      const modalWidth = Math.max(36, Math.min(cols - 4, 76));
      const innerWidth = modalWidth - 4;
      const modalRows: string[] = [];
      const titleStr = `─ ${truncateDisplay(singleLine(modal.title), innerWidth - 2)} `;
      modalRows.push(ansiWrap(theme.accent, `╭${titleStr}${'─'.repeat(Math.max(0, modalWidth - 2 - getDisplayWidth(titleStr)))}╮`));

      if (modal.kind === 'picker') {
        const searchText = modal.query
          ? `${ansiWrap(theme.accent, '>')} ${modal.query}`
          : `${ansiWrap(theme.accent, '>')} ${ansiWrap(theme.muted, modal.placeholder ?? 'Type to filter...')}`;
        modalRows.push(`${ansiWrap(theme.accent, '│')} ${fitDisplayWidth(searchText, innerWidth)} ${ansiWrap(theme.accent, '│')}`);
        modalRows.push(ansiWrap(theme.border, `├${'─'.repeat(modalWidth - 2)}┤`));
        const filtered = filterPickerItems(modal.items, modal.query);
        const maxRows = Math.max(3, Math.min(10, height - 10));
        const clampedSel = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, modal.selectedIndex)) : 0;
        const winStart = clampedSel >= maxRows ? clampedSel - maxRows + 1 : 0;
        const windowItems = filtered.slice(winStart, winStart + maxRows);
        if (windowItems.length === 0) {
          modalRows.push(`${ansiWrap(theme.accent, '│')} ${fitDisplayWidth(ansiWrap(theme.muted, 'No matching items.'), innerWidth)} ${ansiWrap(theme.accent, '│')}`);
        } else {
          windowItems.forEach((item, idx) => {
            const isSel = winStart + idx === clampedSel;
            const cat = item.category ? `[${singleLine(item.category)}] ` : '';
            const det = item.detail ? ` — ${singleLine(item.detail)}` : '';
            const plain = truncateDisplay(`${isSel ? '▸ ' : '  '}${cat}${singleLine(item.label)}${det}`, innerWidth);
            const styled = isSel
              ? (noColor ? fitDisplayWidth(`> ${plain.slice(2)}`, innerWidth) : `\x1b[1;30;46m${fitDisplayWidth(plain, innerWidth)}\x1b[0m`)
              : fitDisplayWidth(plain, innerWidth);
            modalRows.push(`${ansiWrap(theme.accent, '│')} ${styled} ${ansiWrap(theme.accent, '│')}`);
          });
        }
        modalRows.push(ansiWrap(theme.border, `├${'─'.repeat(modalWidth - 2)}┤`));
        modalRows.push(`${ansiWrap(theme.accent, '│')} ${fitDisplayWidth(ansiWrap(theme.muted, '↑/↓ move · Enter select · Esc cancel'), innerWidth)} ${ansiWrap(theme.accent, '│')}`);
      } else {
        for (const line of (modal.bodyLines ?? []).slice(0, Math.max(4, height - 8))) {
          modalRows.push(`${ansiWrap(theme.accent, '│')} ${fitDisplayWidth(line, innerWidth)} ${ansiWrap(theme.accent, '│')}`);
        }
        modalRows.push(ansiWrap(theme.border, `├${'─'.repeat(modalWidth - 2)}┤`));
        modalRows.push(`${ansiWrap(theme.accent, '│')} ${fitDisplayWidth(ansiWrap(theme.muted, 'Press Esc or Enter to close'), innerWidth)} ${ansiWrap(theme.accent, '│')}`);
      }
      modalRows.push(ansiWrap(theme.accent, `╰${'─'.repeat(modalWidth - 2)}╯`));

      const startRow = Math.max(1, Math.floor((height - modalRows.length) / 2));
      const startCol = Math.max(0, Math.floor((cols - modalWidth) / 2));
      const leftPad = ' '.repeat(startCol);
      const rightPad = ' '.repeat(Math.max(0, cols - startCol - modalWidth));
      const layerLines: Line[] = [];
      modalRows.forEach((mRow, idx) => {
        const targetRow = startRow + idx;
        if (targetRow >= 0 && targetRow < rows.length) {
          rows[targetRow] = `${leftPad}${mRow}${rightPad}`;
        }
        const parsedRow = stringToLine(mRow, { width: modalWidth, chrome: true });
        for (const cell of parsedRow) {
          if (!cell.bg) cell.bg = state.isLightTheme ? '#f6f8fa' : '#161b22';
        }
        layerLines.push(parsedRow);
      });
      layersToCompose.push({ x: startCol, y: startRow, lines: layerLines, dim: true });
      cursor = { row: 1, col: 1, visible: false };
    }
  }

  if (layersToCompose.length > 0) {
    composeLayers(grid, layersToCompose, {
      isLight: state.isLightTheme,
      terminalBg: state.terminalBg,
      terminalFg: state.terminalFg,
    });
  }

  return {
    rows,
    grid,
    historyLines,
    transcriptStartRow,
    transcriptHeight,
    scrollTop,
    cols,
    height,
    cursor,
    scrollOffset: clampedScroll,
    maxScrollOffset: maxScroll,
    searchMatchCount,
  };
}

/**
 * Compute minimal ANSI diff string to transition from `prevRows` to `nextFrame`
 * wrapped in Synchronized Output markers (`\x1b[?2026h`...`\x1b[?2026l`).
 */
export function diffFramesToAnsi(nextFrame: ScreenFrame, prevRows: readonly string[] | null): string {
  const parts: string[] = [SYNC_OUTPUT_START, '\x1b[?25l'];
  const fullRedraw = !prevRows || prevRows.length !== nextFrame.rows.length;
  for (let r = 0; r < nextFrame.rows.length; r += 1) {
    const nextRow = nextFrame.rows[r]!;
    if (fullRedraw || prevRows[r] !== nextRow) {
      parts.push(`\x1b[${r + 1};1H\x1b[2K${nextRow}\x1b[0m`);
    }
  }
  if (nextFrame.cursor.visible) {
    parts.push(`\x1b[${nextFrame.cursor.row};${nextFrame.cursor.col}H\x1b[?25h`);
  }
  parts.push(SYNC_OUTPUT_END);
  return parts.join('');
}

/**
 * Double-buffered full-screen 2D Cell-grid TUI compositor managing alternate-screen lifecycle,
 * COW buffer diffing (`DiffEngine`), scrollback state, and safe restoration on exit.
 */
export class TuiCompositor {
  private frontBuffer: TerminalBuffer | null = null;
  private backBuffer: TerminalBuffer | null = null;
  private readonly diffEngine: DiffEngine;
  private readonly lifecycle: TerminalLifecycleController;
  private active = false;
  private scrollOffset = 0;
  private spinnerTick = 0;
  private lastFrame: ScreenFrame | null = null;

  constructor(
    private readonly write: (ansi: string) => void,
    private readonly getSize: () => { readonly cols: number; readonly rows: number } = () => ({
      cols: process.stdout.columns ?? 100,
      rows: process.stdout.rows ?? 30,
    }),
    caps: TerminalCapabilities = process.stdout.isTTY
      ? probeTermCaps(process.stdout)
      : { capability: process.env['NO_COLOR'] ? 'none' : 'truecolor', syncedOutput: true },
  ) {
    this.diffEngine = new DiffEngine(caps);
    this.lifecycle = createTerminalLifecycle({
      write: this.write,
      inlineMode: false,
      mouseCapture: true,
    });
  }

  setCapabilities(caps: TerminalCapabilities): void {
    this.diffEngine.setCapabilities(caps);
    this.invalidate();
  }

  getLastFrame(): ScreenFrame | null {
    return this.lastFrame;
  }

  isActive(): boolean {
    return this.active;
  }

  enter(): void {
    if (this.active) return;
    this.active = true;
    this.frontBuffer = null;
    this.backBuffer = null;
    this.diffEngine.reset();
    this.lifecycle.enter();
  }

  leave(): void {
    if (!this.active) return;
    this.active = false;
    this.frontBuffer = null;
    this.backBuffer = null;
    this.diffEngine.reset();
    this.lifecycle.restore();
  }

  /** Scroll directly to an absolute transcript history row (used by Work Tree focus navigation). */
  scrollToHistoryRow(row: number): void {
    const frame = this.lastFrame;
    if (!frame) return;
    const total = frame.historyLines.length;
    const offset = Math.max(0, Math.min(frame.maxScrollOffset, total - 1 - row - Math.floor(frame.transcriptHeight / 2)));
    this.scrollOffset = offset;
  }

  invalidate(): void {
    this.frontBuffer = null;
    this.diffEngine.reset();
  }

  getScrollOffset(): number {
    return this.scrollOffset;
  }

  scrollBy(deltaLines: number): void {
    const max = this.lastFrame?.maxScrollOffset ?? 0;
    this.scrollOffset = Math.max(0, Math.min(max, this.scrollOffset + deltaLines));
  }

  scrollToBottom(): void {
    this.scrollOffset = 0;
  }

  scrollToTop(): void {
    this.scrollOffset = this.lastFrame?.maxScrollOffset ?? 0;
  }

  tickSpinner(): void {
    this.spinnerTick = (this.spinnerTick + 1) % SPINNER_FRAMES.length;
  }

  render(state: CompositorRenderState): ScreenFrame {
    const { cols, rows } = this.getSize();
    const frame = buildScreenFrame(cols, rows, state, this.scrollOffset, this.spinnerTick);
    state.transformGrid?.(frame.grid);
    this.scrollOffset = frame.scrollOffset;
    this.lastFrame = frame;
    if (this.active) {
      if (!this.backBuffer) {
        this.backBuffer = new TerminalBuffer(frame.cols, frame.height);
      }
      this.backBuffer.reset(frame.cols, frame.height, this.frontBuffer);
      for (let y = 0; y < frame.height; y += 1) {
        this.backBuffer.blitLine(y, frame.grid.cells[y]!);
      }
      const needClear =
        !this.frontBuffer
        || this.frontBuffer.width !== this.backBuffer.width
        || this.frontBuffer.height !== this.backBuffer.height;
      const out = this.diffEngine.diff(this.frontBuffer, this.backBuffer, frame.cursor, needClear);
      if (out) this.write(out);
      // Swap double buffers without cloning
      const prevFront = this.frontBuffer;
      this.frontBuffer = this.backBuffer;
      this.frontBuffer.clearDirty();
      this.backBuffer = prevFront;
    }
    return frame;
  }
}

export const TUI_SHORTCUTS_HELP_LINES: readonly string[] = [
  'Ctrl+K / Ctrl+P   Open Command Palette (modals, models, diff, bookmarks, MCP)',
  'Ctrl+R            Reverse history search (loads into composer)',
  'Ctrl+F            In-transcript search (Enter next · Esc close)',
  'Shift+Tab         Cycle autonomy / permission level (2-step confirm for YOLO!)',
  'Ctrl+O / F2       Toggle Agent / Autonomy & Fleet cockpit',
  'Alt+Up            Focus Work Tree beads (arrows/Enter/y copy/b bookmark/Esc)',
  'Mouse drag        Select transcript text (strips chrome & auto-copies)',
  'Ctrl+G <key>      Leader chords (e=$EDITOR · m=Models · d=Diff · c=Context · b=Bookmarks · s=Setup)',
  'Ctrl+U / Alt+K    Emacs kill to start/end of line (Ctrl+W/Alt+D word)',
  'Ctrl+Y / Alt+Y    Yank / Yank-pop from Kill Ring (or redo)',
  'Shift+Enter       Insert newline in multiline composer (or Alt+Enter / Ctrl+J)',
  'PageUp / PageDown Scroll transcript (or mouse wheel · End = bottom)',
  'y / a / w / n     Approve once / session / workspace or deny (when pending)',
  'Ctrl+Z            Undo in composer',
  'Esc / Ctrl+C      Close modal, cancel active turn, or exit',
];
