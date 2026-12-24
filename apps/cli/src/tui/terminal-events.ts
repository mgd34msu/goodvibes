import {
  AUTONOMY_LEVELS,
  MAX_ATTACHMENT_BYTES,
  type EventEnvelope,
  type ToolActivitySummary,
} from '@goodvibes/contracts';
import { PARAMETERIZED_SLASH_COMMANDS } from '../commands.ts';
import {
  handlePluginDaemonEvent,
  handlePluginsPanelsMouseHit,
} from './modal-keys/plugins-panels.ts';
import { handleTuiSessionControlEvent, handleTuiSecretPromptInput, isSecretPromptActive } from './secret-prompt-handler.ts';
import { stripAllAnsi } from './ansi-sanitize.ts';
import { deleteLastCodePoint } from './width.ts';
import { MAX_COMPOSER_IMAGES, trackPasteFloodGuard } from './composer.ts';
import {
  renderThinkingLine,
  renderTurnFailureLines,
  type TerminalEvent,
} from './compositor.ts';
import {
  activateSettingsEntry,
  getSettingsTopics,
  handleHostsModalHit,
  handleWorkspaceModalKey,
  switchChangesScope,
  toggleModuleEntry,
} from './modal-key-handlers.ts';
import {
  filterBookmarks,
  filterModuleModalEntries,
  filterSessionModalEntries,
  filterSettingsEntries,
  measureShortcutsModalScroll,
  measureSurfaceModalScroll,
  ONBOARDING_TOPICS,
  resolveModelWorkspaceView,
  type ChangesViewScope,
  type ModelCategoryFilter,
  type ModelGroupBy,
  type PermissionsTab,
  type ProviderFilterTab,
} from './modals.ts';
import type { FullTable } from './cell-grid.ts';
import { openWithDesktop, writeFullTable } from './full-table.ts';
import { tableAsRecords } from './markdown-table.ts';
import { filterPickerItems } from './palette.ts';
import { getActiveSlashCompletions } from './render-frame.ts';
import { copyToClipboard, readClipboard, SelectionManager, type ClipboardContent } from './selection-clipboard.ts';
import { ansiWrap } from './themes.ts';
import {
  appendMarkdownBlock,
  appendStreamedRows,
  appendStyledLines,
  appendTextToTranscript,
  clearLaneTools,
  commitStreamedSegment,
  ensureActiveTree,
  finishActiveTree,
  formatCopyReceipt,
  getActiveSession,
  getCurrentAutonomyLevel,
  getTuiTheme,
  hydrateSessionTranscript,
  isSessionScopedWorkspaceModal,
  isTurnRunning,
  lastVisibleTreeRow,
  persistSessionFolds,
  readableBead,
  rebuildTranscriptLines,
  resetMidStreamBuffers,
  scrollToTreeRow,
  transcriptTrees,
  treeBlockAt,
  treeRowAt,
  type TuiSessionActions,
  type TuiSessionState,
} from './tui-state.ts';
import { withBlockText } from './tool-outputs.ts';
import { appendTreeProse, cancelRunningBeads, putTreeEvent, type TurnTree } from './turn-tree.ts';
import type { PaintedWorkTreeBlock, WorkTreeKeyAction } from './work-tree.ts';

const APPROVAL_KEY_GRACE_MS = 600;
const APPROVAL_SCOPE_CONFIRM_MS = 5_000;
const APPROVAL_SCOPE_CONFIRM_MIN_DELAY_MS = 250;

/** Paste what the clipboard holds: text goes wherever typing would, an image goes into the message. */
async function pasteFromClipboard(tui: TuiSessionState, actions: TuiSessionActions): Promise<void> {
  let content: ClipboardContent;
  try {
    content = await (tui.deps.readClipboard?.() ?? readClipboard({ cwd: tui.cwd }));
  } catch (err) {
    content = { kind: 'unavailable', reason: `Could not read the clipboard: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (tui.closed) return;
  if (content.kind === 'text') {
    handleTerminalEvent(tui, actions, { kind: 'paste', text: content.text });
    return;
  }
  const driver = getActiveSession(tui).driverId;
  if (content.kind === 'empty') {
    actions.setTransientStatus('The clipboard is empty');
  } else if (content.kind === 'unavailable') {
    actions.setTransientStatus(content.reason);
  } else if (tui.modal || tui.search.active || isSecretPromptActive(tui)) {
    actions.setTransientStatus('The clipboard holds an image — this field takes text');
  } else if (driver !== 'native') {
    actions.setTransientStatus(`${driver} sessions cannot receive images — start a native session to send one`);
  } else if (content.bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    actions.setTransientStatus(`That image is too large to send (${Math.ceil(content.bytes.byteLength / 1024 / 1024)} MB, limit ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB)`);
  } else if (tui.composer.getImages().length >= MAX_COMPOSER_IMAGES) {
    actions.setTransientStatus(`A message can carry ${MAX_COMPOSER_IMAGES} images`);
  } else {
    tui.composer.insertImage(content.mimeType, content.bytes);
  }
  actions.renderNow();
}

const TREE_KEYS_HINT = 'Row selected · ↑↓ move · ←→ fold · n next problem · s save · b bookmark · esc back';

/** Open a table's Markdown file, or show the table in the app where no file can be opened in front of the person. */
function openFullTable(tui: TuiSessionState, actions: TuiSessionActions, table: FullTable): void {
  try {
    const path = writeFullTable(table);
    if (tui.deps.openFile?.(path) ?? openWithDesktop(path, tui.cwd)) {
      actions.setTransientStatus(`Opened ${path}`);
      return;
    }
  } catch { /* no file could be written, so show it here */ }
  tui.keybindings.cancelLeader();
  tui.modalGen += 1;
  tui.modal = {
    kind: 'surface',
    title: 'Full table',
    query: '',
    items: [],
    selectedIndex: 0,
    bodyLines: tableAsRecords(table.markdown, getTuiTheme(tui)),
  };
}

/** Carry out what a key or click on the selected row asks for. False when it is not for the row at all. */
function runTreeAction(tui: TuiSessionState, actions: TuiSessionActions, action: WorkTreeKeyAction): boolean {
  const named = (blk: PaintedWorkTreeBlock): string =>
    (blk.table ? 'the whole table' : blk.code ? 'all of the code' : `"${blk.rawContent.split('\n')[0] ?? ''}"`);
  if (action.bookmarkBlock) {
    const blk = action.bookmarkBlock;
    const res = tui.bookmarks.toggle(blk.id, blk.rawContent.split('\n')[0] ?? blk.id);
    if (res.bookmarked) withBlockText(tui, blk, (text) => { tui.bookmarks.saveToFile(text, 'txt', blk.id); });
    actions.setTransientStatus(res.bookmarked ? `Bookmarked ${named(blk)}` : `Removed bookmark ${named(blk)}`);
  } else if (action.saveBlock) {
    const blk = action.saveBlock;
    withBlockText(tui, blk, (text) => {
      const outPath = tui.bookmarks.saveToFile(text, blk.table ? 'md' : 'txt');
      actions.setTransientStatus(`Saved ${named(blk)} to ${outPath}`);
    });
  } else if (action.copyBlock) {
    const blk = action.copyBlock;
    withBlockText(tui, blk, (text) => {
      void copyToClipboard(text, { writeTerminal: tui.writeStdout, cwd: tui.cwd })
        .then((outcome) => actions.setTransientStatus(formatCopyReceipt(outcome, named(blk))))
        .catch(() => actions.setTransientStatus(`Could not copy ${named(blk)}`));
    });
  } else if (action.openAgentId) {
    tui.fleetPaneOpen = true;
    actions.setTransientStatus(`Opened Fleet cockpit for agent "${action.openAgentId}"`);
  } else if (action.openTable) {
    openFullTable(tui, actions, action.openTable);
  } else if (action.openProcessId) {
    actions.setTransientStatus(`Background process "${action.openProcessId}"`);
  } else {
    if (action.scrollToRow !== undefined) scrollToTreeRow(tui, action.scrollToRow);
    if (!action.handled) return false;
    if (action.redrawReplies) {
      rebuildTranscriptLines(tui);
      // The row that folds code moves with the end of it, so follow it once that is drawn.
      actions.renderNow();
      const block = tui.workTreeFocus.findFocused(tui.cachedWorkTree.blocks);
      if (block?.code && !block.code.open) scrollToTreeRow(tui, block.startRow);
    }
    persistSessionFolds(tui, tui.activeSessionId);
    if (action.statusNotice) actions.setTransientStatus(action.statusNotice);
    else if (tui.workTreeFocus.isFocused()) actions.setTransientStatus(TREE_KEYS_HINT);
  }
  actions.renderNow();
  return true;
}

/** The first click on a row selects it and a click on the selected row opens it, as Enter does. */
function clickTreeRow(tui: TuiSessionState, actions: TuiSessionActions, historyRow: number, col: number): void {
  const blocks = tui.cachedWorkTree.blocks;
  const block = treeBlockAt(tui, historyRow);
  const pressed = tui.pressedTreeRow;
  tui.pressedTreeRow = undefined;
  // The transcript can move between pressing and letting go.
  if (block?.id !== pressed) return;
  if (!block) {
    tui.workTreeFocus.leaveFocus();
  } else if (block.table && tui.cachedWorkTree.lines[block.startRow]?.[col]?.underline) {
    // The link itself opens at the first click, as links do.
    runTreeAction(tui, actions, { handled: true, openTable: block.table });
  } else if (block.code || (block.moreRow !== undefined && treeRowAt(tui, historyRow) === block.moreRow)) {
    // These rows say what they do, so the first click does it.
    runTreeAction(tui, actions, tui.workTreeFocus.toggleRest(block));
  } else if (tui.workTreeFocus.findFocused(blocks)?.id === block.id) {
    // What an opened row shows can be clicked without closing it.
    const line = tui.compositor.getLastFrame()?.historyLines[historyRow];
    if (line === tui.cachedWorkTree.lines[block.startRow]) runTreeAction(tui, actions, tui.workTreeFocus.handleKey({ name: 'return' }, blocks));
  } else {
    tui.workTreeFocus.select(block.id);
    actions.setTransientStatus(TREE_KEYS_HINT);
  }
}

export function handleTerminalEvent(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  ev: TerminalEvent,
  opts?: { readonly isBurstBatch?: boolean | undefined },
): void {
  if (tui.closed) return;

  if (ev.kind === 'mouse_wheel') {
    if (!tui.modal) {
      tui.compositor.scrollBy(ev.direction === 'up' ? 3 : -3);
      actions.renderNow();
      return;
    }
    const up = ev.direction === 'up';
    if (tui.activeWorkspaceModal) {
      handleWorkspaceModalKey(tui, actions, 
        { kind: 'key', name: up ? 'up' : 'down' },
        up ? 'move-up' : 'move-down',
      );
    } else if (tui.modal.kind === 'picker') {
      const filtered = filterPickerItems(tui.modal.items, tui.modal.query);
      if (filtered.length > 0) {
        const nextIdx = up
          ? Math.max(0, tui.modal.selectedIndex - 1)
          : Math.min(filtered.length - 1, tui.modal.selectedIndex + 1);
        tui.modal = { ...tui.modal, selectedIndex: nextIdx };
        actions.renderNow();
      }
    } else if (tui.modal.kind === 'shortcuts') {
      const { cols, rows } = tui.getSize();
      const { maxScroll } = measureShortcutsModalScroll(cols, rows);
      const cur = Math.max(0, Math.min(maxScroll, tui.modal.selectedIndex));
      const nextIdx = up
        ? Math.max(0, cur - 3)
        : Math.min(maxScroll, cur + 3);
      tui.modal = { ...tui.modal, selectedIndex: nextIdx };
      actions.renderNow();
    } else if (tui.modal.kind === 'surface' && !tui.modal.surfaceLayer) {
      const { cols, rows } = tui.getSize();
      const { maxScroll } = measureSurfaceModalScroll(tui.modal.bodyLines ?? [], cols, rows);
      const nextIdx = up
        ? Math.max(0, tui.modal.selectedIndex - 3)
        : Math.min(maxScroll, tui.modal.selectedIndex + 3);
      tui.modal = { ...tui.modal, selectedIndex: nextIdx };
      actions.renderNow();
    }
    return;
  }

  if (ev.kind === 'mouse_down' || ev.kind === 'mouse_drag' || ev.kind === 'mouse_up') {
    if (ev.kind === 'mouse_down' && tui.keybindings.isLeaderPending()) {
      tui.keybindings.cancelLeader();
    }
    const frame = tui.compositor.getLastFrame();
    if (!frame) return;

    // Handle clicks inside ALL active modals (`esc`, topics, settings rows, tabs, list rows, form fields)
    if (tui.modal) {
      if (ev.kind === 'mouse_down' && ev.button === 0 && frame.modalHitTargets) {
        const hit = frame.modalHitTargets.find((h) =>
          ev.col >= h.x && ev.col < h.x + h.width && ev.row >= h.y && ev.row < h.y + h.height,
        );
        if (hit) {
          if (hit.id === 'escape') {
            if (tui.activeWorkspaceModal?.kind === 'theme') {
              actions.setThemeId(tui.activeWorkspaceModal.originalThemeId);
            }
            actions.closeModal(null);
          } else if (hit.id.startsWith('picker:') && tui.modal.kind === 'picker') {
            const idx = Number.parseInt(hit.id.slice('picker:'.length), 10);
            const filtered = filterPickerItems(tui.modal.items, tui.modal.query);
            if (Number.isFinite(idx) && filtered[idx]) {
              actions.closeModal(filtered[idx]!);
            }
          } else if (tui.activeWorkspaceModal?.kind === 'settings') {
            if (hit.id.startsWith('topic:') || hit.id.startsWith('tab:topic:')) {
              const rawIdx = hit.id.startsWith('tab:topic:')
                ? hit.id.slice('tab:topic:'.length)
                : hit.id.slice('topic:'.length);
              const idx = Number.parseInt(rawIdx, 10);
              if (Number.isFinite(idx) && idx >= 0) {
                tui.activeWorkspaceModal.topicIndex = idx;
                tui.activeWorkspaceModal.selectedIndex = 0;
                tui.activeWorkspaceModal.focusRegion = 'rows';
                tui.activeWorkspaceModal.statusNotice = undefined;
                tui.activeWorkspaceModal.pendingYoloConfirm = false;
                actions.renderNow();
              }
            } else if (hit.id.startsWith('setting:')) {
              const entryId = hit.id.slice('setting:'.length);
              const searching = tui.activeWorkspaceModal.query.trim().length > 0;
              const presentTopics = getSettingsTopics(tui.activeWorkspaceModal.entries);
              const activeTopic = presentTopics[Math.max(0, Math.min(presentTopics.length - 1, tui.activeWorkspaceModal.topicIndex))];
              const filtered = filterSettingsEntries(tui.activeWorkspaceModal.entries, tui.activeWorkspaceModal.query, searching ? undefined : activeTopic);
              const rowIdx = filtered.findIndex((e) => e.id === entryId);
              if (rowIdx >= 0 && filtered[rowIdx]) {
                tui.activeWorkspaceModal.selectedIndex = rowIdx;
                tui.activeWorkspaceModal.focusRegion = 'rows';
                activateSettingsEntry(tui, actions, tui.activeWorkspaceModal, filtered[rowIdx]!, 1);
              }
            }
          } else if (hit.id.startsWith('autonomy:') && tui.activeWorkspaceModal?.kind === 'autonomy') {
            const idx = Number.parseInt(hit.id.slice('autonomy:'.length), 10);
            if (Number.isFinite(idx) && idx >= 0 && idx < AUTONOMY_LEVELS.length) {
              if (tui.activeWorkspaceModal.selectedIndex === idx) {
                const nextLvl = AUTONOMY_LEVELS[idx]!;
                if (nextLvl === 'yolo' && !tui.activeWorkspaceModal.confirmingYolo) {
                  tui.activeWorkspaceModal.confirmingYolo = true;
                  actions.syncSpinner();
                  actions.renderNow();
                } else {
                  actions.closeModal(null);
                  void actions.applyAutonomyLevel(nextLvl).catch((err) => actions.setTransientStatus(err instanceof Error ? err.message : String(err)));
                }
              } else {
                tui.activeWorkspaceModal.selectedIndex = idx;
                tui.activeWorkspaceModal.confirmingYolo = false;
                actions.syncSpinner();
                actions.renderNow();
              }
            }
          } else if (hit.id.startsWith('theme:') && tui.activeWorkspaceModal?.kind === 'theme') {
            const idx = Number.parseInt(hit.id.slice('theme:'.length), 10);
            const target = Number.isFinite(idx) ? tui.activeWorkspaceModal.themes[idx] : undefined;
            if (target) {
              if (tui.activeWorkspaceModal.selectedIndex === idx) {
                actions.closeModal(null);
                actions.setThemeId(target.id);
                void tui.client.call('settings.set', { key: 'display.theme', value: target.id }).catch(() => {});
                actions.setTransientStatus(`Theme set to "${target.name}"`);
              } else {
                tui.activeWorkspaceModal.selectedIndex = idx;
                actions.setThemeId(target.id);
                actions.renderNow();
              }
            }
          } else if (hit.id.startsWith('session:') && tui.activeWorkspaceModal?.kind === 'sessions') {
            const idx = Number.parseInt(hit.id.slice('session:'.length), 10);
            const filtered = filterSessionModalEntries(tui.activeWorkspaceModal.sessions, tui.activeWorkspaceModal.query);
            const target = Number.isFinite(idx) ? filtered[idx] : undefined;
            if (target) {
              if (tui.activeWorkspaceModal.selectedIndex === idx) {
                if (tui.deps.sshActive && target.driverId !== 'native') {
                  actions.setTransientStatus(`Refused switching to "${target.title}" (driver "${target.driverId}") while --ssh is active`);
                  return;
                }
                actions.closeModal(null);
                const hostGen = tui.hostGen;
                const switchGen = ++tui.sessionSwitchGen;
                void tui.client.loadSessionDetail(target.id).then((detail) => {
                  if (tui.closed || tui.hostGen !== hostGen || tui.sessionSwitchGen !== switchGen) return;
                  if (tui.deps.sshActive && (!detail?.session || detail.session.driverId !== 'native')) {
                    actions.setTransientStatus(`Refused switching to "${target.title}" while --ssh is active (non-native or unknown driver)`);
                    return;
                  }
                  tui.activeModeOverride = undefined;
                  actions.setSessionId(target.id);
                  actions.setTransientStatus(`Switched to "${target.title}"`);
                }).catch((err) => {
                  if (tui.closed || tui.hostGen !== hostGen || tui.sessionSwitchGen !== switchGen) return;
                  actions.setTransientStatus(`Switch session error: ${err instanceof Error ? err.message : String(err)}`);
                });
              } else {
                tui.activeWorkspaceModal.selectedIndex = idx;
                actions.renderNow();
              }
            }
          } else if (hit.id.startsWith('module:') && tui.activeWorkspaceModal?.kind === 'modules') {
            const idx = Number.parseInt(hit.id.slice('module:'.length), 10);
            const filtered = filterModuleModalEntries(tui.activeWorkspaceModal.modules, tui.activeWorkspaceModal.query);
            const target = Number.isFinite(idx) ? filtered[idx] : undefined;
            if (target) {
              tui.activeWorkspaceModal.selectedIndex = idx;
              toggleModuleEntry(tui, actions, tui.activeWorkspaceModal, target);
            }
          } else if (handlePluginsPanelsMouseHit(tui, actions, hit.id)) {
            return;
          } else if (handleHostsModalHit(tui, actions, hit.id)) {
            return;
          } else if (tui.activeWorkspaceModal?.kind === 'model') {
            if (hit.id === 'tab:back') {
              tui.activeWorkspaceModal.selectedProvider = null;
              tui.activeWorkspaceModal.query = '';
              tui.activeWorkspaceModal.selectedIndex = 0;
              actions.renderNow();
            } else if (hit.id.startsWith('tab:cat:')) {
              const cat = hit.id.slice('tab:cat:'.length) as ModelCategoryFilter;
              if (['all', 'free', 'paid', 'subscription'].includes(cat)) {
                tui.activeWorkspaceModal.categoryFilter = cat;
                tui.activeWorkspaceModal.selectedIndex = 0;
                actions.renderNow();
              }
            } else if (hit.id === 'tab:avail') {
              tui.activeWorkspaceModal.availableOnly = !tui.activeWorkspaceModal.availableOnly;
              tui.activeWorkspaceModal.selectedIndex = 0;
              actions.renderNow();
            } else if (hit.id === 'tab:group') {
              const order: readonly ModelGroupBy[] = ['provider', 'family', 'pricingTier', 'qualityTier'];
              tui.activeWorkspaceModal.groupBy = order[(order.indexOf(tui.activeWorkspaceModal.groupBy) + 1) % order.length]!;
              tui.activeWorkspaceModal.selectedIndex = 0;
              actions.renderNow();
            } else if (hit.id === 'tab:refresh') {
              actions.triggerModelWorkspaceRefresh(tui.activeWorkspaceModal, true);
            } else if (hit.id.startsWith('model:')) {
              const idx = Number.parseInt(hit.id.slice('model:'.length), 10);
              const flat = resolveModelWorkspaceView(tui.activeWorkspaceModal).flat;
              const target = Number.isFinite(idx) ? flat[idx] : undefined;
              if (target) {
                const clampedSel = Math.max(0, Math.min(flat.length - 1, tui.activeWorkspaceModal.selectedIndex));
                if (clampedSel === idx) {
                  if (target.kind === 'provider') {
                    tui.activeWorkspaceModal.selectedProvider = target.provider.id;
                    tui.activeWorkspaceModal.query = '';
                    tui.activeWorkspaceModal.selectedIndex = 0;
                    actions.renderNow();
                  } else {
                    const hostGen = tui.hostGen;
                    const targetSessionId = tui.activeWorkspaceModal.sessionId ?? tui.activeSessionId;
                    actions.closeModal(null);
                    void tui.client.call('session.update', { sessionId: targetSessionId, model: target.model.id })
                      .then(() => {
                        if (tui.closed || tui.hostGen !== hostGen) return;
                        void tui.client.call('settings.set', { key: 'model.default', value: target.model.id }).catch(() => {});
                        actions.setTransientStatus(`Model set to "${target.model.id}"`);
                      })
                      .catch((err) => {
                        if (tui.closed || tui.hostGen !== hostGen) return;
                        actions.setTransientStatus(`Model error: ${err instanceof Error ? err.message : String(err)}`);
                      });
                  }
                } else {
                  tui.activeWorkspaceModal.selectedIndex = idx;
                  actions.renderNow();
                }
              }
            }
          } else if (tui.activeWorkspaceModal?.kind === 'changes') {
            if (tui.activeWorkspaceModal.commentMode || tui.activeWorkspaceModal.commitMode) {
              return;
            }
            if (hit.id.startsWith('tab:')) {
              const scope = hit.id.slice('tab:'.length) as ChangesViewScope;
              if (['working', 'staged', 'head', 'session'].includes(scope)) {
                switchChangesScope(tui, actions, tui.activeWorkspaceModal, scope);
              }
            } else if (hit.id.startsWith('file:')) {
              const idx = Number.parseInt(hit.id.slice('file:'.length), 10);
              if (Number.isFinite(idx) && idx >= 0 && idx < tui.activeWorkspaceModal.files.length) {
                tui.activeWorkspaceModal.selectedIndex = idx;
                tui.activeWorkspaceModal.diffScrollOffset = 0;
                actions.renderNow();
              }
            }
          } else if (hit.id.startsWith('bookmark:') && tui.activeWorkspaceModal?.kind === 'bookmarks') {
            const idx = Number.parseInt(hit.id.slice('bookmark:'.length), 10);
            const filtered = filterBookmarks(tui.bookmarks.list(), tui.activeWorkspaceModal.query);
            if (Number.isFinite(idx) && filtered[idx]) {
              if (tui.activeWorkspaceModal.selectedIndex === idx) {
                handleWorkspaceModalKey(tui, actions, { kind: 'key', name: 'return' }, 'choose');
              } else {
                tui.activeWorkspaceModal.selectedIndex = idx;
                actions.renderNow();
              }
            }
          } else if (tui.activeWorkspaceModal?.kind === 'mcp') {
            if (tui.activeWorkspaceModal.confirmRemoveId) {
              return;
            }
            if (tui.activeWorkspaceModal.mode === 'form') {
              if (hit.id.startsWith('mcp-field:')) {
                const idx = Number.parseInt(hit.id.slice('mcp-field:'.length), 10);
                if (idx === 0 || idx === 1 || idx === 2 || idx === 3) {
                  tui.activeWorkspaceModal.formField = idx;
                  actions.renderNow();
                }
              }
            } else if (hit.id.startsWith('mcp:')) {
              const idx = Number.parseInt(hit.id.slice('mcp:'.length), 10);
              if (Number.isFinite(idx) && idx >= 0) {
                tui.activeWorkspaceModal.selectedIndex = idx;
                actions.renderNow();
              }
            }
          } else if (hit.id.startsWith('compaction:') && tui.activeWorkspaceModal?.kind === 'compaction') {
            const idx = Number.parseInt(hit.id.slice('compaction:'.length), 10);
            if (Number.isFinite(idx) && idx >= 0 && idx < tui.activeWorkspaceModal.entries.length) {
              tui.activeWorkspaceModal.selectedIndex = idx;
              actions.renderNow();
            }
          } else if (tui.activeWorkspaceModal?.kind === 'providers') {
            if (tui.activeWorkspaceModal.mode !== 'browse') {
              return;
            }
            if (hit.id.startsWith('tab:pfilt:')) {
              const f = hit.id.slice('tab:pfilt:'.length) as ProviderFilterTab;
              if (['all', 'subscriptions', 'configured', 'unconfigured'].includes(f)) {
                tui.activeWorkspaceModal.filter = f;
                tui.activeWorkspaceModal.selectedIndex = 0;
                actions.renderNow();
              }
            } else if (hit.id === 'tab:prefresh') {
              handleWorkspaceModalKey(tui, actions, { kind: 'key', name: 'r', ctrl: true }, null);
            } else if (hit.id.startsWith('prov:')) {
              const idx = Number.parseInt(hit.id.slice('prov:'.length), 10);
              if (Number.isFinite(idx) && idx >= 0) {
                if (tui.activeWorkspaceModal.selectedIndex === idx) {
                  handleWorkspaceModalKey(tui, actions, { kind: 'key', name: 'return' }, 'choose');
                } else {
                  tui.activeWorkspaceModal.selectedIndex = idx;
                  actions.renderNow();
                }
              }
            }
          } else if (tui.activeWorkspaceModal?.kind === 'drivers') {
            if (hit.id.startsWith('drv:')) {
              const idx = Number.parseInt(hit.id.slice('drv:'.length), 10);
              if (Number.isFinite(idx) && idx >= 0 && idx < tui.activeWorkspaceModal.drivers.length) {
                if (tui.activeWorkspaceModal.selectedIndex === idx) {
                  handleWorkspaceModalKey(tui, actions, { kind: 'key', name: 'return' }, 'choose');
                } else {
                  tui.activeWorkspaceModal.selectedIndex = idx;
                  actions.renderNow();
                }
              }
            }
          } else if (tui.activeWorkspaceModal?.kind === 'permissions') {
            if (tui.activeWorkspaceModal.addingNeverRun) {
              return;
            }
            if (hit.id.startsWith('tab:ptab:')) {
              const t = hit.id.slice('tab:ptab:'.length) as PermissionsTab;
              if (['rules', 'never-run', 'exposure'].includes(t)) {
                tui.activeWorkspaceModal.tab = t;
                tui.activeWorkspaceModal.selectedIndex = 0;
                actions.renderNow();
              }
            } else if (hit.id.startsWith('perm:')) {
              const idx = Number.parseInt(hit.id.slice('perm:'.length), 10);
              if (Number.isFinite(idx) && idx >= 0) {
                tui.activeWorkspaceModal.selectedIndex = idx;
                actions.renderNow();
              }
            }
          } else if (tui.activeWorkspaceModal?.kind === 'inspector') {
            if (hit.id.startsWith('insp:')) {
              const idx = Number.parseInt(hit.id.slice('insp:'.length), 10);
              if (Number.isFinite(idx) && idx >= 0) {
                if (tui.activeWorkspaceModal.selectedIndex === idx) {
                  handleWorkspaceModalKey(tui, actions, { kind: 'key', name: 'return' }, 'choose');
                } else {
                  tui.activeWorkspaceModal.selectedIndex = idx;
                  actions.renderNow();
                }
              }
            }
          } else if (tui.activeWorkspaceModal?.kind === 'setup') {
            if (hit.id.startsWith('setup-topic:')) {
              const idx = Number.parseInt(hit.id.slice('setup-topic:'.length), 10);
              if (Number.isFinite(idx) && idx >= 0 && idx < ONBOARDING_TOPICS.length) {
                tui.activeWorkspaceModal.topicIndex = idx;
                tui.activeWorkspaceModal.selectedIndex = 0;
                tui.activeWorkspaceModal.pendingYoloConfirm = false;
                actions.renderNow();
              }
            } else if (hit.id.startsWith('setup-field:')) {
              const idx = Number.parseInt(hit.id.slice('setup-field:'.length), 10);
              if (Number.isFinite(idx) && idx >= 0) {
                tui.activeWorkspaceModal.pendingYoloConfirm = false;
                if (tui.activeWorkspaceModal.selectedIndex === idx) {
                  handleWorkspaceModalKey(tui, actions, { kind: 'key', name: 'return' }, 'choose');
                } else {
                  tui.activeWorkspaceModal.selectedIndex = idx;
                  actions.renderNow();
                }
              }
            }
          }
        }
      }
      return;
    }

    // Handle clicks on floating composer popup rows (`popup:<idx>`) & inline approval buttons (`approval:y|a|w|n`)
    if (ev.kind === 'mouse_down' && ev.button === 0 && frame.modalHitTargets && frame.modalHitTargets.length > 0) {
      const hit = frame.modalHitTargets.find((h) =>
        ev.col >= h.x && ev.col < h.x + h.width && ev.row >= h.y && ev.row < h.y + h.height,
      );
      if (hit?.id.startsWith('popup:')) {
        const idx = Number.parseInt(hit.id.slice('popup:'.length), 10);
        const activeSlash = getActiveSlashCompletions(tui);
        const sel = Number.isFinite(idx) ? activeSlash?.items[idx] : undefined;
        if (sel) {
          if (sel.command.startsWith('@')) {
            const curText = tui.composer.getDisplayText();
            const suffix = sel.command.endsWith('/') ? '' : ' ';
            tui.composer.setValue(curText.replace(/@[A-Za-z0-9._/-]*$/, () => `${sel.command}${suffix}`));
            actions.renderNow();
          } else if (PARAMETERIZED_SLASH_COMMANDS.has(sel.command)) {
            tui.composer.setValue(`/${sel.command} `);
            actions.renderNow();
          } else {
            tui.composer.clear();
            actions.submitPromptText(`/${sel.command}`);
          }
        }
        return;
      }
      if (hit?.id.startsWith('approval:')) {
        if (tui.pendingPluginPrompts.length > 0) return;
        const rest = hit.id.slice('approval:'.length);
        const sep = rest.indexOf(':');
        const key = sep >= 0 ? rest.slice(0, sep) : rest;
        const targetApprovalId = sep >= 0 ? rest.slice(sep + 1) : undefined;
        const pendingApproval = tui.client.getState().approvals.find(
          (a) =>
            a.sessionId === tui.activeSessionId
            && !tui.resolvingApprovalIds.has(a.id)
            && (targetApprovalId ? a.id === targetApprovalId : a.id === tui.shownApprovalId),
        );
        if (pendingApproval && key === 'd' && frame.visibleApprovalId === pendingApproval.id) {
          actions.openApprovalDetailModal(pendingApproval);
          return;
        }
        const approvalReady =
          pendingApproval !== undefined
          && frame.visibleApprovalId === pendingApproval.id
          && pendingApproval.id === tui.shownApprovalId
          && tui.shownApprovalAt > 0
          && Date.now() - tui.shownApprovalAt >= APPROVAL_KEY_GRACE_MS;
        if (
          pendingApproval
          && frame.visibleApprovalId === pendingApproval.id
          && pendingApproval.id === tui.shownApprovalId
          && (key === 'y' || key === 'a' || key === 'w' || key === 'n')
        ) {
          if (!approvalReady) {
            actions.setTransientStatus('Approval just appeared — review and click again to confirm', 1500);
            return;
          }
          if (key === 'a' || key === 'w') {
            const targetScope: 'session' | 'workspace' = key === 'a' ? 'session' : 'workspace';
            const now = Date.now();
            const curConfirm = tui.pendingApprovalScopeConfirm;
            const sameArmed =
              curConfirm !== null
              && curConfirm.approvalId === pendingApproval.id
              && curConfirm.scope === targetScope
              && now <= curConfirm.expiresAt;
            if (!sameArmed) {
              tui.pendingApprovalScopeConfirm = {
                approvalId: pendingApproval.id,
                scope: targetScope,
                armedAt: now,
                expiresAt: now + APPROVAL_SCOPE_CONFIRM_MS,
              };
              actions.setTransientStatus(
                `Click "${key}" again within 5s to confirm persistent ${targetScope} approval for "${pendingApproval.toolName}" (Esc/n to cancel)`,
                APPROVAL_SCOPE_CONFIRM_MS,
              );
              return;
            }
            if (now - curConfirm.armedAt < APPROVAL_SCOPE_CONFIRM_MIN_DELAY_MS) {
              return;
            }
          }
          const hostGen = tui.hostGen;
          tui.pendingApprovalScopeConfirm = null;
          tui.resolvingApprovalIds.add(pendingApproval.id);
          actions.renderNow();
          void tui.client.call('approval.resolve', {
            approvalId: pendingApproval.id,
            approved: key !== 'n',
            scope: key === 'a' ? 'session' : key === 'w' ? 'workspace' : 'once',
          }).then(() => {
            if (tui.closed || tui.hostGen !== hostGen) return;
            actions.setTransientStatus(`Approval ${key === 'n' ? 'denied' : 'approved'}`);
          }).catch((err) => {
            if (tui.closed || tui.hostGen !== hostGen) return;
            actions.setTransientStatus(`Approval error: ${err instanceof Error ? err.message : String(err)}`);
          }).finally(() => {
            if (tui.hostGen === hostGen) {
              tui.resolvingApprovalIds.delete(pendingApproval.id);
              actions.renderNow();
            }
          });
        }
        return;
      }
    }

    // Handle clickable status bar regions (`main:footer-targets.ts`)
    if (ev.kind === 'mouse_down' && ev.button === 0 && frame.footerTargets) {
      const fHit = frame.footerTargets.find((t) =>
        ev.row === t.row && ev.col >= t.startCol && ev.col <= t.endCol,
      );
      if (fHit) {
        const safeOpenModal = (kind: Parameters<typeof actions.openWorkspaceModal>[0]): void => {
          void actions.openWorkspaceModal(kind).catch((err) => {
            if (!tui.closed) actions.setTransientStatus(`Modal error: ${err instanceof Error ? err.message : String(err)}`);
          });
        };
        if (fHit.id === 'autonomy') safeOpenModal('autonomy');
        else if (fHit.id === 'changes') safeOpenModal('changes');
        else if (fHit.id === 'context') safeOpenModal('context');
        else if (fHit.id === 'model') safeOpenModal('model');
        else if (fHit.id === 'palette') {
          void actions.openCommandPalette().catch((err) => {
            if (!tui.closed) actions.setTransientStatus(`Palette error: ${err instanceof Error ? err.message : String(err)}`);
          });
        }
        else if (fHit.id === 'fleet') { tui.fleetPaneOpen = !tui.fleetPaneOpen; actions.renderNow(); }
        return;
      }
    }

    if (frame.historyLines.length === 0) return;
    const rawVpRow = ev.row - frame.transcriptStartRow;
    const outsideViewport = rawVpRow < 0 || rawVpRow >= frame.transcriptHeight;
    if (ev.kind === 'mouse_down' && outsideViewport) {
      return;
    }
    if ((ev.kind === 'mouse_drag' || ev.kind === 'mouse_up') && !tui.selection.isDragging() && outsideViewport) {
      return;
    }
    const vpRow = Math.max(0, Math.min(Math.max(0, frame.transcriptHeight - 1), rawVpRow));
    const clampedCol = Math.max(0, Math.min(frame.cols, ev.col));
    const histRow = SelectionManager.viewportRowToHistoryRow(
      vpRow,
      frame.scrollTop,
      frame.transcriptHeight,
      frame.historyLines.length,
      'bottom',
    );
    if (ev.kind === 'mouse_down' && ev.button === 0) {
      tui.kbSelCursor = null;
      tui.selection.startDrag(clampedCol, histRow);
      tui.pressedTreeRow = treeBlockAt(tui, histRow)?.id;
      actions.renderNow();
    } else if (ev.kind === 'mouse_drag' && ev.button === 0) {
      tui.selection.updateDrag(clampedCol, histRow);
      actions.renderNow();
    } else if (ev.kind === 'mouse_up' && (ev.button === 0 || tui.selection.isDragging())) {
      tui.selection.endDrag(clampedCol, histRow);
      if (!tui.selection.hasSelection() && ev.button === 0) clickTreeRow(tui, actions, histRow, clampedCol);
      actions.copyActiveSelection();
      actions.renderNow();
    }
    return;
  }

  // A paste key reads the clipboard here; so does a terminal's own paste that carried no text,
  // which is what a terminal sends when the clipboard holds an image.
  if (ev.kind === 'paste' ? ev.text === '' : ev.kind === 'key' && tui.keybindings.isBoundTo(ev, 'composer.paste')) {
    void pasteFromClipboard(tui, actions);
    return;
  }

  if (handleTuiSecretPromptInput(tui, actions, ev)) return;

  if (ev.kind === 'paste') {
    if (tui.keybindings.isLeaderPending()) {
      tui.keybindings.cancelLeader();
    }
    tui.pendingApprovalScopeConfirm = null;
    tui.selection.clear();
    tui.kbSelCursor = null;
    const singleLinePaste = stripAllAnsi(ev.text).replace(/[\r\n]+/g, ' ');
    if (tui.activeWorkspaceModal) {
      const wm = tui.activeWorkspaceModal;
      if (wm.kind === 'changes') {
        if (wm.commentMode) {
          wm.commentDraft += singleLinePaste;
          actions.renderNow();
        } else if (wm.commitMode) {
          wm.commitDraft += singleLinePaste;
          actions.renderNow();
        }
      } else if (wm.kind === 'bookmarks') {
        wm.query += singleLinePaste;
        wm.selectedIndex = 0;
        actions.renderNow();
      } else if (wm.kind === 'mcp') {
        if (wm.mode === 'form') {
          if (wm.formField === 0) {
            wm.form.name += singleLinePaste;
            actions.renderNow();
          } else if (wm.formField === 3) {
            wm.form.target += singleLinePaste;
            actions.renderNow();
          }
        } else if (!wm.confirmRemoveId) {
          wm.query += singleLinePaste;
          wm.selectedIndex = 0;
          actions.renderNow();
        }
      } else if (wm.kind === 'model') {
        wm.query += singleLinePaste;
        wm.selectedIndex = 0;
        actions.renderNow();
      } else if (wm.kind === 'providers') {
        if (wm.mode === 'set-key') {
          wm.keyDraft += singleLinePaste;
        } else if (wm.mode === 'oauth-pending') {
          wm.codeDraft += singleLinePaste;
        } else if (wm.mode === 'browse') {
          wm.query += singleLinePaste;
          wm.selectedIndex = 0;
        }
        actions.renderNow();
      } else if (wm.kind === 'permissions') {
        if (wm.addingNeverRun) {
          wm.neverRunDraft += singleLinePaste;
          actions.renderNow();
        }
      } else if (wm.kind === 'inspector') {
        wm.query += singleLinePaste;
        wm.selectedIndex = 0;
        actions.renderNow();
      } else if (wm.kind === 'settings' || wm.kind === 'sessions' || wm.kind === 'modules') {
        wm.query += singleLinePaste;
        wm.selectedIndex = 0;
        actions.renderNow();
      } else if (wm.kind === 'setup') {
        const topic = ONBOARDING_TOPICS[wm.topicIndex] ?? 'model';
        const fields = wm.fieldsByTopic[topic] ?? [];
        const f = fields[wm.selectedIndex];
        if (f && typeof f.value === 'string' && (f.kind === 'text' || f.kind === 'masked' || f.kind === 'modelPicker')) {
          wm.pendingYoloConfirm = false;
          fields[wm.selectedIndex] = { ...f, value: f.value + singleLinePaste, dirty: true, validationError: undefined };
          actions.renderNow();
        }
      }
      return;
    }
    if (tui.modal?.kind === 'picker') {
      tui.modal = { ...tui.modal, query: tui.modal.query + singleLinePaste, selectedIndex: 0 };
      actions.renderNow();
      return;
    }
    if (tui.modal) return;
    if (tui.search.active) {
      tui.search = { ...tui.search, query: tui.search.query + singleLinePaste, matchIndex: 0 };
      actions.renderNow();
      return;
    }
    tui.composer.insertPaste(stripAllAnsi(ev.text));
    actions.renderNow();
    return;
  }

  // `ev` is strictly `{ kind: 'key', ... }`
  if (ev.kind !== 'key') return;

  const keyInput = {
    name: ev.name,
    ...(ev.ctrl ? { ctrl: true } : {}),
    ...(ev.alt ? { alt: true } : {}),
    ...(ev.shift ? { shift: true } : {}),
  };

  // 1. Active Modal takes priority
  if (tui.modal) {
    tui.keybindings.cancelLeader();
    const nav = tui.keybindings.translateNavigation(keyInput);
    if (tui.activeWorkspaceModal) {
      handleWorkspaceModalKey(tui, actions, ev, nav);
      return;
    }
    if (nav === 'back' || (ev.ctrl && ev.name === 'c')) {
      actions.closeModal(null);
      return;
    }
    if (tui.modal.kind === 'shortcuts') {
      const { cols, rows } = tui.getSize();
      const { maxScroll } = measureShortcutsModalScroll(cols, rows);
      const cur = Math.max(0, Math.min(maxScroll, tui.modal.selectedIndex));
      if (nav === 'choose' || ev.char === '?' || ev.char === 'q') {
        actions.closeModal(null);
      } else if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
        const step = ev.name === 'home' ? maxScroll : ev.name === 'pageup' ? 8 : 1;
        tui.modal = { ...tui.modal, selectedIndex: Math.max(0, cur - step) };
        actions.renderNow();
      } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
        const step = ev.name === 'end' ? maxScroll : ev.name === 'pagedown' ? 8 : 1;
        tui.modal = { ...tui.modal, selectedIndex: Math.min(maxScroll, cur + step) };
        actions.renderNow();
      }
      return;
    }
    if (tui.modal.kind === 'surface' && !tui.modal.surfaceLayer) {
      const { cols, rows } = tui.getSize();
      const { maxScroll } = measureSurfaceModalScroll(tui.modal.bodyLines ?? [], cols, rows);
      if (nav === 'choose' || ev.char === 'q') {
        actions.closeModal(null);
      } else if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
        const step = ev.name === 'home' ? maxScroll : ev.name === 'pageup' ? 8 : 1;
        tui.modal = { ...tui.modal, selectedIndex: Math.max(0, Math.min(maxScroll, tui.modal.selectedIndex) - step) };
        actions.renderNow();
      } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
        const step = ev.name === 'end' ? maxScroll : ev.name === 'pagedown' ? 8 : 1;
        tui.modal = { ...tui.modal, selectedIndex: Math.min(maxScroll, tui.modal.selectedIndex + step) };
        actions.renderNow();
      }
      return;
    }
    const filtered = filterPickerItems(tui.modal.items, tui.modal.query);
    if (nav === 'move-up' || (ev.ctrl && ev.name === 'p') || ev.name === 'pageup' || ev.name === 'home') {
      const nextIdx = filtered.length === 0
        ? 0
        : ev.name === 'home'
          ? 0
          : ev.name === 'pageup'
            ? Math.max(0, tui.modal.selectedIndex - 5)
            : (tui.modal.selectedIndex - 1 + filtered.length) % filtered.length;
      tui.modal = { ...tui.modal, selectedIndex: nextIdx };
      actions.renderNow();
    } else if (nav === 'move-down' || (ev.ctrl && ev.name === 'n') || ev.name === 'pagedown' || ev.name === 'end') {
      const nextIdx = filtered.length === 0
        ? 0
        : ev.name === 'end'
          ? filtered.length - 1
          : ev.name === 'pagedown'
            ? Math.min(filtered.length - 1, tui.modal.selectedIndex + 5)
            : (tui.modal.selectedIndex + 1) % filtered.length;
      tui.modal = { ...tui.modal, selectedIndex: nextIdx };
      actions.renderNow();
    } else if (ev.name === 'tab') {
      const picked = filtered[tui.modal.selectedIndex];
      if (picked) {
        const slashMatch = /\(\/([a-z0-9-]+)\)$/.exec(picked.label);
        const fillText = picked.id.startsWith('cmd:')
          ? `/${picked.id.slice(4)} `
          : slashMatch
            ? `/${slashMatch[1]} `
            : picked.label.startsWith('/')
              ? `${picked.label} `
              : null;
        if (fillText) {
          actions.closeModal(null);
          tui.composer.setValue(fillText);
          actions.renderNow();
        }
      }
    } else if (nav === 'choose') {
      actions.closeModal(filtered[tui.modal.selectedIndex] ?? null);
    } else if (ev.name === 'backspace') {
      tui.modal = { ...tui.modal, query: deleteLastCodePoint(tui.modal.query), selectedIndex: 0 };
      actions.renderNow();
    } else if (ev.ctrl && ev.name === 'u') {
      tui.modal = { ...tui.modal, query: '', selectedIndex: 0 };
      actions.renderNow();
    } else if (ev.char && !ev.ctrl && !ev.alt) {
      tui.modal = { ...tui.modal, query: tui.modal.query + ev.char, selectedIndex: 0 };
      actions.renderNow();
    }
    return;
  }

  // 2. Active In-Transcript Search (Ctrl+F)
  if (tui.search.active) {
    tui.keybindings.cancelLeader();
    if (ev.name === 'escape' || (ev.ctrl && (ev.name === 'f' || ev.name === 'c'))) {
      tui.search = { active: false, query: '', matchIndex: 0 };
      actions.renderNow();
    } else if (ev.name === 'return') {
      tui.search = { ...tui.search, matchIndex: tui.search.matchIndex + (ev.shift ? -1 : 1) };
      actions.renderNow();
    } else if (ev.name === 'backspace') {
      tui.search = { ...tui.search, query: deleteLastCodePoint(tui.search.query), matchIndex: 0 };
      actions.renderNow();
    } else if (ev.ctrl && ev.name === 'u') {
      tui.search = { ...tui.search, query: '', matchIndex: 0 };
      actions.renderNow();
    } else if (ev.char && !ev.ctrl && !ev.alt) {
      tui.search = { ...tui.search, query: tui.search.query + ev.char, matchIndex: 0 };
      actions.renderNow();
    }
    return;
  }

  // Keyboard text selection (`Shift+Arrows`) when composer is empty — anchor inside visible viewport
  if (ev.shift && !ev.ctrl && !ev.alt && tui.composer.isEmpty() && ['up', 'down', 'left', 'right'].includes(ev.name)) {
    const frame = tui.compositor.getLastFrame();
    if (frame && frame.historyLines.length > 0) {
      const visibleBottom = Math.max(
        0,
        Math.min(frame.historyLines.length - 1, frame.scrollTop + Math.max(0, frame.transcriptHeight - 1)),
      );
      const cur = tui.kbSelCursor ?? { row: visibleBottom, col: 0 };
      const next = {
        row: Math.max(0, Math.min(frame.historyLines.length - 1, cur.row + (ev.name === 'up' ? -1 : ev.name === 'down' ? 1 : 0))),
        col: Math.max(0, Math.min(frame.cols, cur.col + (ev.name === 'left' ? -1 : ev.name === 'right' ? 1 : 0))),
      };
      tui.selection.extendByKeyboard(cur, next);
      tui.kbSelCursor = next;
      actions.renderNow();
      return;
    }
  }

  // Copy active selection on Ctrl+C (before falling through to cancel/exit)
  if (ev.ctrl && ev.name === 'c') {
    tui.keybindings.cancelLeader();
    if (tui.selection.hasSelection()) {
      actions.copyActiveSelection();
      tui.selection.clear();
      tui.kbSelCursor = null;
      actions.renderNow();
      return;
    }
    if (isTurnRunning(tui)) {
      void tui.client.call('turn.cancel', { sessionId: tui.activeSessionId }).catch(() => {});
      actions.setTransientStatus('Cancelled active turn');
    } else if (!tui.composer.isEmpty()) {
      tui.composer.clear();
      actions.renderNow();
    } else {
      tui.finishLoop?.();
    }
    return;
  }

  // Clear selection on any other key press (never fall through into single-key tool approval)
  let clearedSelectionThisEvent = false;
  if (tui.selection.hasSelection()) {
    if (ev.char === 'y' && tui.composer.isEmpty() && !ev.ctrl && !ev.alt && !ev.shift) {
      actions.copyActiveSelection();
      tui.selection.clear();
      tui.kbSelCursor = null;
      actions.renderNow();
      return;
    }
    tui.selection.clear();
    tui.kbSelCursor = null;
    clearedSelectionThisEvent = true;
    actions.renderNow();
    if (ev.name === 'escape') {
      return;
    }
  }

  if (ev.ctrl && ev.name === 'd' && tui.composer.isEmpty()) {
    tui.finishLoop?.();
    return;
  }

  if (ev.name === 'escape') {
    if (tui.pendingYoloConfirmUntil > 0) {
      tui.pendingYoloConfirmUntil = 0;
      actions.setTransientStatus('Cancelled YOLO! autonomy confirmation');
      actions.renderNow();
      return;
    }
    if (tui.pendingApprovalScopeConfirm) {
      tui.pendingApprovalScopeConfirm = null;
      actions.setTransientStatus('Cancelled persistent approval confirmation');
      actions.renderNow();
      return;
    }
    if (tui.keybindings.isLeaderPending()) {
      tui.keybindings.cancelLeader();
      actions.setTransientStatus('Cancelled leader chord');
      return;
    }
    if (tui.workTreeFocus.isFocused()) {
      tui.workTreeFocus.leaveFocus();
      actions.renderNow();
      return;
    }
    if (isTurnRunning(tui)) {
      void tui.client.call('turn.cancel', { sessionId: tui.activeSessionId }).catch(() => {});
      actions.setTransientStatus('Cancelled active turn');
    } else if (tui.fleetPaneOpen) {
      tui.fleetPaneOpen = false;
      actions.renderNow();
    } else if (!tui.composer.isEmpty()) {
      tui.composer.clear();
      actions.renderNow();
    }
    return;
  }

  // 3. Rebindable Global & Leader Keybindings (`KeybindingsManager`)
  const wasLeaderPending = tui.keybindings.isLeaderPending();
  const resolvedAction = tui.keybindings.resolve(keyInput, ['global', 'composer']);
  if (resolvedAction !== 'mode.cycle' && tui.pendingYoloConfirmUntil > 0) {
    tui.pendingYoloConfirmUntil = 0;
  }
  if (resolvedAction === 'leader') {
    actions.setTransientStatus('Leader (Ctrl+G) — e:$EDITOR · m:Models · d:Diff · c:Context · b:Bookmarks · p:MCP · s:Setup');
    return;
  }
  // If leader chord was active and the follow-up key was unbound, consume/cancel instead of leaking into composer!
  if (wasLeaderPending && resolvedAction === null) {
    actions.setTransientStatus(`Cancelled Ctrl+G chord (unbound key "${ev.name}")`);
    return;
  }
  if (resolvedAction === 'palette.open') {
    void actions.openCommandPalette().catch((err) => actions.setTransientStatus(`Palette error: ${err instanceof Error ? err.message : String(err)}`));
    return;
  }
  if (resolvedAction === 'history.search') {
    void actions.openHistorySearch().catch((err) => actions.setTransientStatus(`History error: ${err instanceof Error ? err.message : String(err)}`));
    return;
  }
  if (resolvedAction === 'transcript.search') {
    tui.search = { active: true, query: '', matchIndex: 0 };
    actions.renderNow();
    return;
  }
  if (resolvedAction === 'fleet.toggle') {
    tui.fleetPaneOpen = !tui.fleetPaneOpen;
    actions.renderNow();
    return;
  }
  if (resolvedAction === 'editor.open') {
    actions.openExternalEditorNow();
    return;
  }
  const safeOpenWorkspace = (kind: Parameters<typeof actions.openWorkspaceModal>[0]): void => {
    void actions.openWorkspaceModal(kind).catch((err) => {
      if (!tui.closed) actions.setTransientStatus(`Modal error: ${err instanceof Error ? err.message : String(err)}`);
    });
  };
  if (resolvedAction === 'modal.models') { safeOpenWorkspace('model'); return; }
  if (resolvedAction === 'modal.diff') { safeOpenWorkspace('changes'); return; }
  if (resolvedAction === 'modal.context') { safeOpenWorkspace('context'); return; }
  if (resolvedAction === 'modal.bookmarks') { safeOpenWorkspace('bookmarks'); return; }
  if (resolvedAction === 'modal.mcp') { safeOpenWorkspace('mcp'); return; }
  if (resolvedAction === 'modal.setup') { safeOpenWorkspace('setup'); return; }
  if (resolvedAction === 'blocks.actions' && tui.composer.isEmpty()) {
    void actions.openBlockActionsModal().catch((err) => {
      if (!tui.closed) actions.setTransientStatus(`Block actions error: ${err instanceof Error ? err.message : String(err)}`);
    });
    return;
  }
  if (resolvedAction === 'mode.cycle') {
    const curLevel = getCurrentAutonomyLevel(tui);
    const curIdx = AUTONOMY_LEVELS.indexOf(curLevel);
    const nextLevel = AUTONOMY_LEVELS[(curIdx + 1) % AUTONOMY_LEVELS.length]!;
    if (nextLevel === 'yolo' && Date.now() > tui.pendingYoloConfirmUntil) {
      tui.pendingYoloConfirmUntil = Date.now() + 5_000;
      actions.setTransientStatus('Press Shift+Tab again within 5s to confirm YOLO! autonomy', 5_000);
      return;
    }
    tui.pendingYoloConfirmUntil = 0;
    void actions.applyAutonomyLevel(nextLevel).catch((err) => actions.setTransientStatus(err instanceof Error ? err.message : String(err)));
    return;
  }

  // 4. Live Work Tree keyboard focus (`Alt+Up` or rebound `work-tree.focus`)
  let exitedWorkTreeThisEvent = false;
  if (tui.workTreeFocus.isFocused()) {
    const wtAction = tui.workTreeFocus.handleKey(keyInput, tui.cachedWorkTree.blocks);
    if (runTreeAction(tui, actions, wtAction)) return;
    if (wtAction.passThrough) {
      exitedWorkTreeThisEvent = true;
    }
  }

  if (resolvedAction === 'work-tree.focus') {
    if (tui.workTreeFocus.enterFocus(tui.cachedWorkTree.blocks, lastVisibleTreeRow(tui))) {
      const focusedBlk = tui.workTreeFocus.findFocused(tui.cachedWorkTree.blocks);
      if (focusedBlk) scrollToTreeRow(tui, focusedBlk.startRow);
      actions.setTransientStatus(TREE_KEYS_HINT);
      actions.renderNow();
      return;
    }
    tui.compositor.scrollBy(Math.max(4, Math.floor(tui.getSize().rows / 2)));
    actions.renderNow();
    return;
  }

  // Rebindable Scrollback navigation
  if (resolvedAction === 'scroll.page-up') {
    tui.compositor.scrollBy(Math.max(4, Math.floor(tui.getSize().rows / 2)));
    actions.renderNow();
    return;
  }
  if (resolvedAction === 'scroll.page-down') {
    tui.compositor.scrollBy(-Math.max(4, Math.floor(tui.getSize().rows / 2)));
    actions.renderNow();
    return;
  }
  if ((ev.name === 'end' && tui.composer.isEmpty()) || resolvedAction === 'scroll.bottom') {
    tui.compositor.scrollToBottom();
    actions.renderNow();
    return;
  }
  if (resolvedAction === 'scroll.top') {
    tui.compositor.scrollToTop();
    actions.renderNow();
    return;
  }

  // Case-sensitive, grace-windowed, paste-burst-protected single-key approval resolution when
  // composer is empty, no plugin prompt is awaiting input, selection was not just cleared, and the
  // target approval is genuinely rendered and unobstructed on the active screen frame.
  // Persistent scopes (`a` = session, `w` = workspace) require explicit 2-step confirmation with a
  // minimum arming delay so unbracketed pastes or coalesced chunks can never grant persistent approvals.
  const nowMs = Date.now();
  const isBurstBatch = Boolean(opts?.isBurstBatch);
  const approvalPasteRes = ev.char
    ? trackPasteFloodGuard(tui.approvalPasteGuard, nowMs)
    : { dispatch: !tui.approvalPasteGuard.suspended, showHintNow: false };
  const allowSingleKeyApproval = !isBurstBatch && approvalPasteRes.dispatch;
  const pendingApproval = tui.client.getState().approvals.find(
    (a) => a.sessionId === tui.activeSessionId && !tui.resolvingApprovalIds.has(a.id),
  );
  const lastFrame = tui.compositor.getLastFrame();
  const approvalVisible =
    pendingApproval !== undefined
    && lastFrame?.visibleApprovalId === pendingApproval.id;
  const exactChar = ev.char ?? '';
  if (
    approvalVisible
    && allowSingleKeyApproval
    && tui.pendingPluginPrompts.length === 0
    && !clearedSelectionThisEvent
    && !exitedWorkTreeThisEvent
    && tui.composer.isEmpty()
    && !ev.ctrl
    && !ev.alt
    && !ev.shift
    && exactChar === 'd'
  ) {
    actions.openApprovalDetailModal(pendingApproval);
    return;
  }
  const approvalReady =
    approvalVisible
    && pendingApproval.id === tui.shownApprovalId
    && tui.shownApprovalAt > 0
    && nowMs - tui.shownApprovalAt >= APPROVAL_KEY_GRACE_MS;
  if (
    approvalReady
    && allowSingleKeyApproval
    && tui.pendingPluginPrompts.length === 0
    && !clearedSelectionThisEvent
    && !exitedWorkTreeThisEvent
    && tui.composer.isEmpty()
    && !ev.ctrl
    && !ev.alt
    && !ev.shift
    && (exactChar === 'y' || exactChar === 'a' || exactChar === 'w' || exactChar === 'n')
  ) {
    if (exactChar === 'a' || exactChar === 'w') {
      const targetScope: 'session' | 'workspace' = exactChar === 'a' ? 'session' : 'workspace';
      const curConfirm = tui.pendingApprovalScopeConfirm;
      const sameArmed =
        curConfirm !== null
        && curConfirm.approvalId === pendingApproval.id
        && curConfirm.scope === targetScope
        && nowMs <= curConfirm.expiresAt;
      if (!sameArmed) {
        tui.pendingApprovalScopeConfirm = {
          approvalId: pendingApproval.id,
          scope: targetScope,
          armedAt: nowMs,
          expiresAt: nowMs + APPROVAL_SCOPE_CONFIRM_MS,
        };
        actions.setTransientStatus(
          `Press "${exactChar}" again within 5s to confirm persistent ${targetScope} approval for "${pendingApproval.toolName}" (Esc/n to cancel)`,
          APPROVAL_SCOPE_CONFIRM_MS,
        );
        return;
      }
      if (nowMs - curConfirm.armedAt < APPROVAL_SCOPE_CONFIRM_MIN_DELAY_MS) {
        return;
      }
    }
    tui.pendingApprovalScopeConfirm = null;
    const hostGen = tui.hostGen;
    tui.resolvingApprovalIds.add(pendingApproval.id);
    actions.renderNow();
    void tui.client.call('approval.resolve', {
      approvalId: pendingApproval.id,
      approved: exactChar !== 'n',
      scope: exactChar === 'a' ? 'session' : exactChar === 'w' ? 'workspace' : 'once',
    }).then(() => {
      if (tui.closed || tui.hostGen !== hostGen) return;
      actions.setTransientStatus(`Approval ${exactChar === 'n' ? 'denied' : 'approved'}`);
    }).catch((err) => {
      if (tui.closed || tui.hostGen !== hostGen) return;
      actions.setTransientStatus(`Approval error: ${err instanceof Error ? err.message : String(err)}`);
    }).finally(() => {
      if (tui.hostGen === hostGen) {
        tui.resolvingApprovalIds.delete(pendingApproval.id);
        actions.renderNow();
      }
    });
    return;
  }
  if (tui.pendingApprovalScopeConfirm) {
    tui.pendingApprovalScopeConfirm = null;
  }

  // Shortcuts modal on `?` when composer empty (skip on unbracketed paste burst)
  if (ev.char === '?' && !isBurstBatch && tui.composer.isEmpty() && !ev.ctrl && !ev.alt) {
    actions.openShortcutsModal();
    return;
  }

  // 5. Multiline Composer editing & rebindable Emacs Kill Ring actions
  if (resolvedAction === 'composer.kill-to-start') { tui.composer.killToLineStart(); actions.renderNow(); return; }
  if (resolvedAction === 'composer.kill-line') { tui.composer.killToLineEnd(); actions.renderNow(); return; }
  if (resolvedAction === 'composer.kill-word-back') { tui.composer.killWordBackward(); actions.renderNow(); return; }
  if (resolvedAction === 'composer.kill-word-forward') { tui.composer.killWordForward(); actions.renderNow(); return; }
  if (resolvedAction === 'composer.yank') {
    if (!tui.composer.yank()) tui.composer.redo();
    actions.renderNow();
    return;
  }
  if (resolvedAction === 'composer.yank-pop') { tui.composer.yankPop(); actions.renderNow(); return; }

  // Live floating slash-command autocomplete navigation (Up/Down/Tab/Enter)
  const activeSlash = getActiveSlashCompletions(tui);
  if (activeSlash && activeSlash.items.length > 0) {
    if (ev.name === 'up') {
      tui.slashCompletionIndex = (activeSlash.selectedIndex - 1 + activeSlash.items.length) % activeSlash.items.length;
      tui.slashSelectionMoved = true;
      actions.renderNow();
      return;
    }
    if (ev.name === 'down') {
      tui.slashCompletionIndex = (activeSlash.selectedIndex + 1) % activeSlash.items.length;
      tui.slashSelectionMoved = true;
      actions.renderNow();
      return;
    }
    if (ev.name === 'tab') {
      const sel = activeSlash.items[activeSlash.selectedIndex];
      if (sel) {
        if (sel.command.startsWith('@')) {
          const curText = tui.composer.getDisplayText();
          const suffix = sel.command.endsWith('/') ? '' : ' ';
          const replaced = curText.replace(/@[A-Za-z0-9._/-]*$/, () => `${sel.command}${suffix}`);
          tui.composer.setValue(replaced);
        } else {
          const suffix = PARAMETERIZED_SLASH_COMMANDS.has(sel.command) ? ' ' : '';
          tui.composer.setValue(`/${sel.command}${suffix}`);
        }
        actions.renderNow();
      }
      return;
    }
    if (ev.name === 'return' && !ev.shift && !ev.alt) {
      const typed = tui.composer.getDisplayText().trim();
      const sel = activeSlash.items[activeSlash.selectedIndex];
      if (sel && sel.command.startsWith('@')) {
        const curText = tui.composer.getDisplayText();
        const curAtMatch = /(?:^|\s)(@[A-Za-z0-9._/-]*)$/.exec(curText);
        const typedAtToken = curAtMatch?.[1] ?? '';
        const userExplicitlyPicked = activeSlash.selectedIndex > 0 || tui.slashSelectionMoved;
        if (
          !userExplicitlyPicked
          && typedAtToken.length > 1
          && !typedAtToken.endsWith('/')
          && activeSlash.items.some((it) => it.command === typedAtToken)
        ) {
          actions.submitComposer();
          return;
        }
        const suffix = sel.command.endsWith('/') ? '' : ' ';
        const replaced = curText.replace(/@[A-Za-z0-9._/-]*$/, () => `${sel.command}${suffix}`);
        tui.composer.setValue(replaced);
        actions.renderNow();
        return;
      }
      const typedName = typed.startsWith('/') ? typed.slice(1).toLowerCase() : '';
      const exactBuiltin = typedName.length > 0 && tui.slashMap.has(typedName);
      const exactPlugin = typedName.length > 0
        && tui.pluginCommands.some((p) => p.name.trim().replace(/^\/+/, '').toLowerCase() === typedName);
      const exact = exactBuiltin || exactPlugin;
      const userExplicitlyPicked = activeSlash.selectedIndex > 0 || tui.slashSelectionMoved;
      const selName = sel ? sel.command.toLowerCase() : '';
      const selDef = sel ? tui.slashMap.get(selName) : undefined;
      const isPrefixOfSelected = Boolean(sel) && (
        typedName.length === 0
        || selName.startsWith(typedName)
        || (selDef?.aliases ?? []).some((a) => a.toLowerCase().startsWith(typedName))
      );
      // Only auto-replace on Enter if the user explicitly picked a suggestion with Up/Down,
      // OR the typed command is not an exact built-in/plugin command AND is an exact prefix
      // of the top-matched command (never overriding an exact non-built-in/plugin command
      // with a fuzzy substring or summary match).
      if (sel && (userExplicitlyPicked || (!exact && isPrefixOfSelected))) {
        if (PARAMETERIZED_SLASH_COMMANDS.has(sel.command)) {
          tui.composer.setValue(`/${sel.command} `);
          actions.renderNow();
          return;
        }
        tui.composer.clear();
        actions.submitPromptText(`/${sel.command}`);
        return;
      }
    }
  }

  if (ev.name === 'return' && (ev.shift || ev.alt)) {
    tui.composer.insertNewline();
    actions.renderNow();
    return;
  }
  if (ev.ctrl && ev.name === 'j') {
    tui.composer.insertNewline();
    actions.renderNow();
    return;
  }
  if (ev.name === 'return') {
    const guardRes = trackPasteFloodGuard(tui.pasteGuard, Date.now());
    if (!guardRes.dispatch) {
      tui.composer.insertNewline();
      if (guardRes.showHintNow) {
        actions.setTransientStatus('Paste burst detected: inserting newlines instead of sending');
      }
      actions.renderNow();
      return;
    }
    actions.submitComposer();
    return;
  }
  if (ev.name === 'tab') {
    actions.completeComposerToken();
    return;
  }
  if (resolvedAction === 'composer.line-start') { tui.composer.moveLineStart(); actions.renderNow(); return; }
  if (resolvedAction === 'composer.line-end') { tui.composer.moveLineEnd(); actions.renderNow(); return; }
  if (resolvedAction === 'composer.undo') { tui.composer.undo(); actions.renderNow(); return; }
  if (resolvedAction === 'composer.word-left') { tui.composer.moveWordLeft(); actions.renderNow(); return; }
  if (resolvedAction === 'composer.word-right') { tui.composer.moveWordRight(); actions.renderNow(); return; }
  if (ev.name === 'backspace') { tui.composer.backspace(); actions.renderNow(); return; }
  if (ev.name === 'delete') { tui.composer.deleteForward(); actions.renderNow(); return; }
  if (ev.name === 'left') { tui.composer.moveLeft(); actions.renderNow(); return; }
  if (ev.name === 'right') { tui.composer.moveRight(); actions.renderNow(); return; }
  if (ev.name === 'up') { tui.composer.moveUpOrHistory(); actions.renderNow(); return; }
  if (ev.name === 'down') { tui.composer.moveDownOrHistory(); actions.renderNow(); return; }
  if (ev.char && !ev.ctrl && !ev.alt) {
    tui.composer.insert(ev.char);
    actions.renderNow();
  }
}

function recordToolCall(tui: TuiSessionState, tree: TurnTree, lane: string, tool: ToolActivitySummary): void {
  // A command's label stops at 72 characters; the row has room for more of it.
  const command = tool.label.startsWith('Running ') ? tool.label.slice('Running '.length) : undefined;
  const label = command && tool.detail?.startsWith(command) ? `Running ${tool.detail}` : tool.label;
  putTreeEvent(tree, readableBead({ ...tool, label }, lane));
  // A call can arrive already refused or failed; no result follows it.
  if (tool.status !== 'running') return;
  tui.activeTools.set(tool.callId, { toolName: tool.toolName, label, lane, startedAt: tool.startedAt });
}

function recordToolResult(
  tui: TuiSessionState,
  tree: TurnTree,
  lane: string,
  result: Extract<EventEnvelope['event'], { type: 'turn.tool_result' }>,
): void {
  const call = tui.activeTools.get(result.callId);
  tui.activeTools.delete(result.callId);
  const label = call?.label ?? result.callId;
  putTreeEvent(tree, readableBead({
    callId: result.callId,
    toolName: call?.toolName ?? result.callId,
    label,
    status: result.status,
    detail: result.detail,
    error: result.error,
    startedAt: call?.startedAt ?? result.finishedAt,
    ...(call ? { finishedAt: result.finishedAt } : {}),
    ...(result.output ? { output: result.output } : {}),
  }, call?.lane ?? lane, result));
}

export function handleDaemonEvent(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  rawEnv: EventEnvelope,
): void {
  const env = tui.deltaDedup.process(rawEnv);
  if (!env) return;

  if (handlePluginDaemonEvent(tui, actions, env.event)) return;
  if (handleTuiSessionControlEvent(tui, actions, env.event)) return;

  if (env.event.type === 'settings.updated') {
    tui.sawSettingsUpdate = true;
    if (tui.activeModeOverride === undefined) {
      tui.explicitAutonomyOverride = undefined;
      tui.deps.onAutonomyLevelChanged?.(undefined);
    }
    actions.refreshAutonomyFallback();
    actions.renderNow();
    return;
  }

  if (env.event.type === 'session.created' && env.event.session.parentSessionId) {
    const parentId = env.event.session.parentSessionId;
    const isDirectChild = parentId === tui.activeSessionId;
    const parentLaneInfo = !isDirectChild ? tui.childSessionLanes.get(parentId) : undefined;
    if (isDirectChild || parentLaneInfo) {
      const childId = env.event.session.id;
      const tree = parentLaneInfo?.tree ?? ensureActiveTree(tui, childId);
      tui.childSessionLanes.set(childId, { lane: childId, title: env.event.session.title, tree });
      putTreeEvent(tree, {
        kind: 'spawn',
        id: `spawn:${childId}`,
        parent: parentLaneInfo ? parentLaneInfo.lane : 'spine',
        lane: childId,
        label: env.event.session.title,
        agentId: childId,
      });
      actions.syncSpinner();
      actions.renderNow();
      return;
    }
  }

  // Route child subagent tool calls, results, and completion merges onto their spawned Work Tree lane
  const childLane = env.sessionId && env.sessionId !== tui.activeSessionId ? tui.childSessionLanes.get(env.sessionId) : undefined;
  if (childLane) {
    if (env.event.type === 'turn.tool_call') {
      recordToolCall(tui, childLane.tree, childLane.lane, env.event.tool);
    } else if (env.event.type === 'turn.tool_result') {
      recordToolResult(tui, childLane.tree, childLane.lane, env.event);
    } else if (env.event.type === 'turn.completed' || env.event.type === 'turn.failed' || env.event.type === 'turn.cancelled') {
      clearLaneTools(tui, childLane.lane);
      cancelRunningBeads(childLane.tree, childLane.lane);
      putTreeEvent(childLane.tree, {
        kind: 'merge',
        id: `merge:${childLane.lane}`,
        lane: childLane.lane,
        label: `${childLane.title} (${env.event.type === 'turn.completed' ? 'merged' : env.event.type.slice(5)})`,
      });
      tui.childSessionLanes.delete(env.sessionId!);
      // An agent started outside any turn has no reply to close its tree.
      if (!isTurnRunning(tui) && !tui.turnActive && tui.childSessionLanes.size === 0) finishActiveTree(tui, 'completed');
    }
    actions.syncSpinner();
    actions.renderNow();
    return;
  }

  if (env.event.type === 'session.rewound') {
    const targetSid = env.event.sessionId ?? env.sessionId;
    if (targetSid === tui.activeSessionId) {
      resetMidStreamBuffers(tui);
      tui.resolvingApprovalIds.clear();
      tui.pendingApprovalScopeConfirm = null;
      hydrateSessionTranscript(tui, tui.activeSessionId);
      actions.resyncActiveSession('Session rewound — transcript resynced');
      actions.syncSpinner();
      actions.renderNow();
    }
    return;
  }

  if (env.event.type === 'session.deleted') {
    const deletedId = env.event.sessionId ?? env.sessionId;
    if (deletedId === tui.activeSessionId) {
      resetMidStreamBuffers(tui);
      tui.resolvingApprovalIds.clear();
      tui.pendingApprovalScopeConfirm = null;
      const fallback = tui.client
        .getState()
        .sessions.find((s) => s.id !== deletedId && (!tui.deps.sshActive || s.driverId === 'native'));
      if (fallback) {
        actions.setSessionId(fallback.id);
        actions.setTransientStatus('Active session was deleted — switched to another session');
        actions.resyncActiveSession('Active session was deleted — switched to another session');
      } else {
        tui.modalGen += 1;
        if (isSessionScopedWorkspaceModal(tui.activeWorkspaceModal)) {
          tui.activeWorkspaceModal = null;
          tui.modal = null;
          if (tui.modalResolve) {
            const prev = tui.modalResolve;
            tui.modalResolve = null;
            prev(null);
          }
        }
        hydrateSessionTranscript(tui, tui.activeSessionId);
        actions.setTransientStatus('Active session was deleted');
        actions.syncSpinner();
        actions.renderNow();
      }
    }
    return;
  }

  if (env.sessionId && env.sessionId !== tui.activeSessionId) {
    actions.syncSpinner();
    actions.renderNow();
    return;
  }
  const theme = getTuiTheme(tui);
  const flushThinkingLine = (): void => {
    if (!tui.thinkingPartialLine) return;
    appendStyledLines(tui, tui.thinkingPartialLine, (line) => ansiWrap(theme.muted, line));
    tui.thinkingPartialLine = '';
  };
  const formatTurnUsageLine = (u: { readonly inputTokens: number; readonly outputTokens: number; readonly costUsd?: number | undefined }): string =>
    ansiWrap(theme.muted, `[usage: ${u.inputTokens} in / ${u.outputTokens} out${u.costUsd !== undefined ? ` · $${u.costUsd.toFixed(4)}` : ''}]`);
  const flushPendingTurnUsage = (): void => {
    if (!tui.pendingTurnUsage) return;
    const u = tui.pendingTurnUsage;
    tui.pendingTurnUsage = null;
    if (tui.showUsage) {
      appendTextToTranscript(tui, formatTurnUsageLine(u));
    }
  };
  if (env.event.type === 'turn.started') {
    clearLaneTools(tui, 'spine');
    finishActiveTree(tui, 'completed');
    tui.turnHadAnyStreamedDelta = false;
    tui.turnActive = true;
    tui.turnStartedAt = Date.now();
    tui.activeToolThrobber = undefined;
    tui.pendingTurnUsage = null;
    tui.activeStreamSegmentId = null;
    tui.streamedRawMarkdown = '';
    tui.thinkingPartialLine = '';
    tui.mdStream.reset();
  } else if (env.event.type === 'turn.thinking_delta') {
    tui.turnActive = true;
    if (tui.showThinking && tui.activeTree) {
      appendTreeProse(tui.activeTree, 'thinking', env.event.delta);
    } else if (tui.showThinking) {
      tui.thinkingPartialLine += env.event.delta.replace(/\r\n?/g, '\n');
      const nl = tui.thinkingPartialLine.lastIndexOf('\n');
      if (nl >= 0) {
        appendStyledLines(tui, tui.thinkingPartialLine.slice(0, nl), (line) => renderThinkingLine(line, theme, tui.deps.noColor));
        tui.thinkingPartialLine = tui.thinkingPartialLine.slice(nl + 1);
      } else if (tui.thinkingPartialLine.length >= 64 * 1024) {
        appendStyledLines(tui, tui.thinkingPartialLine, (line) => renderThinkingLine(line, theme, tui.deps.noColor));
        tui.thinkingPartialLine = '';
      }
    }
  } else if (env.event.type === 'turn.delta' && tui.activeTree) {
    tui.turnActive = true;
    tui.turnHadAnyStreamedDelta = true;
    appendTreeProse(tui.activeTree, 'markdown', env.event.delta);
  } else if (env.event.type === 'turn.delta') {
    tui.turnActive = true;
    flushThinkingLine();
    tui.turnHadAnyStreamedDelta = true;
    if (tui.activeStreamSegmentId === null) {
      tui.activeStreamSegmentId = ++tui.streamSegmentSeq;
      tui.transcriptBlocks.push({
        kind: 'lines',
        lines: [],
        renderedCount: 0,
        streamSegmentId: tui.activeStreamSegmentId,
      });
    }
    const MAX_STREAMED_RAW_MARKDOWN_CHARS = 2 * 1024 * 1024;
    if (tui.streamedRawMarkdown.length < MAX_STREAMED_RAW_MARKDOWN_CHARS) {
      const room = MAX_STREAMED_RAW_MARKDOWN_CHARS - tui.streamedRawMarkdown.length;
      tui.streamedRawMarkdown += env.event.delta.length <= room ? env.event.delta : env.event.delta.slice(0, room);
    }
    appendStreamedRows(tui, tui.mdStream.pushRows(env.event.delta), tui.activeStreamSegmentId);
  } else if (env.event.type === 'turn.tool_call') {
    tui.turnActive = true;
    flushThinkingLine();
    const toolName = env.event.tool.toolName;
    const arg = env.event.tool.label !== toolName ? env.event.tool.label : '';
    tui.activeToolThrobber = env.event.tool.label || toolName;
    // Track file paths mutated during this session for Changes Modal `scope === 'session'`
    if (['edit', 'write', 'multi_edit', 'undo_edit'].includes(toolName) && arg) {
      const pathMatch = /(?:^|\s)([^\s:]+\.[A-Za-z0-9_-]+|[^\s:]+\/[^\s:]+)/.exec(arg);
      if (pathMatch?.[1]) tui.sessionTouchedPaths.add(pathMatch[1].replace(/^\.\//, ''));
    }
    recordToolCall(tui, ensureActiveTree(tui, env.event.turnId), 'spine', env.event.tool);
  } else if (env.event.type === 'turn.tool_result') {
    const resultCallId = env.event.callId;
    // A late result belongs to the turn that made the call, even once that turn has ended.
    const tree = tui.activeTree
      ?? transcriptTrees(tui).findLast((t) => t.events.some((e) => e.id === `tool:${resultCallId}`))
      ?? ensureActiveTree(tui, env.event.turnId);
    recordToolResult(tui, tree, 'spine', env.event);
    const nextRunning = [...tui.activeTools.values()].find((t) => t.lane === 'spine');
    tui.activeToolThrobber = nextRunning ? (nextRunning.label || nextRunning.toolName) : undefined;
  } else if (env.event.type === 'turn.usage') {
    if (tui.showUsage) {
      const u = env.event.usage;
      if (tui.turnActive) {
        tui.pendingTurnUsage = u;
      } else {
        appendTextToTranscript(tui, formatTurnUsageLine(u));
      }
    }
  } else if (env.event.type === 'turn.completed') {
    flushThinkingLine();
    clearLaneTools(tui, 'spine');
    if (tui.activeStreamSegmentId !== null) {
      tui.mdStream.flush();
      commitStreamedSegment(tui, tui.activeStreamSegmentId, tui.streamedRawMarkdown);
      tui.activeStreamSegmentId = null;
      tui.streamedRawMarkdown = '';
    } else if (finishActiveTree(tui, 'completed', tui.turnHadAnyStreamedDelta ? undefined : env.event.content)) {
      // The tree closed with the reply.
    } else if (!tui.turnHadAnyStreamedDelta && env.event.content) {
      appendMarkdownBlock(tui, env.event.content);
    }
    tui.turnActive = false;
    tui.turnStartedAt = null;
    tui.activeToolThrobber = undefined;
    tui.turnHadAnyStreamedDelta = false;
    tui.activeStreamSegmentId = null;
    tui.streamedRawMarkdown = '';
    tui.mdStream.reset();
    flushPendingTurnUsage();
    appendTextToTranscript(tui, '');
    actions.refreshGitDirty();
  } else if (env.event.type === 'turn.cancelled') {
    flushThinkingLine();
    clearLaneTools(tui, 'spine');
    finishActiveTree(tui, 'cancelled');
    if (tui.activeStreamSegmentId !== null) {
      tui.mdStream.flush();
      commitStreamedSegment(tui, tui.activeStreamSegmentId, tui.streamedRawMarkdown);
    }
    tui.turnActive = false;
    tui.turnStartedAt = null;
    tui.activeToolThrobber = undefined;
    tui.turnHadAnyStreamedDelta = false;
    tui.activeStreamSegmentId = null;
    tui.streamedRawMarkdown = '';
    tui.mdStream.reset();
    flushPendingTurnUsage();
    appendTextToTranscript(tui, ansiWrap(theme.warning, '[Turn cancelled]'));
  } else if (env.event.type === 'turn.failed') {
    flushThinkingLine();
    clearLaneTools(tui, 'spine');
    finishActiveTree(tui, 'failed');
    if (tui.activeStreamSegmentId !== null) {
      tui.mdStream.flush();
      commitStreamedSegment(tui, tui.activeStreamSegmentId, tui.streamedRawMarkdown);
    }
    tui.turnActive = false;
    tui.turnStartedAt = null;
    tui.activeToolThrobber = undefined;
    tui.turnHadAnyStreamedDelta = false;
    tui.activeStreamSegmentId = null;
    tui.streamedRawMarkdown = '';
    tui.mdStream.reset();
    flushPendingTurnUsage();
    for (const failLine of renderTurnFailureLines(env.event.error, theme, tui.deps.noColor)) {
      appendTextToTranscript(tui, failLine);
    }
  }
  actions.syncSpinner();
  actions.renderNow();
}
