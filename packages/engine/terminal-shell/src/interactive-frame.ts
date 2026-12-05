/**
 * Shared per-frame interactive rendering helpers for `goodvibes` (TUI) and
 * `goodvibes-agent` (Agent): keycap syncing, plugin widget/status extraction,
 * and unified inline-vs-compositor frame commit + hardware IME cursor placement.
 */

import type { Line } from '@goodvibes/engine/platform/platform/types';
import {
  computeComposerHardwareCursor,
  type InlineFrameController,
} from './interactive-surface-helpers.js';
import type { HardwareCursorPosition } from './renderer/inline-renderer.js';
import type { TerminalPluginUIHost } from './plugin-ui-host.js';
import { stringToLine } from './renderer/string-to-line.js';
import { keycapLabel } from './renderer/status-line.js';
import { setTurnFailureKeys } from './turn-failure-actions.js';
import { setMemoryProvenanceKey, setModelPickerGroupKey } from './leader-key.js';
import type { SurfaceLayer } from './renderer/surface-kit.js';

export interface InteractiveKeybindingLookup {
  getComboLabel(action: string): string;
}

/**
 * Push live keybinding labels into the shared chrome renderers once per frame
 * so status, failure-action, model-picker, and provenance keycaps track `keybindings.json`.
 */
export function syncSharedInteractiveKeycaps(
  keybindingsManager: InteractiveKeybindingLookup,
  extras?: {
    readonly setStatusMenuKey?: ((label: string | undefined) => void) | undefined;
    readonly setConfigModalLeaderLabel?: ((label: string) => void) | undefined;
    readonly setShellActionKeyLabels?: ((labels: { readonly retry: string; readonly fixSession: string }) => void) | undefined;
  },
): void {
  extras?.setStatusMenuKey?.(keycapLabel(keybindingsManager.getComboLabel('open-menu')));
  extras?.setConfigModalLeaderLabel?.(keybindingsManager.getComboLabel('leader'));
  extras?.setShellActionKeyLabels?.({
    retry: keybindingsManager.getComboLabel('failure-retry'),
    fixSession: keybindingsManager.getComboLabel('open-fix-session'),
  });
  setTurnFailureKeys({
    retry: keycapLabel(keybindingsManager.getComboLabel('failure-retry')),
    otherModel: keycapLabel(keybindingsManager.getComboLabel('failure-other-model')),
    details: keycapLabel(keybindingsManager.getComboLabel('failure-details')),
    signIn: keycapLabel(keybindingsManager.getComboLabel('failure-sign-in')),
  });
  setModelPickerGroupKey(keybindingsManager.getComboLabel('model-picker-group'));
  setMemoryProvenanceKey(keybindingsManager.getComboLabel('toggle-memory-provenance'));
}

/**
 * Convert a plugin UI host's widget lines for a slot into cell-grid `Line`s,
 * or return an empty array while suppressed (e.g. a full-screen session view is active).
 */
export function readPluginWidgetRows(
  pluginUiHost: Pick<TerminalPluginUIHost, 'getWidgetLines'>,
  placement: 'above-editor' | 'below-editor' | 'footer',
  width: number,
  suppressed = false,
): Line[] {
  if (suppressed) return [];
  return pluginUiHost.getWidgetLines(placement).map((line) => stringToLine(line, width));
}

/**
 * Build the optional status-summary and panel-count badge parts for the footer status line.
 */
export function formatPluginStatusParts(
  pluginUiHost: Pick<TerminalPluginUIHost, 'getStatusSummary' | 'listPanels'>,
): readonly (string | undefined)[] {
  const statusSummary = pluginUiHost.getStatusSummary() || undefined;
  const panelCount = pluginUiHost.listPanels().length;
  const panelSummary = panelCount > 0 ? `${panelCount} panel${panelCount === 1 ? '' : 's'} (/panel)` : undefined;
  return [statusSummary, panelSummary];
}

export interface InteractiveCompositorTarget<SearchManager> {
  resetDiff(): void;
  composite(frame: {
    width: number;
    height: number;
    header: Line[];
    viewport: Line[];
    footer: Line[];
    hardwareCursor?: HardwareCursorPosition | undefined;
    selection?: {
      isCellSelected: (col: number, row: number) => boolean;
      scrollTop: number;
      lineCount: number;
    } | undefined;
    search?: {
      manager: SearchManager;
      scrollTop: number;
      viewportStartY: number;
    } | undefined;
    layers: SurfaceLayer[];
  }): void;
}

export interface CommitInteractiveFrameInput<SearchManager> {
  readonly width: number;
  readonly height: number;
  readonly conversationWidth: number;
  readonly scrollTop: number;
  readonly shellHeaderLines: Line[];
  readonly viewport: Line[];
  readonly shellFooterLines: Line[];
  readonly extraInlineRows: Line[];
  readonly layers: SurfaceLayer[];
  readonly suspendInline: boolean;
  readonly suppressSelectionAndSearch: boolean;
  readonly hasModalOverlay: boolean;
  readonly promptFocused: boolean;
  readonly promptText: string;
  readonly cursorPos: number;
  readonly promptInfo: {
    readonly visibleLines: readonly string[];
    readonly visibleCursorLine: number;
    readonly visibleCursorCol: number;
  };
  readonly composerTextStartRow: number;
  readonly streamingActive: boolean;
  readonly renderInlineOverlays: () => readonly Line[];
  readonly historyLineCount: number;
  readonly immutableHistoryLines: number;
  readonly readHistorySlice: (start: number, count: number) => readonly Line[];
  readonly selection: { isCellSelected(col: number, row: number): boolean };
  readonly searchManager: SearchManager & { readonly active: boolean };
}

/**
 * Stateful frame committer shared between TUI and Agent: computes the hardware
 * IME cursor position, transitions cleanly between inline main-screen rendering
 * and alt-screen overlay compositing, and flushes newly arrived inline images.
 */
export function createInteractiveFrameCommitter<SearchManager>(options: {
  readonly compositor: InteractiveCompositorTarget<SearchManager>;
  readonly inlineFrameController: InlineFrameController | null;
  readonly emitPendingInlineImages: (inInlineMode: boolean) => void;
}): (frame: CommitInteractiveFrameInput<SearchManager>) => void {
  const { compositor, inlineFrameController, emitPendingInlineImages } = options;
  let inlineWasSuspended = false;

  return (frame): void => {
    const hardwareCursor = computeComposerHardwareCursor({
      screenWidth: frame.width,
      screenHeight: frame.height,
      footerHeight: frame.shellFooterLines.length,
      promptFocused: frame.promptFocused,
      hasModalOverlay: frame.hasModalOverlay,
      promptText: frame.promptText,
      cursorPos: frame.cursorPos,
      visibleLines: frame.promptInfo.visibleLines,
      visibleCursorLine: frame.promptInfo.visibleCursorLine,
      visibleCursorCol: frame.promptInfo.visibleCursorCol,
      composerTextStartRow: frame.composerTextStartRow,
      promptPrefixWidth: 5,
    });

    if (inlineFrameController && !frame.suspendInline && frame.layers.length === 0) {
      if (inlineWasSuspended) {
        inlineWasSuspended = false;
        inlineFrameController.resumeFromOverlay();
      }
      const combinedInlineRows = [...frame.extraInlineRows, ...frame.renderInlineOverlays()];
      emitPendingInlineImages(true);
      inlineFrameController.renderFrame({
        totalHistoryLines: frame.historyLineCount,
        immutableHistoryLines: frame.immutableHistoryLines,
        streamingActive: frame.streamingActive,
        readHistorySlice: frame.readHistorySlice,
        extraInlineLines: combinedInlineRows,
        footerLines: frame.shellFooterLines,
        cursor: hardwareCursor
          ? {
              x: hardwareCursor.x,
              y: Math.max(0, hardwareCursor.y - Math.max(0, frame.height - frame.shellFooterLines.length)),
            }
          : null,
      });
      return;
    }

    if (inlineFrameController && !inlineWasSuspended) {
      inlineFrameController.suspendForOverlay();
      compositor.resetDiff();
      inlineWasSuspended = true;
    }

    compositor.composite({
      width: frame.width,
      height: frame.height,
      header: frame.shellHeaderLines,
      viewport: frame.viewport,
      footer: frame.shellFooterLines,
      hardwareCursor: hardwareCursor ?? undefined,
      selection: frame.suppressSelectionAndSearch
        ? undefined
        : {
            isCellSelected: (col, row) => frame.selection.isCellSelected(col, row),
            scrollTop: frame.scrollTop,
            lineCount: frame.historyLineCount,
          },
      search:
        !frame.suppressSelectionAndSearch && frame.searchManager.active
          ? {
              manager: frame.searchManager,
              scrollTop: frame.scrollTop,
              viewportStartY: frame.shellHeaderLines.length,
            }
          : undefined,
      layers: frame.layers,
    });
    emitPendingInlineImages(false);
  };
}
