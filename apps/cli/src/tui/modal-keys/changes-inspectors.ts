import { commitDoneLine, commitRunLine, describeWayBack, followCommit, limitedLine, lostWithTemplate, NEW_FILE_IS_LOST, splitCommitError, whyNotDone, type RestoreAnswer } from '@goodvibes/client-runtime';
import { mayCall, splitCommandLine, type CommitOutcome, type CommitRun, type CommitState, type StageResult } from '@goodvibes/contracts';
import { assertWithinWorkspace, runInteractiveTtyCommand } from '@goodvibes/sandbox';
import { commitAndKeep } from '../../pending-commits.ts';
import { isOnThisComputer } from '../../session-folder.ts';
import { stripAllAnsi } from '../ansi-sanitize.ts';
import { openBranchComparison } from '../branch-comparison.ts';
import { describeChangesError, loadCutFile } from '../git-changes.ts';
import {
  canStopCommit,
  CHANGES_VIEWS,
  commitViewOf,
  filterBookmarks,
  isOnCompare,
  isUnstaging,
  measureChangesDiffMaxScroll,
  maxOpenItemScroll,
  measureContextInspectorScroll,
  takenBackOf,
  withReviewComment,
  type ChangedFileEntry,
  type ChangesViewScope,
  type ResourceInspectorItem,
} from '../modals.ts';
import { doneNotice, failedNotice, failure, isListNotLoaded, listNotLoaded } from '../modals/notice.ts';
import { getContextInspectorData } from '../render-frame.ts';
import { addChannel, openChannel } from '../channel-screen.ts';
import { askToDeleteContract, openContractChange, showContracts } from '../contract-change.ts';
import { openNewEntry } from '../entry-screen.ts';
import { openHook } from '../hook-screen.ts';
import { openSchedule } from '../schedule-screen.ts';
import { copyToClipboard, formatCopyReceipt } from '../selection-clipboard.ts';
import { CHANGES_OVER_SSH } from '../settings-toggles.ts';
import { addTemplate, openTemplate } from '../template-screen.ts';
import { pressedInLine } from '../text-input-line.ts';
import { deleteLastCodePoint } from '../width.ts';
import { askToDeleteWorkflow, openWorkflow } from '../workflow-screen.ts';
import {
  hydrateSessionTranscript,
  readSafeSavedBookmarkFile,
  sessionFolder,
  showNote,
  type ActiveWorkspaceModal,
  type TuiSessionActions,
  type TuiSessionState,
} from '../tui-state.ts';
import {
  type ModalKeyEvent,
  type ModalNav,
  listStep,
  callAutoEnableRpc,
  loadResourceInspector,
  loadRecentCommits,
  loadChangesModalFiles,
  inspectorRefreshTicketMap,
  DESTRUCTIVE_CONFIRM_MS,
  isModalInFlight,
  setModalInFlight,
  checkOrArmModalConfirm,
  clearModalConfirm,
  tellFailure,
} from './loaders.ts';
import { foundItems, isForItemBefore, reloadList, searchMemories, showItems, shownItems, type InspectorModal } from './inspector-items.ts';
import { forgetShownLoss, removeWorktree } from './worktree-removal.ts';

type ChangesModal = Extract<ActiveWorkspaceModal, { kind: 'changes' }>;
type Screen = Pick<TuiSessionActions, 'renderNow'>;
type ChangesActions = Pick<TuiSessionActions, 'renderNow' | 'setTransientStatus' | 'refreshGit'>;

const REFRESHING = 'Refreshing…';

export async function openChangesModal(tui: TuiSessionState, actions: ChangesActions): Promise<void> {
  const wm: ChangesModal = {
    kind: 'changes',
    scope: 'working',
    files: [],
    isLoading: true,
    selectedIndex: 0,
    diffScrollOffset: 0,
    commentMode: false,
    commentDraft: '',
    commitMode: false,
    commitDraft: '',
  };
  tui.activeWorkspaceModal = wm;
  actions.renderNow();
  void showRecentCommits(tui, actions, wm);
  await Promise.all([refreshChanges(tui, actions, wm), readCommitState(tui, actions, wm)]);
}

/** The last question about the commits that each window has asked. */
const commitQuestions = new WeakMap<ChangesModal, symbol>();

/** Shows the last commits once Git has told them. That may take long, so nothing else waits for it. */
async function showRecentCommits(tui: TuiSessionState, actions: Screen, wm: ChangesModal): Promise<void> {
  const question = Symbol('commits');
  commitQuestions.set(wm, question);
  const commits = await loadRecentCommits(tui);
  if (commitQuestions.get(wm) !== question) return;
  wm.recentCommits = commits;
  if (!tui.closed && tui.activeWorkspaceModal === wm) actions.renderNow();
}

/** Asks which hooks there are, and shows a commit that is being made already. */
async function readCommitState(tui: TuiSessionState, actions: ChangesActions, wm: ChangesModal): Promise<void> {
  if (tui.deps.sshActive) return;
  const hostGen = tui.hostGen;
  const cwd = sessionFolder(tui);
  const isOpen = (): boolean => !tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm;
  const state = await tui.client.call<CommitState>('git.commit.state', { cwd }).catch(() => undefined);
  if (!state?.hooks || !isOpen()) return;
  wm.commitState = state;
  if (state.run && !isModalInFlight(wm, 'changes:commit')) {
    wm.commitRun = state.run;
    setModalInFlight(wm, 'changes:commit', true);
    const closed = new AbortController();
    void followCommit(tui.client, cwd, state.run.id, (run) => {
      if (!isOpen()) return closed.abort();
      showCommitRun(tui, actions, wm, run);
    }, closed.signal).then((outcome) => {
      if (isOpen()) return showCommitEnd(tui, actions, wm, outcome);
    }).finally(() => setModalInFlight(wm, 'changes:commit', false));
  }
  actions.renderNow();
}

function showCommitRun(tui: TuiSessionState, actions: ChangesActions, wm: ChangesModal, run: CommitRun | null): void {
  wm.commitRun = run ?? undefined;
  if (tui.activeWorkspaceModal === wm) actions.renderNow();
  // A hook may take long, and the window can be closed meanwhile.
  else if (run?.hook) actions.setTransientStatus(commitRunLine(run));
}

/** Shows how a commit ended. What the hooks have printed takes the place of the lines of a file. */
async function showCommitEnd(tui: TuiSessionState, actions: ChangesActions, wm: ChangesModal, outcome: CommitOutcome | null, message?: string): Promise<void> {
  wm.commitRun = undefined;
  wm.diffScrollOffset = 0;
  if (outcome && 'error' in outcome) {
    const { head, output } = splitCommitError(stripAllAnsi(outcome.error));
    wm.statusNotice = failedNotice(head);
    wm.commitReport = output ? output.split('\n') : undefined;
    // The window may be closed by now, or opened again.
    const open = tui.activeWorkspaceModal?.kind === 'changes' ? tui.activeWorkspaceModal : undefined;
    if (!open) showNote(tui, [head, message && `Commit message: ${message}`, output].filter(Boolean).join('\n\n'), true);
    else if (message && !open.commitDraft) open.commitDraft = message;
    actions.setTransientStatus(head);
    actions.renderNow();
    // The hook may have changed files.
    if (open === wm) await refreshChanges(tui, actions, wm);
    return;
  }
  const hostGen = tui.hostGen;
  let isShown = false;
  if (tui.activeWorkspaceModal === wm) {
    void showRecentCommits(tui, actions, wm);
    [isShown] = await Promise.all([refreshChanges(tui, actions, wm), readCommitState(tui, actions, wm)]);
  }
  if (tui.closed || tui.hostGen !== hostGen || !outcome) return;
  const { result } = outcome;
  const done = commitDoneLine(result);
  if (isShown) {
    wm.statusNotice = doneNotice(done);
    wm.commitReport = result.hookOutput ? stripAllAnsi(result.hookOutput).split('\n') : undefined;
  }
  actions.refreshGit();
  actions.setTransientStatus(done);
}

function startCommit(tui: TuiSessionState, actions: ChangesActions, wm: ChangesModal, message: string): void {
  const hostGen = tui.hostGen;
  const isHere = (): boolean => !tui.closed && tui.hostGen === hostGen;
  setModalInFlight(wm, 'changes:commit', true);
  wm.statusNotice = undefined;
  wm.commitReport = undefined;
  void commitAndKeep(tui.dataDir, tui.client, sessionFolder(tui), message, (run) => {
    if (isHere()) showCommitRun(tui, actions, wm, run);
  })
    .then(
      (result): CommitOutcome => ({ id: '', result }),
      (err: unknown): CommitOutcome => ({ id: '', error: err instanceof Error ? err.message : String(err) }),
    )
    .then((outcome) => (isHere() ? showCommitEnd(tui, actions, wm, outcome, message) : undefined))
    .finally(() => setModalInFlight(wm, 'changes:commit', false));
}

/** Ends the hook that the commit waits for: first like Ctrl+C, the second time at once. */
function stopCommit(tui: TuiSessionState, actions: ChangesActions, wm: ChangesModal, run: CommitRun): void {
  void tui.client.call('git.commit.stop', { cwd: sessionFolder(tui), force: run.isStopping })
    .catch((err: unknown) => actions.setTransientStatus(err instanceof Error ? err.message : String(err)));
  wm.commitRun = { ...run, isStopping: true };
  actions.renderNow();
}

function trustFolder(tui: TuiSessionState, actions: ChangesActions, wm: ChangesModal, state: CommitState): void {
  void tui.client.call('workspace.trust.set', { path: state.trustFolder, trusted: true })
    .then(() => {
      if (tui.activeWorkspaceModal === wm) wm.statusNotice = doneNotice(`Trusted ${state.trustFolder}. Git hooks run on commits, and its skills are active.`);
      return readCommitState(tui, actions, wm);
    })
    .catch((err: unknown) => {
      if (tui.activeWorkspaceModal === wm) wm.statusNotice = failure(err);
      actions.renderNow();
    });
}

/** Reads the changes again and shows them, unless another reading began in the meantime. Says whether they are shown. */
export async function refreshChanges(tui: TuiSessionState, actions: Screen, wm: ChangesModal): Promise<boolean> {
  const hostGen = tui.hostGen;
  const scope = wm.scope;
  const ticket = ++tui.changesLoadSeq;
  const isCurrent = (): boolean =>
    !tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && wm.scope === scope && tui.changesLoadSeq === ticket;
  let files: ChangedFileEntry[] = [];
  let isClean = false;
  let problem: string | undefined;
  const known = (): readonly ChangedFileEntry[] => (wm.files.length > 0 ? wm.files : wm.reviewedIn?.[scope] ?? []);
  try {
    if (tui.deps.sshActive) problem = CHANGES_OVER_SSH;
    else ({ files, isClean } = await loadChangesModalFiles(tui, scope));
    // Whether a large file is still as it was reviewed shows only in all of its lines
    const reviewed = new Set(known().filter((file) => file.reviewed && !file.isCut).map(({ path }) => path));
    if (files.some((file) => file.isCut && reviewed.has(file.path))) {
      files = await Promise.all(files.map((file) => (file.isCut && reviewed.has(file.path)
        ? loadCutFile((method, params) => tui.client.call(method, params), sessionFolder(tui), scope, file)
        : file)));
    }
  } catch (err) {
    problem = describeChangesError(err);
  }
  if (!isCurrent()) return false;
  const seen = new Map(known().map((file) => [file.path, file]));
  const selected = wm.files[wm.selectedIndex]?.path;
  wm.isLoading = false;
  wm.isClean = isClean;
  wm.problem = problem;
  // What was reviewed stays reviewed until it changes.
  wm.files = files.map((file) => {
    const before = seen.get(file.path);
    return before?.reviewed && before.hunks?.join('\n') === file.hunks?.join('\n') ? { ...file, reviewed: true } : file;
  });
  const again = files.findIndex((file) => file.path === selected);
  if (again < 0) wm.diffScrollOffset = 0;
  // The row above the files stays selected as well.
  if (again >= 0) wm.selectedIndex = again;
  else if (files.length === 0 || wm.selectedIndex >= 0) wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, files.length - 1));
  showSelectedChange(tui, actions, wm);
  return true;
}

/** Goes to the Git branches of the project, and from there back to the changes. */
export function compareBranches(tui: TuiSessionState, actions: Screen, wm: ChangesModal): void {
  openBranchComparison(tui, actions.renderNow, () => {
    tui.activeWorkspaceModal = wm;
    actions.renderNow();
    void refreshChanges(tui, actions, wm);
  });
}

/** Draws the window, and fetches the lines of the selected file when they did not come with those of the others. */
export function showSelectedChange(tui: TuiSessionState, actions: Screen, wm: ChangesModal): void {
  actions.renderNow();
  const file = wm.files[wm.selectedIndex];
  if (!file?.isCut) return;
  const readAs = tui.changesLoadSeq;
  void loadCutFile((method, params) => tui.client.call(method, params), sessionFolder(tui), wm.scope, file)
    .catch((err: unknown): ChangedFileEntry => ({ ...file, isCut: undefined, noLines: describeChangesError(err) }))
    .then((whole) => {
      const at = wm.files.findIndex(({ path }) => path === file.path);
      // Files that were read again get their lines again
      if (tui.closed || tui.activeWorkspaceModal !== wm || tui.changesLoadSeq !== readAs || at < 0) return;
      wm.files[at] = { ...whole, reviewed: wm.files[at]?.reviewed };
      actions.renderNow();
    });
}

export function switchChangesScope(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: ChangesModal,
  nextScope: ChangesViewScope,
): void {
  if (!wm.isLoading) wm.reviewedIn = { ...wm.reviewedIn, [wm.scope]: wm.files.filter((file) => file.reviewed) };
  wm.scope = nextScope;
  wm.files = [];
  wm.problem = undefined;
  wm.isLoading = true;
  wm.selectedIndex = 0;
  wm.diffScrollOffset = 0;
  wm.statusNotice = undefined;
  wm.commitReport = undefined;
  actions.renderNow();
  void refreshChanges(tui, actions, wm);
}

function shortenChat(tui: TuiSessionState, actions: TuiSessionActions): void {
  actions.closeModal(null);
  void actions.executeSlashLine('/compact').catch((err) => {
    if (!tui.closed) actions.setTransientStatus(whyNotDone('The chat could not be shortened', err));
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
    shortenChat(tui, actions);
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
    wm.selectedIndex = Math.max(0, wm.selectedIndex - listStep(ev));
    actions.renderNow();
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    clearModalConfirm(wm);
    wm.selectedIndex = Math.min(wm.entries.length, wm.selectedIndex + listStep(ev));
    actions.renderNow();
  } else if (nav === 'choose' || ev.name === 'return') {
    const snap = wm.entries[wm.selectedIndex];
    if (!snap) {
      shortenChat(tui, actions);
      return;
    }
    const opKey = `compaction:restore:${snap.snapshotId}`;
    if (isModalInFlight(wm, opKey)) return;
    if (!checkOrArmModalConfirm(tui, wm, opKey)) {
      actions.setTransientStatus(
        'Press Enter again within 5s to bring back the messages from before the chat was shortened (Esc to cancel)',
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
        actions.setTransientStatus('The messages from before the chat was shortened are back.');
      })
      .catch((err) => {
        if (tui.closed || tui.hostGen !== hostGen) return;
        // The reason is too long for the line below the chat.
        showNote(tui, stripAllAnsi(whyNotDone('The messages could not be brought back', err)), true, undefined, targetSid);
        actions.setTransientStatus('The messages could not be brought back');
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
        const message = withReviewComment(tui.composer.getDisplayText(), stripAllAnsi(activeFile.path), wm.commentDraft.trim());
        wm.commentMode = false;
        wm.commentDraft = '';
        actions.closeModal(null);
        tui.composer.setValue(message);
        actions.setTransientStatus('Your comment stands in the message now. Enter sends it.');
        actions.renderNow();
        return;
      }
      wm.commentMode = false;
      actions.renderNow();
    } else {
      wm.commentDraft = pressedInLine(wm, ev)?.(wm.commentDraft) ?? wm.commentDraft;
      actions.renderNow();
    }
    return;
  }
  if (wm.commitMode) {
    if (ev.name === 'return') {
      const msg = wm.commitDraft.trim();
      // One made elsewhere may have been found while the message was typed.
      if (msg && isModalInFlight(wm, 'changes:commit')) {
        actions.setTransientStatus('The last commit is still being made.');
        return;
      }
      wm.commitMode = false;
      wm.commitDraft = '';
      if (tui.deps.sshActive) {
        const notice = 'With --ssh you commit on the other computer: !git commit';
        wm.statusNotice = failedNotice(notice);
        actions.setTransientStatus(notice);
        actions.renderNow();
        return;
      }
      if (msg) startCommit(tui, actions, wm, msg);
      actions.renderNow();
    } else {
      wm.commitDraft = pressedInLine(wm, ev)?.(wm.commitDraft) ?? wm.commitDraft;
      actions.renderNow();
    }
    return;
  }
  const { rights } = tui.client.getState();
  if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
    clearModalConfirm(wm);
    // Above the files stands the row that compares branches.
    wm.selectedIndex = Math.max(wm.files.length > 0 ? -1 : 0, wm.selectedIndex - listStep(ev));
    wm.diffScrollOffset = 0;
    wm.statusNotice = undefined;
    wm.commitReport = undefined;
    showSelectedChange(tui, actions, wm);
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    clearModalConfirm(wm);
    wm.selectedIndex = Math.min(Math.max(0, wm.files.length - 1), wm.selectedIndex + listStep(ev));
    wm.diffScrollOffset = 0;
    wm.statusNotice = undefined;
    wm.commitReport = undefined;
    showSelectedChange(tui, actions, wm);
  } else if (nav === 'move-left' || ev.name === 'left' || nav === 'move-right' || ev.name === 'right') {
    clearModalConfirm(wm);
    const { cols, rows } = tui.getSize();
    const { max, page } = measureChangesDiffMaxScroll({
      scope: wm.scope,
      files: wm.files,
      selectedIndex: wm.selectedIndex,
      recentCommits: wm.recentCommits,
      commentDraft: wm.commentMode ? wm.commentDraft : undefined,
      commitDraft: wm.commitMode ? wm.commitDraft : undefined,
      statusNotice: wm.statusNotice,
      commit: commitViewOf(wm, rights),
      problem: wm.problem,
      isLoading: wm.isLoading,
      cols,
      rows,
    });
    const step = ev.shift ? page : 4;
    const isBack = nav === 'move-left' || ev.name === 'left';
    wm.diffScrollOffset = Math.max(0, Math.min(max, wm.diffScrollOffset + (isBack ? -step : step)));
    actions.renderNow();
  } else if ((nav === 'choose' || ev.name === 'return') && isOnCompare(wm)) {
    clearModalConfirm(wm);
    compareBranches(tui, actions, wm);
  } else if (ev.name === 'tab' || ev.char === 'v') {
    clearModalConfirm(wm);
    const delta = ev.name === 'tab' && ev.shift ? CHANGES_VIEWS.length - 1 : 1;
    const nextScope = CHANGES_VIEWS[(CHANGES_VIEWS.indexOf(wm.scope) + delta) % CHANGES_VIEWS.length]!;
    switchChangesScope(tui, actions, wm, nextScope);
  } else if (rights && !mayCall(rights, 'git.commit') && ev.char && 'srgx'.includes(ev.char) && !ev.ctrl && !ev.alt) {
    wm.statusNotice = failedNotice(limitedLine(rights));
    actions.renderNow();
  } else if (ev.char === 's') {
    clearModalConfirm(wm);
    if (tui.deps.sshActive) {
      const notice = 'With --ssh you stage on the other computer: !git add';
      wm.statusNotice = failedNotice(notice);
      actions.setTransientStatus(notice);
      actions.renderNow();
      return;
    }
    const cur = wm.files[wm.selectedIndex];
    if (cur) {
      const opKey = `changes:stage:${cur.path}`;
      if (isModalInFlight(wm, opKey)) return;
      const hostGen = tui.hostGen;
      const unstages = isUnstaging(wm.scope, cur);
      const paths = (unstages ? cur.toUnstage : cur.toStage) ?? [cur.path];
      setModalInFlight(wm, opKey, true);
      void tui.client.call<StageResult>(unstages ? 'git.unstage' : 'git.stage', { cwd: sessionFolder(tui), paths })
        .then(async ({ leftOut }) => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          const msg = `${unstages ? 'Unstaged' : 'Staged'} ${cur.path}${leftOut ? `. ${leftOut}` : ''}`;
          if (await refreshChanges(tui, actions, wm)) wm.statusNotice = doneNotice(msg);
          actions.setTransientStatus(msg);
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          tellFailure(tui, actions, wm, `${cur.path} could not be ${unstages ? 'unstaged' : 'staged'}`, err);
        })
        .finally(() => {
          setModalInFlight(wm, opKey, false);
        });
    }
  } else if (ev.char === 'r' && !ev.ctrl && !ev.alt) {
    if (tui.deps.sshActive) {
      const notice = 'With --ssh you undo on the other computer: !git restore';
      wm.statusNotice = failedNotice(notice);
      actions.setTransientStatus(notice);
      actions.renderNow();
      return;
    }
    const cur = wm.files[wm.selectedIndex];
    if (cur?.path.endsWith('/')) {
      wm.statusNotice = failedNotice(`${cur.path} is a Git repository of its own. Delete the folder yourself if you don't want it.`);
      actions.renderNow();
      return;
    }
    if (cur) {
      const takenBack = takenBackOf(wm.scope, cur);
      const opKey = `changes:revert:${wm.scope}:${cur.path}:${takenBack}`;
      if (isModalInFlight(wm, opKey)) return;
      if (!checkOrArmModalConfirm(tui, wm, opKey)) {
        wm.statusNotice = `Press "r" again within 5s to ${takenBack === 'new file' ? `delete ${cur.path}. ${NEW_FILE_IS_LOST}`
          : takenBack === 'part' ? `undo the first change in ${cur.path}`
            : `undo all changes to ${cur.path}${cur.renamedFrom ? `, back to its old name ${cur.renamedFrom}` : ''}`} (Esc to cancel)`;
        actions.renderNow();
        return;
      }
      const hostGen = tui.hostGen;
      setModalInFlight(wm, opKey, true);
      wm.statusNotice = takenBack === 'new file' ? `Deleting ${cur.path}…` : `Undoing ${takenBack === 'part' ? 'the first change in' : 'the changes to'} ${cur.path}…`;
      actions.renderNow();
      const revertPromise = takenBack === 'part'
        ? tui.client.call('git.revertHunk', { cwd: sessionFolder(tui), patch: cur.firstHunkPatch })
        : tui.client.call('git.revertFile', {
            cwd: sessionFolder(tui), filePath: cur.path, ...(takenBack === 'new file' ? { isNew: true } : {}), ...(cur.renamedFrom ? { oldPath: cur.renamedFrom } : {}),
          });
      void revertPromise
        .then(async () => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          const msg = takenBack === 'new file' ? `${cur.path} is deleted` : `${takenBack === 'part' ? 'The first change in' : 'What was changed in'} ${cur.path} is undone`;
          if (await refreshChanges(tui, actions, wm)) wm.statusNotice = doneNotice(msg);
          if (tui.closed || tui.hostGen !== hostGen) return;
          actions.refreshGit();
          actions.setTransientStatus(msg);
        })
        .catch((err) => {
          if (tui.closed || tui.hostGen !== hostGen) return;
          tellFailure(tui, actions, wm, takenBack === 'new file' ? 'Not deleted' : 'Not undone', err);
        })
        .finally(() => {
          setModalInFlight(wm, opKey, false);
        });
    }
  } else if (ev.char === 'e') {
    clearModalConfirm(wm);
    if (tui.deps.sshActive) {
      const notice = 'With --ssh the files are on the other computer. Your editor can’t open them here.';
      wm.statusNotice = failedNotice(notice);
      actions.setTransientStatus(notice);
      actions.renderNow();
      return;
    }
    const cur = wm.files[wm.selectedIndex];
    if (cur && !isOnThisComputer(tui.client)) {
      wm.statusNotice = failedNotice('This file is on another computer, so it cannot be opened here.');
      actions.renderNow();
    } else if (cur) {
      try {
        const cwd = sessionFolder(tui);
        const fullPath = assertWithinWorkspace(cwd, cur.path);
        const rawEditor = (process.env['VISUAL'] || process.env['EDITOR'] || 'vi').trim();
        const argv = splitCommandLine(rawEditor);
        if (argv.length > 0 && argv[0]) {
          let exitCode = 0;
          actions.runWithSuspendedTty(() => {
            exitCode = runInteractiveTtyCommand([...argv, fullPath], { cwd, env: process.env });
          });
          tui.compositor.invalidate();
          void refreshChanges(tui, actions, wm);
          actions.setTransientStatus(exitCode === 0 ? `Edited ${cur.path} in ${argv[0]}` : `"${argv[0]}" ended with an error (${exitCode}).`);
        }
      } catch (err) {
        actions.setTransientStatus(whyNotDone(`${cur.path} could not be opened`, err));
      }
    }
  } else if (ev.char === 'm') {
    clearModalConfirm(wm);
    const cur = wm.files[wm.selectedIndex];
    if (cur) {
      const nextRev = !cur.reviewed;
      wm.files[wm.selectedIndex] = { ...cur, reviewed: nextRev };
      wm.statusNotice = doneNotice(nextRev ? `Marked ${cur.path} as reviewed` : `${cur.path} is not marked as reviewed any more`);
      actions.renderNow();
    }
  } else if (ev.char === 'g') {
    clearModalConfirm(wm);
    if (isModalInFlight(wm, 'changes:commit')) {
      actions.setTransientStatus('The last commit is still being made.');
      return;
    }
    // The message of a commit that was refused is still there.
    wm.commitMode = true;
    actions.renderNow();
  } else if (ev.char === 'x' && wm.commitRun && canStopCommit(wm.commitRun)) {
    stopCommit(tui, actions, wm, wm.commitRun);
  } else if (ev.char === 't' && wm.commitState && commitViewOf(wm, rights).canTrust) {
    trustFolder(tui, actions, wm, wm.commitState);
  } else if (ev.char === 'c') {
    clearModalConfirm(wm);
    const path = wm.files[wm.selectedIndex]?.path;
    // A comment is about a file.
    if (path === undefined) return;
    if (wm.commentPath !== path) wm.commentDraft = '';
    wm.commentPath = path;
    wm.commentMode = true;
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
    wm.selectedIndex = Math.max(0, wm.selectedIndex - listStep(ev));
    actions.renderNow();
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    clearModalConfirm(wm);
    wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + listStep(ev));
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
            .then((outcome) => actions.setTransientStatus(formatCopyReceipt(outcome, `"${item.label}"`)))
            .catch(() => actions.setTransientStatus(formatCopyReceipt('failed', `"${item.label}"`)));
        } catch {
          actions.setTransientStatus(`The saved text of "${item.label}" could not be read.`);
        }
      } else {
        actions.setTransientStatus(`The text of "${item.label}" was not saved with the bookmark, so there is nothing to copy.`);
      }
    }
  } else if (ev.name === 'delete' || (ev.ctrl && ev.name === 'd')) {
    if (wm.query.length > 0 && ev.name === 'delete') {
      actions.setTransientStatus('Empty the search with Ctrl+U first, or press Ctrl+D twice to remove the bookmark');
      actions.renderNow();
      return;
    }
    const item = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
    if (item) {
      if (!checkOrArmModalConfirm(tui, wm, `bookmark:del:${item.key}`)) {
        actions.setTransientStatus(`Press ${ev.name === 'delete' ? 'Delete' : 'Ctrl+D'} again within 5s to remove the bookmark "${item.label}" (Esc to keep it)`);
        actions.renderNow();
        return;
      }
      try {
        tui.bookmarks.remove(item.key);
        actions.setTransientStatus(`Removed bookmark "${item.label}"`);
      } catch (err) {
        actions.setTransientStatus(`"${item.label}" could not be removed: ${err instanceof Error ? err.message : String(err)}`);
      }
      const nextFiltered = filterBookmarks(tui.bookmarks.list(), wm.query);
      wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, nextFiltered.length - 1));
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

/** The keys of an open item that go through its text or leave it. False for those that do something with the item. */
function handleOpenItemKey(
  tui: TuiSessionState,
  wm: Extract<ActiveWorkspaceModal, { kind: 'inspector' }>,
  item: ResourceInspectorItem,
  readFrom: number,
  ev: ModalKeyEvent,
  nav: ModalNav,
): boolean {
  if (nav === 'choose' || ev.name === 'return' || ev.name === 'delete' || (ev.ctrl && ev.name !== 'u')) return false;
  clearModalConfirm(wm);
  wm.statusNotice = undefined;
  const maxScroll = maxOpenItemScroll(item, { ...wm, ...tui.getSize() });
  const from = Math.min(readFrom, maxScroll);
  if (ev.name === 'home') wm.readFrom = 0;
  else if (ev.name === 'end') wm.readFrom = maxScroll;
  else if (ev.name === 'pageup') wm.readFrom = Math.max(0, from - 10);
  else if (ev.name === 'pagedown') wm.readFrom = Math.min(maxScroll, from + 10);
  else if (nav === 'move-up' || ev.name === 'up') wm.readFrom = Math.max(0, from - 1);
  else if (nav === 'move-down' || ev.name === 'down') wm.readFrom = Math.min(maxScroll, from + 1);
  else if (nav === 'move-left' || ev.name === 'left') wm.readFrom = undefined;
  return true;
}

/** What was asked or said about an entry goes when another search begins. Why the list isn't there stays. */
function forgetQuestion(wm: InspectorModal): void {
  clearModalConfirm(wm);
  if (!isListNotLoaded(wm.statusNotice)) wm.statusNotice = undefined;
}

export function handleInspectorModalKey(
  tui: TuiSessionState,
  actions: TuiSessionActions,
  wm: Extract<ActiveWorkspaceModal, { kind: 'inspector' }>,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  if (isForItemBefore(wm, ev, nav)) {
    wm.statusNotice = 'Press the key again: the list has just changed';
    actions.renderNow();
    return;
  }
  const filtered = shownItems(wm);
  const selected = filtered[Math.max(0, Math.min(filtered.length - 1, wm.selectedIndex))];
  if (selected?.isSearch && (nav === 'choose' || ev.name === 'return')) {
    void searchMemories(tui, actions, wm);
    return;
  }
  if ((selected?.isNew || selected?.isRunning) && (nav === 'choose' || ev.name === 'return')) {
    clearModalConfirm(wm);
    if (wm.resourceKind === 'hooks') openHook(tui, actions, wm, selected.isRunning ? selected.id : undefined);
    else if (wm.resourceKind === 'schedules') openSchedule(tui, actions, wm);
    else if (wm.resourceKind === 'channels') addChannel(tui, actions, wm);
    else if (wm.resourceKind === 'templates') addTemplate(tui, actions, wm);
    else openNewEntry(tui, actions, wm, selected.id);
    return;
  }
  const focused = selected?.isSearch || selected?.isNew || selected?.isRunning ? undefined : selected;
  if (wm.readFrom === undefined) forgetShownLoss(wm);
  if (focused && wm.readFrom !== undefined) {
    if (handleOpenItemKey(tui, wm, focused, wm.readFrom, ev, nav)) {
      actions.renderNow();
      return;
    }
  } else if (focused && (nav === 'move-right' || ev.name === 'right')) {
    clearModalConfirm(wm);
    wm.readFrom = 0;
    wm.statusNotice = undefined;
    actions.renderNow();
    return;
  }
  if (ev.ctrl && ev.name === 'u') {
    forgetQuestion(wm);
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
    wm.statusNotice = REFRESHING;
    actions.renderNow();
    if (wm.resourceKind === 'work') {
      void showContracts(tui, actions, wm).then(() => {
        // Not where it says why it could not be read, or where something else is refreshed by now
        if (tui.closed || tui.activeWorkspaceModal !== wm || wm.statusNotice !== REFRESHING) return;
        wm.statusNotice = doneNotice('Loaded again');
        actions.renderNow();
      });
      return;
    }
    void loadResourceInspector(tui, wm.resourceKind)
      .then((fresh) => {
        if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm) return;
        // Otherwise something newer is shown already.
        if (inspectorRefreshTicketMap.get(wm) === ticket) showItems(wm, fresh);
        else if (wm.statusNotice !== REFRESHING) return;
        wm.primaryHint = fresh.primaryHint;
        wm.statusNotice = fresh.problem === undefined ? doneNotice('Loaded again') : listNotLoaded(fresh.problem);
        actions.renderNow();
        if (foundItems(wm)) void searchMemories(tui, actions, wm);
      })
      .catch((err) => {
        if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && inspectorRefreshTicketMap.get(wm) === ticket) {
          wm.statusNotice = listNotLoaded(err);
          actions.renderNow();
        }
      });
    return;
  }
  if (wm.resourceKind === 'memory' && focused?.right && ev.ctrl && ev.name === 'a') {
    clearModalConfirm(wm);
    const { id, label } = focused;
    const isOpen = (): boolean => !tui.closed && tui.activeWorkspaceModal === wm;
    void callAutoEnableRpc(tui, 'mod-memory', 'memory.keep', { id })
      .then(async () => {
        await reloadList(tui, wm, isOpen);
        if (isOpen()) wm.statusNotice = doneNotice(`Kept "${label}"`);
      })
      .catch((err) => { if (isOpen()) wm.statusNotice = failure(err, `"${label}" could not be kept`); })
      .finally(() => actions.renderNow());
    return;
  }
  if (wm.resourceKind === 'skills' && focused && !focused.isNote && ev.ctrl && (ev.name === 't' || ev.name === 'a' || ev.name === 'x')) {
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
      ? (currentlyDisabled ? 'on' : 'off')
      : ev.name === 'a'
        ? 'approved'
        : 'rejected';
    const hostGen = tui.hostGen;
    const noticeBefore = wm.statusNotice;
    const ticket = (inspectorRefreshTicketMap.get(wm) ?? 0) + 1;
    inspectorRefreshTicketMap.set(wm, ticket);
    const spendAgain = tui.onePress.spend();
    setModalInFlight(wm, opKey, true);
    void callAutoEnableRpc(tui, 'mod-skills', 'skills.governance', patch)
      .then(async () => {
        if (tui.closed || tui.hostGen !== hostGen) return;
        const fresh = await loadResourceInspector(tui, 'skills');
        if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm) return;
        const isNewest = inspectorRefreshTicketMap.get(wm) === ticket;
        if (isNewest) showItems(wm, fresh);
        if (isNewest || wm.statusNotice === noticeBefore) wm.statusNotice = doneNotice(`${focused.label}: ${actionLabel}`);
        actions.renderNow();
      })
      .catch((err) => {
        if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
          wm.statusNotice = failure(err, `${focused.label} was not changed`);
          actions.renderNow();
        }
      })
      .finally(() => {
        spendAgain();
        setModalInFlight(wm, opKey, false);
      });
    return;
  }
  if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
    clearModalConfirm(wm);
    wm.selectedIndex = Math.max(0, wm.selectedIndex - listStep(ev));
    wm.statusNotice = undefined;
    actions.renderNow();
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    clearModalConfirm(wm);
    wm.selectedIndex = Math.min(Math.max(0, filtered.length - 1), wm.selectedIndex + listStep(ev));
    wm.statusNotice = undefined;
    actions.renderNow();
  } else if ((nav === 'choose' || ev.name === 'return') && focused) {
    if (wm.resourceKind !== 'checkpoints') {
      clearModalConfirm(wm);
    }
    const hostGen = tui.hostGen;
    if (wm.resourceKind === 'schedules') {
      openSchedule(tui, actions, wm, focused.id);
    } else if (wm.resourceKind === 'hooks' && !focused.isNote) {
      openHook(tui, actions, wm, focused.id);
    } else if (wm.resourceKind === 'channels') {
      openChannel(tui, actions, wm, focused.id);
    } else if (wm.resourceKind === 'work') {
      openContractChange(tui, actions, wm, focused.id);
    } else if (wm.resourceKind === 'templates') {
      openTemplate(tui, actions, wm, focused.id);
    } else if (wm.resourceKind === 'workflows') {
      openWorkflow(tui, actions, wm, focused);
    } else if (wm.resourceKind === 'skills' && !focused.isNote) {
      void callAutoEnableRpc<{ content: string }>(tui, 'mod-skills', 'skills.read', { id: focused.id, project: focused.project, allowUnapproved: true })
        .then((res) => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
            const lines = stripAllAnsi(res.content).split(/\r?\n/);
            wm.items = wm.items.map((item) => item.id === focused.id && item.project === focused.project ? { ...item, detailLines: lines } : item);
            const shown = shownItems(wm)[wm.selectedIndex];
            if (shown?.id === focused.id && shown.project === focused.project) wm.readFrom = 0;
            wm.statusNotice = undefined;
            actions.renderNow();
          }
        })
        .catch((err) => {
          if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
            wm.statusNotice = failure(err, `"${focused.label}" could not be read`);
            actions.renderNow();
          }
        });
    } else if (wm.resourceKind === 'checkpoints' && !tui.client.getState().rights) {
      if (tui.deps.sshActive) {
        const msg = 'With --ssh the checkpoints of this computer can’t be restored.';
        wm.statusNotice = failedNotice(msg);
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
        if (!checkOrArmModalConfirm(tui, wm, opKey)) {
          wm.statusNotice = `Press Enter again within 5s: the files and the chat go back to "${focused.label}", without the messages from after it (Esc to stay)`;
          actions.renderNow();
          return;
        }
        setModalInFlight(wm, opKey, true);
        actions.closeModal(null);
        tui.sayingItself += 1;
        void tui.client.call<RestoreAnswer>('session.restoreCheckpoint', { sessionId: target.sessionId, checkpointId: target.id })
          .then((res) => {
            if (tui.closed || tui.hostGen !== hostGen) return;
            actions.setTransientStatus(describeWayBack(target.label || target.id, res));
          })
          .catch((err) => {
            if (!tui.closed && tui.hostGen === hostGen) actions.setTransientStatus(whyNotDone('The files could not be put back', err));
          })
          .finally(() => {
            tui.sayingItself -= 1;
            setModalInFlight(wm, opKey, false);
          });
      }
    } else {
      wm.readFrom ??= 0;
      wm.statusNotice = undefined;
      actions.renderNow();
    }
  } else if (((ev.ctrl && ev.name === 'd') || ev.name === 'delete') && focused) {
    if (wm.query.length > 0 && wm.readFrom === undefined && ev.name === 'delete') {
      wm.statusNotice = 'Empty the search with Ctrl+U first, or press Ctrl+D twice to remove it';
      actions.renderNow();
      return;
    }
    const { rights } = tui.client.getState();
    if (rights && ['worktrees', 'checkpoints', 'workflows', 'schedules'].includes(wm.resourceKind)) {
      wm.statusNotice = failedNotice(limitedLine(rights));
      actions.renderNow();
      return;
    }
    if (wm.resourceKind === 'worktrees') {
      void removeWorktree(tui, actions, wm, focused);
      return;
    }
    if (wm.resourceKind === 'workflows') {
      askToDeleteWorkflow(tui, actions, wm, focused);
      return;
    }
    if (focused.contract) {
      askToDeleteContract(tui, actions, wm, focused.contract);
      return;
    }
    const deletableKinds = new Set(['memory', 'knowledge', 'skills', 'hooks', 'schedules', 'templates', 'browser']);
    if (!deletableKinds.has(wm.resourceKind) || focused.isNote) return;
    if (focused.file) {
      wm.statusNotice = failedNotice(`This skill is a file. Delete it there: ${focused.file}`);
      actions.renderNow();
      return;
    }
    const opKey = `insp:del:${wm.resourceKind}:${focused.id}`;
    if (isModalInFlight(wm, opKey)) return;
    if (!checkOrArmModalConfirm(tui, wm, opKey)) {
      const what = `"${focused.label}"${wm.resourceKind === 'skills' ? ' with its history' : ''}`;
      const lost = focused.template ? lostWithTemplate(focused.template) : '';
      wm.statusNotice = `Press ${ev.name === 'delete' ? 'Delete' : 'Ctrl+D'} again within 5s to remove ${what} (Esc to keep it)${lost && `. ${lost}`}`;
      actions.renderNow();
      return;
    }
    const hostGen = tui.hostGen;
    const question = wm.statusNotice;
    const ticket = (inspectorRefreshTicketMap.get(wm) ?? 0) + 1;
    inspectorRefreshTicketMap.set(wm, ticket);
    setModalInFlight(wm, opKey, true);
    const doDelete = async (): Promise<void> => {
      if (wm.resourceKind === 'memory') await callAutoEnableRpc(tui, 'mod-memory', 'memory.delete', { id: focused.id });
      else if (wm.resourceKind === 'knowledge') await callAutoEnableRpc(tui, 'mod-knowledge', 'knowledge.deleteNode', { id: focused.id });
      else if (wm.resourceKind === 'skills') await callAutoEnableRpc(tui, 'mod-skills', 'skills.delete', { id: focused.id, project: focused.project });
      else if (wm.resourceKind === 'hooks') await callAutoEnableRpc(tui, 'mod-hooks', 'hooks.remove', { id: focused.id });
      else if (wm.resourceKind === 'schedules') await callAutoEnableRpc(tui, 'mod-schedules', 'schedules.delete', { id: focused.id });
      else if (wm.resourceKind === 'templates') await callAutoEnableRpc(tui, 'mod-templates', 'templates.delete', { id: focused.id });
      else if (wm.resourceKind === 'browser') await callAutoEnableRpc(tui, 'mod-browser', 'browser.close', { pageId: focused.id });
      else return;
      if (tui.closed || tui.hostGen !== hostGen) return;
      const fresh = await loadResourceInspector(tui, wm.resourceKind);
      if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== wm) return;
      const isNewest = inspectorRefreshTicketMap.get(wm) === ticket;
      if (isNewest) showItems(wm, fresh.problem === undefined ? fresh : { ...wm, items: wm.items.filter((item) => item !== focused) });
      if (isNewest || wm.statusNotice === question) wm.statusNotice = doneNotice(`Removed "${focused.label}"`);
      actions.renderNow();
    };
    void doDelete()
      .catch((err) => {
        if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm) {
          wm.statusNotice = failure(err, `"${focused.label}" could not be removed`);
          actions.renderNow();
        }
      })
      .finally(() => {
        setModalInFlight(wm, opKey, false);
      });
  } else if (ev.name === 'backspace') {
    forgetQuestion(wm);
    wm.query = deleteLastCodePoint(wm.query);
    wm.selectedIndex = 0;
    actions.renderNow();
  } else if (ev.char && !ev.ctrl && !ev.alt) {
    forgetQuestion(wm);
    wm.query += ev.char;
    wm.selectedIndex = 0;
    actions.renderNow();
  }
  return;
}
