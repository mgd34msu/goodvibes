import { accountTrouble, approvalInOneLine, approvalsIn, chatOfCard, fleetNodeStatus, inferRouteKindFromUrl, isStopping, listedChats, nameOfProgram } from '@goodvibes/client-runtime';
import { listedAgents, runningAgents, waitsWhilePaused } from '@goodvibes/client-runtime/agent-list';
import { failedModuleText, fileSizeText, firstChars, holdsOnlyStarted, mayCall, NOTHING_SHOWN, shownMessage } from '@goodvibes/contracts';
import { formatHostChromeBadge } from '../cli-hosts.ts';
import { CORE_SLASH_COMMANDS } from '../commands.ts';
import { copiedHomeNotice } from '../cloned-install.ts';
import { hasCommand, opensHere } from '../restricted-connection.ts';
import { sanitizeDisplayText, stripAllAnsi } from './ansi-sanitize.ts';
import { widthBelowChat } from './status-notice.ts';
import { clampTerminalDimension, MAX_TERMINAL_DIMENSION } from './cell-grid.ts';
import { closedMatches } from './collapsed-row-search.ts';
import type { CompositorModalState, SlashCompletionOverlayState } from './compositor.ts';
import { shownContextUse } from './context-usage.ts';
import { channelOnScreen } from './channel-screen.ts';
import { contractChangeOnScreen } from './contract-change.ts';
import { filesFound } from './file-search.ts';
import { branchOf, folderInGitLine, hasChanges } from './git-changes.ts';
import { archivedToShow, isNotSearched, isSearching, screenRows, sessionsCount, shownSessions } from './session-list.ts';
import { shownConversationTotal } from './conversation-total.ts';
import { isVersionEntry } from './goodvibes-update.ts';
import {
  buildAutonomyModal,
  buildBookmarksModal,
  buildChangesModal,
  buildCompactionModal,
  buildContextInspectorModal,
  buildDriversModal,
  buildHostsModal,
  buildMcpWorkspaceModal,
  buildModelWorkspaceModal,
  buildModulesModal,
  buildOnboardingWizardModal,
  buildPanelsModal,
  buildPermissionsModal,
  buildPluginsManagerModal,
  buildProgramServerModal,
  buildProvidersModal,
  buildResourceInspectorModal,
  buildSessionPickerModal,
  buildSettingsModal,
  buildThemePickerModal,
  commitViewOf,
  ONBOARDING_TOPICS,
  type ContextMessageSummary,
  type SettingsLiveContext,
} from './modals.ts';
import { programOf, programTitle } from '../program-models.ts';
import { buildImportModal } from './modals/import-conversations.ts';
import { buildMailModal } from './modals/mail.ts';
import { buildPagesModal } from './modals/pages.ts';
import { buildPluginLogPage, pluginLogKey } from './modals/plugin-log.ts';
import { buildUsageModal } from './modals/usage.ts';
import { mainKeys } from './modal-key-contexts.ts';
import { foundItems, shownItems } from './modal-keys/inspector-items.ts';
import { connectionOnScreen } from './connections.ts';
import { programAccountsOnScreen } from './program-accounts.ts';
import { programServerOnScreen } from './program-sign-in.ts';
import { countLinkChanges } from './row-group.ts';
import { getSecretPromptRow } from './secret-prompt-handler.ts';
import { mcpFieldTyped, mcpFormFields } from './mcp-form.ts';
import { typedHostText } from './modal-keys/hosts.ts';
import { browserInHeader } from './agent-browser-pages.ts';
import { wrapLines } from './surface-kit.ts';
import { getThemeTokens, isLightTuiTheme } from './themes.ts';
import { cursorIn, cursorKey } from './text-input-line.ts';
import { TREE_KEYS_HINT, treeKeysHint } from './work-tree.ts';
import { markdownToTranscriptRow, type TranscriptRow } from './wrap-cache.ts';
import {
  blockStarts,
  getActiveSession,
  getCurrentAutonomyLevel,
  getCurrentPermissionMode,
  getGeneralAutonomyLevel,
  getTuiTheme,
  gitOfChat,
  hasFarReplyOnScreen,
  hasOwnLevel,
  cardBeingDenied,
  cardsElsewhere,
  shownCard,
  isAnswering,
  isTurnRunning,
  describeRunning,
  layoutTranscript,
  moveSelectedRows,
  noteAsked,
  noteWindow,
  offeredNextMessage,
  pluginQuestions,
  sessionFolder,
  shownBackgroundWork,
  shownElsewhere,
  shownFilesOnTheWay,
  shownWaiting,
  stopKey,
  themeKeyOf,
  type ActiveWorkspaceModal,
  type TuiSessionState,
} from './tui-state.ts';

export function getActiveSlashCompletions(s: TuiSessionState): SlashCompletionOverlayState | undefined {
  if (s.modal || s.activeWorkspaceModal || s.search.active) return undefined;
  const raw = s.composer.getDisplayText();
  if (!raw || isAnswering(s)) return undefined;
  // 1. Slash command autocomplete when composer starts with `/` (no space)
  if (raw.startsWith('/') && !/[ \n]/.test(raw)) {
    const partial = raw.slice(1).toLowerCase();
    type SlashCandidate = {
      readonly name: string;
      readonly aliases?: readonly string[] | undefined;
      readonly summary: string;
    };
    const pluginCandidates: SlashCandidate[] = [];
    const seenPluginNames = new Set<string>();
    for (const p of s.pluginCommands) {
      const cleanName = p.name.trim().replace(/^\/+/, '');
      const lower = cleanName.toLowerCase();
      if (!cleanName || s.slashMap.has(lower) || seenPluginNames.has(lower)) continue;
      seenPluginNames.add(lower);
      pluginCandidates.push({
        name: cleanName,
        summary: p.summary.trim() || (p.pluginId ? `Plugin command (${p.pluginId})` : 'Plugin command'),
      });
    }
    const reach = s.client.getState();
    const commands = s.commands.filter(({ name }) => hasCommand(reach, name));
    const allCandidates: readonly SlashCandidate[] = [...commands, ...pluginCandidates];
    let pool: SlashCandidate[];
    if (partial.length === 0) {
      pool = [...commands.filter((c) => CORE_SLASH_COMMANDS.has(c.name)), ...pluginCandidates];
    } else {
      const scoreName = (c: SlashCandidate): number => {
        const name = c.name.toLowerCase();
        const aliases = (c.aliases ?? []).map((a) => a.toLowerCase());
        if (name === partial) return 1000;
        if (aliases.includes(partial)) return 900;
        if (name.startsWith(partial)) return 800 - Math.min(name.length, 50);
        if (aliases.some((a) => a.startsWith(partial))) return 700 - Math.min(name.length, 50);
        if (name.includes(partial)) return 500 - Math.min(name.length, 50);
        return 0;
      };
      pool = allCandidates
        .map((c) => ({ c, score: scoreName(c) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .map((x) => x.c);
      // Only fall back to summary text if zero command names or aliases match
      if (pool.length === 0) {
        pool = allCandidates.filter((c) => c.summary.toLowerCase().includes(partial));
      }
    }
    if (pool.length === 0) return undefined;
    if (raw !== s.lastSlashQuery) {
      s.slashCompletionIndex = 0;
      s.slashSelectionMoved = false;
      s.lastSlashQuery = raw;
    }
    const items = pool.map((c) => ({ command: c.name, summary: c.summary }));
    const selectedIndex = Math.max(0, Math.min(items.length - 1, s.slashCompletionIndex));
    return { items, selectedIndex };
  }
  // 2. The files behind an `@`
  return filesFound(s);
}

export function getContextInspectorData(s: TuiSessionState): {
  /** The outside program of the chat. Its instructions, its tools and how much it can take are known to it alone. */
  readonly program?: string | undefined;
  /** Missing until the service has told it. */
  readonly contextWindow?: number | undefined;
  readonly systemTokens: number;
  readonly toolSchemaTokens: number;
  /** What the whole conversation takes, when that was counted and not guessed from the texts shown. */
  readonly usedTokens?: number | undefined;
  readonly messages: readonly ContextMessageSummary[];
  readonly warnCompact: boolean;
} {
  const msgs = (s.client.getState().messagesBySession[s.activeSessionId] ?? []).filter((m) => !holdsOnlyStarted(m));
  const cur = getActiveSession(s);
  const messages = msgs.map((m) => ({
    role: m.ownTurn || m.happened ? 'note' as const : m.role,
    label: firstChars(shownMessage(m).replace(/\s+/g, ' '), 72) || '(empty)',
    tokens: Math.max(1, Math.ceil(m.content.length / 4)),
  }));
  if (cur.driverId === 'native') {
    const use = shownContextUse(s);
    return {
      contextWindow: use?.contextWindow,
      systemTokens: 0,
      toolSchemaTokens: use?.toolTokens ?? 0,
      usedTokens: use?.usedTokens,
      messages,
      warnCompact: use !== undefined && use.usedTokens >= use.contextWindow * 0.8,
    };
  }
  return { program: programTitle(programOf(cur) ?? cur), systemTokens: 0, toolSchemaTokens: 0, messages, warnCompact: false };
}

const listNumbers = new WeakMap<object, number>();
let lastListNumber = 0;

/** A number for a list or an answer as it was loaded: another one means other contents. */
function keyOf(list: object): number {
  const known = listNumbers.get(list);
  if (known !== undefined) return known;
  lastListNumber += 1;
  listNumbers.set(list, lastListNumber);
  return lastListNumber;
}

function computeWorkspaceModalCacheKey(
  s: TuiSessionState,
  wm: ActiveWorkspaceModal,
  cols: number,
  rows: number,
  isLight: boolean,
): string {
  const base = `${wm.kind}|${cols}x${rows}|${s.themeId}|${isLight ? 1 : 0}|${s.client.getState().rights?.may.join() ?? ''}|${cursorKey(wm)}`;
  switch (wm.kind) {
    case 'context': {
      const msgs = s.client.getState().messagesBySession[s.activeSessionId] ?? [];
      const cur = getActiveSession(s);
      const last = msgs[msgs.length - 1];
      const use = shownContextUse(s);
      return `${base}|${wm.scrollBack}|${msgs.length}|${last?.id ?? ''}:${last?.content.length ?? 0}|${s.toolCount}|${cur.model ?? ''}|${use?.usedTokens ?? ''}/${use?.contextWindow ?? ''}`;
    }
    case 'compaction':
      return `${base}|${wm.selectedIndex}|${wm.entries.length}|${wm.entries[0]?.snapshotId ?? ''}`;
    case 'changes': {
      const f = wm.files[wm.selectedIndex];
      return `${base}|${wm.scope}|${wm.selectedIndex}|${wm.diffScrollOffset}|${wm.files.length}|${wm.isLoading ? 1 : 0}${wm.problem ?? ''}|${keyOf(wm.files)}:${f?.path ?? ''}:${f?.isCut ? 1 : 0}:${f?.reviewed ? 1 : 0}|${wm.recentCommits ? keyOf(wm.recentCommits) : ''}|${wm.commentMode ? `c:${wm.commentDraft}` : ''}|${wm.commitMode ? `g:${wm.commitDraft}` : ''}|${wm.statusNotice ?? ''}|${wm.commitRun ? `${wm.commitRun.hook}${wm.commitRun.isStopping}` : ''}|${wm.commitReport ? keyOf(wm.commitReport) : ''}|${wm.commitState ? keyOf(wm.commitState) : ''}`;
    }
    case 'bookmarks': {
      const list = s.bookmarks.list();
      return `${base}|${wm.query}|${wm.selectedIndex}|${list.length}|${list[0]?.key ?? ''}|${list[list.length - 1]?.key ?? ''}|${s.bookmarks.problem() ?? ''}`;
    }
    case 'mcp':
      return `${base}|${wm.mode}|${wm.query}|${wm.selectedIndex}|${wm.servers.length}|${JSON.stringify(wm.servers)}|${wm.confirmRemoveId ?? ''}|${wm.editing?.id ?? ''}${wm.editing?.removedText ?? ''}|${wm.formField}|${JSON.stringify(wm.form)}|${JSON.stringify(wm.programSignIn)}|${wm.codeDraft}|${wm.statusNotice ?? ''}|${wm.problem ?? ''}`;
    case 'model':
      return `${base}|${keyOf(wm.models)}|${wm.selectedProvider ?? ''}|${wm.query}|${wm.categoryFilter}|${wm.availableOnly ? 1 : 0}|${wm.groupBy}|${wm.selectedIndex}|${wm.refreshing ? 1 : 0}|${keyOf(wm.lists)}|${wm.loadTicket}|${wm.statusNotice ?? ''}`;
    case 'providers':
      return `${base}|${keyOf(wm.providers)}|${wm.query}|${wm.filter}|${wm.selectedIndex}|${wm.mode}|${wm.keyDraft}|${wm.codeDraft}|${wm.setKeyTarget?.id ?? ''}|${wm.oauthInfo?.flowId ?? ''}:${wm.oauthInfo?.message ?? ''}:${wm.oauthInfo?.userCode ?? ''}|${wm.refreshing ? 1 : 0}|${wm.loadTicket}|${wm.statusNotice ?? ''}|${wm.problem ?? ''}|${wm.showsEmail ? 1 : 0}|${JSON.stringify([wm.programSignIn, wm.providers.map((p) => p.program?.status)])}`;
    case 'drivers':
      return `${base}|${JSON.stringify(wm.drivers.map(({ id, installed, authenticated, signInUnknown, active, setup }) => [id, installed, authenticated, signInUnknown, active, setup]))}|${wm.selectedIndex}|${wm.statusNotice ?? ''}`;
    case 'program-accounts':
      return `${base}|${JSON.stringify(programAccountsOnScreen(s, wm))}`;
    case 'connection':
      return `${base}|${JSON.stringify(connectionOnScreen(wm))}`;
    case 'channel':
      return `${base}|${JSON.stringify(channelOnScreen(wm, s))}`;
    case 'pages': {
      const { view, ...rest } = wm.onScreen();
      const { diff, ...page } = view;
      return `${base}|${wm.name}|${JSON.stringify([page, rest])}|${diff ? keyOf(diff) : ''}`;
    }
    case 'contract-change':
      return `${base}|${JSON.stringify(contractChangeOnScreen(s, wm))}`;
    case 'program-server':
      return `${base}|${wm.selectedIndex}|${JSON.stringify([wm.server, programServerOnScreen(s, wm).known, wm.programSignIn, wm.signInElsewhere])}|${wm.codeDraft}|${wm.statusNotice ?? ''}`;
    case 'permissions': {
      const { projects, sessions } = s.client.getState();
      const permMode = getCurrentPermissionMode(s);
      return `${base}|${wm.tab}|${permMode}|${keyOf(wm.rules)}|${keyOf(projects)}|${keyOf(sessions)}|${keyOf(wm.neverRun)}|${keyOf(wm.exposures)}|${wm.selectedIndex}|${wm.addingNeverRun ? 1 : 0}|${wm.neverRunDraft}|${wm.statusNotice ?? ''}|${wm.problems[wm.tab] ?? ''}`;
    }
    case 'inspector':
      return `${base}|${wm.resourceKind}|${wm.title}|${wm.query}|${wm.selectedIndex}|${wm.readFrom ?? ''}|${keyOf(wm.items)}|${wm.found ? keyOf(wm.found.items) : ''}|${wm.runningHooks ? keyOf(wm.runningHooks) : ''}|${wm.hooksThatCannotRun ? keyOf(wm.hooksThatCannotRun) : ''}|${wm.emptyMessage}|${wm.statusNotice ?? ''}`;
    case 'settings': {
      const lvl = getGeneralAutonomyLevel(s);
      const st = s.client.getState();
      const curSess = getActiveSession(s);
      const git = gitOfChat(s);
      const tick = lvl === 'yolo' ? s.compositor.getSpinnerTick() : 0;
      const vals = wm.entries.map((e) => (isVersionEntry(e) ? `${e.value} ${e.description}` : e.value)).join('|');
      return `${base}|${wm.query}|${wm.selectedIndex}|${wm.topicIndex}|${wm.focusRegion}|${wm.statusNotice ?? ''}|${lvl}|${getCurrentAutonomyLevel(s)}|${curSess.reasoningEffort ?? ''}|${keyOf(s.decisionModel)}|${tick}|${git ? folderInGitLine(git) : ''}|${st.sessions.length}|${st.connection}|${wm.mcpServerCount ?? ''}|${wm.modulesEnabled ?? ''}/${wm.modulesTotal ?? ''}|${keyOf(st.drivers)}|${vals}`;
    }
    case 'autonomy': {
      const lvl = getCurrentAutonomyLevel(s);
      const tick = wm.selectedIndex === 5 ? s.compositor.getSpinnerTick() : 0;
      return `${base}|${lvl}|${wm.selectedIndex}|${wm.confirmingYolo ? 1 : 0}|${keyOf(s.decisionModel)}|${tick}`;
    }
    case 'theme':
      return `${base}|${wm.themes.length}|${wm.selectedIndex}`;
    case 'sessions':
      return `${base}|${s.activeSessionId}|${JSON.stringify(s.assistant.listed(s))}|${wm.query}|${wm.selectedIndex}|${keyOf(wm.sessions)}|${wm.isArchive ? 1 : 0}|${wm.found ? `${wm.found.query}:${wm.found.isReading ? '…' : ''}${wm.found.read}:${wm.found.total}:${wm.found.problem ?? ''}` : ''}|${s.client.getState().pendingSecretPrompts.map((p) => p.id).join(',')}`;
    case 'import':
      return `${base}|${wm.revision}`;
    case 'modules':
      return `${base}|${wm.query}|${wm.selectedIndex}|${wm.modules.map((m) => (m.enabled ? '1' : '0')).join('')}|${wm.statusNotice ?? ''}`;
    case 'plugins':
      return `${base}|${wm.query}|${wm.selectedIndex}|${wm.plugins.map((p) => `${p.id}:${p.state}:${p.trustTier}:${p.reason ?? ''}`).join(',')}|${wm.bundles.map((b) => `${b.id}:${b.trustTier}:${b.reason ?? ''}`).join(',')}|${wm.confirmAction ? `${wm.confirmAction.kind}:${wm.confirmAction.pluginId}:${wm.confirmAction.kind === 'trust' ? wm.confirmAction.selectedTier : ''}` : ''}|${wm.statusNotice ?? ''}|${wm.log ? pluginLogKey(wm.log) : ''}|${keyOf(s.client.getState().pluginScreen ?? NOTHING_SHOWN)}`;
    case 'panels':
      return `${base}|${wm.panels.length}|${wm.selectedPanelIndex}|${wm.loading ? 1 : 0}|${wm.error ?? ''}|${wm.scrollOffset}|${wm.selectedActionIndex}|${wm.activeTabId ?? ''}|${wm.formEditing ? 1 : 0}|${JSON.stringify(wm.formValues)}|${wm.renderedPanel ? keyOf(wm.renderedPanel) : 0}|${wm.pressedDanger?.label ?? ''}|${wm.statusNotice ?? ''}`;
    case 'hosts':
      return `${base}|${wm.mode}|${wm.query}|${wm.selectedIndex}|${wm.hosts.map((h) => `${h.id}:${h.active ? 1 : 0}:${h.routeTier}:${h.powerState}:${h.status}:${h.isDefault ? 1 : 0}:${h.label}:${h.url}:${h.tokenRef ?? ''}`).join(',')}|${wm.confirmRemoveId ?? ''}|${wm.statusNotice ?? ''}|${wm.powerSummary ?? ''}|${wm.formField}|${JSON.stringify(wm.form)}`;
    case 'mail':
    case 'usage':
      return `${base}|${wm.change}`;
    case 'setup': {
      const topic = ONBOARDING_TOPICS[wm.topicIndex] ?? 'model';
      const fields = wm.fieldsByTopic[topic] ?? [];
      return `${base}|${wm.topicIndex}|${wm.selectedIndex}|${keyOf(s.client.getState().drivers)}|${fields.map((f) => `${f.id}:${String(f.value)}:${f.dirty ? 1 : 0}:${f.validationError ?? ''}`).join('|')}`;
    }
  }
}

function formatActiveHostChrome(s: TuiSessionState): string {
  const st = s.client.getState();
  const activeHost = s.deps.getActiveHostSummary?.();
  if (activeHost) {
    return formatHostChromeBadge({
      label: activeHost.label,
      routeTier: activeHost.routeTier,
      powerState: activeHost.powerState,
      connection: st.connection,
    });
  }
  const route = s.client.getActiveRoute?.();
  return formatHostChromeBadge({
    label: route?.label || route?.id || 'This computer',
    routeTier: route?.kind ?? (route?.url ? inferRouteKindFromUrl(route.url) : 'loopback'),
    powerState: st.connection === 'connected' ? 'online' : 'offline',
    connection: st.connection,
  });
}

export function buildWorkspaceModalLayer(s: TuiSessionState, wm: ActiveWorkspaceModal): CompositorModalState {
  const rawSize = s.getSize();
  const cols = clampTerminalDimension(rawSize.cols, 1);
  const rows = clampTerminalDimension(rawSize.rows, 1);
  const theme = getTuiTheme(s);
  const isLight = isLightTuiTheme(theme);
  const cacheKey = computeWorkspaceModalCacheKey(s, wm, cols, rows, isLight);
  if (s.workspaceModalCache && s.workspaceModalCache.wmRef === wm && s.workspaceModalCache.key === cacheKey) {
    return s.workspaceModalCache.layer;
  }
  const built = buildWorkspaceModalLayerUncached(s, wm, cols, rows, theme, isLight);
  s.workspaceModalCache = { key: cacheKey, wmRef: wm, layer: built };
  return built;
}

function buildWorkspaceModalLayerUncached(
  s: TuiSessionState,
  wm: ActiveWorkspaceModal,
  cols: number,
  rows: number,
  theme: ReturnType<typeof getTuiTheme>,
  isLight: boolean,
): CompositorModalState {
  const tokens = getThemeTokens(theme);
  if (wm.kind === 'context') {
    const ctxData = getContextInspectorData(s);
    const layer = buildContextInspectorModal({
      cols,
      rows,
      program: ctxData.program,
      contextWindow: ctxData.contextWindow,
      systemTokens: ctxData.systemTokens,
      toolSchemaTokens: ctxData.toolSchemaTokens,
      usedTokens: ctxData.usedTokens,
      scrollBack: wm.scrollBack,
      messages: ctxData.messages,
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'What the Model Reads', query: '', items: [], selectedIndex: 0, surfaceLayer: layer };
  }
  if (wm.kind === 'compaction') {
    const layer = buildCompactionModal({
      cols,
      rows,
      entries: wm.entries,
      problem: wm.problem,
      selectedIndex: wm.selectedIndex,
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Shortened Before', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'changes') {
    const layer = buildChangesModal({
      cols,
      rows,
      scope: wm.scope,
      files: wm.files,
      selectedIndex: wm.selectedIndex,
      diffScrollOffset: wm.diffScrollOffset,
      recentCommits: wm.recentCommits,
      ...(wm.commentMode ? { commentDraft: wm.commentDraft } : {}),
      ...(wm.commitMode ? { commitDraft: wm.commitDraft } : {}),
      cursor: cursorIn(wm, wm.commentMode ? wm.commentDraft : wm.commitDraft),
      ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
      commit: commitViewOf(wm, s.client.getState().rights),
      problem: wm.problem,
      isLoading: wm.isLoading,
      isClean: wm.isClean,
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Changes', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'bookmarks') {
    const layer = buildBookmarksModal({
      cols,
      rows,
      items: s.bookmarks.list(),
      problem: s.bookmarks.problem(),
      query: wm.query,
      selectedIndex: wm.selectedIndex,
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Bookmarks', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'mcp') {
    const layer = buildMcpWorkspaceModal({
      isLimited: s.client.getState().rights !== undefined,
      mode: wm.mode,
      cols,
      rows,
      servers: wm.servers,
      problem: wm.problem,
      query: wm.query,
      selectedIndex: wm.selectedIndex,
      confirmRemoveId: wm.confirmRemoveId,
      statusNotice: wm.statusNotice,
      programSignIn: wm.programSignIn,
      codeDraft: wm.codeDraft,
      form: { ...wm.form, focusedField: wm.formField, editingId: wm.editing?.id, removedText: wm.editing?.removedText },
      cursor: cursorIn(wm, wm.mode === 'form' ? mcpFieldTyped(wm.form, mcpFormFields(wm.form)[wm.formField]) : wm.codeDraft),
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'MCP Servers', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'model') {
    const layer = buildModelWorkspaceModal({
      cols,
      rows,
      models: wm.models,
      providerNames: wm.providerNames,
      selectedProvider: wm.selectedProvider,
      query: wm.query,
      categoryFilter: wm.categoryFilter,
      availableOnly: wm.availableOnly,
      groupBy: wm.groupBy,
      selectedIndex: wm.selectedIndex,
      refreshing: wm.refreshing,
      ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
      lists: wm.lists,
      isLimited: s.client.getState().rights !== undefined,
      mayLoadAgain: mayCall(s.client.getState().rights, 'models.refresh'),
      canPin: wm.places !== undefined,
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Models', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'providers') {
    const layer = buildProvidersModal({
      cols,
      rows,
      providers: wm.providers,
      query: wm.query,
      filter: wm.filter,
      selectedIndex: wm.selectedIndex,
      mode: wm.mode,
      keyDraft: wm.keyDraft,
      ...(wm.setKeyTarget ? { setKeyTarget: wm.setKeyTarget } : {}),
      codeDraft: wm.codeDraft,
      cursor: cursorIn(wm, wm.mode === 'set-key' ? wm.keyDraft : wm.codeDraft),
      oauthInfo: wm.oauthInfo,
      programSignIn: wm.programSignIn,
      showsEmail: wm.showsEmail,
      refreshing: wm.refreshing,
      statusNotice: wm.statusNotice ?? wm.problem,
      isNotLoaded: wm.problem !== undefined,
      isLimited: s.client.getState().rights !== undefined,
      mayLoadAgain: mayCall(s.client.getState().rights, 'models.refresh'),
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Providers', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'drivers') {
    const layer = buildDriversModal({
      cols,
      rows,
      drivers: wm.drivers,
      selectedIndex: wm.selectedIndex,
      statusNotice: wm.statusNotice ?? wm.problem,
      isNotLoaded: wm.problem !== undefined,
      isLimited: s.client.getState().rights !== undefined,
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Programs', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'program-accounts') {
    const name = 'Accounts of Other Programs';
    const layer = buildPagesModal({ name, cols, rows, ...programAccountsOnScreen(s, wm), isLight, tokens });
    return { kind: 'surface', title: name, query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'connection') {
    const name = 'Connections';
    const layer = buildPagesModal({ name, cols, rows, ...connectionOnScreen(wm), isLight, tokens });
    return { kind: 'surface', title: name, query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'channel') {
    const name = 'Channels';
    const layer = buildPagesModal({ name, cols, rows, ...channelOnScreen(wm, s), isLight, tokens });
    return { kind: 'surface', title: name, query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'pages') {
    const { name } = wm;
    const layer = buildPagesModal({ name, cols, rows, ...wm.onScreen(), isLight, tokens });
    return { kind: 'surface', title: name, query: '', items: [], selectedIndex: 0, surfaceLayer: layer };
  }
  if (wm.kind === 'contract-change') {
    const name = 'Work Contract';
    const layer = buildPagesModal({ name, cols, rows, ...contractChangeOnScreen(s, wm), isLight, tokens });
    return { kind: 'surface', title: name, query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'program-server') {
    const layer = buildProgramServerModal({
      cols,
      rows,
      server: wm.server,
      ...programServerOnScreen(s, wm),
      selectedIndex: wm.selectedIndex,
      programSignIn: wm.programSignIn,
      codeDraft: wm.codeDraft,
      cursor: cursorIn(wm, wm.codeDraft),
      statusNotice: wm.statusNotice,
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'MCP Server', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'permissions') {
    const layer = buildPermissionsModal({
      cols,
      rows,
      tab: wm.tab,
      level: getCurrentAutonomyLevel(s),
      rules: wm.rules,
      known: s.client.getState(),
      neverRun: wm.neverRun,
      exposures: wm.exposures,
      problems: wm.problems,
      selectedIndex: wm.selectedIndex,
      addingNeverRun: wm.addingNeverRun,
      neverRunDraft: wm.neverRunDraft,
      cursor: cursorIn(wm, wm.neverRunDraft),
      ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Permissions', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'inspector') {
    const layer = buildResourceInspectorModal({
      cols,
      rows,
      title: wm.title,
      subtitle: wm.subtitle,
      emptyMessage: wm.emptyMessage,
      primaryHint: wm.primaryHint,
      deleteHint: wm.deleteHint,
      items: wm.items,
      query: wm.query,
      shown: shownItems(wm),
      foundCount: foundItems(wm)?.total,
      selectedIndex: wm.selectedIndex,
      readFrom: wm.readFrom,
      ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
      isLight,
      tokens,
    });
    return { kind: 'surface', title: wm.title, query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'settings') {
    const ctxData = getContextInspectorData(s);
    const usedTok = ctxData.usedTokens
      ?? ctxData.systemTokens + ctxData.toolSchemaTokens + ctxData.messages.reduce((sum, m) => sum + m.tokens, 0);
    const curSess = getActiveSession(s);
    const st = s.client.getState();
    const liveContext: SettingsLiveContext = {
      autonomyLevel: getGeneralAutonomyLevel(s),
      chatAutonomyLevel: hasOwnLevel(s) ? getCurrentAutonomyLevel(s) : undefined,
      chatReasoningEffort: curSess.reasoningEffort,
      decisionModel: s.decisionModel,
      spinnerTick: s.compositor.getSpinnerTick(),
      providers: wm.providers,
      activeTheme: theme,
      contextUsedTokens: usedTok,
      contextWindow: ctxData.contextWindow,
      git: gitOfChat(s),
      sessionCount: listedChats(st).length,
      mcpServerCount: wm.mcpServerCount,
      modulesEnabled: wm.modulesEnabled,
      modulesTotal: wm.modulesTotal,
      version: s.deps.cliVersion,
      connectionLabel: formatActiveHostChrome(s),
    };
    const layer = buildSettingsModal({
      cols,
      rows,
      entries: wm.entries,
      query: wm.query,
      selectedIndex: wm.selectedIndex,
      topicIndex: wm.topicIndex,
      focusRegion: wm.focusRegion,
      ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
      liveContext,
      programs: st.drivers,
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Settings', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'autonomy') {
    const layer = buildAutonomyModal({
      cols,
      rows,
      currentLevel: getCurrentAutonomyLevel(s),
      isOfChat: hasOwnLevel(s),
      selectedIndex: wm.selectedIndex,
      confirmingYolo: wm.confirmingYolo,
      decisionModel: s.decisionModel,
      spinnerTick: s.compositor.getSpinnerTick(),
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Autonomy Slider', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'theme') {
    const layer = buildThemePickerModal({
      cols,
      rows,
      themes: wm.themes,
      activeThemeId: s.themeId,
      selectedIndex: wm.selectedIndex,
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Themes', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'sessions') {
    const layer = buildSessionPickerModal({
      cols,
      rows,
      sessions: shownSessions(wm),
      screens: screenRows(wm),
      assistant: s.assistant.listed(s),
      canImport: opensHere(s.client.getState(), s.deps.sshActive === true, 'import'),
      archivedCount: archivedToShow(wm),
      isArchive: wm.isArchive,
      count: sessionsCount(wm),
      isSearching: isSearching(wm),
      isNotSearched: isNotSearched(wm),
      secretPrompts: s.client.getState().pendingSecretPrompts,
      activeSessionId: s.activeSessionId,
      query: wm.query,
      selectedIndex: wm.selectedIndex,
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Chats', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'import') {
    const layer = buildImportModal({ screen: wm, cols, rows, isLight, tokens });
    return { kind: 'surface', title: 'Import conversations', query: wm.query, items: [], selectedIndex: 0, surfaceLayer: layer };
  }
  if (wm.kind === 'modules') {
    const layer = buildModulesModal({
      cols,
      rows,
      modules: wm.modules,
      query: wm.query,
      selectedIndex: wm.selectedIndex,
      statusNotice: wm.statusNotice ?? wm.problem,
      isNotLoaded: wm.problem !== undefined,
      isLimited: s.client.getState().rights !== undefined,
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Modules', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'plugins' && wm.log?.isOpen) {
    const screen = s.client.getState().pluginScreen ?? NOTHING_SHOWN;
    const layer = buildPluginLogPage({ view: wm.log, screen, cols, rows, isLight, tokens });
    return { kind: 'surface', title: 'Plugins', query: '', items: [], selectedIndex: 0, surfaceLayer: layer };
  }
  if (wm.kind === 'plugins') {
    const layer = buildPluginsManagerModal({
      cols,
      rows,
      plugins: wm.plugins,
      bundles: wm.bundles,
      query: wm.query,
      selectedIndex: wm.selectedIndex,
      log: wm.log,
      screen: s.client.getState().pluginScreen,
      ...(wm.confirmAction ? { confirmAction: wm.confirmAction } : {}),
      ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Plugins', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'panels') {
    const layer = buildPanelsModal({
      cols,
      rows,
      panels: wm.panels,
      selectedPanelIndex: wm.selectedPanelIndex,
      renderedPanel: wm.renderedPanel,
      loading: wm.loading,
      ...(wm.error ? { error: wm.error } : {}),
      scrollOffset: wm.scrollOffset,
      onReach: (reach) => {
        wm.reach = reach;
      },
      selectedActionIndex: wm.selectedActionIndex,
      ...(wm.activeTabId ? { activeTabId: wm.activeTabId } : {}),
      formEditing: wm.formEditing,
      formValues: wm.formValues,
      cursorOf: (text) => cursorIn(wm, text),
      pressedDanger: wm.pressedDanger?.label,
      ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Pages of Plugins', query: '', items: [], selectedIndex: wm.selectedPanelIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'hosts') {
    const layer = buildHostsModal({
      mode: wm.mode,
      cols,
      rows,
      hosts: wm.hosts,
      query: wm.query,
      selectedIndex: wm.selectedIndex,
      ...(wm.confirmRemoveId ? { confirmRemoveId: wm.confirmRemoveId } : {}),
      ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
      ...(wm.powerSummary ? { powerSummary: wm.powerSummary } : {}),
      form: { ...wm.form, focusedField: wm.formField },
      cursor: cursorIn(wm, typedHostText(wm)),
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Hosts', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'mail') {
    const layer = buildMailModal(wm, { cols, rows, isLight, tokens });
    return { kind: 'surface', title: 'Mail', query: wm.query, items: [], selectedIndex: wm.mails.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'usage') {
    const layer = buildUsageModal(wm, { cols, rows, isLight, tokens });
    return { kind: 'surface', title: 'Usage', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  const topic = ONBOARDING_TOPICS[wm.topicIndex] ?? 'model';
  const fields = wm.fieldsByTopic[topic] ?? [];
  const layer = buildOnboardingWizardModal({
    cols,
    rows,
    topic,
    fields,
    programs: s.client.getState().drivers,
    selectedIndex: wm.selectedIndex,
    cursor: cursorIn(wm, String(fields[wm.selectedIndex]?.value ?? '')),
    isLight,
    tokens,
  });
  return { kind: 'surface', title: 'Setup', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
}

export function renderTuiFrame(s: TuiSessionState): void {
  const links = countLinkChanges();
  drawFrame(s);
  // Drawing a part of a long text can show rows to select in it, and those of a reply that just came on the screen aren't
  // known either. With a second look the keys and clicks know them.
  if (countLinkChanges() !== links || hasFarReplyOnScreen(s)) drawFrame(s);
}

function drawFrame(s: TuiSessionState): void {
  if (s.closed || !s.compositor.isActive()) return;
  const st = s.client.getState();
  const cur = getActiveSession(s);
  const nextMessage = offeredNextMessage(s);
  const backgroundWork = shownBackgroundWork(s);
  const elsewhere = shownElsewhere(s);
  const files = shownFilesOnTheWay(s);
  const waiting = shownWaiting(s);
  const isBeingStopped = isStopping(st, s.activeSessionId);
  const pendingApprovals = approvalsIn(st.approvals, s.activeSessionId).filter((a) => !s.resolvingApprovalIds.has(a.id));
  const pendingApproval = shownCard(s);
  const queued = st.queuedBySession[s.activeSessionId] ?? [];
  const theme = getTuiTheme(s);
  const cols = clampTerminalDimension(s.getSize().cols, 80, MAX_TERMINAL_DIMENSION, 1);

  // Recompute active workspace modal layer dynamically (memoized by modal state, viewport, theme, and animation tick)
  if (s.activeWorkspaceModal) {
    s.modal = buildWorkspaceModalLayer(s, s.activeWorkspaceModal);
  } else {
    s.workspaceModalCache = undefined;
  }

  const isLight = isLightTuiTheme(theme);

  const transcriptRows = layoutTranscript(s, {
    theme,
    themeKey: themeKeyOf(s, theme),
    terminalBg: s.probedPalette?.background,
    cols,
    focus: s.workTreeFocus,
    syntaxHighlighter: s.syntaxHighlighter,
    now: s.client.serviceNow(),
  });

  const pendingPreview: TranscriptRow[] = [];
  for (const row of [...s.mdStream.peekPendingTable(), ...s.mdStream.peekPendingCode()]) pendingPreview.push(markdownToTranscriptRow(row, cols));
  for (const pending of s.mdStream.peekPendingLines()) {
    for (const seg of stripAllAnsi(pending).replace(/\r\n?/g, '\n').split('\n')) {
      pendingPreview.push(seg);
    }
  }
  const displayLines = pendingPreview.length > 0
    ? [...transcriptRows, ...pendingPreview]
    : transcriptRows;

  const effectivePermMode = getCurrentPermissionMode(s);
  const sessionMsgs = (st.messagesBySession[s.activeSessionId] ?? []).filter((m) => !holdsOnlyStarted(m));
  const contextUse = shownContextUse(s);
  // How much an outside program has in its window isn't known here.
  const contextPercent = sessionMsgs.length > 0 && contextUse
    ? Math.min(100, Math.max(1, Math.round((contextUse.usedTokens / contextUse.contextWindow) * 100)))
    : undefined;
  const slashCompletions = getActiveSlashCompletions(s);

  const [askedByPlugin, ...askedLater] = pluginQuestions(s);
  const effectiveStatusMessage =
    (s.statusMessage !== TREE_KEYS_HINT ? s.statusMessage : s.workTreeFocus.isFocused() ? treeKeysHint(widthBelowChat(cols)) : undefined)
    ?? (askedByPlugin
      ? `The plugin ${sanitizeDisplayText(askedByPlugin.pluginId)} waits for your answer${askedLater.length > 0 ? `, and ${askedLater.length} more` : ''}: ${firstChars(sanitizeDisplayText(askedByPlugin.prompt), 80)}`
      : undefined);

  const program = programOf(cur);
  const trouble = program && !cur.machine && accountTrouble(st.programAccounts, program, cur.projectId);

  const isAssistants = cur.assistant === true;
  const news = s.assistant.listed(s);

  const keys = mainKeys(s.keybindings);
  const git = gitOfChat(s);
  const autonomyLevel = getCurrentAutonomyLevel(s);
  // The service may have said it of the level before.
  const fallback = s.decisionModel.fallbackActive && s.decisionModel.level === autonomyLevel ? s.decisionModel : undefined;
  const frame = s.compositor.render({
    header: {
      driverId: cur.driverId,
      model: cur.model ?? contextUse?.model,
      permissionMode: effectivePermMode,
      autonomyLevel,
      isLimited: st.rights !== undefined,
      keys,
      gitBranch: branchOf(git) ?? cur.branchName,
      isBranchOfFolder: cur.branchName === undefined,
      gitDirty: hasChanges(git),
      // The chat that is open is not one of its own agents.
      activeFleetCount: runningAgents(st.fleet).filter(({ sessionId }) => sessionId !== s.activeSessionId).length,
      pendingApprovals: pendingApprovals.length,
      queuedCount: queued.length,
      turnRunning: isTurnRunning(s),
      statusMessage: effectiveStatusMessage,
      pluginLines: st.pluginScreen?.lines,
      sessionTitle: isAssistants ? s.assistant.name : cur.machine ? `${cur.title} on ${cur.machine.name}` : cur.title,
      ...(isAssistants ? { assistant: news } : {}),
      version: s.deps.cliVersion,
      where: formatActiveHostChrome(s),
      browser: browserInHeader(s),
      ...(contextPercent !== undefined ? { contextPercent } : {}),
      conversationTotal: shownConversationTotal(s),
      fallbackLevel: fallback?.effectiveLevel,
      isFallbackFault: fallback?.decisionModelFails,
      ...(files
        ? {
            throbberText: `Sending ${Math.floor((files.sentBytes / files.totalBytes) * 100)}% of ${fileSizeText(files.totalBytes)}`,
            throbberKey: { key: 'esc', does: 'stop' },
          }
        : isTurnRunning(s)
        ? {
            throbberText: describeRunning(s),
            throbberElapsedMs: s.turnStartedAt !== null ? Math.max(0, s.client.serviceNow() - s.turnStartedAt) : 0,
            ...(isBeingStopped ? {} : { throbberKey: { key: stopKey(s), does: 'interrupt' } }),
          }
        : backgroundWork !== undefined
          ? {
              throbberText: isBeingStopped ? describeRunning(s) : backgroundWork,
              // In an agent's session Esc goes back, and Ctrl+C leaves.
              ...(isBeingStopped || stopKey(s) !== 'esc' ? {} : { throbberKey: { key: 'esc', does: 'stop' } }),
            }
          : elsewhere !== undefined ? { throbberText: elsewhere } : {}),
    },
    splash: {
      model: cur.model ?? 'default',
      provider: nameOfProgram(cur.driverId),
      ...(isAssistants
        ? { about: `Tell ${s.assistant.name} what to keep an eye on, or ask what is coming up` }
        : { workingDir: sessionFolder(s), toolCount: s.toolCount, lastSessionId: s.deps.lastSessionId }),
      version: s.deps.cliVersion,
      noColor: s.deps.noColor,
      hint: [[keys.menu, 'menu'], ['?', 'help'], [keys.fleet, 'agents']].flatMap(([key, name]) => (key ? [`${key} ${name}`] : [])).join('  /  '),
    },
    transcriptLines: displayLines,
    transcriptBlocks: () => blockStarts(s),
    composer: s.composer,
    ...(nextMessage && !pendingApproval ? { nextMessage: sanitizeDisplayText(nextMessage.text) } : {}),
    pendingApproval,
    ...(pendingApproval && pendingApproval.id === s.openedCardId ? { askedIn: chatOfCard(pendingApproval, st.sessions) } : {}),
    otherCards: cardsElsewhere(s).map((card) => ({ id: card.id, chat: chatOfCard(card, st.sessions), asks: approvalInOneLine(card) })),
    isDenying: cardBeingDenied(s) !== undefined,
    ...(pendingApproval?.questions ? { questionIndex: s.questionProgress.get(pendingApproval.id)?.length ?? 0 } : {}),
    secretPrompt: getSecretPromptRow(s),
    queued,
    waitsWhilePaused: waitsWhilePaused(st, s.activeSessionId),
    ...(!isAssistants && news.unread > 0 ? { assistantNews: news } : {}),
    fleetPaneOpen: s.fleetPaneOpen,
    fleetNodes: listedAgents(st.fleet, { ended: false, services: false }).map((n) => ({ ...n, status: fleetNodeStatus(st, n) })),
    pluginWidgets: st.pluginScreen?.widgets,
    troubles: [
      // In a row of its own: a long reason would push it off the screen.
      ...(trouble ? [trouble, 'More in the menu under Accounts of Other Programs.'] : []),
      ...(st.failedModules?.length ? [`More in the menu under Modules. ${st.failedModules.map(failedModuleText).join(' ')}`] : []),
      ...(st.copiedHome?.isOpen ? wrapLines(copiedHomeNotice(st.copiedHome), Math.max(12, cols - 6)) : []),
      ...s.dateReminders.lines,
    ],
    ...(waiting ? { waiting: { text: waiting.text, key: waiting.stops?.key } } : {}),
    modal: s.modal,
    search: { ...s.search, closedRows: closedMatches(s) },
    slashCompletions,
    keybindings: s.keybindings,
    theme,
    noColor: s.deps.noColor,
    isLightTheme: isLight,
    terminalBg: s.probedPalette?.background,
    terminalFg: s.probedPalette?.foreground,
    onRowsMoved: (from, by) => moveSelectedRows(s, from, by),
    preModalTransformGrid: s.selection.hasSelection()
      ? (grid, meta) => {
          s.selection.applyHighlight(
            grid,
            meta.transcriptStartRow,
            meta.transcriptHeight,
            meta.scrollTop,
            meta.historyLength,
            isLight ? '#b6e3ff' : '#264f78',
            isLight ? '#1f2328' : '#ffffff',
            'bottom',
          );
        }
      : undefined,
  });
  s.rowsOnScreen.drawn(frame.modalHitTargets ?? []);
  s.assistant.noteShown(s, () => blockStarts(s));

  // Stamp `shownApprovalId` / `shownApprovalAt` ONLY when the entire approval bar is genuinely
  // visible and unobstructed (not covered by a modal, search bar, popup, or plugin prompt, and
  // not spliced off-screen on a tight terminal height). Resetting while obscured guarantees the
  // 600ms grace window restarts cleanly when the operator actually sees the approval bar.
  const approvalVisiblyRendered =
    pendingApproval !== undefined
    && frame.visibleApprovalId === pendingApproval.id
    && s.modal === null
    && s.activeWorkspaceModal === null
    && !s.search.active
    && askedByPlugin === undefined;
  if (!approvalVisiblyRendered) {
    if (s.shownApprovalId !== undefined || s.shownApprovalAt !== 0 || s.pendingApprovalScopeConfirm !== null) {
      s.shownApprovalId = undefined;
      s.shownApprovalAt = 0;
      s.pendingApprovalScopeConfirm = null;
    }
  } else if (pendingApproval.id !== s.shownApprovalId) {
    s.shownApprovalId = pendingApproval.id;
    s.shownApprovalAt = Date.now();
    s.pendingApprovalScopeConfirm = null;
  }
  noteWindow(s);
  noteAsked(s);
}
