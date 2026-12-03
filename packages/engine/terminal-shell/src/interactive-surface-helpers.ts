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
import { join } from 'node:path';
import type { Line } from '@goodvibes/engine/platform/platform/types';
import { reloadCustomThemes, watchCustomThemes } from '@goodvibes/engine/platform/platform/presentation';
import { TemplateManager } from '@goodvibes/engine/platform/platform/templates';
import { listAvailableSkills } from '@goodvibes/engine/platform/platform/tools';
import type { HookDispatcher } from '@goodvibes/engine/platform/platform/hooks';
import type { PluginManager } from '@goodvibes/engine/platform/platform/plugins';
import type { ReloadSummary } from './reload-command.js';
import type { BugBundleDiagnosticPayload } from './bug-command.js';
import {
  InlineViewportRenderer,
  type HardwareCursorPosition,
} from './renderer/inline-renderer.js';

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
  return watchCustomThemes(dirs, () => {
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
  readonly pluginManager?: Pick<PluginManager, 'reload'> | undefined;
  readonly hookDispatcher?: Pick<HookDispatcher, 'reloadFromFile' | 'listHooks'> | undefined;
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
    if (deps.hookDispatcher) {
      const candidatePath = deps.hooksFilePath ?? join(deps.workingDirectory, '.goodvibes', 'hooks.json');
      if (existsSync(candidatePath)) {
        try {
          deps.hookDispatcher.reloadFromFile(candidatePath);
          hooksCount = deps.hookDispatcher.listHooks().length;
        } catch (error) {
          warnings.push(`Hooks reload failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else {
        hooksCount = 0;
      }
    }

    const themes = reloadCustomThemes(customThemeDirectories(deps.homeDirectory, deps.workingDirectory));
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

/**
 * Convert a `Line` cell array into a trimmed plain string for inline/accessible rendering.
 */
export function gridLineToPlainString(line: Line): string {
  let out = '';
  for (const cell of line) {
    if (cell.char === '') continue;
    out += cell.char || ' ';
  }
  return out.replace(/\s+$/g, '');
}

/**
 * Compute the 0-based `(x, y)` hardware IME cursor coordinates for the composer
 * inside `shellFooterLines` when the composer currently holds keyboard focus.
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
}): HardwareCursorPosition | undefined {
  if (!options.promptFocused || options.hasModalOverlay || options.footerHeight <= 0) {
    return undefined;
  }
  const prefixWidth = options.promptPrefixWidth ?? 2;
  const maxInnerWidth = Math.max(1, options.screenWidth - prefixWidth - 2);
  const beforeCursor = options.promptText.slice(0, Math.max(0, options.cursorPos));
  const logicalLines = beforeCursor.split('\n');
  const lastLine = logicalLines[logicalLines.length - 1] ?? '';
  const col = Math.min(options.screenWidth - 1, prefixWidth + (lastLine.length % maxInnerWidth));
  // The composer row sits near the bottom of the footer above the 1-2 status rows.
  const footerStartY = Math.max(0, options.screenHeight - options.footerHeight);
  const composerRowOffset = Math.min(Math.max(0, options.footerHeight - 2), logicalLines.length - 1);
  return {
    x: Math.max(0, col),
    y: Math.min(Math.max(0, options.screenHeight - 1), footerStartY + composerRowOffset),
  };
}

export interface InlineFrameController {
  /** Render the current transcript delta into scrollback and update the inline footer/composer. */
  renderFrame(params: {
    readonly totalHistoryLines: number;
    readonly readHistorySlice: (start: number, count: number) => readonly Line[];
    readonly footerLines: readonly Line[];
    readonly cursor?: HardwareCursorPosition | null | undefined;
  }): void;
  /** Number of committed lines written to native scrollback. */
  readonly committedLineCount: number;
  /** Reset inline footer state (e.g., on clear or shutdown). */
  reset(): void;
}

/**
 * Create a main-screen inline/accessible viewport controller backed by {@link InlineViewportRenderer}.
 * Commits new transcript lines permanently into native scrollback and keeps the active composer/status
 * region updated in place (or emitted linearly in `--accessible` mode).
 */
export function createInlineFrameController(
  stdout: Pick<NodeJS.WriteStream, 'write'>,
  options: { readonly accessible?: boolean | undefined } = {},
): InlineFrameController {
  const renderer = new InlineViewportRenderer(stdout, {
    accessible: options.accessible === true,
  });
  let committedHistoryLines = 0;

  return {
    renderFrame({ totalHistoryLines, readHistorySlice, footerLines, cursor }) {
      if (totalHistoryLines < committedHistoryLines) {
        // Conversation was cleared or switched; reset tracking.
        committedHistoryLines = 0;
        renderer.reset();
      }
      if (totalHistoryLines > committedHistoryLines) {
        const deltaCount = totalHistoryLines - committedHistoryLines;
        const delta = readHistorySlice(committedHistoryLines, deltaCount).map(gridLineToPlainString);
        renderer.commitLines(delta);
        committedHistoryLines = totalHistoryLines;
      }
      const inlineLines = footerLines.map(gridLineToPlainString);
      renderer.renderInline(inlineLines, cursor);
    },
    get committedLineCount() {
      return renderer.committedLineCount;
    },
    reset() {
      committedHistoryLines = 0;
      renderer.reset();
    },
  };
}
