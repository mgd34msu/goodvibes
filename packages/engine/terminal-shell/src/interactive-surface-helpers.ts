/**
 * Shared interactive terminal wiring helpers used by both `goodvibes` (TUI)
 * and `goodvibes-agent` (Agent):
 *
 * - Custom JSON theme boot + debounced `fs.watch` hot-reload
 * - Live `/reload` runtime refresher (plugins, hooks, skills, templates, custom themes)
 * - Live `/bug` diagnostic bundle collector
 * - Hardware IME cursor placement calculation for `Compositor.composite(...)`
 * - Inline / accessible main-screen frame controller (`InlineViewportRenderer`)
 */

import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import type { Line } from '@goodvibes/engine/platform/platform/types';
import { reloadCustomThemes, watchCustomThemes } from '@goodvibes/engine/platform/platform/presentation';
import { TemplateManager } from '@goodvibes/engine/platform/platform/templates';
import { listAvailableSkills } from '@goodvibes/engine/platform/platform/tools';
import {
  HooksFileAwaitingTrustError,
  type HookDispatcher,
  type HookWorkbench,
} from '@goodvibes/engine/platform/platform/hooks';
import { projectIdentityOf } from '@goodvibes/engine/platform/platform/workspace';
import { getDisplayWidth } from '@goodvibes/engine/platform/platform/utils';
import type { PluginManager } from '@goodvibes/engine/platform/platform/plugins';
import type { ReloadSummary } from './reload-command.js';
import type { BugBundleDiagnosticPayload } from './bug-command.js';
import { invalidateResolvedThemeCache } from './renderer/theme.js';
import {
  InlineViewportRenderer,
  type HardwareCursorPosition,
} from './renderer/inline-renderer.js';
import { safeTerminalLink } from './ansi-sanitize.js';
import { downsampleColor, probeTermCaps, type TermColorCaps } from './term-caps.js';
import { allowTerminalWrite } from './terminal-write.js';

/** Default directories scanned for custom JSON theme files (project overrides global). */
export function customThemeDirectories(homeDirectory: string, workingDirectory: string): readonly string[] {
  const dirs: string[] = [];
  if (workingDirectory) dirs.push(join(workingDirectory, '.goodvibes', 'themes'));
  if (homeDirectory) dirs.push(join(homeDirectory, '.goodvibes', 'themes'));
  return dirs;
}

/**
 * Load custom JSON themes at boot and attach a debounced filesystem watcher
 * that reloads themes and triggers `onReload` whenever a `.json` theme changes.
 */
export function initCustomThemesWithWatcher(options: {
  readonly homeDirectory: string;
  readonly workingDirectory: string;
  readonly onReload: () => void;
}): () => void {
  const dirs = customThemeDirectories(options.homeDirectory, options.workingDirectory);
  reloadCustomThemes(dirs);
  invalidateResolvedThemeCache();
  return watchCustomThemes(dirs, () => {
    invalidateResolvedThemeCache();
    options.onReload();
  });
}

/**
 * Build the live `reloadRuntime` callback backing `/reload` in TUI and Agent.
 */
export function createRuntimeReloader(deps: {
  readonly homeDirectory: string;
  readonly workingDirectory: string;
  readonly surfaceRoot: string;
  readonly hooksFilePath?: string | undefined;
  readonly getHooksFilePath?: (() => string | undefined) | undefined;
  readonly pluginManager?: Pick<PluginManager, 'reload'> | undefined;
  readonly hookWorkbench?: Pick<HookWorkbench, 'loadAndApplyManagedHooks' | 'getHooksFilePath'> | undefined;
  readonly hookDispatcher?: Pick<HookDispatcher, 'listHooks' | 'clearLoaded'> | undefined;
  readonly onThemesReloaded?: (() => void) | undefined;
}): () => Promise<ReloadSummary> {
  return async (): Promise<ReloadSummary> => {
    const warnings: string[] = [];
    let pluginsSummary: { readonly loaded: number; readonly skipped?: number | undefined } | undefined;
    if (deps.pluginManager) {
      try {
        const res = await deps.pluginManager.reload();
        const quarantined = res.quarantined ?? [];
        const loadFailed = res.loadFailed ?? [];
        const skipped = res.notDrained.length + quarantined.length + res.failed;
        pluginsSummary = {
          loaded: res.reloaded,
          ...(skipped > 0 ? { skipped } : {}),
        };
        for (const failure of loadFailed) {
          warnings.push(`Plugin ${failure.name}: ${failure.reason}`);
        }
        for (const name of res.notDrained) {
          warnings.push(`Plugin ${name} still had in-flight work and was not reloaded.`);
        }
      } catch (error) {
        warnings.push(`Plugin reload failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    let hooksCount: number | undefined;
    if (deps.hookWorkbench || deps.hookDispatcher) {
      const projectRoot = projectIdentityOf(deps.workingDirectory);
      const configuredHooksFilePath = deps.getHooksFilePath?.() ?? deps.hooksFilePath;
      const candidatePath = configuredHooksFilePath
        ? (isAbsolute(configuredHooksFilePath) ? configuredHooksFilePath : resolve(projectRoot, configuredHooksFilePath))
        : (deps.hookWorkbench?.getHooksFilePath() ?? join(projectRoot, '.goodvibes', 'hooks.json'));
      if (deps.hookWorkbench) {
        try {
          if (!existsSync(candidatePath)) {
            await deps.hookWorkbench.loadAndApplyManagedHooks(candidatePath);
            deps.hookDispatcher?.clearLoaded();
            hooksCount = deps.hookDispatcher?.listHooks().length ?? 0;
          } else {
            await deps.hookWorkbench.loadAndApplyManagedHooks(candidatePath);
            hooksCount = deps.hookDispatcher?.listHooks().length ?? 0;
          }
        } catch (error) {
          if (error instanceof HooksFileAwaitingTrustError) {
            warnings.push(`Hooks file ${error.path} is awaiting workspace trust and was not loaded.`);
            hooksCount = deps.hookDispatcher?.listHooks().length ?? 0;
          } else {
            warnings.push(`Hooks reload failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      } else if (deps.hookDispatcher) {
        if (!existsSync(candidatePath)) {
          deps.hookDispatcher.clearLoaded();
          hooksCount = deps.hookDispatcher.listHooks().length;
        } else {
          warnings.push('Hooks reload skipped: HookWorkbench trust gate is unavailable.');
          hooksCount = deps.hookDispatcher.listHooks().length;
        }
      }
    }

    const themes = reloadCustomThemes(customThemeDirectories(deps.homeDirectory, deps.workingDirectory));
    invalidateResolvedThemeCache();
    deps.onThemesReloaded?.();

    let templatesCount = 0;
    try {
      const templates = new TemplateManager({
        projectRoot: deps.workingDirectory,
        homeDirectory: deps.homeDirectory,
      });
      templatesCount = templates.list().length;
    } catch {
      templatesCount = 0;
    }

    let skillsCount = 0;
    try {
      const skills = await listAvailableSkills({
        workingDirectory: deps.workingDirectory,
        homeDirectory: deps.homeDirectory,
        surfaceRoot: deps.surfaceRoot,
      });
      skillsCount = skills.length;
    } catch {
      skillsCount = 0;
    }

    return {
      ...(pluginsSummary ? { plugins: pluginsSummary } : {}),
      skills: skillsCount,
      templates: templatesCount,
      themes: themes.length,
      ...(hooksCount !== undefined ? { hooks: hooksCount } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  };
}

/**
 * Build the live `collectBugDiagnostics` callback backing `/bug` in TUI and Agent.
 */
export function createBugDiagnosticsCollector(deps: {
  readonly version: string;
  readonly product: 'goodvibes' | 'goodvibes-agent';
  readonly workingDirectory: string;
  readonly getRuntime: () => { readonly sessionId: string; readonly model: string; readonly provider: string };
  readonly getRecentMessages: () => readonly { readonly role: string; readonly content: unknown }[];
}): (note?: string) => BugBundleDiagnosticPayload {
  return (note?: string): BugBundleDiagnosticPayload => {
    const rt = deps.getRuntime();
    const recent = deps.getRecentMessages().slice(-12).map((msg) => {
      const raw = typeof msg.content === 'string'
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content
              .map((part) => (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string' ? part.text : '[part]'))
              .join(' ')
          : '';
      return {
        role: msg.role,
        preview: raw.slice(0, 240),
      };
    });
    return {
      version: deps.version,
      product: deps.product,
      sessionId: rt.sessionId,
      model: rt.model,
      provider: rt.provider,
      cwd: deps.workingDirectory,
      recentMessages: recent,
      ...(note ? { extraNotes: note } : {}),
    };
  };
}

const CELL_CTRL_WHITESPACE_RE = /[\t\n\r]/g;
const CELL_CTRL_STRIP_RE = /[\x00-\x1f\x7f-\x9f]/g;

/** Sanitize a single grid cell's character payload so it cannot smuggle terminal escapes, newlines, or cursor markers. */
function sanitizeCellChar(char: string): string {
  const raw = char || ' ';
  return raw.replace(CELL_CTRL_WHITESPACE_RE, ' ').replace(CELL_CTRL_STRIP_RE, '');
}

/**
 * Convert a `Line` cell array into a trimmed plain string for inline/accessible rendering.
 */
export function gridLineToPlainString(line: Line): string {
  let out = '';
  for (const cell of line) {
    if (cell.char === '') continue;
    out += sanitizeCellChar(cell.char);
  }
  return out.replace(/\s+$/g, '');
}

/**
 * Convert a `Line` cell array into a styled ANSI string (SGR attributes, capability-
 * downsampled colors, and sanitized OSC 8 hyperlinks) for `--inline` rendering.
 * Trailing unstyled whitespace is trimmed while styled trailing cells (e.g. tinted
 * bars or underlined blanks) are preserved, and open styles/links are always reset.
 */
function gridLineToStyledString(line: Line, caps: TermColorCaps): string {
  let lastContentIdx = -1;
  for (let i = line.length - 1; i >= 0; i--) {
    const cell = line[i]!;
    if (cell.char === '') continue;
    const ch = sanitizeCellChar(cell.char);
    const resolvedBg = downsampleColor(cell.bg, caps, 'bg');
    if (
      (ch !== '' && ch !== ' ')
      || resolvedBg !== null
      || cell.underline
      || cell.strikethrough
      || Boolean(safeTerminalLink(cell.link))
    ) {
      lastContentIdx = i;
      break;
    }
  }
  if (lastContentIdx < 0) return '';

  let out = '';
  let lastFgOut: string | null = null;
  let lastBgOut: string | null = null;
  let lastBold = false;
  let lastDim = false;
  let lastUnderline = false;
  let lastItalic = false;
  let lastStrikethrough = false;
  let lastLink = '';
  let hasActiveSgr = false;

  for (let i = 0; i <= lastContentIdx; i++) {
    const cell = line[i]!;
    if (cell.char === '') continue;

    const fgOut = downsampleColor(cell.fg, caps, 'fg');
    const bgOut = downsampleColor(cell.bg, caps, 'bg');
    const link = safeTerminalLink(cell.link) ?? '';

    const styleChanged =
      fgOut !== lastFgOut
      || bgOut !== lastBgOut
      || cell.bold !== lastBold
      || cell.dim !== lastDim
      || cell.underline !== lastUnderline
      || cell.italic !== lastItalic
      || cell.strikethrough !== lastStrikethrough;

    if (styleChanged) {
      let sgr = '';
      if (cell.bold) sgr += '\x1b[1m';
      if (cell.dim) sgr += '\x1b[2m';
      if (cell.italic) sgr += '\x1b[3m';
      if (cell.underline) sgr += '\x1b[4m';
      if (cell.strikethrough) sgr += '\x1b[9m';

      if (fgOut !== null) {
        if (caps.capability === 'basic16') {
          sgr += `\x1b[${fgOut}m`;
        } else {
          sgr += fgOut.includes(';') ? `\x1b[38;2;${fgOut}m` : `\x1b[38;5;${fgOut}m`;
        }
      }

      if (bgOut !== null) {
        if (caps.capability === 'basic16') {
          sgr += `\x1b[${bgOut}m`;
        } else {
          sgr += bgOut.includes(';') ? `\x1b[48;2;${bgOut}m` : `\x1b[48;5;${bgOut}m`;
        }
      }

      if (hasActiveSgr) {
        out += '\x1b[0m';
      }
      if (sgr !== '') {
        out += sgr;
        hasActiveSgr = true;
      } else {
        hasActiveSgr = false;
      }

      lastFgOut = fgOut;
      lastBgOut = bgOut;
      lastBold = cell.bold;
      lastDim = cell.dim;
      lastUnderline = cell.underline;
      lastItalic = cell.italic;
      lastStrikethrough = cell.strikethrough;
    }

    if (link !== lastLink) {
      out += link ? `\x1b]8;;${link}\x1b\\` : '\x1b]8;;\x1b\\';
      lastLink = link;
    }

    out += sanitizeCellChar(cell.char);
  }

  if (lastLink) {
    out += '\x1b]8;;\x1b\\';
  }
  if (hasActiveSgr) {
    out += '\x1b[0m';
  }
  return out;
}

/**
 * Compute the 0-based `(x, y)` hardware IME cursor coordinates for the composer
 * inside `shellFooterLines` when the composer currently holds keyboard focus.
 */
/**
 * Compute the 0-based `(x, y)` hardware IME cursor coordinates for the composer
 * inside `shellFooterLines` when the composer currently holds keyboard focus.
 * Uses display column widths (`getDisplayWidth`) for CJK/wide characters and
 * respects actual wrapped composer rows.
 */
export function computeComposerHardwareCursor(options: {
  readonly screenWidth: number;
  readonly screenHeight: number;
  readonly footerHeight: number;
  readonly promptFocused: boolean;
  readonly hasModalOverlay: boolean;
  readonly promptText: string;
  readonly cursorPos: number;
  readonly promptPrefixWidth?: number | undefined;
  /** Optional exact visible wrapped composer rows (from InputHandler.getWrappedPromptInfo). */
  readonly visibleLines?: readonly string[] | undefined;
  readonly visibleCursorLine?: number | undefined;
  readonly visibleCursorCol?: number | undefined;
  /** 0-based index of the first composer text row within `shellFooterLines`. */
  readonly composerTextStartRow?: number | undefined;
}): HardwareCursorPosition | undefined {
  if (!options.promptFocused || options.hasModalOverlay || options.footerHeight <= 0) {
    return undefined;
  }
  const footerStartY = Math.max(0, options.screenHeight - options.footerHeight);
  const maxX = Math.max(0, options.screenWidth - 1);
  const maxY = Math.max(0, options.screenHeight - 1);

  if (
    options.visibleLines !== undefined
    && options.visibleCursorLine !== undefined
    && options.visibleCursorCol !== undefined
  ) {
    if (options.visibleCursorLine < 0) return undefined;
    const prefixWidth = options.promptPrefixWidth ?? 5;
    const rowText = options.visibleLines[options.visibleCursorLine] ?? '';
    const beforeInRow = rowText.slice(0, Math.max(0, options.visibleCursorCol));
    const col = Math.min(maxX, prefixWidth + getDisplayWidth(beforeInRow));
    const textStartRow = options.composerTextStartRow ?? 2;
    const rowOffset = Math.min(Math.max(0, options.footerHeight - 1), textStartRow + options.visibleCursorLine);
    return {
      x: Math.max(0, col),
      y: Math.min(maxY, footerStartY + rowOffset),
    };
  }

  const prefixWidth = options.promptPrefixWidth ?? 2;
  const maxInnerWidth = Math.max(1, options.screenWidth - prefixWidth - 2);
  const beforeCursor = options.promptText.slice(0, Math.max(0, options.cursorPos));
  const logicalLines = beforeCursor.split('\n');
  let wrappedRowOffset = 0;
  let colDisplayWidth = 0;
  for (let lineIdx = 0; lineIdx < logicalLines.length; lineIdx++) {
    if (lineIdx > 0) {
      wrappedRowOffset += 1;
      colDisplayWidth = 0;
    }
    const logicalLine = logicalLines[lineIdx] ?? '';
    for (const ch of logicalLine) {
      const chWidth = Math.max(0, getDisplayWidth(ch));
      if (colDisplayWidth > 0 && colDisplayWidth + chWidth > maxInnerWidth) {
        wrappedRowOffset += 1;
        colDisplayWidth = chWidth;
      } else {
        colDisplayWidth += chWidth;
        if (colDisplayWidth >= maxInnerWidth && lineIdx < logicalLines.length - 1) {
          wrappedRowOffset += 1;
          colDisplayWidth = 0;
        }
      }
    }
  }
  const col = Math.min(maxX, prefixWidth + colDisplayWidth);
  const textStartRow = options.composerTextStartRow ?? 0;
  const maxFooterRow = Math.max(0, options.footerHeight - 2);
  const composerRowOffset = Math.min(maxFooterRow, textStartRow + wrappedRowOffset);
  return {
    x: Math.max(0, col),
    y: Math.min(maxY, footerStartY + composerRowOffset),
  };
}

export interface InlineFrameController {
  /**
   * Render the finalized transcript delta into scrollback and update the active
   * inline region (mutable streaming/tool tail + thinking/widgets/queue + footer).
   */
  renderFrame(params: {
    readonly totalHistoryLines: number;
    /**
     * Number of leading history lines that are finalized and immutable.
     * Any lines in `[immutableHistoryLines, totalHistoryLines)` are rendered inside
     * the mutable inline region and never permanently committed until finalized.
     * Defaults to `totalHistoryLines` unless `streamingActive` is true.
     */
    readonly immutableHistoryLines?: number | undefined;
    /** True while streaming/active turn updates are mutating the tail of history. */
    readonly streamingActive?: boolean | undefined;
    readonly readHistorySlice: (start: number, count: number) => readonly Line[];
    /** Extra transient rows (thinking preview, queued messages, above-editor widgets) rendered above the footer. */
    readonly extraInlineLines?: readonly Line[] | undefined;
    readonly footerLines: readonly Line[];
    readonly cursor?: HardwareCursorPosition | null | undefined;
  }): void;
  /** Number of committed lines written to native scrollback. */
  readonly committedLineCount: number;
  /** Erase the currently rendered inline block cleanly without changing committed scrollback tracking. */
  clearInline(): void;
  /** Reconcile inline state on terminal resize without clobbering committed scrollback. */
  onResize(): void;
  /** Clear the active inline block cleanly before a modal/full-screen overlay takes over. */
  suspendForOverlay(): void;
  /** Restore inline main-screen rendering after a modal/full-screen overlay closes. */
  resumeFromOverlay(): void;
  /** Reset inline footer state (e.g., on clear or shutdown). */
  reset(): void;
}

/**
 * Create a main-screen inline/accessible viewport controller backed by {@link InlineViewportRenderer}.
 * Commits ONLY finalized immutable transcript lines permanently into native scrollback and keeps
 * any active streaming/in-progress tail + widgets/queue + composer updated in place.
 */
export function createInlineFrameController(
  stdout: Pick<NodeJS.WriteStream, 'write'>,
  options: { readonly accessible?: boolean | undefined } = {},
): InlineFrameController {
  const accessible = options.accessible === true;
  const caps: TermColorCaps = probeTermCaps(stdout as NodeJS.WriteStream);
  const renderer = new InlineViewportRenderer(stdout, {
    accessible,
    synchronizedOutput: !accessible && caps.syncedOutput,
  });
  const formatLine = accessible || caps.capability === 'none'
    ? gridLineToPlainString
    : (line: Line) => gridLineToStyledString(line, caps);
  let committedHistoryLines = 0;
  let overlayAltScreenActive = false;
  let syncCommittedAfterResize = false;

  const leaveOverlayAltScreen = (): void => {
    if (!overlayAltScreenActive) return;
    overlayAltScreenActive = false;
    allowTerminalWrite(() => stdout.write('\x1b[?1049l'));
  };

  return {
    renderFrame({
      totalHistoryLines,
      immutableHistoryLines,
      streamingActive,
      readHistorySlice,
      extraInlineLines,
      footerLines,
      cursor,
    }) {
      if (overlayAltScreenActive) {
        leaveOverlayAltScreen();
        renderer.reset();
      }
      const clampedImmutable = immutableHistoryLines !== undefined
        ? Math.max(0, Math.min(totalHistoryLines, immutableHistoryLines))
        : undefined;
      const finalizedLimit = streamingActive === true
        ? (clampedImmutable !== undefined ? clampedImmutable : Math.min(totalHistoryLines, committedHistoryLines))
        : (clampedImmutable !== undefined ? clampedImmutable : totalHistoryLines);

      if (syncCommittedAfterResize) {
        syncCommittedAfterResize = false;
        // After a terminal resize re-wrapped prior lines, reconcile committedHistoryLines
        // to the newly wrapped finalized prefix without re-emitting already-committed lines.
        if (committedHistoryLines > 0) {
          committedHistoryLines = finalizedLimit;
        }
      }

      if (finalizedLimit < committedHistoryLines || totalHistoryLines < committedHistoryLines) {
        // Conversation was cleared, switched, or re-wrapped shorter; reset tracking cleanly.
        committedHistoryLines = Math.min(committedHistoryLines, finalizedLimit);
        if (totalHistoryLines === 0 || finalizedLimit === 0) {
          committedHistoryLines = 0;
        }
        renderer.clearInline();
      }
      if (finalizedLimit > committedHistoryLines) {
        const deltaCount = finalizedLimit - committedHistoryLines;
        const delta = readHistorySlice(committedHistoryLines, deltaCount).map(formatLine);
        renderer.commitLines(delta);
        committedHistoryLines = finalizedLimit;
      }

      const mutableTailCount = Math.max(0, totalHistoryLines - committedHistoryLines);
      const mutableTailStrings = !accessible && mutableTailCount > 0
        ? readHistorySlice(committedHistoryLines, mutableTailCount).map(formatLine)
        : [];
      const extraStrings = (extraInlineLines ?? []).map(formatLine);
      const footerStrings = footerLines.map(formatLine);
      const inlineLines = [...mutableTailStrings, ...extraStrings, ...footerStrings];
      const prefixRowCount = mutableTailStrings.length + extraStrings.length;
      const adjustedCursor = cursor
        ? { x: cursor.x, y: cursor.y + prefixRowCount }
        : cursor;
      renderer.renderInline(inlineLines, adjustedCursor);
    },
    get committedLineCount() {
      return renderer.committedLineCount;
    },
    clearInline() {
      renderer.clearInline();
    },
    onResize() {
      // Clear the active inline block before dropping cursor-up tracking, and reconcile
      // committedHistoryLines against the re-wrapped prefix on the next frame so prior
      // scrollback lines are never re-emitted.
      renderer.clearInline();
      syncCommittedAfterResize = true;
    },
    suspendForOverlay() {
      // Erase the active inline block cleanly before a modal/overlay paints. In non-accessible
      // inline mode, enter the alternate screen so full-screen modals never overwrite or leave
      // stale frames on the primary screen or scrollback.
      renderer.clearInline();
      if (!accessible && !overlayAltScreenActive) {
        overlayAltScreenActive = true;
        allowTerminalWrite(() => stdout.write('\x1b[?1049h\x1b[2J\x1b[H'));
      }
    },
    resumeFromOverlay() {
      if (overlayAltScreenActive) {
        leaveOverlayAltScreen();
      } else {
        // Clear the primary viewport and restore cursor visibility without ESC[3J
        // so primary scrollback stays intact (including in --accessible mode).
        allowTerminalWrite(() => stdout.write('\x1b[H\x1b[2J\x1b[?25h'));
      }
      renderer.reset();
    },
    reset() {
      committedHistoryLines = 0;
      syncCommittedAfterResize = false;
      if (overlayAltScreenActive) {
        leaveOverlayAltScreen();
        renderer.reset();
      } else {
        renderer.clearInline();
      }
    },
  };
}
