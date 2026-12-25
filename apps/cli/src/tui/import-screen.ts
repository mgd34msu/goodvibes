/** "Import conversations" in the terminal app: opening it, its keys and its clicks. */
import { ConversationList, conversationTitle, type ConversationRow } from '@goodvibes/client-runtime';
import { selectedConversation, type ImportScreen } from './modals/import-conversations.ts';
import type { ModalKeyEvent, ModalNav } from './modal-keys/loaders.ts';
import { getActiveSession, type TuiSessionActions, type TuiSessionState } from './tui-state.ts';
import { deleteLastCodePoint } from './width.ts';

/** So many rows below the selection are read ahead. */
const READ_AHEAD = 30;
const PAGE_STEP = 10;

type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal' | 'setSessionId' | 'setTransientStatus'>;

const canImport = (screen: ImportScreen, row: ConversationRow): boolean =>
  !row.sessionId && !row.isFolderGone && !screen.importing.has(row.key);

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Shows the conversations of the current project's folder, or with a program its conversations of all folders. */
export function openImportScreen(tui: TuiSessionState, actions: Actions, program?: string | undefined): void {
  const { client, hostGen } = tui;
  const project = client.getState().projects.find(({ id }) => id === getActiveSession(tui).projectId);
  const list = new ConversationList((method, params, options) => client.call(method, params, options), (view) => {
    if (tui.closed || tui.hostGen !== hostGen || tui.activeWorkspaceModal !== screen) {
      list.close();
      return;
    }
    screen.view = view;
    if (view.hasMore && selectedConversation(screen) + READ_AHEAD >= view.rows.length) list.more();
    redraw(actions, screen);
  });
  const screen: ImportScreen = {
    kind: 'import',
    project,
    list,
    view: { rows: [], programs: [], isAsking: true, isAnswered: false, hasMore: false },
    isAllFolders: !project || program !== undefined,
    program,
    query: '',
    selectedKey: undefined,
    picked: new Map(),
    importing: new Set(),
    failures: new Map(),
    deletingKey: undefined,
    notice: undefined,
    revision: 0,
  };
  tui.activeWorkspaceModal = screen;
  show(screen);
}

function redraw(actions: Actions, screen: ImportScreen): void {
  screen.revision += 1;
  actions.renderNow();
}

function show(screen: ImportScreen): void {
  screen.selectedKey = undefined;
  screen.list.show({
    cwd: screen.isAllFolders ? undefined : screen.project?.path,
    program: screen.program,
    search: screen.query,
  });
}

export function searchImport(screen: ImportScreen, query: string): void {
  screen.query = query;
  show(screen);
}

function showFolders(screen: ImportScreen, isAll: boolean): void {
  if (screen.isAllFolders === isAll || !screen.project) return;
  screen.isAllFolders = isAll;
  show(screen);
}

function showNextProgram(screen: ImportScreen, step: 1 | -1): void {
  const choices = [undefined, ...screen.view.programs.filter(({ key, isNotInstalled }) => !isNotInstalled || key === screen.program).map(({ key }) => key)];
  screen.program = choices[(choices.indexOf(screen.program) + step + choices.length) % choices.length];
  show(screen);
}

function select(actions: Actions, screen: ImportScreen, index: number): void {
  const { rows, hasMore } = screen.view;
  const at = Math.max(0, Math.min(rows.length - 1, index));
  screen.selectedKey = rows[at]?.key;
  if (hasMore && at + READ_AHEAD >= rows.length) screen.list.more();
  redraw(actions, screen);
}

function pick(screen: ImportScreen, row: ConversationRow): void {
  const picked = new Map(screen.picked);
  if (!picked.delete(row.key) && canImport(screen, row)) picked.set(row.key, row);
  screen.picked = picked;
}

function pickAll(actions: Actions, screen: ImportScreen): void {
  const rows = screen.view.rows.filter((row) => canImport(screen, row));
  screen.picked = rows.every(({ key }) => screen.picked.has(key)) ? new Map() : new Map([...screen.picked, ...rows.map((row) => [row.key, row] as const)]);
  redraw(actions, screen);
}

function openConversation(tui: TuiSessionState, actions: Actions, sessionId: string, title: string): void {
  actions.closeModal(null);
  const { hostGen } = tui;
  const switchGen = ++tui.sessionSwitchGen;
  const isOver = (): boolean => tui.closed || tui.hostGen !== hostGen || tui.sessionSwitchGen !== switchGen;
  void tui.client.loadSessionDetail(sessionId).then(() => {
    if (isOver()) return;
    tui.activeModeOverride = undefined;
    actions.setSessionId(sessionId);
    actions.setTransientStatus(`Switched to "${title}"`);
  }).catch((err) => {
    if (!isOver()) actions.setTransientStatus(`"${title}" could not be opened: ${messageOf(err)}`);
  });
}

/** Goes on when the screen is closed. */
async function importRows(tui: TuiSessionState, actions: Actions, screen: ImportScreen, rows: readonly ConversationRow[], opens: boolean): Promise<void> {
  const isShown = (): boolean => !tui.closed && tui.activeWorkspaceModal === screen;
  const keys = new Set(rows.map(({ key }) => key));
  const others = <T>(known: Iterable<readonly [string, T]>): Array<readonly [string, T]> => [...known].filter(([key]) => !keys.has(key));
  screen.importing = new Set([...screen.importing, ...keys]);
  screen.failures = new Map(others(screen.failures));
  screen.picked = new Map(others(screen.picked));
  screen.notice = undefined;
  redraw(actions, screen);
  const { imported, failed } = await screen.list.import(rows);
  screen.importing = new Set([...screen.importing].filter((key) => !keys.has(key)));
  screen.failures = new Map([...screen.failures, ...failed.map(({ row, reason }) => [row.key, reason] as const)]);
  const [first] = imported;
  if (opens && first && isShown()) {
    openConversation(tui, actions, first.sessionId, conversationTitle(first.row));
    return;
  }
  const [failure] = failed;
  const said = !failure ? `Imported ${imported.length} conversation${imported.length === 1 ? '' : 's'}`
    : rows.length === 1 ? `"${conversationTitle(failure.row)}" could not be imported: ${failure.reason}`
      : `Imported ${imported.length} of ${rows.length}. The selected row says why it failed.`;
  if (!isShown()) {
    if (!tui.closed) actions.setTransientStatus(said);
    return;
  }
  screen.notice = said;
  if (failure) screen.selectedKey = failure.row.key;
  redraw(actions, screen);
}

async function deleteRow(tui: TuiSessionState, actions: Actions, screen: ImportScreen, row: ConversationRow): Promise<void> {
  try {
    await screen.list.delete(row);
    screen.picked = new Map([...screen.picked].filter(([key]) => key !== row.key));
    screen.notice = `Deleted "${conversationTitle(row)}" in ${row.source.name}`;
  } catch (err) {
    screen.notice = messageOf(err);
  }
  if (!tui.closed && tui.activeWorkspaceModal === screen) redraw(actions, screen);
}

function choose(tui: TuiSessionState, actions: Actions, screen: ImportScreen): void {
  if (screen.picked.size > 0) {
    void importRows(tui, actions, screen, [...screen.picked.values()], false);
    return;
  }
  const row = screen.view.rows[selectedConversation(screen)];
  if (!row) return;
  if (row.sessionId) openConversation(tui, actions, row.sessionId, conversationTitle(row));
  else if (canImport(screen, row)) void importRows(tui, actions, screen, [row], true);
}

/** Whether there was something to leave before the screen itself. */
export function backInImport(actions: Actions, screen: ImportScreen): boolean {
  if (screen.deletingKey) {
    screen.deletingKey = undefined;
    redraw(actions, screen);
    return true;
  }
  if (!screen.query) return false;
  searchImport(screen, '');
  return true;
}

export function handleImportKey(tui: TuiSessionState, actions: Actions, screen: ImportScreen, ev: ModalKeyEvent, nav: ModalNav): void {
  const at = selectedConversation(screen);
  const row = screen.view.rows[at];
  if (screen.deletingKey) {
    if (ev.char?.toLowerCase() !== 'y') return;
    const deleting = screen.view.rows.find(({ key }) => key === screen.deletingKey);
    screen.deletingKey = undefined;
    if (deleting) void deleteRow(tui, actions, screen, deleting);
    redraw(actions, screen);
    return;
  }
  screen.notice = undefined;
  if (nav === 'move-up') select(actions, screen, at - 1);
  else if (nav === 'move-down') select(actions, screen, at + 1);
  else if (ev.name === 'pageup') select(actions, screen, at - PAGE_STEP);
  else if (ev.name === 'pagedown') select(actions, screen, at + PAGE_STEP);
  else if (ev.name === 'home') select(actions, screen, 0);
  else if (ev.name === 'end') select(actions, screen, screen.view.rows.length - 1);
  else if (nav === 'move-left') showNextProgram(screen, -1);
  else if (nav === 'move-right') showNextProgram(screen, 1);
  else if (nav === 'choose') choose(tui, actions, screen);
  else if (ev.name === 'tab') {
    if (row) pick(screen, row);
    select(actions, screen, at + 1);
  } else if (ev.ctrl && ev.name === 'a') pickAll(actions, screen);
  else if (ev.ctrl && ev.name === 'f') showFolders(screen, !screen.isAllFolders);
  else if (ev.ctrl && ev.name === 'u') searchImport(screen, '');
  else if (ev.ctrl && ev.name === 'd') {
    if (row?.canDelete && !row.sessionId) screen.deletingKey = row.key;
    redraw(actions, screen);
  } else if (ev.ctrl && ev.name === 'r') {
    if (screen.view.problem) screen.list.again();
    for (const { key, problem } of screen.view.programs) if (problem) screen.list.again(key);
  } else if (ev.name === 'backspace') searchImport(screen, deleteLastCodePoint(screen.query));
  else if (ev.char && !ev.ctrl && !ev.alt) searchImport(screen, screen.query + ev.char);
}

/** A click selects a row, the next one does what Enter does. */
export function handleImportHit(tui: TuiSessionState, actions: Actions, hitId: string): boolean {
  const screen = tui.activeWorkspaceModal;
  if (screen?.kind !== 'import') return false;
  if (hitId === 'tab:import-folder') showFolders(screen, false);
  else if (hitId === 'tab:import-all') showFolders(screen, true);
  else if (hitId === 'tab:import-program') showNextProgram(screen, 1);
  else {
    const index = screen.view.rows.findIndex(({ key }) => `import:${key}` === hitId);
    if (index < 0) return false;
    if (index === selectedConversation(screen)) choose(tui, actions, screen);
    else select(actions, screen, index);
  }
  return true;
}
