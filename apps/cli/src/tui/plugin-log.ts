/** The log of the plugin that is selected in the plugins screen: reading it, and moving through it on its page. */
import { followPluginLog } from '@goodvibes/client-runtime';
import { NOTHING_SHOWN, pluginLogName, type PluginLog } from '@goodvibes/contracts';
import type { ModalKeyEvent, ModalNav } from './modal-keys/loaders.ts';
import { logRowsOf, longestScrollBack, measureLogPage, type PluginLogView } from './modals/plugin-log.ts';
import { filterPluginManagerItems } from './modals/plugins-panels.ts';
import type { ActiveWorkspaceModal, TuiSessionActions, TuiSessionState } from './tui-state.ts';

type PluginsScreen = Extract<ActiveWorkspaceModal, { kind: 'plugins' }>;

function selectedOne({ plugins, bundles, query, selectedIndex }: PluginsScreen): { readonly id: string; readonly kind?: string | undefined } | undefined {
  const items = filterPluginManagerItems(plugins, bundles, query);
  const item = items[Math.max(0, Math.min(items.length - 1, selectedIndex))];
  return item?.entryKind === 'plugin' ? item.plugin : item?.bundle;
}

/** Keeps the shown rows where they are when lines come after them. */
function scrollBackAfter(view: PluginLogView, next: PluginLog, width: number): number {
  const { log, scrollBack } = view;
  if (scrollBack === 0 || !log) return 0;
  const seen = log.dropped + log.lines.length;
  const isAnotherRun = next.dropped + next.lines.length < seen;
  return isAnotherRun ? 0 : scrollBack + logRowsOf(next.lines.slice(Math.max(0, seen - next.dropped)), width).length;
}

/** Reads the log of the selected row, and again whenever it goes on, for as long as that row is selected. */
export function followSelectedLog(tui: TuiSessionState, actions: TuiSessionActions, screen: PluginsScreen): void {
  if (screen.log?.isOpen) return;
  const selected = selectedOne(screen);
  if (!selected) {
    screen.log = undefined;
    return;
  }
  const { id: pluginId, kind } = selected;
  if (screen.log && pluginLogName(screen.log.pluginId, screen.log.kind) === pluginLogName(pluginId, kind)) return;
  const { client, hostGen } = tui;
  const view: PluginLogView = { pluginId, kind, isOpen: false, scrollBack: 0 };
  screen.log = view;
  followPluginLog(client, (method, params, options) => client.call(method, params, options), {
    pluginId,
    kind,
    isGone: () => tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== screen || screen.log !== view,
    onLog: (log) => {
      const { cols, rows } = tui.getSize();
      view.scrollBack = scrollBackAfter(view, log, measureLogPage(cols, rows).width);
      view.log = log;
      view.problem = undefined;
      actions.renderNow();
    },
    onProblem: (message) => {
      view.problem = message;
      actions.renderNow();
    },
  });
}

export function openLog(actions: TuiSessionActions, view: PluginLogView): void {
  view.isOpen = true;
  view.scrollBack = 0;
  actions.renderNow();
}

export function closeLog(tui: TuiSessionState, actions: TuiSessionActions, screen: PluginsScreen): void {
  if (screen.log) screen.log.isOpen = false;
  followSelectedLog(tui, actions, screen);
  actions.renderNow();
}

export function handleLogKey(tui: TuiSessionState, actions: TuiSessionActions, view: PluginLogView, { name }: ModalKeyEvent, nav: ModalNav): void {
  const { cols, rows } = tui.getSize();
  const longest = longestScrollBack(view, tui.client.getState().pluginScreen ?? NOTHING_SHOWN, cols, rows);
  const page = Math.max(1, measureLogPage(cols, rows).room - 1);
  const step = name === 'home'
    ? longest
    : name === 'end'
      ? -longest
      : name === 'pageup'
        ? page
        : name === 'pagedown' ? -page : nav === 'move-up' || name === 'up' ? 1 : nav === 'move-down' || name === 'down' ? -1 : 0;
  if (step === 0) return;
  view.scrollBack = Math.max(0, Math.min(longest, Math.min(longest, view.scrollBack) + step));
  actions.renderNow();
}
