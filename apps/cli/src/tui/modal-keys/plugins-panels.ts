import { whyNotDone, whyNotLoaded } from '@goodvibes/client-runtime';
import {
  loadedRowsOf,
  PANEL_TABLE_ROWS,
  panelWithRows,
  pluginLoadAction,
  pluginStateSentence,
  programCommandSummary,
  type PanelRowsAnswer,
  type PanelRowsRequest,
  type ProgramCommands,
} from '@goodvibes/contracts';
import {
  extractPluginPanelsFromList,
  loadedPluginText,
  summarizePluginsReloadResponse,
  type RenderedPluginPanelData,
} from '../../plugin-command.ts';
import {
  formatPluginNotifyLine,
  formatPluginPromptLines,
  parsePluginChangedEvent,
  parsePluginNotifyEvent,
  parsePluginPromptEvent,
} from '../../plugin-ui-events.ts';
import { sanitizeDisplayText } from '../ansi-sanitize.ts';
import { doneNotice, failedNotice, failure, isFailure } from '../modals/notice.ts';
import {
  extractPanelInteractiveTargets,
  filterPluginManagerItems,
  getPanelKey,
  TRUST_TIERS,
  type PluginBundleSummaryEntry,
  type PluginModalEntry,
  type PluginPanelModalEntry,
  type PluginTrustChoice,
} from '../modals/plugins-panels.ts';
import { followSelectedLog, handleLogKey, openLog } from '../plugin-log.ts';
import {
  appendTextToTranscript,
  showNote,
  type ActiveWorkspaceModal,
  type TuiSessionActions,
  type TuiSessionState,
} from '../tui-state.ts';
import { deleteLastCodePoint } from '../width.ts';
import { SAID_ELSEWHERE_MS, sayBelowChat } from '../below-chat.ts';
import { listStep, type ModalKeyEvent, type ModalNav } from './loaders.ts';

type PanelsModal = Extract<ActiveWorkspaceModal, { kind: 'panels' }>;

const MAX_PLUGIN_STATUS_SLOTS = 16;
const MAX_PLUGIN_WIDGET_SLOTS = 8;

function parsePluginsStatusPayload(res: Record<string, unknown> | null | undefined): PluginModalEntry[] {
  const rawPlugins = res && Array.isArray(res['plugins']) ? (res['plugins'] as unknown[]) : [];
  const surfaces = res && typeof res['surfaces'] === 'object' && res['surfaces'] !== null
    ? (res['surfaces'] as Record<string, unknown>)
    : undefined;
  const countByPlugin = (field: string): Map<string, number> => {
    const counts = new Map<string, number>();
    const arr = surfaces && Array.isArray(surfaces[field]) ? (surfaces[field] as unknown[]) : [];
    for (const item of arr) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const pid = (item as Record<string, unknown>)['pluginId'];
      if (typeof pid === 'string' && pid.trim()) {
        counts.set(pid.trim(), (counts.get(pid.trim()) ?? 0) + 1);
      }
    }
    return counts;
  };
  const toolCounts = countByPlugin('tools');
  const cmdCounts = countByPlugin('commands');
  const panelCounts = countByPlugin('panels');
  const hookCounts = countByPlugin('hooks');
  const providerCounts = countByPlugin('providers');
  const channelCounts = countByPlugin('channels');

  const out: PluginModalEntry[] = [];
  for (const item of rawPlugins) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec['id'] === 'string' && rec['id'].trim()
      ? rec['id'].trim()
      : typeof rec['name'] === 'string' && rec['name'].trim()
        ? rec['name'].trim()
        : '';
    if (!id) continue;
    const name = typeof rec['name'] === 'string' && rec['name'].trim() ? rec['name'].trim() : id;
    const version = typeof rec['version'] === 'string' && rec['version'].trim() ? rec['version'].trim() : undefined;
    const state = typeof rec['state'] === 'string' && rec['state'].trim()
      ? rec['state'].trim()
      : typeof rec['status'] === 'string' && rec['status'].trim()
        ? rec['status'].trim()
        : 'loaded';
    const trustTier = typeof rec['trustTier'] === 'string' && rec['trustTier'].trim()
      ? rec['trustTier'].trim()
      : 'untrusted';
    const reason = typeof rec['reason'] === 'string' && rec['reason'].trim() ? rec['reason'].trim() : undefined;
    const capabilities = Array.isArray(rec['capabilities'])
      ? rec['capabilities'].filter((c): c is string => typeof c === 'string')
      : undefined;
    out.push({
      id,
      ...(typeof rec['kind'] === 'string' ? { kind: rec['kind'] } : {}),
      name,
      ...(version ? { version } : {}),
      state,
      trustTier,
      ...(reason ? { reason } : {}),
      ...(rec['olderRuns'] === true ? { olderRuns: true } : {}),
      toolCount: toolCounts.get(id) ?? 0,
      commandCount: cmdCounts.get(id) ?? 0,
      panelCount: panelCounts.get(id) ?? 0,
      hookCount: hookCounts.get(id) ?? 0,
      providerCount: providerCounts.get(id) ?? 0,
      channelCount: channelCounts.get(id) ?? 0,
      ...(capabilities ? { capabilities } : {}),
    });
  }
  return out;
}

/** The installed bundles with the trust they have now; what is noted at the install says "untrusted" for ever. */
async function loadBundleSummaries(tui: TuiSessionState): Promise<PluginBundleSummaryEntry[]> {
  if (tui.deps.sshActive) return [];
  const res = await tui.client
    .call<{
      readonly bundles?: ReadonlyArray<{
        readonly id: string;
        readonly version: string;
        readonly kind: string;
        readonly effectiveTrustTier: string;
        readonly runtimeState?: string;
        readonly runtimeReason?: string;
      }>;
    }>('plugins.bundles.list', {})
    .catch(() => null);
  return (Array.isArray(res?.bundles) ? res.bundles : []).map((b) => ({
    id: b.id,
    version: b.version,
    kind: b.kind,
    trustTier: b.effectiveTrustTier,
    quarantined: b.runtimeState !== undefined ? b.runtimeState === 'quarantined' : b.effectiveTrustTier === 'untrusted',
    reason: b.runtimeReason,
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
  /** Why the plugins could not be read. */
  readonly problem?: string | undefined;
}> {
  let problem: string | undefined;
  const [statusRes, bundles] = await Promise.all([
    tui.client
      .call<Record<string, unknown>>('plugins.status', {})
      .catch(() => tui.client.call<Record<string, unknown>>('plugins.list', {}))
      .catch((err: unknown) => {
        problem = failure(whyNotLoaded(err), 'The plugins could not be loaded');
        return null;
      }),
    loadBundleSummaries(tui),
  ]);
  return { plugins: parsePluginsStatusPayload(statusRes), bundles, problem };
}

export async function loadPanelsList(tui: TuiSessionState): Promise<PluginPanelModalEntry[]> {
  try {
    const res = await tui.client.call<{
      readonly panels?: ReadonlyArray<{
        readonly pluginId?: string;
        readonly panelId?: string;
        readonly id?: string;
        readonly title?: string;
        readonly hasActions?: boolean;
      }>;
    }>('plugins.listPanels', {});
    if (Array.isArray(res?.panels)) {
      const out: PluginPanelModalEntry[] = [];
      for (const p of res.panels) {
        const id = (p.panelId ?? p.id ?? '').trim();
        if (!id) continue;
        const pluginId = (p.pluginId ?? '').trim();
        const bareId = pluginId && id.startsWith(`${pluginId}:`) ? id.slice(pluginId.length + 1) : id;
        out.push({
          pluginId,
          id: bareId,
          title: (p.title ?? bareId).trim() || bareId,
          hasActions: Boolean(p.hasActions),
        });
      }
      return out;
    }
  } catch {
    // Fall back to `plugins.list` when daemon does not expose `plugins.listPanels`
  }
  const listRes = await tui.client.call<Record<string, unknown>>('plugins.list', {}).catch(() => null);
  return extractPluginPanelsFromList(listRes);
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
    .call<RenderedPluginPanelData>('plugins.renderPanel', { panelId: panelKey, width, height })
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
  const panels = await loadPanelsList(tui);
  if (isStaleOpen()) return;
  const wm: Extract<ActiveWorkspaceModal, { kind: 'panels' }> = {
    kind: 'panels',
    panels,
    selectedPanelIndex: 0,
    renderedPanel: null,
    loading: panels.length > 0,
    scrollOffset: 0,
    selectedActionIndex: 0,
    formEditing: false,
    formValues: {},
  };
  tui.activeWorkspaceModal = wm;
  actions.renderNow();
  if (panels.length > 0) {
    renderSelectedPluginPanel(tui, actions, wm);
  }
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
    wm.plugins = [...data.plugins];
    wm.bundles = [...data.bundles];
    const items = filterPluginManagerItems(wm.plugins, wm.bundles, wm.query);
    if (items.length === 0) wm.selectedIndex = 0;
    else if (wm.selectedIndex >= items.length) wm.selectedIndex = items.length - 1;
    followSelectedLog(tui, actions, wm);
    actions.renderNow();
    return;
  }
  if (wm.kind === 'panels') {
    const prevSelected = wm.panels[wm.selectedPanelIndex];
    const prevKey = prevSelected ? getPanelKey(prevSelected) : undefined;
    const panels = await loadPanelsList(tui);
    if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm) return;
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
  const at = TRUST_TIERS.findIndex(({ tier }) => tier === choice.selectedTier);
  const next = TRUST_TIERS[(at + step + TRUST_TIERS.length) % TRUST_TIERS.length];
  if (next) wm.confirmAction = { ...choice, selectedTier: next.tier };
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
        wm.statusNotice = summary.failedCount > 0
          ? failedNotice(summary.failedCount === 1 ? 'One plugin could not be loaded. It says why.' : `${summary.failedCount} plugins could not be loaded. Each says why.`)
          : doneNotice('Loaded the plugins again');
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
    const action = plugin && pluginLoadAction(plugin);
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
      const currentTier = TRUST_TIERS.find(({ tier }) => tier === target.trustTier)?.tier ?? 'untrusted';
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

/** The text field that takes what is typed. */
function selectedText(wm: PanelsModal): string | undefined {
  const targets = extractPanelInteractiveTargets(wm.renderedPanel);
  const target = targets[Math.max(0, Math.min(targets.length - 1, wm.selectedActionIndex))];
  if (target?.kind !== 'form-field' || target.fieldIndex === undefined) return undefined;
  const field = wm.renderedPanel?.structured?.form?.fields[target.fieldIndex];
  return field && field.kind !== 'toggle' && field.kind !== 'select' ? target.id : undefined;
}

function changeText(actions: Pick<TuiSessionActions, 'renderNow'>, wm: PanelsModal, change: (text: string) => string): boolean {
  const name = selectedText(wm);
  if (name === undefined) return false;
  const before = wm.formValues[name];
  wm.formEditing = true;
  wm.formValues[name] = change(typeof before === 'string' ? before : '');
  actions.renderNow();
  return true;
}

export const typeInPanel = (actions: Pick<TuiSessionActions, 'renderNow'>, wm: PanelsModal, text: string): boolean =>
  changeText(actions, wm, (before) => before + text);

/** The pages whose plugin is still doing what was pressed last. */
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
  const page = `${hostGen}:${panelKey}`;
  const pages = running.get(tui) ?? new Set();
  running.set(tui, pages);
  if (pages.has(page)) {
    wm.statusNotice = 'The plugin still works on what you pressed before.';
    actions.renderNow();
    return;
  }
  pages.add(page);
  wm.statusNotice = 'Waiting for the plugin…';
  actions.renderNow();
  void tui.client
    .call<Record<string, unknown>>('plugins.invokePanelAction', {
      panelId: panelKey,
      actionId,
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
    .finally(() => pages.delete(page));
}

export function handlePanelsModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'panels' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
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
    if (ev.name === 'backspace') changeText(actions, wm, deleteLastCodePoint);
    else if (ev.char && !ev.ctrl && !ev.alt) typeInPanel(actions, wm, ev.char);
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

  if (ev.name === 'backspace' && changeText(actions, wm, deleteLastCodePoint)) return;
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
    if (focusedTarget.kind === 'action') {
      invokePanelActionAndRefresh(tui, actions, wm, panelKey, focusedTarget.id);
    }
    return;
  }

  if (!ev.ctrl && !ev.alt && ev.char && /^[1-9]$/.test(ev.char) && panelKey) {
    const idx = Number.parseInt(ev.char, 10) - 1;
    const action = wm.renderedPanel?.structured?.actions?.[idx];
    if (action) {
      invokePanelActionAndRefresh(tui, actions, wm, panelKey, action.id);
    }
  }
}

export function handlePluginsPanelsMouseHit(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  hitId: string,
): boolean {
  if (hitId.startsWith('trust:') && tui.activeWorkspaceModal?.kind === 'plugins') {
    const choice = tui.activeWorkspaceModal.confirmAction;
    const clicked = TRUST_TIERS.find(({ tier }) => hitId === `trust:${tier}`);
    if (clicked && choice?.kind === 'trust') setTrust(tui, actions, tui.activeWorkspaceModal, { ...choice, selectedTier: clicked.tier });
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
      renderSelectedPluginPanel(tui, actions, tui.activeWorkspaceModal);
    }
    return true;
  }
  return false;
}

function setBoundedMapSlot(map: Map<string, string>, key: string, value: string, maxSize: number): void {
  const safe = sanitizeDisplayText(value).trim();
  if (!safe) {
    map.delete(key);
    return;
  }
  if (!map.has(key) && map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, safe);
}

/**
 * Handle `plugin.changed`, `plugin.notify` (including `kind: 'status'` and `kind: 'widget'`),
 * and `plugin.prompt` daemon broadcast events.
 */
export function handlePluginDaemonEvent(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  rawEvent: unknown,
  noteId?: string,
): boolean {
  const pluginChanged = parsePluginChangedEvent(rawEvent);
  if (pluginChanged) {
    if (pluginChanged.hasEnded) {
      const prefix = `${pluginChanged.pluginId}:`;
      for (const slots of [tui.pluginStatusItems, tui.pluginWidgets]) {
        for (const key of slots.keys()) if (key.startsWith(prefix)) slots.delete(key);
      }
    }
    void actions.refreshPluginCommands?.();
    void actions.refreshOpenModelList?.();
    void refreshActivePluginModal(tui, actions);
    actions.renderNow();
    return true;
  }

  const pluginNotify = parsePluginNotifyEvent(rawEvent);
  if (pluginNotify) {
    if (pluginNotify.kind === 'status') {
      const slotKey = `${pluginNotify.pluginId}:${pluginNotify.key ?? 'default'}`;
      setBoundedMapSlot(tui.pluginStatusItems, slotKey, pluginNotify.message, MAX_PLUGIN_STATUS_SLOTS);
      actions.renderNow();
      return true;
    }
    if (pluginNotify.kind === 'widget') {
      const slotKey = `${pluginNotify.pluginId}:${pluginNotify.key ?? 'widget'}`;
      setBoundedMapSlot(tui.pluginWidgets, slotKey, pluginNotify.message, MAX_PLUGIN_WIDGET_SLOTS);
      actions.renderNow();
      return true;
    }
    const line = formatPluginNotifyLine(pluginNotify);
    showNote(tui, line, pluginNotify.level === 'error', noteId);
    actions.setTransientStatus(line);
    actions.renderNow();
    return true;
  }

  const pluginPrompt = parsePluginPromptEvent(rawEvent);
  if (pluginPrompt) {
    if (!tui.pendingPluginPrompts.some((p) => p.promptId === pluginPrompt.promptId)) {
      tui.pendingPluginPrompts.push(pluginPrompt);
      if (tui.pendingPluginPrompts.length === 1) {
        appendTextToTranscript(tui, formatPluginPromptLines(pluginPrompt));
        actions.setTransientStatus(`Plugin "${pluginPrompt.pluginId}" is waiting for an answer (Enter on an empty line cancels)`);
        actions.renderNow();
      }
    }
    return true;
  }

  return false;
}
