import {
  AUTONOMY_LEVELS,
  isAgentGone,
  isModelFailureNote,
  pastedSecret,
  unrefTimer,
  type ApprovalScope,
  type EventEnvelope,
} from '@goodvibes/contracts';
import { approvalChoices, approvalsIn, approvedText, goOnNow, limitedLine, listedChats, scopeText, unofferedApprovalText, whyNotDone } from '@goodvibes/client-runtime';
import { PARAMETERIZED_SLASH_COMMANDS } from '../commands.ts';
import { programOf, setSessionModel } from '../program-models.ts';
import { otherMessagesText } from '../tree-and-checkpoints.ts';
import {
  handlePluginDaemonEvent,
  handlePluginsPanelsMouseHit,
  typeInPanel,
} from './modal-keys/plugins-panels.ts';
import { chooseTheme, typeInSetup } from './modal-keys/settings-modules.ts';
import { typedInLine } from './typed-line.ts';
import { clickSecretPrompt, handleTuiSessionControlEvent, handleTuiSecretPromptInput, isInSecretField } from './secret-prompt-handler.ts';
import { sanitizeDisplayText, stripAllAnsi } from './ansi-sanitize.ts';
import { deleteLastCodePoint } from './width.ts';
import { FILES_NOT_KEPT, trackPasteFloodGuard } from './composer.ts';
import type { ModalScreenHitTarget, ScreenFrame, TerminalEvent } from './compositor.ts';
import { clickChannel, typeInChannel } from './channel-screen.ts';
import { refreshDecisionModel } from './decision-model-screen.ts';
import { clickContractChange, typeInContractChange } from './contract-change.ts';
import { insertFile, moveInFiles, pickFile } from './file-search.ts';
import { openAbout } from './assistant-about.ts';
import { handleImportHit, searchImport } from './import-screen.ts';
import {
  activateSettingsEntry,
  chooseListRow,
  compareBranches,
  getSettingsTopics,
  handleHostsModalHit,
  handleWorkspaceModalKey,
  showSelectedChange,
  switchChangesScope,
  toggleModuleEntry,
  typeInHosts,
} from './modal-key-handlers.ts';
import {
  CHANGES_VIEWS,
  COMPARE_HIT,
  filterBookmarks,
  filterModuleModalEntries,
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
import { textColumns, type FullTable, type OfferedWay } from './cell-grid.ts';
import { MAX_ROWS_TO_OPEN, searchedClosedRow } from './closed-matches.ts';
import { shownContextUse } from './context-use.ts';
import { firstRow, listRows, searchMessages, showArchive } from './found-chats.ts';
import { openWithDesktop, writeFullTable } from './full-table.ts';
import { handleMailHit, searchMails } from './mail-screen.ts';
import { tableAsRecords } from './markdown-table.ts';
import { changeMcpField, isMcpSecret, mcpFormFields } from './mcp-form.ts';
import { afterLeader, keyOfAction } from './modal-key-contexts.ts';
import { JUST_SHOWN_MS, PRESS_AGAIN_MS } from './one-press.ts';
import { openFleetScreen } from './fleet-screen.ts';
import { browserInHeader, handBackBrowser, openBrowserView } from './open-browsers.ts';
import { openAssistantsAgent, openChatOfAgent } from './open-chat.ts';
import { filterPickerItems } from './palette.ts';
import { clickConnection, pasteIntoConnection } from './connections.ts';
import { togglePin } from './pinned-models.ts';
import { clickProgramAccount, pasteIntoProgramAccounts } from './program-accounts.ts';
import { openProgramServer } from './program-sign-in.ts';
import { getActiveSlashCompletions, renderTuiFrame } from './render-frame.ts';
import {
  ClipboardSilentError, copyToClipboard, formatCopyReceipt, readClipboard, SelectionManager, type ClipboardContent,
} from './selection-clipboard.ts';
import {
  bringNextProblem,
  dropSentPrompt,
  forgetDraft,
  getActiveSession,
  getCurrentAutonomyLevel,
  getTuiTheme,
  hydrateSessionTranscript,
  isAnswering,
  isMeantForAnother,
  isSessionScopedWorkspaceModal,
  isTurnRunning,
  offeredNextMessage,
  persistSessionFolds,
  pluginQuestions,
  rebuildTranscriptLines,
  resetMidStreamBuffers,
  rowToSelect,
  scrollToTreeRow,
  shownTreeRow,
  showKeptNote,
  showNote,
  shownBackgroundWork,
  shownFilesOnTheWay,
  shownWaiting,
  stopActiveSession,
  syncMessages,
  treeBlockAt,
  treeRowAt,
  type TuiSessionActions,
  type TuiSessionState,
} from './tui-state.ts';
import { openMessageFile, saveMessageFile } from './message-files.ts';
import { withBlockText } from './tool-outputs.ts';
import { handleUsageHit } from './usage-screen.ts';
import { TREE_KEYS_HINT, type PaintedWorkTreeBlock, type WorkTreeKeyAction } from './work-tree.ts';

const APPROVAL_SCOPE_CONFIRM_MS = 5_000;

/** The scope an approval key asks for; `n` asks for none. */
function approvalKeyScope(key: string): ApprovalScope | undefined {
  return key === 'y' ? 'once' : key === 'a' ? 'session' : key === 'w' ? 'workspace' : key === 'A' ? 'always' : undefined;
}

/** Paste what the clipboard holds: text goes wherever typing would, an image goes into the message. */
async function pasteFromClipboard(tui: TuiSessionState, actions: TuiSessionActions): Promise<void> {
  let content: ClipboardContent;
  const reading = 'Reading the clipboard…';
  const slow = setTimeout(() => actions.setTransientStatus(reading, 60_000), 700);
  unrefTimer(slow);
  try {
    content = await (tui.deps.readClipboard?.() ?? readClipboard({ cwd: tui.cwd }));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    content = { kind: 'unavailable', reason: err instanceof ClipboardSilentError ? reason : `Could not read the clipboard: ${reason}` };
  } finally {
    clearTimeout(slow);
  }
  if (tui.closed) return;
  if (tui.statusMessage === reading) tui.statusMessage = undefined;
  if (content.kind === 'text') {
    handleTerminalEvent(tui, actions, { kind: 'paste', text: content.text });
    return;
  }
  if (content.kind === 'empty') {
    actions.setTransientStatus('The clipboard is empty');
  } else if (content.kind === 'unavailable') {
    actions.setTransientStatus(content.reason);
  } else if (tui.modal || tui.search.active || isInSecretField(tui)) {
    actions.setTransientStatus('The clipboard holds a picture, but this field takes text');
  } else {
    tui.composer.insertImage(content.mimeType, content.bytes);
  }
  actions.renderNow();
}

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

/** Do what a row under the failed reply says. */
function takeWay(tui: TuiSessionState, actions: TuiSessionActions, { way, replyId, chat }: OfferedWay): void {
  tui.workTreeFocus.leaveFocus();
  tui.onePress.spend();
  if (chat !== undefined) {
    if (way === 'browser') openBrowserView(tui, chat, actions.setTransientStatus);
    else handBackBrowser(tui, chat, actions.setTransientStatus);
    return;
  }
  if (way === 'go-on') {
    const { activeSessionId: sessionId, client } = tui;
    tui.endedWait = replyId;
    void goOnNow((method, params) => client.call(method, params), sessionId, client.getState().suspendedBySession?.[sessionId]).catch((err: unknown) => {
      if (tui.endedWait === replyId) tui.endedWait = undefined;
      if (!tui.closed) actions.setTransientStatus(whyNotDone('The chat still waits', err));
    });
    return;
  }
  if (way === 'retry') {
    // The rows go at once, so that nothing is tried twice.
    tui.retriedReply = replyId;
    void actions.executeSlashLine('/retry').catch((err) => {
      if (!tui.closed) actions.setTransientStatus(whyNotDone('The message could not be sent again', err));
    }).finally(() => {
      if (tui.retriedReply === replyId) tui.retriedReply = undefined;
      if (!tui.closed) actions.renderNow();
    });
    return;
  }
  const open = (...what: Parameters<typeof actions.openWorkspaceModal>): void => {
    void actions.openWorkspaceModal(...what).catch((err) => {
      if (!tui.closed) actions.setTransientStatus(whyNotDone('It could not be opened', err));
    });
  };
  const session = getActiveSession(tui);
  const program = programOf(session);
  const programName = program?.acpAgentId ?? program?.driverId;
  const model = session.model ?? shownContextUse(tui)?.model;
  const provider = model?.includes('/') ? model.split('/', 1)[0] : undefined;
  if (way === 'model') open('model');
  else if (way === 'permissions') open('permissions');
  else if (way === 'sign-in' && program && !isAgentGone(program, tui.client.getState().programAccounts ?? [program])) {
    open('providers', { initialQuery: programName, initialTab: 'subscriptions', signInTo: program });
  } else if (program) open('program-accounts', { initialQuery: programName });
  else open('providers', { initialQuery: provider, opensConnection: true, autoConfigure: way === 'sign-in' });
}

/** Carry out what a key or click on the selected row asks for. False when it is not for the row at all. */
function runTreeAction(tui: TuiSessionState, actions: TuiSessionActions, action: WorkTreeKeyAction): boolean {
  const named = (blk: PaintedWorkTreeBlock): string =>
    (blk.table ? 'the whole table' : blk.code ? 'all of the code' : `"${blk.rawContent.split('\n')[0] ?? ''}"`);
  const notSaved = (what: string, err: unknown): void =>
    actions.setTransientStatus(`${what} could not be saved: ${err instanceof Error ? err.message : String(err)}`);
  /** A full disk, for example, is said and ends nothing. */
  const onDisk = (what: string, write: () => void): void => {
    try {
      write();
    } catch (err) {
      notSaved(what, err);
    }
  };
  if (action.bookmarkBlock) {
    const blk = action.bookmarkBlock;
    // The names of tables and code come from what they say, which can be in another chat as well.
    const key = blk.table || blk.code ? `${tui.activeSessionId}:${blk.id}` : blk.id;
    onDisk('The bookmark', () => {
      const res = tui.bookmarks.toggle(key, blk.rawContent.split('\n')[0] ?? blk.id);
      actions.setTransientStatus(res.bookmarked ? `Bookmarked ${named(blk)}` : `Removed bookmark ${named(blk)}`);
      if (!res.bookmarked) return;
      withBlockText(tui, blk, `Did not save the text of the bookmark ${named(blk)}`, (loading) => loading
        .then((text) => { tui.bookmarks.saveToFile(text, 'txt', key); })
        .catch((err: unknown) => notSaved('Its text', err)));
    });
  } else if (action.saveBlock?.file) {
    saveMessageFile(tui, actions, action.saveBlock.file);
  } else if (action.saveBlock) {
    const blk = action.saveBlock;
    withBlockText(tui, blk, `Did not save ${named(blk)}`, (loading) => loading
      .then((text) => {
        const outPath = tui.bookmarks.saveToFile(text, blk.table ? 'md' : 'txt');
        actions.setTransientStatus(`Saved ${named(blk)} to ${outPath}`);
      })
      .catch((err: unknown) => notSaved('It', err)));
  } else if (action.copyBlock) {
    const blk = action.copyBlock;
    withBlockText(tui, blk, `Did not copy ${named(blk)}`, (loading) =>
      copyToClipboard(loading, { writeTerminal: tui.writeStdout, cwd: tui.cwd })
        .then((outcome) => actions.setTransientStatus(formatCopyReceipt(outcome, named(blk))))
        .catch((err: unknown) => actions.setTransientStatus(whyNotDone(`Could not copy ${named(blk)}`, err))));
  } else if (action.openAgentId) {
    if (getActiveSession(tui).assistant) {
      void openAssistantsAgent(tui, actions, action.openAgentId, { say: actions.setTransientStatus, leave: () => {}, isLeft: () => false });
    } else void openChatOfAgent(tui, actions, action.openAgentId, [...tui.openedFrom, tui.activeSessionId]);
  } else if (action.openTable) {
    openFullTable(tui, actions, action.openTable);
  } else if (action.takeWay) {
    takeWay(tui, actions, action.takeWay);
  } else if (action.openProcessId) {
    actions.setTransientStatus(`Background process "${action.openProcessId}"`);
  } else if (action.openServer) {
    openProgramServer(tui, actions, action.openServer);
  } else if (action.openFile) {
    openMessageFile(tui, actions, action.openFile);
  } else if (action.openAbout) {
    const isInScreen = (): boolean => tui.modal !== null || tui.activeWorkspaceModal !== null;
    openAbout(tui, actions, action.openAbout, { say: (text) => actions.setTransientStatus(text), isLeft: isInScreen });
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
  const line = tui.compositor.getLastFrame()?.historyLines.at(historyRow);
  const shown = block && shownTreeRow(tui, block.startRow);
  const link = line?.[col]?.link;
  if (link && /^(?:https?|mailto):/i.test(link)) {
    if (tui.deps.openFile?.(link) ?? openWithDesktop(link, tui.cwd)) actions.setTransientStatus(`Opened ${link}`);
    else actions.setTransientStatus(link);
  } else if (!block) {
    tui.workTreeFocus.leaveFocus();
  } else if (block.table && shown?.[col]?.underline) {
    // The link itself opens at the first click, as links do.
    runTreeAction(tui, actions, { handled: true, openTable: block.table });
  } else if (block.about && shown?.[col]?.underline) {
    runTreeAction(tui, actions, { handled: true, openAbout: block.about });
  } else if (block.offers) {
    const { from, to } = textColumns(shown ?? []);
    if (col >= from && col < to) runTreeAction(tui, actions, { handled: true, takeWay: block.offers });
  } else if (block.code || (block.moreRow !== undefined && treeRowAt(tui, historyRow) === block.moreRow)) {
    // These rows say what they do, so the first click does it.
    runTreeAction(tui, actions, tui.workTreeFocus.toggleRest(block));
  } else if (block.foldMark !== undefined && line === shown && (col === block.foldMark || col === block.foldMark + 1)) {
    runTreeAction(tui, actions, tui.workTreeFocus.toggleLane(block));
  } else if (tui.workTreeFocus.findFocused(blocks)?.id === block.id) {
    // What an opened row shows can be clicked without closing it.
    if (line === shown) runTreeAction(tui, actions, tui.workTreeFocus.handleKey({ name: 'return' }, blocks));
  } else {
    selectClickedRow(tui, actions, block);
  }
}

function selectClickedRow(tui: TuiSessionState, actions: TuiSessionActions, { id }: PaintedWorkTreeBlock): void {
  tui.workTreeFocus.select(id);
  // The rows of something longer go back to the chat when it is over. That would move the chat, and the second click would miss the row.
  if (!tui.compositor.getLastFrame()?.isSaidInRows) actions.setTransientStatus(TREE_KEYS_HINT);
  actions.renderNow();
}

interface InputOptions {
  readonly isBurstBatch?: boolean | undefined;
  /** Typed before the chat was open. It comes all at once, so its speed says nothing about a paste. */
  readonly isTypedAhead?: boolean | undefined;
}

/** What was clicked in the open window, in the list above the message box or in a question. */
function clickedOn(frame: ScreenFrame, { col, row }: { readonly col: number; readonly row: number }): ModalScreenHitTarget | undefined {
  return frame.modalHitTargets?.find(({ x, y, width, height }) => col >= x && col < x + width && row >= y && row < y + height);
}

/** The keys that do something with the selected row of a window at once. Those that delete ask again, and name what they delete. */
const actsOnRow = ({ name, ctrl }: { readonly name: string; readonly ctrl?: boolean | undefined }): boolean =>
  name === 'return' || (ctrl === true && /^[atx]$/.test(name));

function sayItJustCame(tui: TuiSessionState, actions: TuiSessionActions, how: 'Click' | 'Press Enter' | 'Press the key'): void {
  const text = `${how} again: this just came up`;
  const { activeWorkspaceModal: open } = tui;
  actions.setTransientStatus(text);
  // A line in the window would move its rows once more, away from under the pointer.
  if (how === 'Click') return;
  if (open?.kind === 'pages') open.say(text);
  else if (open) Object.assign(open, { statusNotice: text });
}

export function handleTerminalEvent(tui: TuiSessionState, actions: TuiSessionActions, ev: TerminalEvent, opts?: InputOptions): void {
  if (ev.kind === 'key' || ev.kind === 'paste' || ev.kind === 'mouse_down') tui.isUsed = true;
  if (ev.kind === 'mouse_down' && ev.button === 0) {
    if (!tui.onePress.admitsClick(`click:${ev.row}`)) return;
    const frame = tui.compositor.getLastFrame();
    const clicked = frame && clickedOn(frame, ev);
    if (clicked && tui.rowsOnScreen.hasJustChanged(clicked)) sayItJustCame(tui, actions, 'Click');
    else handleInput(tui, actions, ev, opts);
    return;
  }
  const act = (): void => {
    const isInWindow = tui.modal !== null || tui.activeWorkspaceModal !== null;
    if (ev.kind === 'key' && isInWindow && actsOnRow(ev) && tui.rowsOnScreen.hasJustChanged()) {
      tui.onePress.spend(PRESS_AGAIN_MS);
      sayItJustCame(tui, actions, ev.name === 'return' ? 'Press Enter' : 'Press the key');
    } else {
      handleInput(tui, actions, ev, opts);
    }
  };
  if (ev.kind !== 'key' || opts?.isTypedAhead) {
    act();
    return;
  }
  const later = (run: () => void) => (): void => tui.rowsOnScreen.byPerson(run);
  if (ev.name === 'escape') {
    const leave = (): void => {
      act();
      tui.onePress.spend(0);
    };
    if (tui.onePress.admits('escape', later(leave))) leave();
    return;
  }
  const { name, char, ctrl, alt, shift } = ev;
  const key = `${ctrl ? 'ctrl+' : ''}${alt ? 'alt+' : ''}${shift ? 'shift+' : ''}${name}:${char ?? ''}`;
  const isWriting = Boolean(char) && !ctrl && !alt && !tui.modal && !tui.activeWorkspaceModal
    && !approvalsIn(tui.client.getState().approvals, tui.activeSessionId).some(({ id }) => !tui.resolvingApprovalIds.has(id));
  if (isWriting) tui.onePress.begin(key);
  if (isWriting || tui.onePress.admits(key, later(act))) act();
}

function handleInput(tui: TuiSessionState, actions: TuiSessionActions, ev: TerminalEvent, opts: InputOptions | undefined): void {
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
      const { maxScroll } = measureShortcutsModalScroll(cols, rows, tui.keybindings);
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
      if (ev.kind === 'mouse_down' && ev.button === 0) {
        const hit = clickedOn(frame, ev);
        if (hit) {
          if (hit.id === 'escape') {
            // One step back, as the key does: a form asks before it drops what was typed.
            if (tui.activeWorkspaceModal) handleWorkspaceModalKey(tui, actions, { kind: 'key', name: 'escape' }, 'back');
            else actions.closeModal(null);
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
                  tui.onePress.spend(PRESS_AGAIN_MS);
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
                chooseTheme(tui, actions, target);
              } else {
                tui.activeWorkspaceModal.selectedIndex = idx;
                actions.setThemeId(target.id);
                actions.renderNow();
              }
            }
          } else if ((hit.id === 'tab:chats' || hit.id === 'tab:archived') && tui.activeWorkspaceModal?.kind === 'sessions') {
            showArchive(tui, actions, tui.activeWorkspaceModal, hit.id === 'tab:archived');
          } else if (hit.id.startsWith('session:') && tui.activeWorkspaceModal?.kind === 'sessions') {
            const idx = Number.parseInt(hit.id.slice('session:'.length), 10);
            const target = Number.isFinite(idx) ? listRows(tui.activeWorkspaceModal)[idx] : undefined;
            if (target) {
              if (tui.activeWorkspaceModal.selectedIndex === idx) {
                chooseListRow(tui, actions, target);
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
          } else if (handleHostsModalHit(tui, actions, hit.id) || handleImportHit(tui, actions, hit.id) || handleMailHit(tui, actions, hit.id) || handleUsageHit(tui, actions, hit.id)) {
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
            } else if (hit.id === 'tab:pin') {
              togglePin(tui, actions, tui.activeWorkspaceModal);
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
                    void setSessionModel(tui.client, { id: targetSessionId, driverId: 'native' }, target.model.id)
                      .then(() => {
                        if (tui.closed || tui.hostGen !== hostGen) return;
                        actions.setTransientStatus(`"${target.model.id}" answers from now on`);
                      })
                      .catch((err) => {
                        if (tui.closed || tui.hostGen !== hostGen) return;
                        actions.setTransientStatus(whyNotDone('The model stays as it was', err));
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
              if (CHANGES_VIEWS.includes(scope)) {
                switchChangesScope(tui, actions, tui.activeWorkspaceModal, scope);
              }
            } else if (hit.id === COMPARE_HIT) {
              compareBranches(tui, actions, tui.activeWorkspaceModal);
            } else if (hit.id.startsWith('file:')) {
              const idx = Number.parseInt(hit.id.slice('file:'.length), 10);
              if (Number.isFinite(idx) && idx >= 0 && idx < tui.activeWorkspaceModal.files.length) {
                tui.activeWorkspaceModal.selectedIndex = idx;
                tui.activeWorkspaceModal.diffScrollOffset = 0;
                tui.activeWorkspaceModal.commitReport = undefined;
                showSelectedChange(tui, actions, tui.activeWorkspaceModal);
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
                if (mcpFormFields(tui.activeWorkspaceModal.form)[idx] !== undefined) {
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
            if (idx >= tui.activeWorkspaceModal.entries.length && tui.activeWorkspaceModal.selectedIndex === idx) {
              handleWorkspaceModalKey(tui, actions, { kind: 'key', name: 'return' }, 'choose');
            } else if (Number.isFinite(idx) && idx >= 0) {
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
          } else if (tui.activeWorkspaceModal?.kind === 'program-accounts') {
            clickProgramAccount(tui, actions, tui.activeWorkspaceModal, hit.id);
          } else if (tui.activeWorkspaceModal?.kind === 'connection') {
            clickConnection(tui, actions, tui.activeWorkspaceModal, hit.id);
          } else if (tui.activeWorkspaceModal?.kind === 'channel') {
            clickChannel(tui, actions, tui.activeWorkspaceModal, hit.id);
          } else if (tui.activeWorkspaceModal?.kind === 'pages') {
            tui.activeWorkspaceModal.click(hit.id);
          } else if (tui.activeWorkspaceModal?.kind === 'contract-change') {
            clickContractChange(tui, actions, tui.activeWorkspaceModal, hit.id);
          } else if (tui.activeWorkspaceModal?.kind === 'program-server') {
            const idx = hit.id.startsWith('pserver:') ? Number.parseInt(hit.id.slice('pserver:'.length), 10) : -1;
            if (idx >= 0) {
              tui.activeWorkspaceModal.selectedIndex = idx;
              handleWorkspaceModalKey(tui, actions, { kind: 'key', name: 'return' }, 'choose');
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
            if (hit.id === 'insp-open') {
              handleWorkspaceModalKey(tui, actions, { kind: 'key', name: 'right' }, 'move-right');
            } else if (hit.id.startsWith('insp:')) {
              const idx = Number.parseInt(hit.id.slice('insp:'.length), 10);
              if (Number.isFinite(idx) && idx >= 0) {
                if (tui.activeWorkspaceModal.selectedIndex === idx) {
                  handleWorkspaceModalKey(tui, actions, { kind: 'key', name: 'return' }, 'choose');
                } else {
                  tui.activeWorkspaceModal.selectedIndex = idx;
                  tui.activeWorkspaceModal.isTouched = true;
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
    if (ev.kind === 'mouse_down' && ev.button === 0) {
      const hit = clickedOn(frame, ev);
      if (hit?.id.startsWith('popup:')) {
        const idx = Number.parseInt(hit.id.slice('popup:'.length), 10);
        const activeSlash = getActiveSlashCompletions(tui);
        const sel = Number.isFinite(idx) ? activeSlash?.items[idx] : undefined;
        if (sel) {
          if (sel.command.startsWith('@')) {
            insertFile(tui, idx);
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
      if (hit?.id.startsWith('secret:')) {
        clickSecretPrompt(tui, actions, hit.id.slice('secret:'.length));
        return;
      }
      if (hit?.id === 'waiting' || hit?.id === 'assistant' || hit?.id === 'assistant-list') {
        void actions.openWorkspaceModal(hit.id === 'waiting' ? 'queue' : hit.id).catch((err) => {
          if (!tui.closed) actions.setTransientStatus(whyNotDone('It could not be opened', err));
        });
        return;
      }
      if (hit?.id.startsWith('agent:')) {
        openFleetScreen(tui, actions, hit.id.slice('agent:'.length) || undefined);
        return;
      }
      if (hit?.id.startsWith('approval:')) {
        if (pluginQuestions(tui).length > 0) return;
        const rest = hit.id.slice('approval:'.length);
        const sep = rest.indexOf(':');
        const key = sep >= 0 ? rest.slice(0, sep) : rest;
        const targetApprovalId = sep >= 0 ? rest.slice(sep + 1) : undefined;
        const pendingApproval = approvalsIn(tui.client.getState().approvals, tui.activeSessionId).find(
          (a) => !tui.resolvingApprovalIds.has(a.id) && (targetApprovalId ? a.id === targetApprovalId : a.id === tui.shownApprovalId),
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
          && Date.now() - tui.shownApprovalAt >= JUST_SHOWN_MS;
        if (
          pendingApproval
          && frame.visibleApprovalId === pendingApproval.id
          && pendingApproval.id === tui.shownApprovalId
          && !pendingApproval.questions?.length
          && (key === 'y' || key === 'a' || key === 'w' || key === 'A' || key === 'n')
        ) {
          if (!approvalReady) {
            actions.setTransientStatus('Click again: this question has just come up', 1500);
            return;
          }
          const wanted = approvalKeyScope(key);
          if (wanted && !approvalChoices(pendingApproval).includes(wanted)) {
            actions.setTransientStatus(unofferedApprovalText(pendingApproval, wanted));
            return;
          }
          if (wanted && wanted !== 'once') {
            const targetScope = wanted;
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
                `Click "${key}" again within 5s to approve ${pendingApproval.toolName} ${scopeText(targetScope)} (Esc to leave it)`,
                APPROVAL_SCOPE_CONFIRM_MS,
              );
              return;
            }
            if (now - curConfirm.armedAt < PRESS_AGAIN_MS) {
              return;
            }
          }
          const hostGen = tui.hostGen;
          tui.pendingApprovalScopeConfirm = null;
          tui.resolvingApprovalIds.add(pendingApproval.id);
          actions.renderNow();
          void tui.client.call<{ scope?: ApprovalScope }>('approval.resolve', {
            approvalId: pendingApproval.id,
            approved: key !== 'n',
            scope: wanted ?? 'once',
          }).then((res) => {
            if (tui.closed || tui.hostGen !== hostGen) return;
            actions.setTransientStatus(key === 'n' ? 'Denied' : approvedText(res?.scope));
          }).catch((err) => {
            if (tui.closed || tui.hostGen !== hostGen) return;
            actions.setTransientStatus(whyNotDone("Your answer didn't arrive", err));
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

    // Handle clickable status bar regions
    if (ev.kind === 'mouse_down' && ev.button === 0 && frame.footerTargets) {
      const fHit = frame.footerTargets.find((t) =>
        ev.row === t.row && ev.col >= t.startCol && ev.col <= t.endCol,
      );
      if (fHit) {
        const safeOpenModal = (kind: Parameters<typeof actions.openWorkspaceModal>[0]): void => {
          void actions.openWorkspaceModal(kind).catch((err) => {
            if (!tui.closed) actions.setTransientStatus(whyNotDone('It could not be opened', err));
          });
        };
        if (fHit.id === 'autonomy') safeOpenModal('autonomy');
        else if (fHit.id === 'changes') safeOpenModal('changes');
        else if (fHit.id === 'context') safeOpenModal('context');
        else if (fHit.id === 'usage') safeOpenModal('usage');
        else if (fHit.id === 'model') safeOpenModal('model');
        else if (fHit.id === 'palette') {
          void actions.openCommandPalette().catch((err) => {
            if (!tui.closed) actions.setTransientStatus(whyNotDone("That didn't work", err));
          });
        }
        else if (fHit.id === 'fleet') { tui.fleetPaneOpen = !tui.fleetPaneOpen; actions.renderNow(); }
        else if (fHit.id === 'browser') {
          const browser = browserInHeader(tui);
          if (browser) openBrowserView(tui, browser.chat, actions.setTransientStatus);
        }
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
    // Many terminals send a line break as CR, which the cleaning would drop.
    const singleLinePaste = stripAllAnsi(ev.text.replace(/[\r\n]+$/, '').replace(/[\r\n]+/g, ' '));
    const secretPaste = (): string => stripAllAnsi(pastedSecret(ev.text));
    if (tui.activeWorkspaceModal) {
      const wm = tui.activeWorkspaceModal;
      const paste = typedInLine(wm, singleLinePaste);
      if (wm.kind === 'changes') {
        if (wm.commentMode) {
          wm.commentDraft = paste(wm.commentDraft);
          actions.renderNow();
        } else if (wm.commitMode) {
          wm.commitDraft = paste(wm.commitDraft);
          actions.renderNow();
        }
      } else if (wm.kind === 'bookmarks') {
        wm.query += singleLinePaste;
        wm.selectedIndex = 0;
        actions.renderNow();
      } else if (wm.kind === 'mcp') {
        if (wm.mode === 'form') {
          const field = mcpFormFields(wm.form)[wm.formField];
          wm.form = changeMcpField(wm.form, field, typeof field === 'number' && isMcpSecret(wm.form, field) ? typedInLine(wm, secretPaste()) : paste);
          actions.renderNow();
        } else if (wm.mode === 'sign-in') {
          wm.codeDraft = paste(wm.codeDraft);
          actions.renderNow();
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
          wm.keyDraft = paste(wm.keyDraft);
        } else if (wm.mode === 'oauth-pending' || wm.mode === 'sign-in') {
          wm.codeDraft = paste(wm.codeDraft);
        } else if (wm.mode === 'browse') {
          wm.query += singleLinePaste;
          wm.selectedIndex = 0;
        }
        actions.renderNow();
      } else if (wm.kind === 'program-accounts') {
        pasteIntoProgramAccounts(tui, actions, wm, wm.editor?.isHidden ? secretPaste() : singleLinePaste);
      } else if (wm.kind === 'connection') {
        pasteIntoConnection(actions, wm, singleLinePaste);
      } else if (wm.kind === 'channel') {
        typeInChannel(actions, wm, singleLinePaste);
      } else if (wm.kind === 'hosts') {
        typeInHosts(actions, wm, singleLinePaste);
      } else if (wm.kind === 'plugins') {
        if (wm.confirmAction) return;
        wm.query += singleLinePaste;
        wm.selectedIndex = 0;
        actions.renderNow();
      } else if (wm.kind === 'panels') {
        typeInPanel(actions, wm, singleLinePaste);
      } else if (wm.kind === 'pages') {
        wm.type(stripAllAnsi(ev.text.replace(/\r\n?/g, '\n')));
      } else if (wm.kind === 'contract-change') {
        typeInContractChange(actions, wm, singleLinePaste);
      } else if (wm.kind === 'program-server') {
        if (wm.mode === 'sign-in') {
          wm.codeDraft = paste(wm.codeDraft);
          actions.renderNow();
        }
      } else if (wm.kind === 'permissions') {
        if (wm.addingNeverRun) {
          wm.neverRunDraft = paste(wm.neverRunDraft);
          actions.renderNow();
        }
      } else if (wm.kind === 'inspector') {
        if (wm.readFrom !== undefined) return;
        wm.query += singleLinePaste;
        wm.selectedIndex = 0;
        wm.isTouched = true;
        actions.renderNow();
      } else if (wm.kind === 'import') {
        searchImport(wm, wm.query + singleLinePaste);
      } else if (wm.kind === 'mail') {
        if (!wm.opened) searchMails(actions, wm, wm.query + singleLinePaste);
      } else if (wm.kind === 'settings' || wm.kind === 'sessions' || wm.kind === 'modules') {
        wm.query += singleLinePaste;
        wm.selectedIndex = 0;
        if (wm.kind === 'sessions') {
          wm.selectedIndex = firstRow(wm, tui);
          searchMessages(tui, actions, wm);
        }
        actions.renderNow();
      } else if (wm.kind === 'setup') {
        typeInSetup(actions, wm, paste);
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
    tui.composer.insertPaste(ev.text);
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
      const { maxScroll } = measureShortcutsModalScroll(cols, rows, tui.keybindings);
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
      const step = searchedClosedRow(tui) ? 0 : ev.shift ? -1 : 1;
      tui.search = { ...tui.search, matchIndex: tui.search.matchIndex + step, rowsToOpen: MAX_ROWS_TO_OPEN };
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
    const files = shownFilesOnTheWay(tui);
    const command = tui.typedCommands.get(tui.activeSessionId);
    if (files) {
      files.stop();
    } else if (isTurnRunning(tui)) {
      stopActiveSession(tui, actions.setTransientStatus);
    } else if (command) {
      command.stop();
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
      actions.setTransientStatus('YOLO! is not switched on');
      actions.renderNow();
      return;
    }
    if (tui.pendingApprovalScopeConfirm) {
      tui.pendingApprovalScopeConfirm = null;
      actions.setTransientStatus('Left it: nothing was approved');
      actions.renderNow();
      return;
    }
    if (tui.keybindings.isLeaderPending()) {
      tui.keybindings.cancelLeader();
      actions.setTransientStatus(`Left ${keyOfAction(tui.keybindings, 'leader', 'Ctrl+G')}`);
      return;
    }
    if (tui.workTreeFocus.isFocused()) {
      tui.workTreeFocus.leaveFocus();
      actions.renderNow();
      return;
    }
    const files = shownFilesOnTheWay(tui);
    if (files) {
      files.stop();
      return;
    }
    const waiting = shownWaiting(tui)?.stops;
    if (waiting?.key.key === 'esc') {
      const said = waiting.run();
      if (said) actions.setTransientStatus(said);
      return;
    }
    const suggestion = offeredNextMessage(tui);
    if (suggestion) {
      tui.dismissedSuggestion = suggestion.messageId;
      actions.renderNow();
      return;
    }
    const startedFrom = tui.openedFrom.at(-1);
    if (startedFrom !== undefined) {
      // An agent works on when its session is left; Ctrl+C is what stops it.
      void openChatOfAgent(tui, actions, startedFrom, tui.openedFrom.slice(0, -1));
    } else if (isTurnRunning(tui) || shownBackgroundWork(tui) !== undefined) {
      stopActiveSession(tui, actions.setTransientStatus);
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
    actions.setTransientStatus(`Now press ${afterLeader(tui.keybindings)}`);
    return;
  }
  // If leader chord was active and the follow-up key was unbound, consume/cancel instead of leaking into composer!
  if (wasLeaderPending && resolvedAction === null) {
    actions.setTransientStatus(`Nothing is on this key after ${keyOfAction(tui.keybindings, 'leader', 'Ctrl+G')}: ${ev.name}`);
    return;
  }
  if (resolvedAction === 'palette.open') {
    void actions.openCommandPalette().catch((err) => actions.setTransientStatus(whyNotDone("That didn't work", err)));
    return;
  }
  if (resolvedAction === 'history.search') {
    void actions.openHistorySearch().catch((err) => actions.setTransientStatus(whyNotDone('What you wrote before could not be read', err)));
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
      if (!tui.closed) actions.setTransientStatus(whyNotDone('It could not be opened', err));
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
      if (!tui.closed) actions.setTransientStatus(whyNotDone("That didn't work", err));
    });
    return;
  }
  if (resolvedAction === 'mode.cycle') {
    const { rights } = tui.client.getState();
    if (rights) {
      actions.setTransientStatus(limitedLine(rights));
      return;
    }
    const curLevel = getCurrentAutonomyLevel(tui);
    const curIdx = AUTONOMY_LEVELS.indexOf(curLevel);
    const nextLevel = AUTONOMY_LEVELS[(curIdx + 1) % AUTONOMY_LEVELS.length]!;
    if (nextLevel === 'yolo' && Date.now() > tui.pendingYoloConfirmUntil) {
      tui.pendingYoloConfirmUntil = Date.now() + 5_000;
      tui.onePress.spend(PRESS_AGAIN_MS);
      actions.setTransientStatus(`Press ${keyOfAction(tui.keybindings, 'mode.cycle', 'Shift+Tab')} again within 5s to switch YOLO! on`, 5_000);
      return;
    }
    tui.pendingYoloConfirmUntil = 0;
    void actions.applyAutonomyLevel(nextLevel).catch((err) => actions.setTransientStatus(err instanceof Error ? err.message : String(err)));
    return;
  }

  // 4. Live Work Tree keyboard focus (`Alt+Up` or rebound `work-tree.focus`)
  let exitedWorkTreeThisEvent = false;
  if (tui.workTreeFocus.isFocused()) {
    if (keyInput.name === 'n' && bringNextProblem(tui)) renderTuiFrame(tui);
    const wtAction = tui.workTreeFocus.handleKey(keyInput, tui.cachedWorkTree.blocks);
    if (runTreeAction(tui, actions, wtAction)) return;
    if (wtAction.passThrough) {
      exitedWorkTreeThisEvent = true;
    }
  }

  if (resolvedAction === 'work-tree.focus') {
    const row = rowToSelect(tui, () => renderTuiFrame(tui));
    if (tui.workTreeFocus.enterFocus(tui.cachedWorkTree.blocks, row)) {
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
  const pendingApproval = approvalsIn(tui.client.getState().approvals, tui.activeSessionId).find((a) => !tui.resolvingApprovalIds.has(a.id));
  const lastFrame = tui.compositor.getLastFrame();
  const approvalVisible =
    pendingApproval !== undefined
    && lastFrame?.visibleApprovalId === pendingApproval.id;
  const exactChar = ev.char ?? '';
  if (
    approvalVisible
    && allowSingleKeyApproval
    && pluginQuestions(tui).length === 0
    && !clearedSelectionThisEvent
    && !exitedWorkTreeThisEvent
    && tui.composer.isEmpty()
    && !ev.ctrl
    && !ev.shift
    && ev.name === 'd'
    // A typed answer may begin with any letter; Alt+D types nothing and still opens the full text.
    && (ev.alt || !pendingApproval.questions?.[tui.questionProgress.get(pendingApproval.id)?.length ?? 0]?.allowText)
  ) {
    actions.openApprovalDetailModal(pendingApproval);
    return;
  }
  const approvalReady =
    approvalVisible
    && pendingApproval.id === tui.shownApprovalId
    && tui.shownApprovalAt > 0
    && nowMs - tui.shownApprovalAt >= JUST_SHOWN_MS;
  if (
    approvalReady
    && allowSingleKeyApproval
    && pluginQuestions(tui).length === 0
    && !clearedSelectionThisEvent
    && !exitedWorkTreeThisEvent
    && tui.composer.isEmpty()
    && !ev.ctrl
    && !ev.alt
    && (!ev.shift || exactChar === 'A')
    && !pendingApproval.questions?.length
    && (exactChar === 'y' || exactChar === 'a' || exactChar === 'w' || exactChar === 'n'
      // A message may begin with a capital A: it is an answer only where the card offers always.
      || (exactChar === 'A' && approvalChoices(pendingApproval).includes('always')))
  ) {
    const wanted = approvalKeyScope(exactChar);
    if (wanted && !approvalChoices(pendingApproval).includes(wanted)) {
      actions.setTransientStatus(unofferedApprovalText(pendingApproval, wanted));
      return;
    }
    if (wanted && wanted !== 'once') {
      const targetScope = wanted;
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
          `Press "${exactChar}" again within 5s to approve ${pendingApproval.toolName} ${scopeText(targetScope)} (Esc to leave it)`,
          APPROVAL_SCOPE_CONFIRM_MS,
        );
        tui.onePress.spend(PRESS_AGAIN_MS);
        return;
      }
      if (nowMs - curConfirm.armedAt < PRESS_AGAIN_MS) {
        return;
      }
    }
    tui.onePress.spend();
    tui.pendingApprovalScopeConfirm = null;
    const hostGen = tui.hostGen;
    tui.resolvingApprovalIds.add(pendingApproval.id);
    actions.renderNow();
    void tui.client.call<{ scope?: ApprovalScope }>('approval.resolve', {
      approvalId: pendingApproval.id,
      approved: exactChar !== 'n',
      scope: wanted ?? 'once',
    }).then((res) => {
      if (tui.closed || tui.hostGen !== hostGen) return;
      actions.setTransientStatus(exactChar === 'n' ? 'Denied' : approvedText(res?.scope));
    }).catch((err) => {
      if (tui.closed || tui.hostGen !== hostGen) return;
      actions.setTransientStatus(whyNotDone("Your answer didn't arrive", err));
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

  // Shortcuts modal on `?` when composer empty (skip on unbracketed paste burst); an answer may begin with it.
  if (ev.char === '?' && !isBurstBatch && tui.composer.isEmpty() && !isAnswering(tui) && !ev.ctrl && !ev.alt) {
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
  const isOfFiles = activeSlash?.items[0]?.command.startsWith('@') === true;
  if (isOfFiles && (ev.name === 'up' || ev.name === 'down')) {
    moveInFiles(tui, ev.name === 'up' ? -1 : 1, actions);
    return;
  }
  if (!isBurstBatch && (ev.name === 'tab' || (ev.name === 'return' && !ev.shift && !ev.alt)) && pickFile(tui, ev.name, actions)) return;
  if (activeSlash && activeSlash.items.length > 0 && !isOfFiles) {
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
        const suffix = PARAMETERIZED_SLASH_COMMANDS.has(sel.command) ? ' ' : '';
        tui.composer.setValue(`/${sel.command}${suffix}`);
        actions.renderNow();
      }
      return;
    }
    if (ev.name === 'return' && !ev.shift && !ev.alt) {
      const typed = tui.composer.getDisplayText().trim();
      const sel = activeSlash.items[activeSlash.selectedIndex];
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
    const guardRes = opts?.isTypedAhead ? { dispatch: true, showHintNow: false } : trackPasteFloodGuard(tui.pasteGuard, Date.now());
    if (!guardRes.dispatch) {
      tui.composer.insertNewline();
      if (guardRes.showHintNow) {
        actions.setTransientStatus('This looks pasted, so its line ends don\'t send it. Press Enter to send it');
      }
      actions.renderNow();
      return;
    }
    if (isAnswering(tui) && (opts?.isTypedAhead || isMeantForAnother(tui))) {
      if (opts?.isTypedAhead) tui.composer.insertNewline();
      else tui.onePress.spend(PRESS_AGAIN_MS);
      actions.setTransientStatus('New question. Enter again answers it.');
      actions.renderNow();
      return;
    }
    if (tui.isAnswerLeft && !isAnswering(tui)) {
      tui.isAnswerLeft = false;
      tui.onePress.spend(PRESS_AGAIN_MS);
      actions.setTransientStatus('The question is over. Enter again sends this to the chat.');
      actions.renderNow();
      return;
    }
    actions.submitComposer();
    return;
  }
  if ((ev.name === 'tab' || ev.name === 'right') && !ev.shift && !ev.ctrl && !ev.alt) {
    const suggestion = offeredNextMessage(tui);
    if (suggestion) {
      tui.composer.setValue(stripAllAnsi(suggestion.text));
      actions.renderNow();
      return;
    }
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
  if (ev.name === 'up' || ev.name === 'down') {
    const before = tui.composer.getDisplayText();
    if (ev.name === 'up') tui.composer.moveUpOrHistory();
    else tui.composer.moveDownOrHistory();
    if (tui.composer.getDisplayText() !== before && tui.composer.namesLostFiles()) actions.setTransientStatus(FILES_NOT_KEPT);
    actions.renderNow();
    return;
  }
  if (ev.char && !ev.ctrl && !ev.alt) {
    tui.composer.insert(ev.char);
    actions.renderNow();
    if (tui.composer.getDisplayText() === '/') void actions.refreshPluginCommands?.();
  }
}

/**
 * React to something the daemon reported. The client's state already has it, and replies are drawn
 * from that state; this only shows what no message holds and tells the screen to draw again.
 */
export function handleDaemonEvent(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  env: EventEnvelope,
): void {
  // The same event is the same note in every terminal that shows the session.
  const noteId = env.seq > 0 ? `event:${env.seq}` : undefined;
  if (handlePluginDaemonEvent(tui, actions, env.event, noteId)) return;
  if (handleTuiSessionControlEvent(tui, actions, env.event, noteId)) return;
  // It failed or answers again, which the level below the chat shows too, whichever chat it was said in.
  if (env.event.type === 'session.noted' && isModelFailureNote(env.event.note.id)) actions.refreshAutonomyFallback();

  if (env.event.type === 'settings.updated') {
    tui.sawSettingsUpdate = true;
    if (tui.activeModeOverride === undefined) {
      tui.explicitAutonomyOverride = undefined;
      tui.deps.onAutonomyLevelChanged?.(undefined);
    }
    actions.refreshAutonomyFallback();
    refreshDecisionModel(tui, actions);
    actions.renderNow();
    return;
  }

  const asks = env.event.type === 'purchases.updated' ? env.event.bankAsks : env.event.type === 'browser.asked' ? env.event : undefined;
  if (asks && asks.sessionId !== tui.activeSessionId) {
    // Its own chat says it itself.
    showNote(tui, sanitizeDisplayText(asks.text));
    actions.renderNow();
    return;
  }

  if (env.event.type === 'session.rewound') {
    const targetSid = env.event.sessionId ?? env.sessionId;
    if (targetSid === tui.activeSessionId) {
      resetMidStreamBuffers(tui);
      tui.resolvingApprovalIds.clear();
      tui.pendingApprovalScopeConfirm = null;
      hydrateSessionTranscript(tui);
      actions.resyncActiveSession(tui.sayingItself > 0 || env.event.isOfReply ? undefined : 'This chat went back to an earlier message');
      actions.syncSpinner();
      actions.renderNow();
    }
    return;
  }

  if (env.event.type === 'session.updated' && env.event.branchSwitched && env.event.session.id === tui.activeSessionId) {
    actions.resyncActiveSession(tui.sayingItself > 0 ? undefined : otherMessagesText(env.event.isShortened));
  }

  if (env.event.type === 'session.deleted') {
    const deletedId = env.event.sessionId ?? env.sessionId;
    tui.typedCommands.get(deletedId)?.stop();
    if (deletedId === tui.activeSessionId) {
      resetMidStreamBuffers(tui);
      tui.resolvingApprovalIds.clear();
      tui.pendingApprovalScopeConfirm = null;
      const fallback = listedChats(tui.client.getState())
        .find((s) => s.id !== deletedId && (!tui.deps.sshActive || s.driverId === 'native'));
      if (fallback) {
        actions.setSessionId(fallback.id);
        actions.setTransientStatus('The chat you were in was deleted. This is another one');
        // Said once: what comes meanwhile, such as why the files of the deleted chat didn't go back, would be written over.
        actions.resyncActiveSession();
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
        hydrateSessionTranscript(tui);
        actions.setTransientStatus('This chat was deleted');
        actions.syncSpinner();
        actions.renderNow();
      }
    }
    void forgetDraft(tui, deletedId);
    return;
  }

  // An agent's work shows in the reply that started it.
  if (env.sessionId && env.sessionId !== tui.activeSessionId) {
    syncMessages(tui);
    actions.syncSpinner();
    actions.renderNow();
    return;
  }
  if (env.event.type === 'session.noted') {
    showKeptNote(tui, env.event.note);
  } else if (env.event.type === 'queue.enqueued') {
    dropSentPrompt(tui, env.event.item.id);
  } else if (env.event.type === 'turn.started') {
    tui.turnStartedAt = tui.client.serviceNow();
  } else if (env.event.type === 'turn.completed' || env.event.type === 'turn.cancelled' || env.event.type === 'turn.failed') {
    tui.turnStartedAt = null;
    if (env.event.type === 'turn.completed') actions.refreshGitDirty();
  }
  syncMessages(tui);
  actions.syncSpinner();
  actions.renderNow();
}
