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
import type { InputToken } from '@goodvibes/engine/platform/platform/core';
import { truncateDisplay } from '@goodvibes/engine/platform/platform/utils/terminal-width';
import type { OpenSelection, SelectionItem } from './selection-modal.js';
import type { ConcealedInputRequest } from './concealed-input.js';
import type { PlainLineInputRequest } from './plain-line-input.js';
import type { SurfaceModal, SurfaceModalHost } from './surface-modal-host.js';
import { activeTokens } from './renderer/theme.js';
import { beginModal, clipText, finishModal, modalInnerWidth, standardModalWidth, wrapLines, type SurfaceLayer } from './renderer/surface-kit.js';
import { sanitizeTerminalPlainText } from './renderer/inline-renderer.js';
import { defineCommand, type DescribedCommand } from './command-actions/index.js';
import type { ActionValues } from './command-actions/types.js';

export interface TerminalPluginUIHostInteractiveDelegates {
  readonly openSelection?: (() => OpenSelection | undefined) | undefined;
  readonly beginPlainInput?: (() => ((request: PlainLineInputRequest) => void) | undefined) | undefined;
  readonly beginConcealedInput?: (() => ((request: ConcealedInputRequest) => void) | undefined) | undefined;
}

export interface TerminalPluginUIHostDeps extends TerminalPluginUIHostInteractiveDelegates {
  readonly notify: (message: string, level: 'info' | 'warning' | 'error') => void;
  readonly requestRender: () => void;
}

export interface TerminalPluginUIHost extends PluginUIHost {
  /** Attach interactive modal/composer prompt delegates once the TUI/Agent shell has mounted. */
  bindInteractive(delegates: TerminalPluginUIHostInteractiveDelegates): void;
  /** Prompt for single-line plain or concealed input, with optional placeholder and prefilled defaultValue. */
  input(
    prompt: string,
    options?: {
      readonly placeholder?: string | undefined;
      readonly secret?: boolean | undefined;
      readonly defaultValue?: string | undefined;
    },
  ): Promise<string | null>;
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
      deps.notify(sanitizeInlineLabel(message), level);
      deps.requestRender();
    },

    setStatus(key, text) {
      const safeKey = sanitizeInlineLabel(key);
      const clean = text === null ? '' : sanitizeInlineLabel(text);
      if (clean === '') {
        statuses.delete(safeKey);
      } else {
        statuses.set(safeKey, clean);
      }
      deps.requestRender();
    },

    setWidget(id, widget) {
      const safeId = sanitizeInlineLabel(id);
      if (!widget || typeof widget !== 'object') {
        widgets.delete(safeId);
      } else {
        const maybeLines = safeProp(widget, 'lines');
        const lines: string[] = [];
        if (safeIsArray(maybeLines)) {
          for (const idx of ownArrayIndexKeys(maybeLines)) {
            let entry: unknown;
            try {
              entry = maybeLines[idx];
            } catch {
              continue;
            }
            if (!pushSanitizedLines(lines, coerceText(entry))) break;
          }
        }
        const rawPlacement = safeProp(widget, 'placement');
        const placement = rawPlacement === 'above-editor' || rawPlacement === 'below-editor' || rawPlacement === 'footer'
          ? rawPlacement
          : undefined;
        const title = safeProp(widget, 'title');
        widgets.set(safeId, {
          ...(placement !== undefined ? { placement } : {}),
          ...(title != null ? { title: sanitizeInlineLabel(title) } : {}),
          lines,
        });
      }
      deps.requestRender();
    },

    registerPanel(panel) {
      if (!panel || typeof panel !== 'object') return () => {};
      const safeId = sanitizeInlineLabel(safeProp(panel, 'id'));
      const safeTitle = sanitizeInlineLabel(safeProp(panel, 'title'));
      const stored: PluginPanelDefinition = {
        id: safeId,
        title: safeTitle,
        render: (width, height) => panel.render(width, height),
      };
      panels.set(safeId, stored);
      deps.requestRender();
      return () => {
        if (panels.get(safeId) === stored && panels.delete(safeId)) {
          deps.requestRender();
        }
      };
    },

    select(prompt, choices) {
      const openSelection = interactive.openSelection?.();
      if (!openSelection || !safeIsArray(choices)) return Promise.resolve(null);
      const items: SelectionItem[] = [];
      for (const idx of ownArrayIndexKeys(choices)) {
        if (items.length >= MAX_SELECT_CHOICES) break;
        let choice: unknown;
        try {
          choice = choices[idx];
        } catch {
          continue;
        }
        if (!choice || typeof choice !== 'object') continue;
        items.push({
          id: coerceText(safeProp(choice, 'value')),
          label: sanitizeInlineLabel(safeProp(choice, 'label'), MAX_SELECT_LABEL_CHARS),
        });
      }
      if (items.length === 0) return Promise.resolve(null);
      return new Promise<string | null>((resolve) => {
        let settled = false;
        const finish = (value: string | null): void => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        openSelection(sanitizeInlineLabel(prompt), items, { allowSearch: items.length > 6 }, (result) => {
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
        openSelection(sanitizeInlineLabel(prompt), items, { allowSearch: false }, (result) => {
          finish(result?.item.id === 'yes');
        });
      });
    },

    input(prompt, options) {
      const opts = options && typeof options === 'object' ? options : undefined;
      const opener = opts && safeProp(opts, 'secret')
        ? interactive.beginConcealedInput?.()
        : interactive.beginPlainInput?.();
      if (!opener) return Promise.resolve(null);
      return new Promise<string | null>((resolve) => {
        let settled = false;
        const finish = (value: string | null): void => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        const safePrompt = sanitizeInlineLabel(prompt);
        const rawPlaceholder = opts ? safeProp(opts, 'placeholder') : undefined;
        const safePlaceholder = rawPlaceholder != null && rawPlaceholder !== ''
          ? sanitizeInlineLabel(rawPlaceholder)
          : undefined;
        const rawDefaultValue = opts ? safeProp(opts, 'defaultValue') : undefined;
        const safeDefaultValue = rawDefaultValue != null
          ? sanitizeInlineLabel(rawDefaultValue)
          : undefined;
        const label = safePlaceholder ? `${safePrompt} (${safePlaceholder})` : safePrompt;
        deps.notify(label, 'info');
        opener({
          label: safePrompt,
          ...(safeDefaultValue !== undefined ? { defaultValue: safeDefaultValue } : {}),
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
      if (statuses.size === 0 || !(maxLength > 0)) return '';
      const joined = [...statuses.values()].join(' · ');
      return truncateDisplay(joined, maxLength);
    },

    getWidgetLines(placement) {
      const lines: string[] = [];
      for (const widget of widgets.values()) {
        if ((widget.placement ?? 'above-editor') !== placement) continue;
        for (const line of widget.lines) {
          lines.push(line);
        }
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

const MAX_PANEL_LINES = 4096;
const MAX_PANEL_LINE_WIDTH = 4096;
const MAX_RAW_LINE_CHARS = MAX_PANEL_LINE_WIDTH * 4;
const MAX_SELECT_CHOICES = MAX_PANEL_LINES;
const MAX_SELECT_LABEL_CHARS = 512;

function sliceWellFormed(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0) {
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeProp(obj: object, key: string): unknown {
  try {
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function ownArrayIndexKeys(arr: readonly unknown[]): number[] {
  let rawLen: unknown;
  let keys: string[];
  try {
    rawLen = arr.length;
    if (typeof rawLen !== 'number' || !Number.isFinite(rawLen) || rawLen <= 0) return [];
    keys = Object.keys(arr);
  } catch {
    return [];
  }
  const len = rawLen;
  const indices: number[] = [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const idx = Number(key);
    if (!Number.isInteger(idx) || idx < 0 || idx >= len || String(idx) !== key) continue;
    indices.push(idx);
  }
  indices.sort((a, b) => a - b);
  return indices;
}

function pushSanitizedLines(out: string[], text: string, maxLines = MAX_PANEL_LINES): boolean {
  const remaining = maxLines - out.length;
  if (remaining <= 0) return false;
  for (const line of text.split(/\r\n|\r|\n/, remaining)) {
    const clean = sanitizeTerminalPlainText(sliceWellFormed(line, MAX_RAW_LINE_CHARS));
    out.push(sliceWellFormed(clean, MAX_PANEL_LINE_WIDTH));
  }
  return out.length < maxLines;
}

function coerceText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  try {
    return String(value);
  } catch {
    return '';
  }
}

function sanitizeInlineLabel(value: unknown, maxChars = MAX_PANEL_LINE_WIDTH): string {
  const raw = sliceWellFormed(coerceText(value), maxChars * 4).replace(/\r\n?/g, '\n');
  const clean = sanitizeTerminalPlainText(raw).replace(/[\t\r\n]+/g, ' ');
  return sliceWellFormed(clean, maxChars);
}

function safePanelId(panel: PluginPanelDefinition | undefined): string {
  try {
    return sanitizeInlineLabel(panel?.id);
  } catch {
    return '';
  }
}

function safePanelTitle(panel: PluginPanelDefinition | undefined): string {
  try {
    return sanitizeInlineLabel(panel?.title);
  } catch {
    return '';
  }
}

/**
 * Safely invoke a plugin panel's `render(width, height)` callback and normalize
 * the output into sanitized plain lines suitable for modal or text display.
 */
export function renderPluginPanelLines(
  panel: PluginPanelDefinition,
  width: number,
  height: number,
): readonly string[] {
  try {
    const safeWidth = Number.isFinite(width) ? Math.max(10, Math.floor(width)) : 10;
    const safeHeight = Number.isFinite(height) ? Math.max(1, Math.floor(height)) : 1;
    const rendered = panel.render(safeWidth, safeHeight);
    const out: string[] = [];
    if (typeof rendered === 'string') {
      pushSanitizedLines(out, rendered);
    } else if (safeIsArray(rendered)) {
      for (const idx of ownArrayIndexKeys(rendered)) {
        let entry: unknown;
        try {
          entry = rendered[idx];
        } catch {
          continue;
        }
        if (!pushSanitizedLines(out, coerceText(entry))) break;
      }
    } else {
      const iterFn = rendered != null && (typeof rendered === 'object' || typeof rendered === 'function')
        ? (rendered as Iterable<unknown>)[Symbol.iterator]
        : undefined;
      if (typeof iterFn !== 'function') {
        throw new TypeError('Panel render result is not iterable');
      }
      const iter = iterFn.call(rendered);
      try {
        while (out.length < MAX_PANEL_LINES) {
          const step = iter.next();
          if (!step || typeof step !== 'object' || step.done) break;
          if (!pushSanitizedLines(out, coerceText(step.value))) break;
        }
      } finally {
        if (out.length >= MAX_PANEL_LINES) {
          try {
            if (typeof iter.return === 'function') iter.return();
          } catch {
            // Ignore cleanup errors on truncated iterators
          }
        }
      }
    }
    return out;
  } catch (error) {
    let errMsg = 'unknown error';
    try {
      errMsg = error instanceof Error ? coerceText(error.message) : coerceText(error);
    } catch {
      errMsg = 'unknown error';
    }
    const safeTitle = safePanelTitle(panel);
    const msg = `[Panel "${safeTitle}" render error: ${errMsg}]`;
    const errOut: string[] = [];
    pushSanitizedLines(errOut, msg);
    return errOut;
  }
}

/**
 * Build a framed interactive {@link SurfaceModal} displaying registered plugin
 * panels with panel switching (`Left`/`Right`/`Tab`) and vertical scrolling
 * (`Up`/`Down`/`PageUp`/`PageDown`).
 */
export function createPluginPanelsModal(
  listPanels: () => readonly PluginPanelDefinition[],
  initialPanelId?: string,
): SurfaceModal {
  let selectedIndex = 0;
  let scroll = 0;
  let initialized = false;

  const resolveActive = (): { readonly panels: readonly PluginPanelDefinition[]; readonly index: number } => {
    const panels = listPanels();
    if (!initialized && initialPanelId) {
      const match = panels.findIndex((panel) => safePanelId(panel) === initialPanelId);
      if (match >= 0) selectedIndex = match;
      initialized = true;
    }
    const index = panels.length > 0 ? Math.max(0, Math.min(selectedIndex, panels.length - 1)) : 0;
    selectedIndex = index;
    return { panels, index };
  };

  return {
    name: 'plugin-panels',
    handleToken(token: InputToken, host: SurfaceModalHost): void {
      if (token.type !== 'key') return;
      const key = token.logicalName ?? '';
      const { panels } = resolveActive();
      if (key === 'escape') {
        host.close(this, 'escape');
        return;
      }
      if (panels.length > 1 && (key === 'right' || key === 'tab')) {
        selectedIndex = (selectedIndex + 1) % panels.length;
        scroll = 0;
        host.onChange?.();
        return;
      }
      if (panels.length > 1 && key === 'left') {
        selectedIndex = (selectedIndex - 1 + panels.length) % panels.length;
        scroll = 0;
        host.onChange?.();
        return;
      }
      if (key === 'up') {
        scroll = Math.max(0, scroll - 1);
        host.onChange?.();
      } else if (key === 'down') {
        scroll += 1;
        host.onChange?.();
      } else if (key === 'pageup') {
        scroll = Math.max(0, scroll - 10);
        host.onChange?.();
      } else if (key === 'pagedown') {
        scroll += 10;
        host.onChange?.();
      }
    },
    render(screenWidth: number, screenHeight: number): SurfaceLayer {
      const t = activeTokens();
      const { panels, index } = resolveActive();
      const safeScreenWidth = Number.isFinite(screenWidth) ? Math.max(10, Math.floor(screenWidth)) : 80;
      const safeScreenHeight = Number.isFinite(screenHeight) ? Math.max(7, Math.floor(screenHeight)) : 24;
      const width = Math.min(84, standardModalWidth(safeScreenWidth));
      const innerWidth = modalInnerWidth(width);
      const maxBodyHeight = Math.max(4, safeScreenHeight - 8);
      const activePanel = panels[index];
      const safeActiveTitle = activePanel ? safePanelTitle(activePanel) : '';
      const title = activePanel
        ? (panels.length > 1 ? `${safeActiveTitle} (${index + 1}/${panels.length})` : safeActiveTitle)
        : 'Plugin panels';
      const rawLines = activePanel
        ? renderPluginPanelLines(activePanel, innerWidth, maxBodyHeight)
        : ['No plugin panels are currently registered.'];
      const wrapped: string[] = [];
      for (const line of rawLines) {
        if (wrapped.length >= MAX_PANEL_LINES) break;
        if (line.trim() === '') {
          wrapped.push('');
          continue;
        }
        const clamped = sliceWellFormed(line, MAX_PANEL_LINE_WIDTH);
        const bounded = clamped.length > (MAX_PANEL_LINE_WIDTH >> 1)
          ? truncateDisplay(clamped, MAX_PANEL_LINE_WIDTH)
          : clamped;
        for (const row of wrapLines(bounded, innerWidth)) {
          if (wrapped.length >= MAX_PANEL_LINES) break;
          wrapped.push(row);
        }
      }
      const footerHint = panels.length > 1
        ? '←/→ or Tab switch panel · ↑/↓ scroll · Esc close'
        : '↑/↓ scroll · Esc close';
      const frameHeight = Math.min(safeScreenHeight - 2, Math.max(8, wrapped.length + 6));
      const f = beginModal(safeScreenWidth, safeScreenHeight, { title, width, height: frameHeight, center: true });
      const capacity = Math.max(1, f.bottom - 1 - f.top);
      const maxScroll = Math.max(0, wrapped.length - capacity);
      scroll = Math.max(0, Math.min(scroll, maxScroll));
      let y = f.top;
      for (const line of wrapped.slice(scroll, scroll + capacity)) {
        f.canvas.put(f.l, y++, line, { fg: t.text });
      }
      if (f.bottom > f.top) {
        f.canvas.put(f.l, f.bottom, clipText(footerHint, innerWidth), { fg: t.textMuted });
      }
      return finishModal(f);
    },
  };
}

export interface PluginPanelCommandContext {
  readonly openPluginPanels?: ((panelId?: string) => boolean) | undefined;
  readonly listPluginPanels?: (() => readonly PluginPanelDefinition[]) | undefined;
  readonly print: (text: string) => void;
  readonly renderRequest?: (() => void) | undefined;
}

const PANEL_TERMINAL_ONLY = 'Plugin panels belong to the active terminal program.';

/**
 * `/panel` slash command shared between `goodvibes` (TUI) and `goodvibes-agent` (Agent).
 * Opens or lists declarative panels registered by plugins via `PluginAPI.registerPanel`.
 */
export function createPluginPanelCommand<Ctx extends PluginPanelCommandContext>(): DescribedCommand<Ctx> {
  return defineCommand<Ctx>({
    name: 'panel',
    title: 'Plugin panels',
    summary: 'Open or list declarative panels registered by plugins.',
    group: 'Tools',
    report: 'panel.open',
    actions: [
      {
        id: 'panel.open',
        label: 'Open a plugin panel',
        word: 'open',
        inputs: [
          {
            id: 'id',
            label: 'Panel ID',
            help: 'The identifier of the plugin panel to open.',
            kind: 'text',
            required: { default: '', defaultMeans: 'the first registered plugin panel' },
            freeTextReason: 'Plugin panel identifiers are defined by installed plugins.',
            typed: { position: 1 },
          },
        ],
        sentence: 'Open plugin panel {id} {lasts}.',
        done: 'Opened plugin panel {id} {lasts}.',
        touches: 'reads',
        lasts: 'not-a-change',
        risk: 'none',
        readsOnlyThisMachine: true,
        operator: { terminalOnly: PANEL_TERMINAL_ONLY },
        example: { id: 'status' },
        async run(values: ActionValues, ctx: Ctx) {
          const requestedId = coerceText(values.id).trim() || undefined;
          const panels = ctx.listPluginPanels?.() ?? [];
          if (panels.length === 0) {
            ctx.print('No plugin panels are registered in this session.');
            ctx.renderRequest?.();
            return;
          }
          const target = requestedId ? panels.find((panel) => safePanelId(panel) === requestedId) : panels[0];
          if (!target) {
            ctx.print(`Plugin panel "${sanitizeInlineLabel(requestedId)}" is not registered. Available panels: ${panels.map((p) => safePanelId(p)).join(', ')}.`);
            ctx.renderRequest?.();
            return;
          }
          if (ctx.openPluginPanels?.(requestedId)) {
            ctx.renderRequest?.();
            return;
          }
          const lines = renderPluginPanelLines(target, 80, 24);
          ctx.print(`[Panel: ${safePanelTitle(target)}]\n${lines.join('\n')}`);
          ctx.renderRequest?.();
        },
      },
      {
        id: 'panel.list',
        label: 'List registered plugin panels',
        word: 'list',
        inputs: [],
        sentence: 'List every declarative panel currently registered by plugins.',
        done: 'Listed registered plugin panels.',
        touches: 'reads',
        lasts: 'not-a-change',
        risk: 'none',
        readsOnlyThisMachine: true,
        operator: { terminalOnly: PANEL_TERMINAL_ONLY },
        example: {},
        async run(_values: ActionValues, ctx: Ctx) {
          const panels = ctx.listPluginPanels?.() ?? [];
          if (panels.length === 0) {
            ctx.print('No plugin panels are registered in this session.');
            ctx.renderRequest?.();
            return;
          }
          ctx.print(panels.map((panel) => `  ${safePanelId(panel)} — ${safePanelTitle(panel)}`).join('\n'));
          ctx.renderRequest?.();
        },
      },
    ],
  });
}
