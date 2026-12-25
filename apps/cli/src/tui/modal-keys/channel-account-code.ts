import { unrefTimer } from '@goodvibes/contracts';
import { filterInspectorItems, type ResourceInspectorItem } from '../modals.ts';
import { doneNotice, failure } from '../modals/notice.ts';
import type { ActiveWorkspaceModal, TuiSessionActions, TuiSessionState } from '../tui-state.ts';
import { callAutoEnableRpc, inspectorRefreshTicketMap, isModalInFlight, loadResourceInspector, setModalInFlight } from './loaders.ts';

type InspectorModal = Extract<ActiveWorkspaceModal, { kind: 'inspector' }>;

const LOOK_EVERY_MS = 3_000;
const looking = new WeakSet<InspectorModal>();

function showItems(wm: InspectorModal, items: ResourceInspectorItem[]): void {
  wm.items = items;
  wm.selectedIndex = Math.max(0, Math.min(wm.selectedIndex, filterInspectorItems(items, wm.query).length - 1));
}

/** While a one-time code waits to be sent and the channel list is open, look whether it has arrived. */
export function followAccountCodes(tui: TuiSessionState, actions: Pick<TuiSessionActions, 'renderNow'>, wm: InspectorModal): void {
  if (wm.resourceKind !== 'channels' || looking.has(wm) || !wm.items.some((i) => i.accountCode)) return;
  looking.add(wm);
  const hostGen = tui.hostGen;
  unrefTimer(setTimeout(() => {
    looking.delete(wm);
    const isOpen = (): boolean => !tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm;
    if (!isOpen()) return;
    const ticket = inspectorRefreshTicketMap.get(wm);
    void loadResourceInspector(tui, 'channels').then((fresh) => {
      if (!isOpen()) return;
      // An empty answer is a daemon that did not reply; a refresh or a new code since then is newer than this one.
      if (fresh.items.length > 0 && inspectorRefreshTicketMap.get(wm) === ticket) {
        const added = wm.items.find((i) => {
          if (!i.accountCode) return false;
          const now = fresh.items.find((f) => f.id === i.id);
          return now !== undefined && now.status === 'ok' && !now.accountCode;
        });
        showItems(wm, fresh.items);
        if (added) wm.statusNotice = doneNotice(`Your account was added to ${added.label}`);
        actions.renderNow();
      }
      followAccountCodes(tui, actions, wm);
    });
  }, LOOK_EVERY_MS));
}

/** Enter on a channel: make a one-time code for the user's own account and show it. */
export function createAccountCode(tui: TuiSessionState, actions: TuiSessionActions, wm: InspectorModal, channel: ResourceInspectorItem): void {
  const opKey = `insp:account-code:${channel.id}`;
  if (isModalInFlight(wm, opKey)) return;
  setModalInFlight(wm, opKey, true);
  const hostGen = tui.hostGen;
  const ticket = (inspectorRefreshTicketMap.get(wm) ?? 0) + 1;
  inspectorRefreshTicketMap.set(wm, ticket);
  const isOpen = (): boolean => !tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm;
  void callAutoEnableRpc<{ code: string }>(tui, 'mod-channels', 'channels.createAccountCode', { channelId: channel.id })
    .then(async ({ code }) => {
      const fresh = await loadResourceInspector(tui, 'channels');
      if (!isOpen() || inspectorRefreshTicketMap.get(wm) !== ticket) return;
      showItems(wm, fresh.items);
      wm.statusNotice = `Send ${code} once in ${channel.label}`;
      actions.renderNow();
      followAccountCodes(tui, actions, wm);
    })
    .catch((err) => {
      if (!isOpen()) return;
      wm.statusNotice = failure(err);
      actions.renderNow();
    })
    .finally(() => {
      setModalInFlight(wm, opKey, false);
    });
}
