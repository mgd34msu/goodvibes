import { whyNotDone, whyNotLoaded } from '@goodvibes/client-runtime';
import {
  askedCapabilities,
  loadedRowsOf,
  PANEL_TABLE_ROWS,
  panelsNow,
  panelWithRows,
  pluginLoadAction,
  pluginMessageIn,
  pluginRowIn,
  pluginStateSentence,
  programCommandSummary,
  withPluginRow,
  type PanelRowsAnswer,
  type PanelRowsRequest,
  type PluginPanelsAnswer,
  type ProgramCommands,
} from '@goodvibes/contracts';
import {
  loadedPluginText,
  summarizePluginsReloadResponse,
  type RenderedPluginPanelData,
} from '../../plugin-command.ts';
import { formatPluginNotifyLine } from '../../plugin-ui-events.ts';
import { sanitizeDisplayText } from '../ansi-sanitize.ts';
import { doneNotice, failedNotice, failure, isFailure } from '../modals/notice.ts';
import {
  extractPanelInteractiveTargets,
  filterPluginManagerItems,
  getPanelKey,
  selectedTextField,
  TRUST_TIERS,
  type PluginBundleSummaryEntry,
  type PluginManagerListItem,
  type PluginModalEntry,
  type PluginPanelModalEntry,
  type PluginStatusRow,
  type PluginTrustChoice,
} from '../modals/plugins-panels.ts';
import { followSelectedLog, handleLogKey, openLog } from '../plugin-log.ts';
import {
  showNote,
  type ActiveWorkspaceModal,
  type TuiSessionActions,
  type TuiSessionState,
} from '../tui-state.ts';
import { PRESS_AGAIN_MS } from '../keypress-guard.ts';
import { pressedInLine, typedInLine } from '../text-input-line.ts';
import { deleteLastCodePoint } from '../width.ts';
import { SAID_ELSEWHERE_MS, sayBelowChat } from '../status-notice.ts';
import { listStep, type ModalKeyEvent, type ModalNav } from './loaders.ts';

type PanelsModal = Extract<ActiveWorkspaceModal, { kind: 'panels' }>;

const entryOf = ({ tools, commands, panels, hooks, providers, channels, ...row }: PluginStatusRow): PluginModalEntry => ({
  ...row,
  toolCount: tools?.length,
  commandCount: commands?.length,
  panelCount: panels?.length,
  hookCount: hooks?.length,
  providerCount: providers?.length,
  channelCount: channels?.length,
});

/** The installed bundles with the trust they have now; what is noted at the install says "untrusted" for ever. */
async function loadBundleSummaries(tui: TuiSessionState): Promise<PluginBundleSummaryEntry[]> {
  // Only told where everything may be done
  if (tui.deps.sshActive || tui.client.getState().rights) return [];
  const res = await tui.client
    .call<{
      readonly bundles?: ReadonlyArray<{
        readonly id: string;
        readonly version: string;
        readonly kind: string;
        readonly effectiveTrustTier: string;
        readonly runtimeState?: string;
        readonly runtimeReason?: string;
        readonly grantedCapabilities?: { readonly runtime?: readonly string[] };
        readonly revokedCapabilities?: readonly string[];
      }>;
    }>('plugins.bundles.list', {});
  return (Array.isArray(res?.bundles) ? res.bundles : []).map((b) => ({
    id: b.id,
    version: b.version,
    kind: b.kind,
    trustTier: b.effectiveTrustTier,
    quarantined: b.runtimeState !== undefined ? b.runtimeState === 'quarantined' : b.effectiveTrustTier === 'untrusted',
    reason: b.runtimeReason,
    capabilities: askedCapabilities(b),
  }));
}

/** The commands `/` offers besides GoodVibes' own: those of plugins and of the session's outside program. */
export async function refreshPluginCommandsLive(
  tui: TuiSessionState,
  renderNow: () => void,
): Promise<void> {
  const { hostGen, activeSessionId } = tui;
  try {
    const [res, own] = await Promise.all([
      tui.client.getState().rights !== undefined ? undefined : tui.client
        .call<{
          readonly commands?: ReadonlyArray<{ readonly name: string; readonly pluginId?: string; readonly description?: string }>;
        }>('plugins.list', {}),
      tui.client.call<ProgramCommands>('session.commands', { sessionId: activeSessionId }).catch(() => undefined),
    ]);
    if (tui.closed || tui.hostGen !== hostGen || tui.activeSessionId !== activeSessionId) return;
    const pluginCommands = Array.isArray(res?.commands)
      ? res.commands
          .filter((c): c is { readonly name: string; readonly pluginId?: string; readonly description?: string } => typeof c?.name === 'string' && c.name.trim().length > 0)
          .map((c) => ({
            name: c.name.trim().replace(/^\/+/, ''),
            summary: typeof c.description === 'string' && c.description.trim()
              ? c.description.trim()
              : (c.pluginId ? `Plugin command (${c.pluginId})` : 'Plugin command'),
            ...(c.pluginId ? { pluginId: c.pluginId } : {}),
          }))
      : [];
    const programCommands = (own?.commands ?? []).map((command) => ({
      name: command.name,
      summary: programCommandSummary(own?.program, command),
    }));
    tui.pluginCommands = [...pluginCommands, ...programCommands];
    renderNow();
  } catch {
    if (!tui.closed && tui.hostGen === hostGen) {
      tui.pluginCommands = [];
      renderNow();
    }
  }
}

export async function loadPluginsAndBundles(tui: TuiSessionState): Promise<{
  readonly plugins: PluginModalEntry[];
  readonly bundles: PluginBundleSummaryEntry[];
  /** Why one of the two could not be read. */
  readonly problem?: string | undefined;
}> {
  const problems: string[] = [];
  const failed = (what: string) => (err: unknown): undefined => {
    problems.push(failure(whyNotLoaded(err), `${what} could not be loaded`));
  };
  const [rows, bundles] = await Promise.all([
    tui.pluginRows.read(async () => {
      const { plugins } = await tui.client
        .call<{ readonly plugins?: readonly PluginStatusRow[] }>('plugins.status', {})
        .catch(() => tui.client.call<{ readonly plugins?: readonly PluginStatusRow[] }>('plugins.list', {}));
      return plugins ?? [];
    }).catch(failed('The plugins')),
    loadBundleSummaries(tui).catch(failed('The bundles')),
  ]);
  return { plugins: (rows ?? []).map(entryOf), bundles: bundles ?? [], problem: problems[0] };
}

async function loadPanelsList(tui: TuiSessionState, before: readonly PluginPanelModalEntry[] = []): Promise<{
  readonly panels: PluginPanelModalEntry[];
  /** Why they could not be read. */
  readonly problem?: string | undefined;
}> {
  try {
    const { panels = [], stillLoading } = await tui.client.call<
      PluginPanelsAnswer<{ readonly pluginId: string; readonly panelId: string; readonly title?: string; readonly hasActions?: boolean }>
    >('plugins.listPanels', {});
    const listed = panels.map(({ pluginId, panelId, title, hasActions }): PluginPanelModalEntry => {
      const bareId = panelId.startsWith(`${pluginId}:`) ? panelId.slice(pluginId.length + 1) : panelId;
      return { pluginId, id: bareId, title: title?.trim() || bareId, hasActions: Boolean(hasActions) };
    });
    return { panels: panelsNow(before, { panels: listed, stillLoading }, getPanelKey) };
  } catch (err) {
    return { panels: [], problem: failure(whyNotLoaded(err), 'The pages of plugins could not be loaded') };
  }
}

function seedPanelFormValues(rendered: RenderedPluginPanelData | null): Record<string, string | boolean> {
  const values: Record<string, string | boolean> = {};
  const fields = rendered?.structured?.form?.fields;
  if (!Array.isArray(fields)) return values;
  for (const field of fields) {
    if (field.defaultValue !== undefined) {
      values[field.name] = field.defaultValue;
    } else if (field.kind === 'toggle') {
      values[field.name] = false;
    } else if (field.kind === 'select') {
      values[field.name] = field.options?.[0] ?? '';
    } else {
      values[field.name] = '';
    }
  }
  return values;
}

const rowsReader = ({ client }: TuiSessionState) => (request: PanelRowsRequest) =>
  client.call<PanelRowsAnswer>('plugins.panelRows', { ...request });

export function renderSelectedPluginPanel(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'panels' }>,
  preserveFormValues = false,
): void {
  const panel = wm.panels[wm.selectedPanelIndex];
  const asked = (wm.asked ?? 0) + 1;
  wm.asked = asked;
  if (!panel) {
    wm.renderedPanel = null;
    wm.loading = false;
    wm.error = undefined;
    actions.renderNow();
    return;
  }
  const hostGen = tui.hostGen;
  const panelKey = getPanelKey(panel);
  const size = tui.getSize();
  const width = Math.max(40, Math.min(200, Math.floor(size.cols * 0.6)));
  const height = Math.max(10, Math.min(80, Math.floor(size.rows * 0.7)));
  wm.loading = true;
  wm.error = undefined;
  actions.renderNow();
  const isWanted = (): boolean => !tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && wm.asked === asked;
  void tui.client
    .call<RenderedPluginPanelData>('plugins.renderPanel', { panelId: panelKey, width, height, sessionId: wm.sessionId, workspaceRoot: tui.cwd })
    .then(async (made) => {
      if (!isWanted()) return;
      const isMadeAgain = preserveFormValues && wm.renderedKey === panelKey;
      // Who has scrolled down in its table stays there
      const rendered = (isMadeAgain ? await panelWithRows(made, loadedRowsOf(wm.renderedPanel), rowsReader(tui)) : made) ?? made;
      if (!isWanted()) return;
      wm.renderedPanel = rendered;
      wm.renderedKey = panelKey;
      wm.loading = false;
      wm.error = undefined;
      if (!isMadeAgain) {
        wm.formValues = seedPanelFormValues(rendered);
        wm.scrollOffset = 0;
        wm.selectedActionIndex = 0;
        wm.formEditing = false;
        wm.activeTabId = rendered.structured?.tabs?.find((t) => t.active)?.id ?? rendered.structured?.tabs?.[0]?.id;
      } else {
        const seeded = seedPanelFormValues(rendered);
        for (const [k, v] of Object.entries(seeded)) {
          if (!Object.hasOwn(wm.formValues, k)) wm.formValues[k] = v;
        }
      }
      actions.renderNow();
    })
    .catch((err) => {
      if (!isWanted()) return;
      wm.loading = false;
      wm.error = sanitizeDisplayText(err instanceof Error ? err.message : String(err));
      actions.renderNow();
    });
}

/** So many lines before the end of what is loaded, the next rows are read. */
const LINES_AHEAD = PANEL_TABLE_ROWS / 2;

/** Scrolls the panel, and reads on in its table when the end of what is loaded comes near. */
function scrollPanel(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'panels' }>,
  lines: number,
): void {
  const { maxScroll } = wm.reach ?? { maxScroll: 0 };
  const from = Math.min(maxScroll, wm.scrollOffset);
  wm.scrollOffset = Math.max(0, Math.min(maxScroll, from + lines));
  actions.renderNow();
  if (lines > 0 && wm.reach && wm.reach.linesToMoreRows < LINES_AHEAD) loadMoreRows(tui, actions, wm);
}

function loadMoreRows(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'panels' }>,
): void {
  const panel = wm.renderedPanel;
  if (!panel || wm.isReadingOnIn === panel) return;
  const isWanted = (): boolean => !tui.closed && tui.activeWorkspaceModal === wm && wm.renderedPanel === panel;
  wm.isReadingOnIn = panel;
  void panelWithRows(panel, loadedRowsOf(panel) + PANEL_TABLE_ROWS, rowsReader(tui))
    .then((longer) => {
      if (!isWanted()) return;
      if (longer) {
        wm.renderedPanel = longer;
        actions.renderNow();
      } else renderSelectedPluginPanel(tui, actions, wm, true);
    })
    .catch((err) => {
      if (!isWanted()) return;
      wm.isReadingOnIn = undefined;
      wm.statusNotice = sanitizeDisplayText(failure(err, 'The next rows could not be read'));
      actions.renderNow();
    });
}

export async function openPluginsWorkspaceModal(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  isStaleOpen: () => boolean,
): Promise<void> {
  const data = await loadPluginsAndBundles(tui);
  if (isStaleOpen()) return;
  const wm: Extract<ActiveWorkspaceModal, { kind: 'plugins' }> = {
    kind: 'plugins',
    plugins: [...data.plugins],
    bundles: [...data.bundles],
    query: '',
    selectedIndex: 0,
    statusNotice: data.problem,
  };
  tui.activeWorkspaceModal = wm;
  followSelectedLog(tui, actions, wm);
  actions.renderNow();
}

export async function openPanelsWorkspaceModal(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  isStaleOpen: () => boolean,
): Promise<void> {
  const { panels, problem } = await loadPanelsList(tui);
  if (isStaleOpen()) return;
  const wm: Extract<ActiveWorkspaceModal, { kind: 'panels' }> = {
    kind: 'panels',
    sessionId: tui.activeSessionId,
    panels,
    selectedPanelIndex: 0,
    renderedPanel: null,
    loading: panels.length > 0,
    scrollOffset: 0,
    selectedActionIndex: 0,
    formEditing: false,
    formValues: {},
    statusNotice: problem,
  };
  tui.activeWorkspaceModal = wm;
  actions.renderNow();
  if (panels.length > 0) {
    renderSelectedPluginPanel(tui, actions, wm);
  }
}

/** A plugin and a bundle may have the same id. */
const nameOfItem = (item: PluginManagerListItem): string => {
  const { id, kind = 'plugin' } = item.entryKind === 'plugin' ? item.plugin : item.bundle;
  return `${item.entryKind} ${kind} ${id}`;
};

function showPluginRows(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'plugins' }>,
  plugins: readonly PluginModalEntry[],
  bundles: readonly PluginBundleSummaryEntry[],
): void {
  const selected = filterPluginManagerItems(wm.plugins, wm.bundles, wm.query)[wm.selectedIndex];
  wm.plugins = [...plugins];
  wm.bundles = [...bundles];
  const items = filterPluginManagerItems(wm.plugins, wm.bundles, wm.query);
  // Another one that comes or goes above the selected row moves it.
  const at = selected ? items.findIndex((item) => nameOfItem(item) === nameOfItem(selected)) : -1;
  wm.selectedIndex = at >= 0 ? at : Math.max(0, Math.min(wm.selectedIndex, items.length - 1));
  followSelectedLog(tui, actions, wm);
  actions.renderNow();
}

/** Reads the open list again. What it showed stays when that fails; the reason is the answer. */
export async function refreshActivePluginModal(
  tui: TuiSessionState,
  actions: TuiSessionActions,
): Promise<string | undefined> {
  const hostGen = tui.hostGen;
  const wm = tui.activeWorkspaceModal;
  if (!wm || tui.closed) return;
  if (wm.kind === 'plugins') {
    const data = await loadPluginsAndBundles(tui);
    if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm) return;
    if (data.problem) return data.problem;
    showPluginRows(tui, actions, wm, data.plugins, data.bundles);
    return;
  }
  if (wm.kind === 'panels') {
    const prevSelected = wm.panels[wm.selectedPanelIndex];
    const prevKey = prevSelected ? getPanelKey(prevSelected) : undefined;
    const { panels, problem } = await loadPanelsList(tui, wm.panels);
    if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm) return;
    if (problem) return problem;
    wm.panels = panels;
    if (panels.length === 0) {
      wm.selectedPanelIndex = 0;
      renderSelectedPluginPanel(tui, actions, wm);
      return;
    }
    const nextIdx = prevKey ? panels.findIndex((p) => getPanelKey(p) === prevKey) : -1;
    wm.selectedPanelIndex = nextIdx >= 0 ? nextIdx : Math.min(wm.selectedPanelIndex, panels.length - 1);
    renderSelectedPluginPanel(tui, actions, wm, nextIdx >= 0);
  }
}

/** Sets the tier that is selected; the service ties it to the installed files and starts or stops the plugin. */
function setTrust(tui: TuiSessionState, actions: TuiSessionActions, wm: Extract<ActiveWorkspaceModal, { kind: 'plugins' }>, choice: PluginTrustChoice): void {
  const { hostGen } = tui;
  const { pluginId, pluginKind: kind = 'plugin', selectedTier: tier } = choice;
  const name = `"${sanitizeDisplayText(pluginId)}"`;
  wm.confirmAction = undefined;
  if (tier === choice.currentTier) {
    actions.renderNow();
    return;
  }
  const done = tier === 'untrusted' ? `${name} is not trusted any more` : `${name} is ${tier} now`;
  wm.statusNotice = `Setting the trust of ${name}…`;
  actions.renderNow();
  void tui.client
    .call<{
      readonly plugins?: ReadonlyArray<{ readonly id: string; readonly kind?: string; readonly state: string; readonly reason?: string }>;
    }>('plugins.trust.set', { id: pluginId, kind, tier, ...(tier === 'trusted' ? { confirmed: true } : {}) })
    .then(async (res) => {
      if (tui.closed || tui.hostGen !== hostGen) return;
      await actions.refreshPluginCommands?.();
      if (tui.activeWorkspaceModal !== wm) return;
      const now = (Array.isArray(res?.plugins) ? res.plugins : [])
        .find((p) => p.id === pluginId && (p.kind ?? 'plugin') === kind);
      if (tier === 'untrusted' || !now || (now.state === 'active' && !now.reason)) wm.statusNotice = doneNotice(done);
      else if (now.state === 'active') wm.statusNotice = failedNotice(sanitizeDisplayText(`${done}. ${now.reason}`));
      else wm.statusNotice = failedNotice(`${done}, but it does not run: ${sanitizeDisplayText(now.reason ?? now.state)}`);
      await refreshActivePluginModal(tui, actions);
    })
    .catch((err) => {
      if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm) return;
      wm.statusNotice = sanitizeDisplayText(failure(err, `The trust of ${name} was not changed`));
      actions.renderNow();
    });
}

function handleTrustChoiceKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'plugins' }>,
  choice: PluginTrustChoice,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  if (nav === 'choose' || ev.name === 'return' || ev.name === 'enter') {
    tui.onePress.spend();
    setTrust(tui, actions, wm, choice);
    return;
  }
  const step = nav === 'move-up' || ev.name === 'up' ? -1 : nav === 'move-down' || ev.name === 'down' ? 1 : 0;
  if (step === 0) return;
  const at = TRUST_TIERS.indexOf(choice.selectedTier);
  const next = TRUST_TIERS[(at + step + TRUST_TIERS.length) % TRUST_TIERS.length];
  if (next) wm.confirmAction = { ...choice, selectedTier: next };
  actions.renderNow();
}

export function handlePluginsModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'plugins' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  if (wm.log?.isOpen) {
    handleLogKey(tui, actions, wm.log, ev, nav);
    return;
  }
  handlePluginListKey(tui, actions, wm, ev, nav);
  followSelectedLog(tui, actions, wm);
}

/** Loads one that was stopped. */
function loadPlugin(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'plugins' }>,
  { id, kind = 'plugin' }: PluginModalEntry,
): void {
  const { hostGen } = tui;
  const isGone = (): boolean => tui.closed || tui.hostGen !== hostGen;
  wm.statusNotice = `Loading "${sanitizeDisplayText(id)}"…`;
  void tui.client
    .call<Record<string, unknown>>('plugins.reload', { id: `${kind}:${id}` })
    .then(async (res) => {
      if (isGone()) return;
      await actions.refreshPluginCommands?.();
      if (isGone() || tui.activeWorkspaceModal !== wm) return;
      const { isWhole, text } = loadedPluginText(res, `${kind}:${id}`, id);
      wm.statusNotice = isWhole ? doneNotice(text) : failedNotice(text);
      await refreshActivePluginModal(tui, actions);
    })
    .catch((err) => {
      if (isGone() || tui.activeWorkspaceModal !== wm) return;
      wm.statusNotice = sanitizeDisplayText(failure(err, 'Loading failed'));
      actions.renderNow();
    });
}

function handlePluginListKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'plugins' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  const items = filterPluginManagerItems(wm.plugins, wm.bundles, wm.query);
  const clamped = items.length > 0 ? Math.max(0, Math.min(items.length - 1, wm.selectedIndex)) : 0;
  const focused = items[clamped];
  // What failed is told until the next key.
  if (isFailure(wm.statusNotice)) wm.statusNotice = undefined;

  if (wm.confirmAction?.kind === 'trust') {
    handleTrustChoiceKey(tui, actions, wm, wm.confirmAction, ev, nav);
    return;
  }
  if (wm.confirmAction) {
    const pending = wm.confirmAction;
    if (ev.name === 'return' || ev.name === 'enter' || (!ev.ctrl && !ev.alt && ev.char?.toLowerCase() === 'y')) {
      wm.confirmAction = undefined;
      tui.onePress.spend();
      const hostGen = tui.hostGen;
      wm.statusNotice = `Stopping "${sanitizeDisplayText(pending.pluginId)}"…`;
      actions.renderNow();
      void tui.client
        .call<Record<string, unknown>>('plugins.unload', { id: `${pending.pluginKind ?? 'plugin'}:${pending.pluginId}` })
        .then(async () => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          await actions.refreshPluginCommands?.();
          if (tui.activeWorkspaceModal === wm) {
            wm.statusNotice = doneNotice(`Stopped "${sanitizeDisplayText(pending.pluginId)}". Ctrl+D loads it again.`);
            await refreshActivePluginModal(tui, actions);
          }
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm) return;
          wm.statusNotice = sanitizeDisplayText(failure(err, `"${pending.pluginId}" could not be stopped`));
          actions.renderNow();
        });
      return;
    }
    if (!ev.ctrl && !ev.alt && ev.char?.toLowerCase() === 'n') {
      wm.confirmAction = undefined;
      wm.statusNotice = undefined;
      actions.renderNow();
    }
    return;
  }

  if (ev.name === 'pageup' || ev.name === 'home') {
    wm.selectedIndex = Math.max(0, clamped - listStep(ev));
    actions.renderNow();
    return;
  }
  if (ev.name === 'pagedown' || ev.name === 'end') {
    wm.selectedIndex = Math.min(Math.max(0, items.length - 1), clamped + listStep(ev));
    actions.renderNow();
    return;
  }
  if (nav === 'move-up' || ev.name === 'up') {
    if (items.length > 0) wm.selectedIndex = (clamped - 1 + items.length) % items.length;
    actions.renderNow();
    return;
  }
  if (nav === 'move-down' || ev.name === 'down') {
    if (items.length > 0) wm.selectedIndex = (clamped + 1) % items.length;
    actions.renderNow();
    return;
  }
  if (nav === 'choose' || ev.name === 'return' || ev.name === 'enter') {
    if (wm.log) openLog(actions, wm.log);
    return;
  }
  if (ev.ctrl && ev.name === 'u') {
    wm.query = '';
    wm.selectedIndex = 0;
    actions.renderNow();
    return;
  }
  if (ev.ctrl && ev.name === 'r') {
    const hostGen = tui.hostGen;
    wm.statusNotice = 'Loading the plugins again…';
    actions.renderNow();
    void tui.client
      .call<Record<string, unknown>>('plugins.reload', {})
      .then(async (res) => {
        if (tui.closed || tui.hostGen !== hostGen) return;
        const summary = summarizePluginsReloadResponse(res);
        await actions.refreshPluginCommands?.();
        if (tui.activeWorkspaceModal !== wm) return;
        const failed = [
          summary.failedCount === 1 ? 'One plugin could not be loaded. It says why.' : summary.failedCount > 0 ? `${summary.failedCount} plugins could not be loaded. Each says why.` : '',
          summary.newerDown,
        ].filter(Boolean).join(' ');
        wm.statusNotice = failed ? failedNotice(failed) : doneNotice('Loaded the plugins again');
        const problem = await refreshActivePluginModal(tui, actions);
        if (!problem || tui.closed || tui.activeWorkspaceModal !== wm) return;
        wm.statusNotice = problem;
        actions.renderNow();
      })
      .catch((err) => {
        if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm) return;
        wm.statusNotice = sanitizeDisplayText(failure(whyNotLoaded(err), 'The plugins could not be loaded again'));
        actions.renderNow();
      });
    return;
  }
  if (ev.ctrl && ev.name === 'd') {
    const plugin = focused?.entryKind === 'plugin' ? focused.plugin : undefined;
    const action = plugin && pluginLoadAction(plugin.state);
    if (!plugin) {
      wm.statusNotice = 'Select a plugin first. A bundle by itself does not run.';
    } else if (action === 'load') {
      loadPlugin(tui, actions, wm, plugin);
    } else if (action === 'stop') {
      wm.confirmAction = { kind: 'unload', pluginId: plugin.id, pluginKind: plugin.kind };
    } else {
      wm.statusNotice = sanitizeDisplayText(pluginStateSentence(plugin.name || plugin.id, plugin.state, plugin.reason));
    }
    actions.renderNow();
    return;
  }
  if (ev.ctrl && ev.name === 't') {
    if (focused) {
      const target = focused.entryKind === 'plugin' ? focused.plugin : focused.bundle;
      const currentTier = TRUST_TIERS.find((tier) => tier === target.trustTier) ?? 'untrusted';
      wm.confirmAction = {
        kind: 'trust',
        pluginId: target.id,
        ...(target.kind ? { pluginKind: target.kind } : {}),
        currentTier,
        selectedTier: currentTier,
      };
    } else {
      wm.statusNotice = 'Select a plugin first.';
    }
    actions.renderNow();
    return;
  }
  if (ev.ctrl && ev.name === 'p') {
    void actions.openWorkspaceModal('panels');
    return;
  }
  if (ev.name === 'backspace') {
    wm.query = deleteLastCodePoint(wm.query);
    wm.selectedIndex = 0;
    actions.renderNow();
    return;
  }
  if (ev.char && !ev.ctrl && !ev.alt) {
    wm.query += ev.char;
    wm.selectedIndex = 0;
    actions.renderNow();
  }
}

/** What the plugin says about what it did, in its own words. */
function pluginSaid({ message, result }: Record<string, unknown>): string | undefined {
  const said = [message, result].find((text): text is string => typeof text === 'string' && text.trim() !== '');
  return said === undefined ? undefined : sanitizeDisplayText(said.trim());
}

/** Changes the text field that takes what is typed, if it is one that is selected. */
function changeText(actions: Pick<TuiSessionActions, 'renderNow'>, wm: PanelsModal, change: (text: string) => string): boolean {
  const name = selectedTextField(wm.renderedPanel, wm.selectedActionIndex);
  if (name === undefined) return false;
  const before = wm.formValues[name];
  wm.formEditing = true;
  wm.formValues[name] = change(typeof before === 'string' ? before : '');
  actions.renderNow();
  return true;
}

export const typeInPanel = (actions: Pick<TuiSessionActions, 'renderNow'>, wm: PanelsModal, text: string): boolean =>
  changeText(actions, wm, typedInLine(wm, text));

/** What was pressed on the pages of plugins and isn't done yet. */
const running = new WeakMap<TuiSessionState, Set<string>>();

function invokePanelActionAndRefresh(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: PanelsModal,
  panelKey: string,
  actionId: string,
  payload?: unknown,
): void {
  const hostGen = tui.hostGen;
  const pressed = `${hostGen}:${wm.sessionId}:${panelKey}:${actionId}`;
  const pressedBefore = running.get(tui) ?? new Set();
  running.set(tui, pressedBefore);
  if (pressedBefore.has(pressed)) {
    wm.statusNotice = 'The plugin is working on this.';
    actions.renderNow();
    return;
  }
  pressedBefore.add(pressed);
  wm.statusNotice = 'Waiting for the plugin…';
  actions.renderNow();
  void tui.client
    .call<Record<string, unknown>>('plugins.invokePanelAction', {
      panelId: panelKey,
      actionId,
      sessionId: wm.sessionId,
      workspaceRoot: tui.cwd,
      ...(payload !== undefined ? { payload } : {}),
    })
    .then((res) => {
      if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm) return;
      wm.statusNotice = doneNotice(pluginSaid(res) ?? 'Done');
      renderSelectedPluginPanel(tui, actions, wm, true);
    })
    .catch((err) => {
      if (tui.closed || tui.hostGen !== hostGen) return;
      if (tui.activeWorkspaceModal !== wm) {
        const page = wm.panels.find((panel) => getPanelKey(panel) === panelKey);
        sayBelowChat(tui, actions.renderNow, sanitizeDisplayText(whyNotDone(`${page?.title || page?.id || 'The page of a plugin'}: it did not work`, err)), SAID_ELSEWHERE_MS);
        return;
      }
      wm.statusNotice = sanitizeDisplayText(failure(err, 'It did not work'));
      actions.renderNow();
    })
    .finally(() => pressedBefore.delete(pressed));
}

/** Presses a button of the page. One that the plugin calls dangerous is asked about first, as in the web app. */
function pressPanelButton(tui: TuiSessionState, actions: TuiSessionActions, wm: PanelsModal, panelKey: string, actionId: string): void {
  const button = wm.renderedPanel?.structured?.actions?.find(({ id }) => id === actionId);
  if (button?.style !== 'danger') {
    invokePanelActionAndRefresh(tui, actions, wm, panelKey, actionId);
    return;
  }
  wm.pressedDanger = { panelKey, actionId, label: button.label };
  // The next press of the same key answers the question, a key that is held down doesn't.
  tui.onePress.spend(PRESS_AGAIN_MS);
  actions.renderNow();
}

function answerDanger(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: PanelsModal,
  { panelKey, actionId }: NonNullable<PanelsModal['pressedDanger']>,
  ev: ModalKeyEvent,
): void {
  const letter = ev.ctrl || ev.alt ? undefined : ev.char?.toLowerCase();
  if (ev.name === 'return' || ev.name === 'enter' || letter === 'y') {
    wm.pressedDanger = undefined;
    tui.onePress.spend();
    invokePanelActionAndRefresh(tui, actions, wm, panelKey, actionId);
  } else if (letter === 'n') {
    wm.pressedDanger = undefined;
    actions.renderNow();
  }
}

export function handlePanelsModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'panels' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  if (wm.pressedDanger) {
    answerDanger(tui, actions, wm, wm.pressedDanger, ev);
    return;
  }
  const targets = extractPanelInteractiveTargets(wm.renderedPanel);
  const clampedTargetIdx = targets.length > 0
    ? Math.max(0, Math.min(targets.length - 1, wm.selectedActionIndex))
    : 0;
  const focusedTarget = targets[clampedTargetIdx];

  if (wm.formEditing) {
    if (ev.name === 'return' || ev.name === 'enter') {
      wm.formEditing = false;
      actions.renderNow();
      return;
    }
    const press = pressedInLine(wm, ev);
    if (press) changeText(actions, wm, press);
    return;
  }

  if ((ev.name === 'home' || ev.name === 'end') && wm.panels.length > 1) {
    wm.selectedPanelIndex = ev.name === 'home' ? 0 : wm.panels.length - 1;
    renderSelectedPluginPanel(tui, actions, wm);
    return;
  }
  if (nav === 'move-up' || ev.name === 'up') {
    if (wm.panels.length > 1) {
      wm.selectedPanelIndex = (wm.selectedPanelIndex - 1 + wm.panels.length) % wm.panels.length;
      renderSelectedPluginPanel(tui, actions, wm);
    } else scrollPanel(tui, actions, wm, -1);
    return;
  }
  if (nav === 'move-down' || ev.name === 'down') {
    if (wm.panels.length > 1) {
      wm.selectedPanelIndex = (wm.selectedPanelIndex + 1) % wm.panels.length;
      renderSelectedPluginPanel(tui, actions, wm);
    } else scrollPanel(tui, actions, wm, 1);
    return;
  }
  if (ev.name === 'pageup' || ev.name === 'pagedown') {
    const page = Math.max(1, (wm.reach?.room ?? 1) - 1);
    scrollPanel(tui, actions, wm, ev.name === 'pageup' ? -page : page);
    return;
  }
  if (ev.name === 'tab') {
    if (targets.length > 0) {
      wm.selectedActionIndex = ev.shift
        ? (clampedTargetIdx - 1 + targets.length) % targets.length
        : (clampedTargetIdx + 1) % targets.length;
      actions.renderNow();
    }
    return;
  }
  if (ev.ctrl && ev.name === 'r') {
    renderSelectedPluginPanel(tui, actions, wm, true);
    return;
  }

  const activePanel = wm.panels[wm.selectedPanelIndex];
  const panelKey = activePanel ? getPanelKey(activePanel) : undefined;
  const formFields = wm.renderedPanel?.structured?.form?.fields ?? [];

  if (ev.name === 'left' || ev.name === 'right') {
    if (focusedTarget?.kind === 'form-field' && focusedTarget.fieldIndex !== undefined) {
      const field = formFields[focusedTarget.fieldIndex];
      if (field?.kind === 'select' && field.options && field.options.length > 0) {
        const cur = String(wm.formValues[field.name] ?? field.options[0] ?? '');
        const idx = Math.max(0, field.options.indexOf(cur));
        const delta = ev.name === 'left' ? -1 : 1;
        wm.formValues[field.name] = field.options[(idx + delta + field.options.length) % field.options.length]!;
        actions.renderNow();
        return;
      }
      if (field?.kind === 'toggle') {
        wm.formValues[field.name] = !Boolean(wm.formValues[field.name]);
        actions.renderNow();
        return;
      }
    }
    scrollPanel(tui, actions, wm, ev.name === 'left' ? -2 : 2);
    return;
  }

  if (ev.name === 'backspace' && changeText(actions, wm, (text) => pressedInLine(wm, ev)?.(text) ?? text)) return;
  if (ev.char && !ev.ctrl && !ev.alt && ev.name !== 'return' && ev.name !== 'enter' && typeInPanel(actions, wm, ev.char)) return;
  if (ev.name === 'space' && focusedTarget?.kind === 'form-field' && focusedTarget.fieldIndex !== undefined) {
    const field = formFields[focusedTarget.fieldIndex];
    if (field?.kind === 'toggle') {
      wm.formValues[field.name] = !Boolean(wm.formValues[field.name]);
      actions.renderNow();
    } else if (field?.kind === 'select' && field.options && field.options.length > 0) {
      const cur = String(wm.formValues[field.name] ?? field.options[0] ?? '');
      const idx = Math.max(0, field.options.indexOf(cur));
      wm.formValues[field.name] = field.options[(idx + 1) % field.options.length]!;
      actions.renderNow();
    }
    return;
  }

  if (ev.name === 'return' || ev.name === 'enter') {
    if (!focusedTarget || !panelKey) return;
    if (focusedTarget.kind === 'form-field' && focusedTarget.fieldIndex !== undefined) {
      const field = formFields[focusedTarget.fieldIndex];
      if (field?.kind === 'toggle') {
        wm.formValues[field.name] = !Boolean(wm.formValues[field.name]);
      } else if (field?.kind === 'select' && field.options && field.options.length > 0) {
        const cur = String(wm.formValues[field.name] ?? field.options[0] ?? '');
        const idx = Math.max(0, field.options.indexOf(cur));
        wm.formValues[field.name] = field.options[(idx + 1) % field.options.length]!;
      } else {
        wm.formEditing = true;
      }
      actions.renderNow();
      return;
    }
    if (focusedTarget.kind === 'tab') {
      wm.activeTabId = focusedTarget.id;
      invokePanelActionAndRefresh(tui, actions, wm, panelKey, focusedTarget.id, { tabId: focusedTarget.id });
      return;
    }
    if (focusedTarget.kind === 'form-submit') {
      invokePanelActionAndRefresh(tui, actions, wm, panelKey, focusedTarget.id, { ...wm.formValues });
      return;
    }
    if (focusedTarget.kind === 'action') pressPanelButton(tui, actions, wm, panelKey, focusedTarget.id);
    return;
  }

  if (!ev.ctrl && !ev.alt && ev.char && /^[1-9]$/.test(ev.char) && panelKey) {
    const idx = Number.parseInt(ev.char, 10) - 1;
    const action = wm.renderedPanel?.structured?.actions?.[idx];
    if (action) pressPanelButton(tui, actions, wm, panelKey, action.id);
  }
}

export function handlePluginsPanelsMouseHit(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  hitId: string,
): boolean {
  if (hitId.startsWith('trust:') && tui.activeWorkspaceModal?.kind === 'plugins') {
    const choice = tui.activeWorkspaceModal.confirmAction;
    const clicked = TRUST_TIERS.find((tier) => hitId === `trust:${tier}`);
    if (clicked && choice?.kind === 'trust') setTrust(tui, actions, tui.activeWorkspaceModal, { ...choice, selectedTier: clicked });
    return true;
  }
  if (hitId.startsWith('plugin:') && tui.activeWorkspaceModal?.kind === 'plugins') {
    const idx = Number.parseInt(hitId.slice('plugin:'.length), 10);
    if (Number.isFinite(idx) && idx >= 0) {
      if (tui.activeWorkspaceModal.confirmAction?.kind === 'trust') tui.activeWorkspaceModal.confirmAction = undefined;
      tui.activeWorkspaceModal.selectedIndex = idx;
      followSelectedLog(tui, actions, tui.activeWorkspaceModal);
      actions.renderNow();
    }
    return true;
  }
  if (hitId.startsWith('panel:') && tui.activeWorkspaceModal?.kind === 'panels') {
    const idx = Number.parseInt(hitId.slice('panel:'.length), 10);
    if (Number.isFinite(idx) && idx >= 0 && idx < tui.activeWorkspaceModal.panels.length) {
      tui.activeWorkspaceModal.selectedPanelIndex = idx;
      tui.activeWorkspaceModal.pressedDanger = undefined;
      renderSelectedPluginPanel(tui, actions, tui.activeWorkspaceModal);
    }
    return true;
  }
  return false;
}

/** When a plugin changed or says something. What plugins ask and show is in the client's state. */
export function handlePluginDaemonEvent(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  event: { readonly type: string },
  noteId?: string,
): boolean {
  const row = pluginRowIn<PluginStatusRow>(event);
  if (row && row !== 'read') {
    tui.pluginRows.tell(row);
    const wm = tui.activeWorkspaceModal;
    if (wm?.kind === 'plugins') {
      showPluginRows(tui, actions, wm, withPluginRow(wm.plugins, entryOf(row)), wm.bundles.map((bundle) => (
        bundle.id === row.id && bundle.kind === (row.kind ?? 'plugin')
          ? { ...bundle, quarantined: row.state === 'quarantined', reason: row.reason }
          : bundle
      )));
    }
    return true;
  }
  if (event.type === 'plugin.changed') {
    void actions.refreshPluginCommands?.();
    void actions.refreshOpenModelList?.();
    if (row === 'read' || tui.activeWorkspaceModal?.kind !== 'plugins') void refreshActivePluginModal(tui, actions);
    actions.renderNow();
    return true;
  }

  const said = pluginMessageIn(event);
  if (!said) return false;
  const line = formatPluginNotifyLine(said);
  showNote(tui, line, said.level === 'error', noteId);
  actions.setTransientStatus(line);
  actions.renderNow();
  return true;
}
