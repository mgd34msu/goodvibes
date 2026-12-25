/** A work contract in the terminal app: its criteria as rows to reword, drop and add, running it, and its attempts. It opens from the list of contracts. */
import {
  attemptState,
  CANDIDATE_COUNTS,
  CANDIDATE_DRIVERS,
  contractCandidates,
  contractChange,
  contractRounds,
  draftOfCriteria,
  unchangeableReason,
  type ChangeableContract,
  type ContractAttemptState,
  type CriterionDraft,
} from '@goodvibes/client-runtime';
import type { DriverId } from '@goodvibes/contracts';
import { inspectorRefreshTicketMap, loadResourceInspector, type ModalKeyEvent, type ModalNav } from './modal-keys/loaders.ts';
import { filterInspectorItems } from './modals.ts';
import type { AccountsEditorView, AccountsRow, AccountsView } from './modals/program-accounts.ts';
import type { ActiveWorkspaceModal, TuiSessionActions, TuiSessionState } from './tui-state.ts';
import { deleteLastCodePoint } from './width.ts';

export interface ContractChangeScreen {
  readonly kind: 'contract-change';
  /** The list it was opened from, which is shown again afterwards. */
  readonly list: Extract<ActiveWorkspaceModal, { kind: 'inspector' }>;
  readonly contractId: string;
  contract?: ChangeableContract | undefined;
  attempts: readonly ContractAttemptState[];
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
}

type Actions = Pick<TuiSessionActions, 'renderNow'>;

function hasChanges({ before, draft }: ContractChangeScreen): boolean {
  return before !== undefined && !contractChange(before, draft).isEmpty;
}

function runRows(screen: ContractChangeScreen): AccountsRow[] {
  const { contract, candidates, isLaunching } = screen;
  if (!contract || contract.status === 'completed' || contract.status === 'cancelled') return [];
  return [
    { id: 'candidates', label: 'Candidates', right: `${candidates}` },
    ...contractCandidates(candidates, screen.drivers).map(({ driverId }, idx): AccountsRow => ({ id: `driver:${idx}`, label: `Candidate ${idx + 1}`, right: driverId })),
    {
      id: 'run',
      label: isLaunching ? 'Launching…' : `Run Best-of-${candidates}`,
      ...(hasChanges(screen) ? { detail: 'by the criteria that are saved' } : {}),
      isMuted: isLaunching,
    },
  ];
}

function rowsOf(screen: ContractChangeScreen): AccountsRow[] {
  const { contract, before, attempts, draft, isSaving } = screen;
  const moreRows = [
    ...runRows(screen),
    ...attempts.map((attempt): AccountsRow => ({
      id: `attempt:${attempt.id}`,
      label: `${attempt.label} (${attempt.driverId})`,
      detail: attempt.summary.replace(/\s+/g, ' ').trim(),
      right: attemptState(attempt),
    })),
  ];
  if (!contract || !before || unchangeableReason(contract)) return moreRows;
  const change = contractChange(before, draft);
  return [
    ...draft.map((criterion, idx): AccountsRow => {
      const mark = criterion.isDropped ? 'dropped' : !criterion.id ? 'new' : change.reword[criterion.id] !== undefined ? 'reworded' : undefined;
      return { id: `criterion:${idx}`, label: criterion.text, ...(mark ? { right: mark } : {}), isMuted: criterion.isDropped };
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
export function contractChangeOnScreen(screen: ContractChangeScreen): {
  readonly view: AccountsView;
  readonly machine: undefined;
  readonly selectedIndex: number;
  readonly editor: AccountsEditorView | undefined;
  readonly notice: string | undefined;
} {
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
    machine: undefined,
    selectedIndex: screen.selectedIndex,
    editor: editor && {
      label: editor.at < screen.draft.length ? 'Criterion' : 'New criterion',
      help: 'What has to be true when the work is done.',
      isHidden: false,
      text: editor.text,
    },
    notice: screen.statusNotice,
  };
}

/** Whether the screen is still the one shown, on the same machine. */
function whileShown(tui: TuiSessionState, screen: ContractChangeScreen): () => boolean {
  const { hostGen } = tui;
  return () => !tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === screen;
}

const words = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function openContractChange(
  tui: TuiSessionState,
  actions: Actions,
  list: ContractChangeScreen['list'],
  contractId: string,
): void {
  const screen: ContractChangeScreen = {
    kind: 'contract-change', list, contractId, attempts: [], draft: [], candidates: 2, drivers: [], isLaunching: false,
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

const newestLoad = new WeakMap<ContractChangeScreen, symbol>();

function load(tui: TuiSessionState, actions: Actions, screen: ContractChangeScreen): void {
  const isShown = whileShown(tui, screen);
  const ticket = Symbol();
  newestLoad.set(screen, ticket);
  void tui.client.call<{ contract: ChangeableContract; attempts: readonly ContractAttemptState[] }>('contracts.detail', { contractId: screen.contractId }).then(
    ({ contract, attempts }) => {
      if (newestLoad.get(screen) !== ticket) return;
      screen.contract = contract;
      screen.attempts = attempts;
      showFreshCriteria(screen);
      if (isShown()) actions.renderNow();
    },
    (err: unknown) => {
      screen.statusNotice = words(err);
      if (isShown()) actions.renderNow();
    },
  );
}

function loadList(tui: TuiSessionState, actions: Actions, list: ContractChangeScreen['list']): void {
  const { hostGen } = tui;
  const ticket = (inspectorRefreshTicketMap.get(list) ?? 0) + 1;
  inspectorRefreshTicketMap.set(list, ticket);
  void loadResourceInspector(tui, 'work').then(({ items }) => {
    // An empty answer is a machine that did not reply.
    if (tui.closed || tui.hostGen !== hostGen || items.length === 0 || inspectorRefreshTicketMap.get(list) !== ticket) return;
    const selected = filterInspectorItems(list.items, list.query)[list.selectedIndex]?.id;
    list.items = items;
    const shown = filterInspectorItems(items, list.query);
    const at = shown.findIndex(({ id }) => id === selected);
    list.selectedIndex = Math.max(0, at === -1 ? Math.min(list.selectedIndex, shown.length - 1) : at);
    if (tui.activeWorkspaceModal === list) actions.renderNow();
  });
}

/** Contracts changed, or may have while there was no connection: what is shown of them is loaded again. */
export function refreshContracts(tui: TuiSessionState, actions: Actions): void {
  const modal = tui.activeWorkspaceModal;
  if (modal?.kind === 'contract-change') {
    load(tui, actions, modal);
    loadList(tui, actions, modal.list);
  } else if (modal?.kind === 'inspector' && modal.resourceKind === 'work') {
    loadList(tui, actions, modal);
  }
}

function backToList(tui: TuiSessionState, actions: Actions, { list }: ContractChangeScreen, notice?: string): void {
  list.statusNotice = notice;
  tui.activeWorkspaceModal = list;
  actions.renderNow();
}

function save(tui: TuiSessionState, actions: Actions, screen: ContractChangeScreen): void {
  const { before, contractId, list } = screen;
  if (!before || screen.isSaving) return;
  const { instruction, add, reword, dropIds, problem } = contractChange(before, screen.draft);
  if (problem) {
    screen.statusNotice = problem;
    return;
  }
  screen.isSaving = true;
  const isShown = whileShown(tui, screen);
  void tui.client.call('contracts.amend', { contractId, instruction, add, reword, dropIds }).then(async () => {
    const fresh = await loadResourceInspector(tui, 'work');
    list.items = fresh.items;
    if (isShown()) backToList(tui, actions, screen, 'Changed the contract. It has new rounds.');
  }).catch((err: unknown) => {
    screen.isSaving = false;
    screen.statusNotice = words(err);
    if (isShown()) actions.renderNow();
  });
}

function run(tui: TuiSessionState, actions: Actions, screen: ContractChangeScreen): void {
  if (screen.isLaunching) return;
  const { contractId, candidates, drivers } = screen;
  screen.isLaunching = true;
  const isShown = whileShown(tui, screen);
  const end = (notice: string): void => {
    screen.isLaunching = false;
    screen.statusNotice = notice;
    if (isShown()) actions.renderNow();
  };
  void tui.client.call('contracts.run', { contractId, candidates: contractCandidates(candidates, drivers) }).then(
    () => end(`Launched Best-of-${candidates} contract run`),
    (err: unknown) => end(words(err)),
  );
}

const after = <T>(all: readonly T[], now: T): T => all[(all.indexOf(now) + 1) % all.length] ?? now;

/** Esc: out of the line that is typed in, then back to the list. */
export function leaveContractChange(tui: TuiSessionState, actions: Actions, screen: ContractChangeScreen): void {
  const { editor } = screen;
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
    backToList(tui, actions, screen);
  }
}

export function typeInContractChange(actions: Actions, screen: ContractChangeScreen, text: string): void {
  if (!screen.editor) return;
  screen.editor.text += text;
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
    } else if (ev.name === 'backspace') {
      editor.text = deleteLastCodePoint(editor.text);
    } else if (ev.ctrl && ev.name === 'u') {
      editor.text = '';
    } else if (ev.char && !ev.ctrl && !ev.alt) {
      typeInContractChange(actions, screen, ev.char);
      return;
    } else {
      return;
    }
    screen.isLeaving = false;
    screen.statusNotice = undefined;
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
    } else if (chosen.startsWith('attempt:')) screen.statusNotice = screen.attempts.find(({ id }) => chosen === `attempt:${id}`)?.summary;
    else screen.editor = { at: criterion ? selected : screen.draft.length, before: criterion?.text ?? '', text: criterion?.text ?? '' };
  } else if (((ev.ctrl && ev.name === 'd') || ev.name === 'delete') && criterion) {
    screen.draft = criterion.id
      ? screen.draft.map((one, idx) => (idx === selected ? { ...one, isDropped: !one.isDropped } : one))
      : screen.draft.filter((_, idx) => idx !== selected);
  }
  actions.renderNow();
}

export function clickContractChange(tui: TuiSessionState, actions: Actions, screen: ContractChangeScreen, hitId: string): void {
  const at = hitId.startsWith('paccount:') ? Number.parseInt(hitId.slice('paccount:'.length), 10) : Number.NaN;
  if (screen.editor || !Number.isInteger(at)) return;
  screen.selectedIndex = at;
  handleContractChangeKey(tui, actions, screen, { kind: 'key', name: 'return' }, 'choose');
}
