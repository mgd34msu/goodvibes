import { splitCommandLine } from '@goodvibes/contracts';
import { assertWithinWorkspace, runInteractiveTtyCommand } from '@goodvibes/sandbox';
import { formatLeftAlone, type RollbackAnswer } from '../../tree-and-checkpoints.ts';
import { stripAllAnsi } from '../ansi-sanitize.ts';
import {
  buildSteerMessageFromReviewComments,
  filterBookmarks,
  filterInspectorItems,
  measureChangesDiffMaxScroll,
  measureContextInspectorScroll,
  type ChangesViewScope,
} from '../modals.ts';
import { getContextInspectorData } from '../render-frame.ts';
import { copyToClipboard } from '../selection-clipboard.ts';
import { deleteLastCodePoint } from '../width.ts';
import {
  formatCopyReceipt,
  hydrateSessionTranscript,
  readSafeSavedBookmarkFile,
  type ActiveWorkspaceModal,
  type TuiSessionActions,
  type TuiSessionState,
} from '../tui-state.ts';
import {
  type ModalKeyEvent,
  type ModalNav,
  callAutoEnableRpc,
  projectFolder,
  loadResourceInspector,
  loadRecentCommits,
  loadChangesModalFiles,
  inspectorRefreshTicketMap,
  DESTRUCTIVE_CONFIRM_MS,
  isModalInFlight,
  setModalInFlight,
  checkOrArmModalConfirm,
  clearModalConfirm,
} from './loaders.ts';
import { createAccountCode, followAccountCodes } from './channel-account-code.ts';

export function switchChangesScope(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'changes' }>,
  nextScope: ChangesViewScope,
): void {
  const hostGen = tui.hostGen;
  const ticket = ++tui.changesLoadSeq;
  wm.scope = nextScope;
  wm.selectedIndex = 0;
  wm.diffScrollOffset = 0;
  wm.statusNotice = undefined;
  actions.renderNow();
  void loadChangesModalFiles(tui, nextScope)
    .then((refreshed) => {
      if (
        !tui.closed
        && tui.hostGen === hostGen
        && tui.activeWorkspaceModal === wm
        && wm.scope === nextScope
        && tui.changesLoadSeq === ticket
      ) {
        wm.files = refreshed;
        actions.renderNow();
      }
    })
    .catch((err) => {
      if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && tui.changesLoadSeq === ticket) {
        wm.statusNotice = `Refresh failed: ${err instanceof Error ? err.message : String(err)}`;
        actions.renderNow();
      }
    });
}

export function handleContextModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'context' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  const ctxData = getContextInspectorData(tui);
  const { cols, rows } = tui.getSize();
  const { maxScrollBack } = measureContextInspectorScroll(
    ctxData.messages.length,
    cols,
    rows,
    ctxData.warnCompact,
  );
  if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
    const step = ev.name === 'home' ? maxScrollBack : ev.name === 'pageup' ? 5 : 1;
    wm.scrollBack = Math.min(maxScrollBack, wm.scrollBack + step);
    actions.renderNow();
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    const step = ev.name === 'end' ? maxScrollBack : ev.name === 'pagedown' ? 5 : 1;
    wm.scrollBack = Math.max(0, Math.min(maxScrollBack, wm.scrollBack) - step);
    actions.renderNow();
  } else if (ev.char === 'c') {
    actions.closeModal(null);
    tui.lineChain = tui.lineChain
      .then(() => actions.executeSlashLine('/compact'))
      .catch((err) => {
        if (!tui.closed) actions.setTransientStatus(`Compact error: ${err instanceof Error ? err.message : String(err)}`);
      });
  } else if (ev.char === 'q') {
    actions.closeModal(null);
  }
  return;
}

export function handleCompactionModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'compaction' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
    clearModalConfirm(wm);
    const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
    wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
    actions.renderNow();
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    clearModalConfirm(wm);
    const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
    wm.selectedIndex = Math.min(Math.max(0, wm.entries.length - 1), wm.selectedIndex + step);
    actions.renderNow();
  } else if (nav === 'choose' || ev.name === 'return') {
    const snap = wm.entries[wm.selectedIndex];
    if (!snap) {
      actions.setTransientStatus('No compaction snapshot selected');
      return;
    }
    const opKey = `compaction:restore:${snap.snapshotId}`;
    if (isModalInFlight(wm, opKey)) return;
    if (!checkOrArmModalConfirm(wm, opKey)) {
      actions.setTransientStatus(
        `Press Enter again within 5s to confirm restoring compaction snapshot "${snap.snapshotId}" (Esc to cancel)`,
        DESTRUCTIVE_CONFIRM_MS,
      );
      actions.renderNow();
      return;
    }
    const hostGen = tui.hostGen;
    const targetSid = wm.sessionId ?? tui.activeSessionId;
    setModalInFlight(wm, opKey, true);
    actions.closeModal(null);
    void tui.client.call('compaction.restore', { sessionId: targetSid, snapshotRef: snap.snapshotId })
      .then(async () => {
        if (tui.closed || tui.hostGen !== hostGen || tui.activeSessionId !== targetSid) return;
        await tui.client.loadSessionDetail(targetSid).catch(() => {});
        if (tui.closed || tui.hostGen !== hostGen || tui.activeSessionId !== targetSid) return;
        hydrateSessionTranscript(tui);
        actions.setTransientStatus(`Restored compaction snapshot "${snap.snapshotId}"`);
      })
      .catch((err) => {
        if (tui.closed || tui.hostGen !== hostGen) return;
        actions.setTransientStatus(`Compaction restore failed: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        setModalInFlight(wm, opKey, false);
      });
  } else if (ev.char === 'q') {
    clearModalConfirm(wm);
    actions.closeModal(null);
  }
  return;
}

export function handleChangesModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'changes' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  if (wm.commentMode) {
    if (ev.name === 'return') {
      const activeFile = wm.files[wm.selectedIndex];
      if (activeFile && wm.commentDraft.trim()) {
        wm.comments.push({ path: activeFile.path, comment: wm.commentDraft.trim() });
        const steerMsg = buildSteerMessageFromReviewComments(wm.comments);
        wm.commentMode = false;
        wm.commentDraft = '';
        actions.closeModal(null);
        tui.composer.setValue(stripAllAnsi(steerMsg));
        actions.setTransientStatus('Loaded diff review comments into composer');
        actions.renderNow();
        return;
      }
      wm.commentMode = false;
      actions.renderNow();
    } else if (ev.name === 'backspace') {
      wm.commentDraft = deleteLastCodePoint(wm.commentDraft);
      actions.renderNow();
    } else if (ev.char && !ev.ctrl && !ev.alt) {
      wm.commentDraft += ev.char;
      actions.renderNow();
    }
    return;
  }
  if (wm.commitMode) {
    if (ev.name === 'return') {
      const msg = wm.commitDraft.trim();
      wm.commitMode = false;
      wm.commitDraft = '';
      if (tui.deps.sshActive) {
        const notice = 'Local Git commit is disabled while --ssh is active.';
        wm.statusNotice = notice;
        actions.setTransientStatus(notice);
        actions.renderNow();
        return;
      }
      if (msg && !isModalInFlight(wm, 'changes:commit')) {
        const hostGen = tui.hostGen;
        const reqScope = wm.scope;
        const ticket = ++tui.changesLoadSeq;
        setModalInFlight(wm, 'changes:commit', true);
        void tui.client.call('git.commit', { cwd: tui.cwd, message: msg })
          .then(async () => {
            if (tui.closed || tui.hostGen !== hostGen) return;
            const [refreshed, commits] = await Promise.all([
              loadChangesModalFiles(tui, reqScope),
              loadRecentCommits(tui),
            ]);
            if (tui.closed || tui.hostGen !== hostGen) return;
            if (tui.activeWorkspaceModal === wm && wm.scope === reqScope && tui.changesLoadSeq === ticket) {
              wm.files = refreshed;
              wm.recentCommits = commits;
              wm.selectedIndex = Math.min(wm.selectedIndex, Math.max(0, refreshed.length - 1));
              wm.statusNotice = `Committed: ${msg.slice(0, 60)}`;
            }
            actions.refreshGitDirty();
            actions.setTransientStatus(`Committed: ${msg.slice(0, 60)}`);
          })
          .catch((err) => {
            if (tui.closed || tui.hostGen !== hostGen) return;
            const m = `Git commit error: ${err instanceof Error ? err.message : String(err)}`;
            if (tui.activeWorkspaceModal === wm) wm.statusNotice = m;
            actions.setTransientStatus(m);
          })
          .finally(() => {
            setModalInFlight(wm, 'changes:commit', false);
          });
      }
      actions.renderNow();
    } else if (ev.name === 'backspace') {
      wm.commitDraft = deleteLastCodePoint(wm.commitDraft);
      actions.renderNow();
    } else if (ev.char && !ev.ctrl && !ev.alt) {
      wm.commitDraft += ev.char;
      actions.renderNow();
    }
    return;
  }
  if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
    clearModalConfirm(wm);
    const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
    wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
    wm.diffScrollOffset = 0;
    wm.statusNotice = undefined;
    actions.renderNow();
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    clearModalConfirm(wm);
    const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
    wm.selectedIndex = Math.min(Math.max(0, wm.files.length - 1), wm.selectedIndex + step);
    wm.diffScrollOffset = 0;
    wm.statusNotice = undefined;
    actions.renderNow();
  } else if (nav === 'move-left' || ev.name === 'left') {
    clearModalConfirm(wm);
    wm.diffScrollOffset = Math.max(0, wm.diffScrollOffset - 4);
    actions.renderNow();
  } else if (nav === 'move-right' || ev.name === 'right') {
    clearModalConfirm(wm);
    const { cols, rows } = tui.getSize();
    const maxHunks = measureChangesDiffMaxScroll({
      files: wm.files,
      selectedIndex: wm.selectedIndex,
      recentCommits: wm.recentCommits,
      commentDraft: wm.commentMode ? wm.commentDraft : undefined,
      commitDraft: wm.commitMode ? wm.commitDraft : undefined,
      statusNotice: wm.statusNotice,
      cols,
      rows,
    });
    wm.diffScrollOffset = Math.min(maxHunks, wm.diffScrollOffset + 4);
    actions.renderNow();
  } else if (ev.name === 'tab' || ev.char === 'v') {
    clearModalConfirm(wm);
    const scopes: readonly ChangesViewScope[] = ['working', 'staged', 'head', 'session'];
    const delta = ev.name === 'tab' && ev.shift ? scopes.length - 1 : 1;
    const nextScope = scopes[(scopes.indexOf(wm.scope) + delta) % scopes.length]!;
    switchChangesScope(tui, actions, wm, nextScope);
  } else if (ev.char === 's') {
    clearModalConfirm(wm);
    if (tui.deps.sshActive) {
      const notice = 'Local Git staging is disabled while --ssh is active.';
      wm.statusNotice = notice;
      actions.setTransientStatus(notice);
      actions.renderNow();
      return;
    }
    const cur = wm.files[wm.selectedIndex];
    if (cur) {
      const opKey = `changes:stage:${cur.path}`;
      if (isModalInFlight(wm, opKey)) return;
      const hostGen = tui.hostGen;
      const reqScope = wm.scope;
      const targetMethod = cur.staged ? 'git.unstage' : 'git.stage';
      setModalInFlight(wm, opKey, true);
      void tui.client.call(targetMethod, { cwd: tui.cwd, paths: [cur.path] })
        .then(() => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          if (tui.activeWorkspaceModal === wm && wm.scope === reqScope) {
            const idx = wm.files.findIndex((f) => f.path === cur.path);
            if (idx >= 0) {
              wm.files[idx] = { ...wm.files[idx]!, staged: !cur.staged };
            }
            const msg = `${cur.staged ? 'Unstaged' : 'Staged'} ${cur.path}`;
            wm.statusNotice = msg;
            actions.setTransientStatus(msg);
          }
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          const m = `Git stage error: ${err instanceof Error ? err.message : String(err)}`;
          if (tui.activeWorkspaceModal === wm) wm.statusNotice = m;
          actions.setTransientStatus(m);
        })
        .finally(() => {
          setModalInFlight(wm, opKey, false);
        });
    }
  } else if (ev.char === 'r' && !ev.ctrl && !ev.alt) {
    if (tui.deps.sshActive) {
      const notice = 'Local Git revert is disabled while --ssh is active.';
      wm.statusNotice = notice;
      actions.setTransientStatus(notice);
      actions.renderNow();
      return;
    }
    const cur = wm.files[wm.selectedIndex];
    if (cur) {
      const revertingHunk = Boolean(cur.firstHunkPatch && wm.scope !== 'staged');
      const opKey = `changes:revert:${wm.scope}:${cur.path}:${revertingHunk ? 'hunk' : 'file'}`;
      if (isModalInFlight(wm, opKey)) return;
      if (!checkOrArmModalConfirm(wm, opKey)) {
        wm.statusNotice = `Press "r" again within 5s to confirm reverting ${revertingHunk ? 'first hunk in' : 'ALL changes to'} ${cur.path} (Esc to cancel)`;
        actions.renderNow();
        return;
      }
      const hostGen = tui.hostGen;
      const reqScope = wm.scope;
      const ticket = ++tui.changesLoadSeq;
      setModalInFlight(wm, opKey, true);
      wm.statusNotice = `Reverting ${revertingHunk ? 'hunk in ' : ''}${cur.path}…`;
      actions.renderNow();
      const revertPromise = revertingHunk
        ? tui.client.call('git.revertHunk', { cwd: tui.cwd, patch: cur.firstHunkPatch })
        : tui.client.call('git.revertFile', { cwd: tui.cwd, filePath: cur.path });
      void revertPromise
        .then(async () => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          const refreshed = await loadChangesModalFiles(tui, reqScope);
          if (tui.closed || tui.hostGen !== hostGen) return;
          if (tui.activeWorkspaceModal === wm && wm.scope === reqScope && tui.changesLoadSeq === ticket) {
            wm.files = refreshed;
            wm.selectedIndex = Math.min(wm.selectedIndex, Math.max(0, refreshed.length - 1));
            wm.statusNotice = `Reverted ${revertingHunk ? 'hunk in ' : ''}${cur.path}`;
          }
          actions.refreshGitDirty();
          actions.setTransientStatus(`Reverted ${revertingHunk ? 'hunk in ' : ''}${cur.path}`);
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          const m = `Git revert error: ${err instanceof Error ? err.message : String(err)}`;
          if (tui.activeWorkspaceModal === wm) wm.statusNotice = m;
          actions.setTransientStatus(m);
        })
        .finally(() => {
          setModalInFlight(wm, opKey, false);
        });
    }
  } else if (ev.char === 'e') {
    clearModalConfirm(wm);
    if (tui.deps.sshActive) {
      const notice = 'Opening local $EDITOR is disabled while --ssh is active.';
      wm.statusNotice = notice;
      actions.setTransientStatus(notice);
      actions.renderNow();
      return;
    }
    const cur = wm.files[wm.selectedIndex];
    if (cur) {
      try {
        const fullPath = assertWithinWorkspace(tui.cwd, cur.path);
        const rawEditor = (process.env['VISUAL'] || process.env['EDITOR'] || 'vi').trim();
        const argv = splitCommandLine(rawEditor);
        if (argv.length > 0 && argv[0]) {
          actions.runWithSuspendedTty(() => {
            runInteractiveTtyCommand([...argv, fullPath], { cwd: tui.cwd, env: process.env });
          });
          tui.compositor.invalidate();
          const hostGen = tui.hostGen;
          const reqScope = wm.scope;
          const ticket = ++tui.changesLoadSeq;
          void loadChangesModalFiles(tui, reqScope)
            .then((refreshed) => {
              if (
                !tui.closed
                && tui.hostGen === hostGen
                && tui.activeWorkspaceModal === wm
                && wm.scope === reqScope
                && tui.changesLoadSeq === ticket
              ) {
                wm.files = refreshed;
                wm.selectedIndex = Math.max(
                  0,
                  Math.min(wm.selectedIndex, refreshed.length - 1),
                );
                actions.renderNow();
              }
            })
            .catch((err) => {
              if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && tui.changesLoadSeq === ticket) {
                wm.statusNotice = `Refresh failed: ${err instanceof Error ? err.message : String(err)}`;
                actions.renderNow();
              }
            });
          actions.setTransientStatus(`Edited ${cur.path} in ${argv[0]}`);
        }
      } catch (err) {
        actions.setTransientStatus(`Cannot open file: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } else if (ev.char === 'm') {
    clearModalConfirm(wm);
    const cur = wm.files[wm.selectedIndex];
    if (cur) {
      const nextRev = !cur.reviewed;
      wm.files[wm.selectedIndex] = { ...cur, reviewed: nextRev };
      wm.statusNotice = `${nextRev ? 'Marked reviewed' : 'Cleared reviewed'}: ${cur.path}`;
      actions.renderNow();
    }
  } else if (ev.char === 'g') {
    clearModalConfirm(wm);
    wm.commitMode = true;
    wm.commitDraft = '';
    actions.renderNow();
  } else if (ev.char === 'c') {
    clearModalConfirm(wm);
    wm.commentMode = true;
    wm.commentDraft = '';
    actions.renderNow();
  } else if (ev.char === 'q') {
    clearModalConfirm(wm);
    actions.closeModal(null);
  }
  return;
}

export function handleBookmarksModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'bookmarks' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  const filtered = filterBookmarks(tui.bookmarks.list(), wm.query);
  if (ev.ctrl && ev.name === 'u') {
    clearModalConfirm(wm);
    wm.query = '';
    wm.selectedIndex = 0;
    actions.renderNow();
    return;
  }
  if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
    clearModalConfirm(wm);
    const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
    wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
    actions.renderNow();
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    clearModalConfirm(wm);
    const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
    wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + step);
    actions.renderNow();
  } else if (nav === 'choose' || ev.name === 'return') {
    clearModalConfirm(wm);
    const item = filtered[wm.selectedIndex];
    actions.closeModal(null);
    if (item) {
      const savedPath = tui.bookmarks.savedFileFor(item.key);
      if (savedPath) {
        try {
          const content = readSafeSavedBookmarkFile(tui.bookmarks.savedDir, savedPath);
          void copyToClipboard(content, { writeTerminal: tui.writeStdout, cwd: tui.cwd })
            .then((outcome) => actions.setTransientStatus(formatCopyReceipt(outcome, `bookmark "${item.key}"`)))
            .catch(() => actions.setTransientStatus(`Clipboard copy failed for bookmark "${item.key}"`));
        } catch {
          actions.setTransientStatus(`Refused unsafe or unreadable bookmark path for "${item.key}"`);
        }
      } else {
        actions.setTransientStatus(`Selected bookmark "${item.label}" [${item.key}]`);
      }
    }
  } else if (ev.name === 'delete' || (ev.ctrl && ev.name === 'd')) {
    if (wm.query.length > 0 && ev.name === 'delete') {
      actions.setTransientStatus('Clear search (Ctrl+U) before pressing Delete, or press Ctrl+D twice to remove bookmark');
      actions.renderNow();
      return;
    }
    const item = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
    if (item) {
      if (!checkOrArmModalConfirm(wm, `bookmark:del:${item.key}`)) {
        actions.setTransientStatus(`Press ${ev.name === 'delete' ? 'Delete' : 'Ctrl+D'} again within 5s to confirm removing bookmark "${item.label}" (Esc to cancel)`);
        actions.renderNow();
        return;
      }
      tui.bookmarks.remove(item.key);
      const nextFiltered = filterBookmarks(tui.bookmarks.list(), wm.query);
      wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, nextFiltered.length - 1));
      actions.setTransientStatus(`Removed bookmark "${item.label}"`);
      actions.renderNow();
    }
  } else if (ev.name === 'backspace') {
    clearModalConfirm(wm);
    wm.query = deleteLastCodePoint(wm.query);
    wm.selectedIndex = 0;
    actions.renderNow();
  } else if (ev.char && !ev.ctrl && !ev.alt) {
    clearModalConfirm(wm);
    wm.query += ev.char;
    wm.selectedIndex = 0;
    actions.renderNow();
  }
  return;
}

export function handleInspectorModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'inspector' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  const filtered = filterInspectorItems(wm.items, wm.query);
  const focused = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
  if (ev.ctrl && ev.name === 'u') {
    clearModalConfirm(wm);
    wm.query = '';
    wm.selectedIndex = 0;
    actions.renderNow();
    return;
  }
  if (ev.ctrl && ev.name === 'r') {
    clearModalConfirm(wm);
    const hostGen = tui.hostGen;
    const ticket = (inspectorRefreshTicketMap.get(wm) ?? 0) + 1;
    inspectorRefreshTicketMap.set(wm, ticket);
    wm.statusNotice = 'Refreshing…';
    actions.renderNow();
    const refreshTask = wm.resourceKind === 'skills'
      ? callAutoEnableRpc(tui, 'mod-skills', 'skills.discover', { projectRoot: projectFolder(tui) }).catch(() => {}).then(() => loadResourceInspector(tui, wm.resourceKind))
      : loadResourceInspector(tui, wm.resourceKind);
    void refreshTask
      .then((fresh) => {
        if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm || inspectorRefreshTicketMap.get(wm) !== ticket) return;
        wm.items = fresh.items;
        const nextFiltered = filterInspectorItems(wm.items, wm.query);
        wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, nextFiltered.length - 1));
        wm.primaryHint = fresh.primaryHint;
        wm.statusNotice = `✓ Refreshed (${fresh.items.length} items)`;
        actions.renderNow();
        followAccountCodes(tui, actions, wm);
      })
      .catch((err) => {
        if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && inspectorRefreshTicketMap.get(wm) === ticket) {
          wm.statusNotice = `Refresh failed: ${err instanceof Error ? err.message : String(err)}`;
          actions.renderNow();
        }
      });
    return;
  }
  if (wm.resourceKind === 'skills' && focused && ev.ctrl && (ev.name === 't' || ev.name === 'a' || ev.name === 'x')) {
    clearModalConfirm(wm);
    const opKey = `insp:skill-gov:${focused.project}:${focused.id}:${ev.name}`;
    if (isModalInFlight(wm, opKey)) return;
    const currentlyDisabled = focused.status === 'off';
    const patch = {
      id: focused.id,
      project: focused.project,
      ...(ev.name === 't'
        ? { enabled: currentlyDisabled }
        : { reviewState: ev.name === 'a' ? 'approved' as const : 'rejected' as const }),
    };
    const actionLabel = ev.name === 't'
      ? (currentlyDisabled ? 'enabled' : 'disabled')
      : ev.name === 'a'
        ? 'approved'
        : 'rejected';
    const hostGen = tui.hostGen;
    const ticket = (inspectorRefreshTicketMap.get(wm) ?? 0) + 1;
    inspectorRefreshTicketMap.set(wm, ticket);
    setModalInFlight(wm, opKey, true);
    void callAutoEnableRpc(tui, 'mod-skills', 'skills.governance', patch)
      .then(async () => {
        if (tui.closed || tui.hostGen !== hostGen) return;
        const fresh = await loadResourceInspector(tui, 'skills');
        if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && inspectorRefreshTicketMap.get(wm) === ticket) {
          wm.items = fresh.items;
          const nextFiltered = filterInspectorItems(wm.items, wm.query);
          wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, nextFiltered.length - 1));
          wm.statusNotice = `${focused.label}: ${actionLabel}`;
          actions.renderNow();
        }
      })
      .catch((err) => {
        if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
          wm.statusNotice = `Governance update failed: ${err instanceof Error ? err.message : String(err)}`;
          actions.renderNow();
        }
      })
      .finally(() => {
        setModalInFlight(wm, opKey, false);
      });
    return;
  }
  if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
    clearModalConfirm(wm);
    const step = ev.name === 'home' ? 999 : ev.name === 'pageup' ? 5 : 1;
    wm.selectedIndex = Math.max(0, wm.selectedIndex - step);
    wm.statusNotice = undefined;
    actions.renderNow();
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    clearModalConfirm(wm);
    const step = ev.name === 'end' ? 999 : ev.name === 'pagedown' ? 5 : 1;
    wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + step);
    wm.statusNotice = undefined;
    actions.renderNow();
  } else if ((nav === 'choose' || ev.name === 'return') && focused) {
    if (wm.resourceKind !== 'checkpoints') {
      clearModalConfirm(wm);
    }
    const hostGen = tui.hostGen;
    if (wm.resourceKind === 'schedules') {
      const nextEnabled = focused.status !== 'ok';
      const ticket = (inspectorRefreshTicketMap.get(wm) ?? 0) + 1;
      inspectorRefreshTicketMap.set(wm, ticket);
      void callAutoEnableRpc(tui, 'mod-schedules', 'schedules.toggle', { id: focused.id, enabled: nextEnabled })
        .then(async () => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          const fresh = await loadResourceInspector(tui, 'schedules');
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && inspectorRefreshTicketMap.get(wm) === ticket) {
            wm.items = fresh.items;
            const nextFiltered = filterInspectorItems(wm.items, wm.query);
            wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, nextFiltered.length - 1));
            wm.statusNotice = `${focused.label}: ${nextEnabled ? 'enabled' : 'disabled'}`;
            actions.renderNow();
          }
        })
        .catch((err) => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
            wm.statusNotice = `Toggle failed: ${err instanceof Error ? err.message : String(err)}`;
            actions.renderNow();
          }
        });
    } else if (wm.resourceKind === 'channels') {
      if (wm.primaryHint) createAccountCode(tui, actions, wm, focused);
    } else if (wm.resourceKind === 'workflows') {
      const wfOpKey = `wf:run:${focused.id}`;
      if (isModalInFlight(wm, wfOpKey)) return;
      setModalInFlight(wm, wfOpKey, true);
      wm.statusNotice = `Starting workflow "${focused.label}"…`;
      actions.renderNow();
      void callAutoEnableRpc<{ runId: string; status: string }>(tui, 'mod-workflows', 'workflows.start', { workflowId: focused.id, from: { sessionId: tui.activeSessionId } })
        .then((run) => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
            wm.statusNotice = `Started run ${run.runId} [${run.status}]`;
            actions.renderNow();
          }
        })
        .catch((err) => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
            wm.statusNotice = `Run failed: ${err instanceof Error ? err.message : String(err)}`;
            actions.renderNow();
          }
        })
        .finally(() => {
          setModalInFlight(wm, wfOpKey, false);
        });
    } else if (wm.resourceKind === 'skills') {
      void callAutoEnableRpc<{ content: string }>(tui, 'mod-skills', 'skills.read', { id: focused.id, project: focused.project, allowUnapproved: true })
        .then((res) => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
            const lines = stripAllAnsi(res.content).split(/\r?\n/).slice(0, 14);
            wm.items = wm.items.map((item) => item.id === focused.id && item.project === focused.project ? { ...item, detailLines: lines } : item);
            wm.statusNotice = `Loaded ${focused.label}`;
            actions.renderNow();
          }
        })
        .catch((err) => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
            wm.statusNotice = `Read failed: ${err instanceof Error ? err.message : String(err)}`;
            actions.renderNow();
          }
        });
    } else if (wm.resourceKind === 'checkpoints') {
      if (tui.deps.sshActive) {
        const msg = 'Restoring local Git checkpoints is disabled while --ssh is active.';
        wm.statusNotice = msg;
        actions.setTransientStatus(msg);
        actions.renderNow();
        return;
      }
      const targetSessionId = wm.sessionId ?? tui.activeSessionId;
      const cps = tui.client.getState().checkpointsBySession[targetSessionId] ?? [];
      const target = cps.find((c) => c.id === focused.id);
      if (target) {
        const opKey = `insp:restore:${target.id}`;
        if (isModalInFlight(wm, opKey)) return;
        if (!checkOrArmModalConfirm(wm, opKey)) {
          wm.statusNotice = `Press Enter again within 5s to confirm restoring checkpoint "${target.id}" (Esc to cancel)`;
          actions.renderNow();
          return;
        }
        setModalInFlight(wm, opKey, true);
        actions.closeModal(null);
        const st = tui.client.getState();
        const activeSess = st.sessions.find((s) => s.id === targetSessionId);
        const activeProj = activeSess?.projectId
          ? st.projects.find((p) => p.id === activeSess.projectId)
          : undefined;
        const restoreCwd = target.repoPath ?? activeSess?.worktreePath ?? activeProj?.path ?? tui.cwd;
        void tui.client.call<RollbackAnswer>('git.checkpoint.restore', { cwd: restoreCwd, checkpoint: target })
          .then((res) => {
            if (tui.closed || tui.hostGen !== hostGen) return;
            actions.setTransientStatus([`Restored checkpoint ${target.id}`, formatLeftAlone(res).trim()].filter(Boolean).join('. '));
          })
          .catch((err) => {
            if (!tui.closed && tui.hostGen === hostGen) actions.setTransientStatus(`Restore failed: ${err instanceof Error ? err.message : String(err)}`);
          })
          .finally(() => {
            setModalInFlight(wm, opKey, false);
          });
      }
    }
  } else if (((ev.ctrl && ev.name === 'd') || ev.name === 'delete') && focused) {
    if (wm.query.length > 0 && ev.name === 'delete') {
      wm.statusNotice = 'Clear search (Ctrl+U) before pressing Delete, or press Ctrl+D twice to remove';
      actions.renderNow();
      return;
    }
    const deletableKinds = new Set(['memory', 'knowledge', 'hooks', 'schedules', 'templates', 'browser', 'worktrees']);
    if (!deletableKinds.has(wm.resourceKind)) return;
    const opKey = `insp:del:${wm.resourceKind}:${focused.id}`;
    if (isModalInFlight(wm, opKey)) return;
    if (!checkOrArmModalConfirm(wm, opKey)) {
      wm.statusNotice = `Press ${ev.name === 'delete' ? 'Delete' : 'Ctrl+D'} again within 5s to confirm removing "${focused.label}" (Esc to cancel)`;
      actions.renderNow();
      return;
    }
    const hostGen = tui.hostGen;
    const ticket = (inspectorRefreshTicketMap.get(wm) ?? 0) + 1;
    inspectorRefreshTicketMap.set(wm, ticket);
    setModalInFlight(wm, opKey, true);
    const doDelete = async (): Promise<void> => {
      if (wm.resourceKind === 'memory') await callAutoEnableRpc(tui, 'mod-memory', 'memory.delete', { id: focused.id });
      else if (wm.resourceKind === 'knowledge') await callAutoEnableRpc(tui, 'mod-knowledge', 'knowledge.deleteNode', { id: focused.id });
      else if (wm.resourceKind === 'hooks') await callAutoEnableRpc(tui, 'mod-hooks', 'hooks.remove', { id: focused.id });
      else if (wm.resourceKind === 'schedules') await callAutoEnableRpc(tui, 'mod-schedules', 'schedules.delete', { id: focused.id });
      else if (wm.resourceKind === 'templates') await callAutoEnableRpc(tui, 'mod-templates', 'templates.delete', { id: focused.id });
      else if (wm.resourceKind === 'browser') await callAutoEnableRpc(tui, 'mod-browser', 'browser.close', { pageId: focused.id });
      else if (wm.resourceKind === 'worktrees') {
        if (tui.deps.sshActive) {
          throw new Error('Removing local Git worktrees is disabled while --ssh is active.');
        }
        await tui.client.call('git.worktree.remove', { repoRoot: tui.cwd, worktreePath: focused.id });
      }
      else return;
      if (tui.closed || tui.hostGen !== hostGen) return;
      const fresh = await loadResourceInspector(tui, wm.resourceKind);
      if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && inspectorRefreshTicketMap.get(wm) === ticket) {
        wm.items = fresh.items;
        const nextFiltered = filterInspectorItems(wm.items, wm.query);
        wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, nextFiltered.length - 1));
        wm.statusNotice = `Removed "${focused.label}"`;
        actions.renderNow();
      }
    };
    void doDelete()
      .catch((err) => {
        if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
          wm.statusNotice = `Remove failed: ${err instanceof Error ? err.message : String(err)}`;
          actions.renderNow();
        }
      })
      .finally(() => {
        setModalInFlight(wm, opKey, false);
      });
  } else if (ev.name === 'backspace') {
    clearModalConfirm(wm);
    wm.query = deleteLastCodePoint(wm.query);
    wm.selectedIndex = 0;
    actions.renderNow();
  } else if (ev.char && !ev.ctrl && !ev.alt) {
    clearModalConfirm(wm);
    wm.query += ev.char;
    wm.selectedIndex = 0;
    actions.renderNow();
  }
  return;
}
