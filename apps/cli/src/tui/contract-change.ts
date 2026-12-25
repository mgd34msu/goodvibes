/** Changing a work contract in the terminal app: its criteria as rows to reword, drop and add. It opens from the list of contracts. */
import {
  contractChange,
  contractRounds,
  draftOfCriteria,
  unchangeableReason,
  type ChangeableContract,
  type CriterionDraft,
} from '@goodvibes/client-runtime';
import { loadResourceInspector, type ModalKeyEvent, type ModalNav } from './modal-keys/loaders.ts';
import type { AccountsEditorView, AccountsRow, AccountsView } from './modals/program-accounts.ts';
import type { ActiveWorkspaceModal, TuiSessionActions, TuiSessionState } from './tui-state.ts';
import { deleteLastCodePoint } from './width.ts';

export interface ContractChangeScreen {
  readonly kind: 'contract-change';
  /** The list it was opened from, which is shown again afterwards. */
  readonly list: Extract<ActiveWorkspaceModal, { kind: 'inspector' }>;
  readonly contractId: string;
  contract?: ChangeableContract | undefined;
  draft: CriterionDraft[];
  selectedIndex: number;
  editor?: { readonly at: number; readonly before: string; text: string } | undefined;
  /** Esc was pressed once with something changed. */
  isLeaving: boolean;
  isSaving: boolean;
  statusNotice?: string | undefined;
}

type Actions = Pick<TuiSessionActions, 'renderNow'>;

function hasChanges({ contract, draft }: ContractChangeScreen): boolean {
  return contract !== undefined && !contractChange(contract, draft).isEmpty;
}

function rowsOf({ contract, draft, isSaving }: ContractChangeScreen): AccountsRow[] {
  if (!contract || unchangeableReason(contract)) return [];
  const change = contractChange(contract, draft);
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
            { text: reason ?? `${contractRounds(contract)}. Attempts that passed are judged again by criteria that are new or reworded.`, isWarning: !reason && contract.fixRounds >= contract.maxFixRounds },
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
    kind: 'contract-change', list, contractId, draft: [], selectedIndex: 0, isLeaving: false, isSaving: false,
  };
  tui.activeWorkspaceModal = screen;
  actions.renderNow();
  const isShown = whileShown(tui, screen);
  void tui.client.call<{ contract: ChangeableContract }>('contracts.detail', { contractId }).then(
    ({ contract }) => {
      screen.contract = contract;
      screen.draft = draftOfCriteria(contract);
      if (isShown()) actions.renderNow();
    },
    (err: unknown) => {
      screen.statusNotice = words(err);
      if (isShown()) actions.renderNow();
    },
  );
}

function backToList(tui: TuiSessionState, actions: Actions, { list }: ContractChangeScreen, notice?: string): void {
  list.statusNotice = notice;
  tui.activeWorkspaceModal = list;
  actions.renderNow();
}

function save(tui: TuiSessionState, actions: Actions, screen: ContractChangeScreen): void {
  const { contract, list } = screen;
  if (!contract || screen.isSaving) return;
  const { instruction, add, reword, dropIds, problem } = contractChange(contract, screen.draft);
  if (problem) {
    screen.statusNotice = problem;
    return;
  }
  screen.isSaving = true;
  const isShown = whileShown(tui, screen);
  void tui.client.call('contracts.amend', { contractId: contract.id, instruction, add, reword, dropIds }).then(async () => {
    const fresh = await loadResourceInspector(tui, 'work');
    list.items = fresh.items;
    if (isShown()) backToList(tui, actions, screen, 'Changed the contract. It has new rounds.');
  }).catch((err: unknown) => {
    screen.isSaving = false;
    screen.statusNotice = words(err);
    if (isShown()) actions.renderNow();
  });
}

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
  const criterion = screen.draft[selected];
  screen.isLeaving = false;
  screen.statusNotice = undefined;
  if (nav === 'move-up' || ev.name === 'up' || ev.name === 'pageup' || ev.name === 'home') {
    screen.selectedIndex = Math.max(0, selected - (ev.name === 'home' ? last : ev.name === 'pageup' ? 5 : 1));
  } else if (nav === 'move-down' || ev.name === 'down' || ev.name === 'pagedown' || ev.name === 'end') {
    screen.selectedIndex = Math.min(last, selected + (ev.name === 'end' ? last : ev.name === 'pagedown' ? 5 : 1));
  } else if (screen.isSaving || rows.length === 0) {
    // Nothing to do until it is saved or loaded.
  } else if (nav === 'choose' || ev.name === 'return') {
    if (rows[selected]?.id === 'save') save(tui, actions, screen);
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
