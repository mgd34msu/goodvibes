/** Shows in the open list what the agent, another app or the service itself changed in it. */
import type { ClientRuntimeState } from '@goodvibes/client-runtime';
import type { ChangingList } from '@goodvibes/contracts';
import type { ResourceInspectorModalKind } from '../commands.ts';
import { HookScreen } from './hook-screen.ts';
import { reloadList, type InspectorModal } from './modal-keys/inspector-items.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';
import { WorkflowScreen } from './workflow-screen.ts';

/** The other lists are told of in their own way, or show nothing of a module. */
const CHANGES: Partial<Record<ResourceInspectorModalKind, ChangingList>> = {
  memory: 'memory',
  knowledge: 'knowledge',
  skills: 'skills',
  hooks: 'hooks',
  workflows: 'workflows',
  templates: 'templates',
};

/** The list a page was opened from. */
const listBehind = (open: TuiSessionState['activeWorkspaceModal']): InspectorModal | undefined =>
  (open instanceof HookScreen || open instanceof WorkflowScreen ? open.list : undefined);

/** The lists that are being read, and whether something changed since that began. */
const underWay = new WeakMap<InspectorModal, { isDue: boolean }>();

export function followList(
  tui: TuiSessionState,
  { renderNow }: Pick<TuiSessionActions, 'renderNow'>,
  now: ClientRuntimeState,
  before: ClientRuntimeState,
): void {
  if (now.listChanges === before.listChanges) return;
  const open = tui.activeWorkspaceModal;
  const list = open?.kind === 'inspector' ? open : listBehind(open);
  const changes = list && CHANGES[list.resourceKind];
  if (!list || !changes || now.listChanges?.[changes] === before.listChanges?.[changes]) return;
  const running = underWay.get(list);
  if (running) running.isDue = true;
  else void readAgain(tui, renderNow, list);
}

/** Once at a time, so that a long list is also shown while it goes on changing. */
async function readAgain(tui: TuiSessionState, renderNow: () => void, list: InspectorModal): Promise<void> {
  const reading = { isDue: true };
  underWay.set(list, reading);
  const isShown = (): boolean => {
    const { activeWorkspaceModal: open } = tui;
    return !tui.closed && (open === list || listBehind(open) === list);
  };
  while (reading.isDue && isShown()) {
    reading.isDue = false;
    if (await reloadList(tui, list, isShown)) renderNow();
  }
  underWay.delete(list);
}
