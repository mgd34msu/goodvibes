import { CORE_SLASH_COMMANDS } from '../commands.ts';
import { completeAtFileCandidates } from '../tui-helpers.ts';
import { sanitizeDisplayText, stripAllAnsi } from './ansi-sanitize.ts';
import { clampTerminalDimension, MAX_TERMINAL_DIMENSION } from './cell-grid.ts';
import type { CompositorModalState, SlashCompletionOverlayState } from './compositor.ts';
import {
  buildAutonomyModal,
  buildBookmarksModal,
  buildChangesModal,
  buildCompactionModal,
  buildContextInspectorModal,
  buildDriversModal,
  buildMcpWorkspaceModal,
  buildModelWorkspaceModal,
  buildModulesModal,
  buildOnboardingWizardModal,
  buildPermissionsModal,
  buildProvidersModal,
  buildResourceInspectorModal,
  buildSessionPickerModal,
  buildSettingsModal,
  buildThemePickerModal,
  ONBOARDING_TOPICS,
  type SettingsLiveContext,
} from './modals.ts';
import { ansiWrap, getThemeTokens, isLightTuiTheme } from './themes.ts';
import {
  getActiveSession,
  getCurrentAutonomyLevel,
  getTuiTheme,
  isTurnRunning,
  type ActiveWorkspaceModal,
  type TuiSessionState,
} from './tui-state.ts';
import { paintWorkTree } from './work-tree.ts';

export function getActiveSlashCompletions(s: TuiSessionState): SlashCompletionOverlayState | undefined {
  if (s.modal || s.activeWorkspaceModal || s.search.active) return undefined;
  const raw = s.composer.getDisplayText();
  if (raw.includes('\n')) return undefined;
  // 1. Slash command autocomplete when composer starts with `/` (no space)
  if (raw.startsWith('/') && !raw.includes(' ')) {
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
    const allCandidates: readonly SlashCandidate[] = [...s.commands, ...pluginCandidates];
    let pool: SlashCandidate[];
    if (partial.length === 0) {
      pool = [...s.commands.filter((c) => CORE_SLASH_COMMANDS.has(c.name)), ...pluginCandidates];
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
    const items = pool.slice(0, 12).map((c) => ({ command: c.name, summary: c.summary }));
    const selectedIndex = Math.max(0, Math.min(items.length - 1, s.slashCompletionIndex));
    return { items, selectedIndex };
  }
  // 2. `@file` workspace picker popup (`main:file-picker-overlay.ts`)
  const atMatch = /(?:^|\s)@([A-Za-z0-9._/-]*)$/.exec(raw);
  if (atMatch) {
    if (s.deps.sshActive) return undefined;
    const partial = atMatch[1] ?? '';
    const files = completeAtFileCandidates(partial, s.cwd).slice(0, 10);
    if (files.length === 0) return undefined;
    if (raw !== s.lastSlashQuery) {
      s.slashCompletionIndex = 0;
      s.slashSelectionMoved = false;
      s.lastSlashQuery = raw;
    }
    const items = files.map((f) => ({ command: `@${f}`, summary: 'attach workspace file' }));
    const selectedIndex = Math.max(0, Math.min(items.length - 1, s.slashCompletionIndex));
    return { items, selectedIndex };
  }
  return undefined;
}

export function getContextInspectorData(s: TuiSessionState): {
  readonly contextWindow: number;
  readonly systemTokens: number;
  readonly toolSchemaTokens: number;
  readonly messages: readonly { readonly role: 'system' | 'user' | 'assistant' | 'tool'; readonly label: string; readonly tokens: number }[];
  readonly warnCompact: boolean;
} {
  const msgs = s.client.getState().messagesBySession[s.activeSessionId] ?? [];
  const cur = getActiveSession(s);
  const contextWindow = cur.model?.includes('claude') ? 200_000 : cur.model?.includes('gemini') ? 1_000_000 : 128_000;
  const systemTokens = 1_200;
  const toolSchemaTokens = s.toolCount * 110;
  const messages = msgs.map((m) => ({
    role: m.role,
    label: m.content.replace(/\s+/g, ' ').slice(0, 72) || '(empty)',
    tokens: Math.max(1, Math.ceil(m.content.length / 4)),
  }));
  const totalMsgTokens = messages.reduce((a, m) => a + m.tokens, 0);
  const totalTokens = systemTokens + toolSchemaTokens + totalMsgTokens;
  const pct = contextWindow > 0 ? (totalTokens / contextWindow) * 100 : 0;
  return { contextWindow, systemTokens, toolSchemaTokens, messages, warnCompact: pct >= 80 };
}

export function buildWorkspaceModalLayer(s: TuiSessionState, wm: ActiveWorkspaceModal): CompositorModalState {
  const rawSize = s.getSize();
  const cols = clampTerminalDimension(rawSize.cols, 1);
  const rows = clampTerminalDimension(rawSize.rows, 1);
  const theme = getTuiTheme(s);
  const isLight = isLightTuiTheme(theme);
  const tokens = getThemeTokens(theme);
  if (wm.kind === 'context') {
    const ctxData = getContextInspectorData(s);
    const layer = buildContextInspectorModal({
      cols,
      rows,
      contextWindow: ctxData.contextWindow,
      systemTokens: ctxData.systemTokens,
      toolSchemaTokens: ctxData.toolSchemaTokens,
      scrollBack: wm.scrollBack,
      messages: ctxData.messages,
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Context Inspector', query: '', items: [], selectedIndex: 0, surfaceLayer: layer };
  }
  if (wm.kind === 'compaction') {
    const layer = buildCompactionModal({
      cols,
      rows,
      entries: wm.entries,
      selectedIndex: wm.selectedIndex,
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Compaction Preview & History', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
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
      ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Changes & Diff Review', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'bookmarks') {
    const layer = buildBookmarksModal({
      cols,
      rows,
      items: s.bookmarks.list(),
      query: wm.query,
      selectedIndex: wm.selectedIndex,
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Bookmarks', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'mcp') {
    const layer = buildMcpWorkspaceModal({
      mode: wm.mode,
      cols,
      rows,
      servers: wm.servers,
      query: wm.query,
      selectedIndex: wm.selectedIndex,
      confirmRemoveId: wm.confirmRemoveId,
      ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
      form: { ...wm.form, focusedField: wm.formField, ...(wm.editingId ? { editingId: wm.editingId } : {}) },
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'MCP Workspace', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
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
      fetchedAt: wm.fetchedAt,
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Model Workspace', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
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
      oauthInfo: wm.oauthInfo,
      refreshing: wm.refreshing,
      ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Providers & Auth', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'drivers') {
    const layer = buildDriversModal({
      cols,
      rows,
      drivers: wm.drivers,
      selectedIndex: wm.selectedIndex,
      ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Agent Drivers & Harnesses', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'permissions') {
    const layer = buildPermissionsModal({
      cols,
      rows,
      tab: wm.tab,
      permissionMode: s.activeModeOverride ?? s.client.getState().permissionMode,
      rules: wm.rules,
      neverRun: wm.neverRun,
      exposures: wm.exposures,
      selectedIndex: wm.selectedIndex,
      addingNeverRun: wm.addingNeverRun,
      neverRunDraft: wm.neverRunDraft,
      ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Permissions & Safety', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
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
      selectedIndex: wm.selectedIndex,
      ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
      isLight,
      tokens,
    });
    return { kind: 'surface', title: wm.title, query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'settings') {
    const ctxData = getContextInspectorData(s);
    const usedTok = ctxData.systemTokens + ctxData.toolSchemaTokens + ctxData.messages.reduce((sum, m) => sum + m.tokens, 0);
    const curSess = getActiveSession(s);
    const st = s.client.getState();
    const liveContext: SettingsLiveContext = {
      autonomyLevel: getCurrentAutonomyLevel(s),
      fallbackActive: s.autonomyFallbackActive,
      decisionModelAvailable: wm.decisionModelAvailable,
      spinnerTick: s.compositor.getSpinnerTick(),
      providers: wm.providers,
      activeTheme: theme,
      contextUsedTokens: usedTok,
      contextWindow: ctxData.contextWindow,
      gitBranch: curSess.branchName,
      gitDirty: s.gitDirty,
      sessionCount: st.sessions.length,
      mcpServerCount: wm.mcpServerCount,
      modulesEnabled: wm.modulesEnabled,
      modulesTotal: wm.modulesTotal,
      version: s.deps.cliVersion,
      connectionLabel: st.connection === 'connected' ? 'daemon connected' : 'local mode',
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
      selectedIndex: wm.selectedIndex,
      confirmingYolo: wm.confirmingYolo,
      decisionModelAvailable: wm.decisionModelAvailable,
      fallbackActive: wm.fallbackActive,
      fallbackReason: wm.fallbackReason,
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
    return { kind: 'surface', title: 'Theme Picker', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'sessions') {
    const layer = buildSessionPickerModal({
      cols,
      rows,
      sessions: wm.sessions,
      activeSessionId: s.activeSessionId,
      query: wm.query,
      selectedIndex: wm.selectedIndex,
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Sessions', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  if (wm.kind === 'modules') {
    const layer = buildModulesModal({
      cols,
      rows,
      modules: wm.modules,
      query: wm.query,
      selectedIndex: wm.selectedIndex,
      ...(wm.statusNotice ? { statusNotice: wm.statusNotice } : {}),
      isLight,
      tokens,
    });
    return { kind: 'surface', title: 'Opt-In Modules', query: wm.query, items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
  }
  const topic = ONBOARDING_TOPICS[wm.topicIndex] ?? 'model';
  const fields = wm.fieldsByTopic[topic] ?? [];
  const layer = buildOnboardingWizardModal({
    cols,
    rows,
    topic,
    fields,
    selectedIndex: wm.selectedIndex,
    isLight,
    tokens,
  });
  return { kind: 'surface', title: 'Onboarding Wizard', query: '', items: [], selectedIndex: wm.selectedIndex, surfaceLayer: layer };
}

export function renderTuiFrame(s: TuiSessionState): void {
  if (s.closed || !s.compositor.isActive()) return;
  const st = s.client.getState();
  const cur = getActiveSession(s);
  const pendingApproval = st.approvals.find(
    (a) => a.sessionId === s.activeSessionId && !s.resolvingApprovalIds.has(a.id),
  );
  const queued = st.queuedBySession[s.activeSessionId] ?? [];
  const theme = getTuiTheme(s);
  const cols = clampTerminalDimension(s.getSize().cols, 80, MAX_TERMINAL_DIMENSION, 1);

  // Recompute active workspace modal layer dynamically so resize & state mutations stay crisp
  if (s.activeWorkspaceModal) {
    s.modal = buildWorkspaceModalLayer(s, s.activeWorkspaceModal);
  }

  const isLight = isLightTuiTheme(theme);

  // Paint live multi-lane Work Tree ONLY when real tool beads or subagent lanes exist (never duplicate plain chat turns!)
  const hasWorkTreeActivity = s.workTreeEvents.some((e) => e.kind === 'bead' || e.kind === 'spawn' || e.kind === 'merge');
  if (hasWorkTreeActivity) {
    s.cachedWorkTree = paintWorkTree({
      events: s.workTreeEvents,
      width: cols,
      expandedIds: s.workTreeFocus.getExpandedIds(),
      foldedIds: s.workTreeFocus.getFoldedIds(),
      unfoldedIds: s.workTreeFocus.getUnfoldedIds(),
      uncappedIds: s.workTreeFocus.getUncappedIds(),
      focusedId: s.workTreeFocus.getFocusedId(),
      isLight,
    });
  } else {
    s.cachedWorkTree = { lines: [], blocks: [] };
  }

  const pendingPreview: string[] = [];
  if (s.thinkingPartialLine) {
    for (const seg of stripAllAnsi(s.thinkingPartialLine).replace(/\r\n?/g, '\n').split('\n')) {
      pendingPreview.push(ansiWrap(theme.muted, seg));
    }
  }
  for (const pending of s.mdStream.peekPendingLines()) {
    for (const seg of stripAllAnsi(pending).replace(/\r\n?/g, '\n').split('\n')) {
      pendingPreview.push(seg);
    }
  }
  const displayLines = pendingPreview.length > 0
    ? [...s.transcriptLines, ...pendingPreview]
    : s.transcriptLines;

  const effectivePermMode = s.activeModeOverride ?? st.permissionMode;
  const sessionMsgs = st.messagesBySession[s.activeSessionId] ?? [];
  const estTokens = sessionMsgs.reduce((acc, m) => acc + Math.ceil(m.content.length / 4), 0);
  const contextPercent = sessionMsgs.length > 0 ? Math.min(100, Math.max(1, Math.round((estTokens / 200_000) * 100))) : undefined;
  const slashCompletions = getActiveSlashCompletions(s);

  const activePluginPrompt = s.pendingPluginPrompts[0];
  const effectiveStatusMessage =
    s.statusMessage
    ?? (activePluginPrompt
      ? `[plugin:${sanitizeDisplayText(activePluginPrompt.pluginId)}] Prompt awaiting reply (${s.pendingPluginPrompts.length} pending): ${sanitizeDisplayText(activePluginPrompt.prompt).slice(0, 80)}`
      : undefined);

  const frame = s.compositor.render({
    header: {
      driverId: cur.driverId,
      model: cur.model,
      permissionMode: effectivePermMode,
      autonomyLevel: getCurrentAutonomyLevel(s),
      gitBranch: cur.branchName,
      gitDirty: s.gitDirty,
      activeFleetCount: st.fleet.filter((n) => !n.isBackgroundService && n.status === 'running').length,
      pendingApprovals: st.approvals.filter(
        (a) => a.sessionId === s.activeSessionId && !s.resolvingApprovalIds.has(a.id),
      ).length,
      queuedCount: queued.length,
      turnRunning: isTurnRunning(s),
      statusMessage: effectiveStatusMessage,
      sessionTitle: cur.title,
      version: s.deps.cliVersion,
      where: st.connection === 'connected' ? 'daemon connected' : 'this computer',
      ...(contextPercent !== undefined ? { contextPercent } : {}),
      fallbackActive: s.autonomyFallbackActive,
      ...(isTurnRunning(s)
        ? {
            throbberText: s.activeToolThrobber ? `Running ${s.activeToolThrobber}` : 'Thinking…',
            throbberElapsedMs: s.turnStartedAt !== null ? Math.max(0, Date.now() - s.turnStartedAt) : 0,
          }
        : {}),
    },
    splash: {
      workingDir: s.cwd,
      model: cur.model ?? 'default',
      provider: cur.driverId,
      toolCount: s.toolCount,
      lastSessionId: s.deps.lastSessionId,
      version: s.deps.cliVersion,
      noColor: s.deps.noColor,
    },
    transcriptLines: displayLines,
    ...(s.cachedWorkTree.lines.length > 0 ? { workTreeLines: s.cachedWorkTree.lines } : {}),
    composer: s.composer,
    pendingApproval,
    queued,
    fleetPaneOpen: s.fleetPaneOpen,
    fleetNodes: st.fleet.filter((n) => !n.isBackgroundService),
    modal: s.modal,
    search: s.search,
    slashCompletions,
    theme,
    noColor: s.deps.noColor,
    isLightTheme: isLight,
    terminalBg: s.probedPalette?.background,
    terminalFg: s.probedPalette?.foreground,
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
    && s.pendingPluginPrompts.length === 0;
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
}
