/** A work contract in the terminal app: its criteria as rows to reword, drop and add, running it, its tasks, ending it, and its attempts. It opens from the list of contracts. */
import {
  attemptState,
  CANDIDATE_COUNTS,
  CANDIDATE_DRIVERS,
  contractCandidates,
  contractChange,
  contractRounds,
  draftOfCriteria,
  isContractOver,
  isNotInstalled,
  isRefused,
  LostAnswerError,
  nameOfProgram,
  newIdempotencyKey,
  programInList,
  StoppedWaitingError,
  unchangeableReason,
  whyNotDone,
  whyNotLoaded,
  type ChangeableContract,
  type ClientRuntimeState,
  type ContractAttemptState,
  type ContractTask,
  type CriterionDraft,
} from '@goodvibes/client-runtime';
import { conversationTotal } from '@goodvibes/client-runtime/usage-history';
import { refreshList, type DriverId, type ListPage } from '@goodvibes/contracts';
import type { ConversationUsage } from '@goodvibes/contracts/usage';
import { AttemptScreen, type AttemptSteps } from './attempt-screen.ts';
import { ContractPages, type ContractPage } from './contract-pages.ts';
import { keepSelected, showItems } from './modal-keys/inspector-items.ts';
import {
  inspectorRefreshTicketMap, loadResourceInspector, readContractItems, type ModalKeyEvent, type ModalNav, type ResourceInspectorList,
} from './modal-keys/loaders.ts';
import type { ResourceInspectorItem } from './modals.ts';
import { doneNotice, failedNotice, failure, listNotLoaded, markFor } from './modals/notice.ts';
import type { PageRow } from './modals/pages.ts';
import { openChatOfAgent, type OpenChatActions } from './open-chat.ts';
import { headed } from './page-components.ts';
import { isNoticeNew, rowOfHit, scrollOnPage, type PagesOnScreen, type Scrolled } from './pages.ts';
import type { ActiveWorkspaceModal, TuiSessionActions, TuiSessionState } from './tui-state.ts';
import { cursorIn, pressedInLine, typedInLine } from './text-input-line.ts';

export interface ContractChangeScreen {
  readonly kind: 'contract-change';
  /** The list it was opened from, which is shown again afterwards. */
  list: Extract<ActiveWorkspaceModal, { kind: 'inspector' }>;
  readonly contractId: string;
  contract?: ChangeableContract | undefined;
  /** Why it isn't there, once that is known. */
  problem?: string | undefined;
  tasks: readonly ContractTask[];
  attempts: readonly ContractAttemptState[];
  /** What the attempts used, by session, and the state they were in when that was asked for. */
  readonly used: Map<string, { readonly state: string; text?: string | undefined }>;
  /** As the contract was when the draft was made: what is changed elsewhere in the meantime stays. */
  before?: ChangeableContract | undefined;
  draft: CriterionDraft[];
  /** What the next run is made of. */
  candidates: number;
  drivers: readonly DriverId[];
  isLaunching: boolean;
  selectedIndex: number;
  editor?: { readonly at: number; readonly before: string; text: string } | undefined;
  /** Esc was pressed once with something changed. */
  isLeaving: boolean;
  isSaving: boolean;
  statusNotice?: string | undefined;
  scroll?: Scrolled['scroll'];
  scrolledUnder?: Scrolled['scrolledUnder'];
}

type Screen = Pick<TuiSessionActions, 'renderNow'>;
type Programs = ClientRuntimeState['drivers'];
type Actions = OpenChatActions & Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function hasChanges({ before, draft }: ContractChangeScreen): boolean {
  return before !== undefined && !contractChange(before, draft).isEmpty;
}

function runRows(screen: ContractChangeScreen, programs: Programs): PageRow[] {
  const { contract, candidates, isLaunching } = screen;
  if (!contract || isContractOver(contract)) return [];
  return [
    { id: 'candidates', heading: 'New attempts', label: 'Number of attempts', right: `${candidates}` },
    ...contractCandidates(candidates, screen.drivers).map(({ label, driverId }, idx): PageRow => ({ id: `driver:${idx}`, label, right: programInList(programs, driverId) })),
    {
      id: 'run',
      label: isLaunching ? 'Starting…' : `Start ${candidates} Attempts`,
      ...(hasChanges(screen) ? { detail: 'by the criteria that are saved' } : {}),
      isMuted: isLaunching,
    },
  ];
}

/** What opens a page of its own: `id` is that page. */
function contractRows({ contract, tasks }: ContractChangeScreen): PageRow[] {
  if (!contract) return [];
  const isOver = isContractOver(contract);
  return headed('The contract', [
    ...(unchangeableReason(contract) ? [] : [{ id: 'about', label: 'Title and goal' }]),
    ...(isOver && tasks.length === 0 ? [] : [{ id: 'tasks', label: 'Tasks', right: String(tasks.length) }]),
    ...(isOver ? [] : [{ id: 'cancel', label: 'Cancel it…', isDanger: true }]),
    { id: 'delete', label: 'Delete it…', isDanger: true },
  ]);
}

function rowsOf(screen: ContractChangeScreen, programs: Programs): PageRow[] {
  const { contract, before, attempts, draft, isSaving } = screen;
  const moreRows = [
    ...runRows(screen, programs),
    ...contractRows(screen),
    ...attempts.map((attempt, idx): PageRow => ({
      id: `attempt:${attempt.id}`,
      ...(idx === 0 ? { heading: 'Attempts so far' } : {}),
      label: `${attempt.label} (${nameOfProgram(attempt.driverId)})`,
      detail: attempt.summary.replace(/\s+/g, ' ').trim(),
      right: [screen.used.get(attempt.sessionId ?? '')?.text, attemptState(attempt)].filter(Boolean).join(' · '),
    })),
  ];
  if (!contract || !before || unchangeableReason(contract)) return moreRows;
  const change = contractChange(before, draft);
  return [
    ...draft.map((criterion, idx): PageRow => {
      const mark = criterion.isDropped ? 'dropped' : !criterion.id ? 'new' : change.reword[criterion.id] !== undefined ? 'reworded' : undefined;
      return { id: `criterion:${criterion.id ?? idx}`, label: criterion.text, ...(mark ? { right: mark } : {}), isMuted: criterion.isDropped };
    }),
    { id: 'add', label: 'Add a criterion' },
    {
      id: 'save',
      label: isSaving ? 'Saving…' : change.isEmpty ? 'Give new rounds' : 'Save',
      detail: change.problem ?? (change.isEmpty ? 'with the same criteria' : `${change.instruction}. The contract gets new rounds.`),
      isMuted: change.problem !== undefined || isSaving,
    },
    ...moreRows,
  ];
}

/** What is drawn; everything that can change on the screen is in it. */
export function contractChangeOnScreen({ client }: Pick<TuiSessionState, 'client'>, screen: ContractChangeScreen): PagesOnScreen {
  const { contract, editor, problem } = screen;
  const reason = contract && unchangeableReason(contract);
  return {
    view: {
      title: contract?.title ?? '…',
      lines: contract
        ? [
            { text: contract.goal },
            { text: `Status: ${contract.status}, ${contractRounds(contract)}.`, isWarning: !reason && contract.fixRounds >= contract.maxFixRounds },
            { text: reason ?? 'Attempts that passed are judged again by criteria that are new or reworded.' },
          ]
        : [problem === undefined ? { text: 'Loading…' } : { text: whyNotDone('The contract could not be loaded', problem), isWarning: true }],
      rows: rowsOf(screen, client.getState().drivers),
      keys: contract && !reason ? [['ctrl+d', 'drop or keep']] : undefined,
    },
    selectedIndex: screen.selectedIndex,
    scroll: screen.scroll,
    isNoticeNew: isNoticeNew(screen),
    editor: editor && {
      label: editor.at < screen.draft.length ? 'Criterion' : 'New criterion',
      help: 'What has to be true when the work is done.',
      isHidden: false,
      text: editor.text,
      cursorInLine: cursorIn(editor, editor.text),
    },
    notice: screen.statusNotice,
  };
}

/** Whether the screen is still the one shown, on the same machine. */
function whileShown(tui: TuiSessionState, screen: ContractChangeScreen): () => boolean {
  const { hostGen } = tui;
  return () => !tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === screen;
}

/** Contracts left while they were being saved or for the chat of an attempt, by the machine they are on. Opened again they are as they were left. */
const leftOpen = new WeakMap<TuiSessionState['client'], Map<string, ContractChangeScreen>>();

function keepOpen({ client }: TuiSessionState, screen: ContractChangeScreen): void {
  const left = leftOpen.get(client) ?? new Map<string, ContractChangeScreen>();
  leftOpen.set(client, left.set(screen.contractId, screen));
}

/** The screen of a contract as it was left, or a new one. */
function screenOf({ client }: TuiSessionState, list: ContractChangeScreen['list'], contractId: string): ContractChangeScreen {
  const left = leftOpen.get(client)?.get(contractId);
  if (left) left.list = list;
  return left ?? {
    kind: 'contract-change', list, contractId, tasks: [], attempts: [], used: new Map(), draft: [], candidates: 2, drivers: [], isLaunching: false,
    selectedIndex: 0, isLeaving: false, isSaving: false,
  };
}

export function openContractChange(
  tui: TuiSessionState,
  actions: Actions,
  list: ContractChangeScreen['list'],
  contractId: string,
): void {
  const screen = screenOf(tui, list, contractId);
  tui.activeWorkspaceModal = screen;
  actions.renderNow();
  load(tui, actions, screen);
  // An attempt can only be made with a program that is installed. What is known of them stands there already.
  void tui.client.refreshDrivers().catch(() => {});
}

/** The question from the list, which is shown again when it stays. */
export function askToDeleteContract(tui: TuiSessionState, actions: Actions, list: ContractChangeScreen['list'], contract: ChangeableContract): void {
  const screen = screenOf(tui, list, contract.id);
  screen.contract = contract;
  openPages(tui, actions, screen, { at: 'delete' }, () => backToList(tui, actions, screen));
}

/** The criteria as they are now, unless the user is changing them. */
function showFreshCriteria(screen: ContractChangeScreen): void {
  if (!screen.contract || screen.editor || screen.isSaving || hasChanges(screen)) return;
  screen.before = screen.contract;
  screen.draft = draftOfCriteria(screen.contract);
}

/** Asks what the attempts used, and again for one that has come further since. */
function loadUsed(tui: TuiSessionState, actions: Actions, screen: ContractChangeScreen): void {
  const isShown = whileShown(tui, screen);
  for (const attempt of screen.attempts) {
    const { sessionId } = attempt;
    const state = attemptState(attempt);
    if (!sessionId || screen.used.get(sessionId)?.state === state) continue;
    const used: { readonly state: string; text?: string | undefined } = { state, text: screen.used.get(sessionId)?.text };
    screen.used.set(sessionId, used);
    void tui.client.call<ConversationUsage>('usage.conversation', { sessionId }).then((usage) => {
      used.text = conversationTotal(usage)?.both;
      if (isShown() || openedAbove(tui, screen)) actions.renderNow();
    }).catch(() => {
      // Without an answer there is nothing to show here; the usage screen tells what is wrong.
    });
  }
}

const newestLoad = new WeakMap<ContractChangeScreen, symbol>();

/** The contract with its tasks and first attempts is shown at once, the other attempts as they come. */
function load(tui: TuiSessionState, actions: Actions, screen: ContractChangeScreen): void {
  const { contractId } = screen;
  const isShown = whileShown(tui, screen);
  const ticket = Symbol();
  newestLoad.set(screen, ticket);
  let read: Pick<ContractChangeScreen, 'contract' | 'tasks'> = screen;
  const readAttempts = async (cursor: string): Promise<ListPage<ContractAttemptState>> => {
    if (cursor) {
      const { attempts, nextCursor } = await tui.client.call<{ attempts: readonly ContractAttemptState[]; nextCursor?: string }>(
        'contracts.attempts.list', { contractId, cursor },
      );
      return { items: attempts, nextCursor };
    }
    const { contract, tasks, attempts, nextAttempts } = await tui.client.call<{
      contract: ChangeableContract; tasks: readonly ContractTask[]; attempts: readonly ContractAttemptState[]; nextAttempts?: string;
    }>('contracts.detail', { contractId });
    read = { contract, tasks };
    return { items: attempts, nextCursor: nextAttempts };
  };
  void refreshList<ContractAttemptState>({
    readPage: readAttempts,
    idOf: ({ id }) => id,
    shown: () => screen.attempts,
    show: (attempts) => {
      if (newestLoad.get(screen) !== ticket) return false;
      const change = (): void => {
        const { drivers } = tui.client.getState();
        const selected = rowsOf(screen, drivers)[screen.selectedIndex]?.id;
        screen.contract = read.contract;
        screen.problem = undefined;
        screen.tasks = read.tasks;
        screen.attempts = attempts;
        showFreshCriteria(screen);
        const at = rowsOf(screen, drivers).findIndex(({ id }) => id === selected);
        if (at >= 0) screen.selectedIndex = at;
      };
      const opened = openedAbove(tui, screen);
      if (opened) opened.update(change);
      else change();
      loadUsed(tui, actions, screen);
      if (isShown()) actions.renderNow();
      return true;
    },
  }).catch((err: unknown) => {
    if (newestLoad.get(screen) !== ticket) return;
    const opened = openedAbove(tui, screen);
    if (isRefused(err, 'CONTRACT_NOT_FOUND')) {
      if (opened || isShown()) leaveDeleted(tui, actions, screen, `"${titleOf(screen)}" was deleted.`);
      return;
    }
    if (opened) {
      opened.say(failure(err));
      return;
    }
    if (screen.contract) screen.statusNotice = failure(err);
    else screen.problem = whyNotLoaded(err);
    if (isShown()) actions.renderNow();
  });
}

const isAboveContract = (shown: ActiveWorkspaceModal | null | undefined): shown is AttemptScreen | ContractPages =>
  shown instanceof AttemptScreen || shown instanceof ContractPages;

/** The pages that are open above the contract. */
function openedAbove(tui: TuiSessionState, screen: ContractChangeScreen): AttemptScreen | ContractPages | undefined {
  const shown = tui.activeWorkspaceModal;
  return isAboveContract(shown) && shown.from === screen ? shown : undefined;
}

const titleOf = ({ contract, contractId, list }: ContractChangeScreen): string =>
  contract?.title ?? list.items.find(({ id }) => id === contractId)?.label ?? contractId;

/** The contract is no longer there: what is open of it closes, and the list goes on without it. */
function leaveDeleted(tui: TuiSessionState, actions: Actions, screen: ContractChangeScreen, text: string, mark = (said: string): string => said): void {
  const { contractId, list } = screen;
  leftOpen.get(tui.client)?.delete(contractId);
  keepSelected(list, () => { list.items = list.items.filter(({ id }) => id !== contractId); });
  if (openedAbove(tui, screen) || whileShown(tui, screen)()) backToList(tui, actions, screen, mark(text));
  else tellAfterLeaving(tui, actions, text, mark);
}

function openPages(tui: TuiSessionState, actions: Actions, screen: ContractChangeScreen, page: ContractPage, leave?: () => void): void {
  const { hostGen } = tui;
  new ContractPages(tui, actions.renderNow, screen, page, {
    ...stepsOf(tui, actions, screen),
    ...(leave ? { leave } : {}),
    gone: (text, mark) => { if (!tui.closed && tui.hostGen === hostGen) leaveDeleted(tui, actions, screen, text, mark); },
  }).show();
}

function stepsOf(tui: TuiSessionState, actions: Actions, screen: ContractChangeScreen): AttemptSteps {
  const { hostGen } = tui;
  return {
    leave: () => {
      tui.activeWorkspaceModal = screen;
      actions.renderNow();
    },
    openChat: (sessionId) => {
      keepOpen(tui, screen);
      screen.statusNotice = undefined;
      actions.closeModal(null);
      void openChatOfAgent(tui, actions, sessionId, [...tui.openedFrom, tui.activeSessionId]);
    },
    reload: () => load(tui, actions, screen),
    tellAfterLeaving: (text, mark) => {
      if (whileShown(tui, screen)()) {
        screen.statusNotice = mark(text);
        actions.renderNow();
      } else if (!tui.closed && tui.hostGen === hostGen) {
        tellAfterLeaving(tui, actions, `${titleOf(screen)}: ${text}`, mark);
      }
    },
  };
}

/** Shows the contracts page by page. `opened` is what the list was opened with, so that its page isn't read twice. */
export async function showContracts(
  tui: TuiSessionState,
  actions: Screen,
  list: ContractChangeScreen['list'],
  opened?: ResourceInspectorList,
): Promise<void> {
  const { hostGen } = tui;
  const ticket = (inspectorRefreshTicketMap.get(list) ?? 0) + 1;
  inspectorRefreshTicketMap.set(list, ticket);
  const isWanted = (): boolean => !tui.closed && tui.hostGen === hostGen && inspectorRefreshTicketMap.get(list) === ticket;
  let head = opened;
  try {
    await refreshList<ResourceInspectorItem>({
      readPage: async (cursor) => {
        if (cursor) return readContractItems(tui, cursor);
        head ??= await loadResourceInspector(tui, 'work');
        if (head.problem !== undefined) throw new Error(head.problem);
        return head;
      },
      idOf: ({ id }) => id,
      shown: () => list.items,
      show: (items) => {
        if (!isWanted() || !head) return false;
        showItems(list, { ...head, items: [...items] });
        if (tui.activeWorkspaceModal === list) actions.renderNow();
        return true;
      },
    });
  } catch (err) {
    if (!isWanted() || tui.activeWorkspaceModal !== list) return;
    list.statusNotice = listNotLoaded(err);
    actions.renderNow();
  }
}

/** Contracts changed, or may have while there was no connection: what is shown of them is loaded again. */
export function refreshContracts(tui: TuiSessionState, actions: Actions): void {
  const modal = tui.activeWorkspaceModal;
  const screen = isAboveContract(modal) ? modal.from : modal;
  if (screen?.kind === 'contract-change') {
    load(tui, actions, screen);
    void showContracts(tui, actions, screen.list);
  } else if (modal?.kind === 'inspector' && modal.resourceKind === 'work') {
    void showContracts(tui, actions, modal);
  }
}

function backToList(tui: TuiSessionState, actions: Actions, { list }: ContractChangeScreen, notice?: string): void {
  list.statusNotice = notice;
  tui.activeWorkspaceModal = list;
  actions.renderNow();
}

/** Says how something ended on the pages above a contract or in the list of contracts, or below the chat when they are closed too. */
function tellAfterLeaving(tui: TuiSessionState, actions: Actions, text: string, mark: (text: string) => string): void {
  const shown = tui.activeWorkspaceModal;
  if (isAboveContract(shown)) {
    shown.say(mark(text));
  } else if (shown?.kind === 'inspector' && shown.resourceKind === 'work') {
    shown.statusNotice = mark(text);
    actions.renderNow();
  } else {
    actions.setTransientStatus(text);
  }
}

function save(tui: TuiSessionState, actions: Actions, screen: ContractChangeScreen): void {
  const { before, contractId } = screen;
  if (!before || screen.isSaving) return;
  const { instruction, add, reword, dropIds, problem } = contractChange(before, screen.draft);
  if (problem) {
    screen.statusNotice = failedNotice(problem);
    return;
  }
  screen.isSaving = true;
  const { client, hostGen } = tui;
  keepOpen(tui, screen);
  const isHere = (): boolean => !tui.closed && tui.hostGen === hostGen;
  const isShown = whileShown(tui, screen);
  const spendAgain = tui.onePress.spend();
  void client.call('contracts.amend', { contractId, instruction, add, reword, dropIds }, { idempotencyKey: newIdempotencyKey() }).then(async () => {
    leftOpen.get(client)?.delete(contractId);
    await showContracts(tui, actions, screen.list);
    if (isShown()) backToList(tui, actions, screen, doneNotice('Changed the contract. It has new rounds.'));
    else if (isHere()) tellAfterLeaving(tui, actions, `Changed the contract "${before.title}". It has new rounds.`, doneNotice);
  }).catch((err: unknown) => {
    screen.isSaving = false;
    if (isHere() && isRefused(err, 'CONTRACT_NOT_FOUND')) {
      leaveDeleted(tui, actions, screen, `"${before.title}" was deleted, so your changes to it are gone.`);
      return;
    }
    screen.statusNotice = failure(err);
    if (isShown()) actions.renderNow();
    else if (isHere()) {
      const yours = `Your changes to "${before.title}"`;
      const isUnsure = err instanceof LostAnswerError || err instanceof StoppedWaitingError;
      tellAfterLeaving(
        tui, actions,
        isUnsure ? `${messageOf(err)} ${yours} are still in it.` : `${yours} were not saved, and are still in it: ${messageOf(err)}`,
        markFor(err),
      );
    }
  }).finally(spendAgain);
}

function run(tui: TuiSessionState, actions: Actions, screen: ContractChangeScreen): void {
  if (screen.isLaunching) return;
  const { contractId, candidates, drivers, contract } = screen;
  screen.isLaunching = true;
  const { hostGen } = tui;
  const isShown = whileShown(tui, screen);
  const spendAgain = tui.onePress.spend();
  const end = (text: string, mark: (text: string) => string): void => {
    spendAgain();
    screen.isLaunching = false;
    screen.statusNotice = mark(text);
    if (isShown()) actions.renderNow();
    else if (!tui.closed && tui.hostGen === hostGen) tellAfterLeaving(tui, actions, `${contract?.title ?? contractId}: ${text}`, mark);
  };
  void tui.client.call('contracts.run', { contractId, candidates: contractCandidates(candidates, drivers) }, { idempotencyKey: newIdempotencyKey() }).then(
    () => end(`Started ${candidates} attempts`, doneNotice),
    (err: unknown) => end(messageOf(err), markFor(err)),
  );
}

const after = <T>(all: readonly T[], now: T): T => all[(all.indexOf(now) + 1) % all.length] ?? now;

/** Esc: out of the line that is typed in, then back to the list. */
export function leaveContractChange(tui: TuiSessionState, actions: Actions, screen: ContractChangeScreen): void {
  const { editor } = screen;
  if (screen.isSaving) {
    backToList(tui, actions, screen, `Saving "${screen.contract?.title ?? screen.contractId}"…`);
    return;
  }
  if (!screen.isLeaving && (editor ? editor.text !== editor.before : hasChanges(screen))) {
    screen.isLeaving = true;
    screen.statusNotice = editor ? 'Esc again drops what you typed. Enter keeps it.' : 'Esc again drops your changes.';
    actions.renderNow();
    return;
  }
  screen.isLeaving = false;
  screen.statusNotice = undefined;
  if (editor) {
    screen.editor = undefined;
    showFreshCriteria(screen);
    actions.renderNow();
  } else {
    leftOpen.get(tui.client)?.delete(screen.contractId);
    backToList(tui, actions, screen);
  }
}

export function typeInContractChange(actions: Actions, screen: ContractChangeScreen, text: string): void {
  if (!screen.editor) return;
  screen.editor.text = typedInLine(screen.editor, text)(screen.editor.text);
  screen.isLeaving = false;
  screen.statusNotice = undefined;
  actions.renderNow();
}

function keepTyped(screen: ContractChangeScreen, at: number, text: string): void {
  const typed = text.trim();
  if (at >= screen.draft.length) {
    if (typed) screen.draft = [...screen.draft, { text: typed, isDropped: false }];
  } else if (typed) {
    screen.draft = screen.draft.map((criterion, idx) => (idx === at ? { ...criterion, text: typed, isDropped: false } : criterion));
  }
  screen.selectedIndex = at;
}

export function handleContractChangeKey(
  tui: TuiSessionState,
  actions: Actions,
  screen: ContractChangeScreen,
  ev: ModalKeyEvent,
  nav: ModalNav,
): void {
  const { editor } = screen;
  if (editor) {
    if (ev.name === 'return') {
      keepTyped(screen, editor.at, editor.text);
      screen.editor = undefined;
      showFreshCriteria(screen);
    } else {
      const press = pressedInLine(editor, ev);
      if (!press) return;
      editor.text = press(editor.text);
    }
    screen.isLeaving = false;
    screen.statusNotice = undefined;
    actions.renderNow();
    return;
  }

  if (scrollOnPage(screen, contractChangeOnScreen(tui, screen), tui, ev, nav)) {
    actions.renderNow();
    return;
  }
  const programs = tui.client.getState().drivers;
  const rows = rowsOf(screen, programs);
  const last = Math.max(0, rows.length - 1);
  const selected = Math.min(last, screen.selectedIndex);
  const chosen = rows[selected]?.id ?? '';
  const criterion = chosen.startsWith('criterion:') ? screen.draft[selected] : undefined;
  screen.isLeaving = false;
  screen.statusNotice = undefined;
  if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
    screen.selectedIndex = Math.max(0, selected - (ev.name === 'home' ? last : ev.name === 'pageup' ? 5 : 1));
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    screen.selectedIndex = Math.min(last, selected + (ev.name === 'end' ? last : ev.name === 'pagedown' ? 5 : 1));
  } else if (screen.isSaving || rows.length === 0) {
    // Nothing to do until it is saved or loaded.
  } else if (nav === 'choose' || ev.name === 'return') {
    if (chosen === 'save') save(tui, actions, screen);
    else if (chosen === 'run') run(tui, actions, screen);
    else if (chosen === 'candidates') screen.candidates = after(CANDIDATE_COUNTS, screen.candidates);
    else if (chosen.startsWith('driver:')) {
      const at = Number(chosen.slice('driver:'.length));
      const chosenIds = contractCandidates(Math.max(...CANDIDATE_COUNTS), screen.drivers).map(({ driverId }) => driverId);
      const now = chosenIds[at] ?? 'native';
      const next = after(CANDIDATE_DRIVERS.filter((id) => id === now || !isNotInstalled(programs, id)), now);
      if (next === now) screen.statusNotice = 'No other program is installed.';
      screen.drivers = chosenIds.with(at, next);
    } else if (chosen === 'about' || chosen === 'tasks' || chosen === 'cancel' || chosen === 'delete') {
      openPages(tui, actions, screen, { at: chosen });
      return;
    } else if (chosen.startsWith('attempt:')) {
      new AttemptScreen(tui, actions.renderNow, screen, chosen.slice('attempt:'.length), stepsOf(tui, actions, screen)).show();
      return;
    } else screen.editor = { at: criterion ? selected : screen.draft.length, before: criterion?.text ?? '', text: criterion?.text ?? '' };
  } else if (((ev.ctrl && ev.name === 'd') || ev.name === 'delete') && criterion) {
    screen.draft = criterion.id
      ? screen.draft.map((one, idx) => (idx === selected ? { ...one, isDropped: !one.isDropped } : one))
      : screen.draft.filter((_, idx) => idx !== selected);
  }
  actions.renderNow();
}

export function clickContractChange(tui: TuiSessionState, actions: Actions, screen: ContractChangeScreen, hitId: string): void {
  const at = rowOfHit(hitId);
  if (screen.editor || at === undefined) return;
  screen.selectedIndex = at;
  handleContractChangeKey(tui, actions, screen, { kind: 'key', name: 'return' }, 'choose');
}
