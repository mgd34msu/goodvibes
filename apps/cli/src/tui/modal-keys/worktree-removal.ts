/** Removing a worktree in the Worktrees screen: first what would be lost with it, then the removal. */
import { worktreeName, type WorktreeLoss } from '@goodvibes/contracts';
import type { ResourceInspectorItem } from '../modals.ts';
import { doneNotice, failedNotice, failure } from '../modals/notice.ts';
import { sessionFolder, type TuiSessionActions, type TuiSessionState } from '../tui-state.ts';
import { showItems, shownItems, type InspectorModal } from './inspector-items.ts';
import { isModalInFlight, loadResourceInspector, MAIN_WORKTREE, setModalInFlight } from './loaders.ts';

/** The worktree whose loss stands in the open item. It goes with the next key press for it. */
const shownLoss = new WeakMap<InspectorModal, WorktreeLoss>();

export const forgetShownLoss = (wm: InspectorModal): void => {
  shownLoss.delete(wm);
};

function withLoss(item: ResourceInspectorItem, loss: WorktreeLoss): ResourceInspectorItem {
  return {
    ...item,
    detailLines: [
      ...loss.lost.length > 0
        ? ['This is only in this worktree, and is lost for good when you remove it:', ...loss.lost.map((line) => `• ${line}`)]
        : ['Nothing is lost when you remove it.'],
      ...loss.notes.length > 0 ? ['', ...loss.notes] : [],
    ],
  };
}

export async function removeWorktree(
  tui: TuiSessionState,
  actions: Pick<TuiSessionActions, 'renderNow'>,
  wm: InspectorModal,
  item: ResourceInspectorItem,
): Promise<void> {
  const opKey = `worktree:remove:${item.id}`;
  if (isModalInFlight(wm, opKey)) return;
  if (item.right === MAIN_WORKTREE) {
    wm.statusNotice = failedNotice('This is the main folder of the project. Only the other worktrees can be removed.');
    actions.renderNow();
    return;
  }
  const hostGen = tui.hostGen;
  const isShown = (): boolean => !tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm;
  const worktree = { repoRoot: sessionFolder(tui), worktreePath: item.id };
  const known = wm.readFrom === undefined ? undefined : shownLoss.get(wm);
  const confirmed = known?.path === item.id ? known : undefined;
  shownLoss.delete(wm);
  // The press that asks for what is lost doesn't remove it as well, and the one that removes it asks for no other.
  const spendAgain = tui.onePress.spend();
  setModalInFlight(wm, opKey, true);
  wm.statusNotice = confirmed ? 'Removing it…' : 'Checking what is in it…';
  actions.renderNow();
  try {
    if (confirmed) {
      await tui.client.call('git.worktree.remove', { ...worktree, confirmed: confirmed.state });
      const fresh = await loadResourceInspector(tui, 'worktrees');
      if (!isShown()) return;
      showItems(wm, fresh.problem === undefined ? fresh : { ...wm, items: wm.items.filter((one) => one.id !== item.id) });
      wm.statusNotice = doneNotice(`Removed ${worktreeName(confirmed)}`);
    } else {
      const loss = await tui.client.call<WorktreeLoss>('git.worktree.inspect', worktree);
      const isSelected = shownItems(wm)[wm.selectedIndex]?.id === item.id;
      if (!isShown() || !isSelected) return;
      showItems(wm, { ...wm, items: wm.items.map((one) => (one.id === item.id ? withLoss(one, loss) : one)) });
      shownLoss.set(wm, loss);
      wm.readFrom = 0;
      wm.statusNotice = `Press Ctrl+D again to remove it${loss.lost.length > 0 ? ' anyway' : ''} (Esc to keep it)`;
    }
  } catch (err) {
    if (isShown()) wm.statusNotice = failure(err);
  } finally {
    setModalInFlight(wm, opKey, false);
    spendAgain();
    if (isShown()) actions.renderNow();
  }
}
