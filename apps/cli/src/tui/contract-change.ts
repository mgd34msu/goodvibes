/** A work contract in the terminal app: its criteria as rows to reword, drop and add, running it, and its attempts. It opens from the list of contracts. */
import {
  attemptState,
  CANDIDATE_COUNTS,
  CANDIDATE_DRIVERS,
  contractCandidates,
  contractChange,
  contractRounds,
  draftOfCriteria,
  LostAnswerError,
  nameOfProgram,
  newIdempotencyKey,
  StoppedWaitingError,
  unchangeableReason,
  type ChangeableContract,
  type ContractAttemptState,
  type CriterionDraft,
} from '@goodvibes/client-runtime';
import { conversationTotal } from '@goodvibes/client-runtime/usage-history';
import { refreshList, type DriverId, type ListPage } from '@goodvibes/contracts';
import type { ConversationUsage } from '@goodvibes/contracts/usage';
import { AttemptScreen } from './attempt-screen.ts';
import { showItems } from './modal-keys/inspector-items.ts';
import {
  inspectorRefreshTicketMap, loadResourceInspector, readContractItems, type ModalKeyEvent, type ModalNav, type ResourceInspectorList,
} from './modal-keys/loaders.ts';
import type { ResourceInspectorItem } from './modals.ts';
import { doneNotice, failedNotice, failure, listNotLoaded, markFor } from './modals/notice.ts';
import type { PageRow } from './modals/pages.ts';
import { openChatOfAgent, type OpenChatActions } from './open-chat.ts';
import { isNoticeNew, rowOfHit, scrollOnPage, type PagesOnScreen, type Scrolled } from './pages.ts';
import type { ActiveWorkspaceModal, TuiSessionActions, TuiSessionState } from './tui-state.ts';
import { cursorIn, pressedInLine, typedInLine } from './typed-line.ts';

export interface ContractChangeScreen {
  readonly kind: 'contract-change';
  /** The list it was opened from, which is shown again afterwards. */
  list: Extract<ActiveWorkspaceModal, { kind: 'inspector' }>;
  readonly contractId: string;
  contract?: ChangeableContract | undefined;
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
type Actions = OpenChatActions & Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function hasChanges({ before, draft }: ContractChangeScreen): boolean {
  return before !== undefined && !contractChange(before, draft).isEmpty;
}

function runRows(screen: ContractChangeScreen): PageRow[] {
  const { contract, candidates, isLaunching } = screen;
  if (!contract || contract.status === 'completed' || contract.status === 'cancelled') return [];
  return [
    { id: 'candidates', heading: 'New attempts', label: 'Number of attempts', right: `${candidates}` },
    ...contractCandidates(candidates, screen.drivers).map(({ label, driverId }, idx): PageRow => ({ id: `driver:${idx}`, label, right: nameOfProgram(driverId) })),
    {
      id: 'run',
      label: isLaunching ? 'Starting…' : `Start ${candidates} Attempts`,
      ...(hasChanges(screen) ? { detail: 'by the criteria that are saved' } : {}),
      isMuted: isLaunching,
    },
  ];
}

function rowsOf(screen: ContractChangeScreen): PageRow[] {
  const { contract, before, attempts, draft, isSaving } = screen;
  const moreRows = [
    ...runRows(screen),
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
export function contractChangeOnScreen(screen: ContractChangeScreen): PagesOnScreen {
  const { contract, editor } = screen;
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
        : [{ text: 'Loading…' }],
      rows: rowsOf(screen),
      keys: [['ctrl+d', 'drop or keep']],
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

export function openContractChange(
  tui: TuiSessionState,
  actions: Actions,
  list: ContractChangeScreen['list'],
  contractId: string,
): void {
  const left = leftOpen.get(tui.client)?.get(contractId);
  if (left) left.list = list;
  const screen: ContractChangeScreen = left ?? {
    kind: 'contract-change', list, contractId, attempts: [], used: new Map(), draft: [], candidates: 2, drivers: [], isLaunching: false,
    selectedIndex: 0, isLeaving: false, isSaving: false,
  };
  tui.activeWorkspaceModal = screen;
  actions.renderNow();
  load(tui, actions, screen);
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
      if (isShown() || openedAttempt(tui, screen)) actions.renderNow();
    }).catch(() => {
      // Without an answer there is nothing to show here; the usage screen tells what is wrong.
    });
  }
}

const newestLoad = new WeakMap<ContractChangeScreen, symbol>();

/** The contract with its first attempts is shown at once, the other attempts as they come. */
function load(tui: TuiSessionState, actions: Actions, screen: ContractChangeScreen): void {
  const { contractId } = screen;
  const isShown = whileShown(tui, screen);
  const ticket = Symbol();
  newestLoad.set(screen, ticket);
  const readAttempts = async (cursor: string): Promise<ListPage<ContractAttemptState>> => {
    if (cursor) {
      const { attempts, nextCursor } = await tui.client.call<{ attempts: readonly ContractAttemptState[]; nextCursor?: string }>(
        'contracts.attempts.list', { contractId, cursor },
      );
      return { items: attempts, nextCursor };
    }
    const { contract, attempts, nextAttempts } = await tui.client.call<{
      contract: ChangeableContract; attempts: readonly ContractAttemptState[]; nextAttempts?: string;
    }>('contracts.detail', { contractId });
    if (newestLoad.get(screen) === ticket) screen.contract = contract;
    return { items: attempts, nextCursor: nextAttempts };
  };
  void refreshList<ContractAttemptState>({
    readPage: readAttempts,
    idOf: ({ id }) => id,
    shown: () => screen.attempts,
    show: (attempts) => {
      if (newestLoad.get(screen) !== ticket) return false;
      const change = (): void => {
        const selected = rowsOf(screen)[screen.selectedIndex]?.id;
        screen.attempts = attempts;
        showFreshCriteria(screen);
        const at = rowsOf(screen).findIndex(({ id }) => id === selected);
        if (at >= 0) screen.selectedIndex = at;
      };
      const opened = openedAttempt(tui, screen);
      if (opened) opened.update(change);
      else change();
      loadUsed(tui, actions, screen);
      if (isShown()) actions.renderNow();
      return true;
    },
  }).catch((err: unknown) => {
    const opened = openedAttempt(tui, screen);
    if (opened) {
      opened.say(failure(err));
      return;
    }
    screen.statusNotice = failure(err);
    if (isShown()) actions.renderNow();
  });
}

/** The page of an attempt that is open above the contract. */
function openedAttempt(tui: TuiSessionState, screen: ContractChangeScreen): AttemptScreen | undefined {
  const shown = tui.activeWorkspaceModal;
  return shown instanceof AttemptScreen && shown.from === screen ? shown : undefined;
}

function openAttempt(tui: TuiSessionState, actions: Actions, screen: ContractChangeScreen, attemptId: string): void {
  const { hostGen } = tui;
  new AttemptScreen(tui, actions.renderNow, screen, attemptId, {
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
        tellAfterLeaving(tui, actions, `${screen.contract?.title ?? screen.contractId}: ${text}`, mark);
      }
    },
  }).show();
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
  const screen = modal instanceof AttemptScreen ? modal.from : modal;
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

/** Says how something ended on the page of an attempt or in the list of contracts, or below the chat when they are closed too. */
function tellAfterLeaving(tui: TuiSessionState, actions: Actions, text: string, mark: (text: string) => string): void {
  const shown = tui.activeWorkspaceModal;
  if (shown instanceof AttemptScreen) {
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

  if (scrollOnPage(screen, contractChangeOnScreen(screen), tui, ev, nav)) {
    actions.renderNow();
    return;
  }
  const rows = rowsOf(screen);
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
      screen.drivers = contractCandidates(Math.max(...CANDIDATE_COUNTS), screen.drivers)
        .map(({ driverId }, idx) => (idx === at ? after(CANDIDATE_DRIVERS, driverId) : driverId));
    } else if (chosen.startsWith('attempt:')) {
      openAttempt(tui, actions, screen, chosen.slice('attempt:'.length));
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
