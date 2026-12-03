/**
 * Concrete terminal `PluginUIHost` shared by `goodvibes` (TUI) and `goodvibes-agent` (Agent).
 *
 * Backs `PluginAPI.ui.*` and `PluginAPI.registerPanel(...)` with live state:
 * - toast / transcript notifications
 * - status-line slots (rendered in the footer/status chrome)
 * - above-editor / below-editor / footer declarative widget rows
 * - registered plugin panels (inspectable and disposable on unload / `/reload`)
 * - interactive `select`, `confirm`, and `input` prompts wired to the host modal/composer
 */

import type {
  PluginPanelDefinition,
  PluginUIHost,
  PluginWidgetDefinition,
} from '@goodvibes/engine/platform/platform/plugins';
import type { OpenSelection, SelectionItem } from './selection-modal.js';
import type { ConcealedInputRequest } from './concealed-input.js';

export interface TerminalPluginUIHostInteractiveDelegates {
  readonly openSelection?: (() => OpenSelection | undefined) | undefined;
  readonly beginPlainInput?: (() => ((request: ConcealedInputRequest) => void) | undefined) | undefined;
  readonly beginConcealedInput?: (() => ((request: ConcealedInputRequest) => void) | undefined) | undefined;
}

export interface TerminalPluginUIHostDeps extends TerminalPluginUIHostInteractiveDelegates {
  readonly notify: (message: string, level: 'info' | 'warning' | 'error') => void;
  readonly requestRender: () => void;
}

export interface TerminalPluginUIHost extends PluginUIHost {
  /** Attach interactive modal/composer prompt delegates once the TUI/Agent shell has mounted. */
  bindInteractive(delegates: TerminalPluginUIHostInteractiveDelegates): void;
  /** Active status slots in insertion order (`key -> text`). */
  getStatuses(): ReadonlyArray<{ readonly key: string; readonly text: string }>;
  /** Compact single-line status summary suitable for the terminal footer/status bar. */
  getStatusSummary(maxLength?: number): string;
  /** Active widget lines for a placement (`above-editor`, `below-editor`, or `footer`). */
  getWidgetLines(placement: 'above-editor' | 'below-editor' | 'footer'): readonly string[];
  /** Currently registered declarative plugin panels. */
  listPanels(): readonly PluginPanelDefinition[];
  /** Clear all state (for shutdown or full reset). */
  clearAll(): void;
}

export function createTerminalPluginUIHost(deps: TerminalPluginUIHostDeps): TerminalPluginUIHost {
  const statuses = new Map<string, string>();
  const widgets = new Map<string, PluginWidgetDefinition>();
  const panels = new Map<string, PluginPanelDefinition>();
  let interactive: TerminalPluginUIHostInteractiveDelegates = {
    openSelection: deps.openSelection,
    beginPlainInput: deps.beginPlainInput,
    beginConcealedInput: deps.beginConcealedInput,
  };

  return {
    bindInteractive(delegates) {
      interactive = {
        openSelection: delegates.openSelection ?? interactive.openSelection,
        beginPlainInput: delegates.beginPlainInput ?? interactive.beginPlainInput,
        beginConcealedInput: delegates.beginConcealedInput ?? interactive.beginConcealedInput,
      };
    },

    notify(message, level = 'info') {
      deps.notify(message, level);
      deps.requestRender();
    },

    setStatus(key, text) {
      if (text === null || text === '') {
        statuses.delete(key);
      } else {
        statuses.set(key, text);
      }
      deps.requestRender();
    },

    setWidget(id, widget) {
      if (widget === null) {
        widgets.delete(id);
      } else {
        widgets.set(id, widget);
      }
      deps.requestRender();
    },

    registerPanel(panel) {
      panels.set(panel.id, panel);
      deps.requestRender();
      return () => {
        if (panels.delete(panel.id)) {
          deps.requestRender();
        }
      };
    },

    select(prompt, choices) {
      const openSelection = interactive.openSelection?.();
      if (!openSelection || choices.length === 0) return Promise.resolve(null);
      return new Promise<string | null>((resolve) => {
        let settled = false;
        const finish = (value: string | null): void => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        const items: SelectionItem[] = choices.map((choice) => ({
          id: choice.value,
          label: choice.label,
        }));
        openSelection(prompt, items, { allowSearch: items.length > 6 }, (result) => {
          finish(result ? result.item.id : null);
        });
      });
    },

    confirm(prompt) {
      const openSelection = interactive.openSelection?.();
      if (!openSelection) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (accepted: boolean): void => {
          if (settled) return;
          settled = true;
          resolve(accepted);
        };
        const items: SelectionItem[] = [
          { id: 'yes', label: 'Yes' },
          { id: 'no', label: 'No' },
        ];
        openSelection(prompt, items, { allowSearch: false }, (result) => {
          finish(result?.item.id === 'yes');
        });
      });
    },

    input(prompt, options) {
      const opener = options?.secret ? interactive.beginConcealedInput?.() : interactive.beginPlainInput?.();
      if (!opener) return Promise.resolve(null);
      return new Promise<string | null>((resolve) => {
        let settled = false;
        const finish = (value: string | null): void => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        const label = options?.placeholder ? `${prompt} (${options.placeholder})` : prompt;
        deps.notify(label, 'info');
        opener({
          label: prompt,
          onSubmit(value) {
            finish(value);
          },
          onCancel() {
            finish(null);
          },
        });
      });
    },

    getStatuses() {
      return [...statuses.entries()].map(([key, text]) => ({ key, text }));
    },

    getStatusSummary(maxLength = 64) {
      if (statuses.size === 0) return '';
      const joined = [...statuses.values()].join(' · ');
      return joined.length > maxLength ? `${joined.slice(0, Math.max(1, maxLength - 1))}…` : joined;
    },

    getWidgetLines(placement) {
      const lines: string[] = [];
      for (const widget of widgets.values()) {
        if ((widget.placement ?? 'above-editor') !== placement) continue;
        lines.push(...widget.lines);
      }
      return lines;
    },

    listPanels() {
      return [...panels.values()];
    },

    clearAll() {
      statuses.clear();
      widgets.clear();
      panels.clear();
      deps.requestRender();
    },
  };
}
