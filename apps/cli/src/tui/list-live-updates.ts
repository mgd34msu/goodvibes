/** Shows in the open list what the agent, another app or the service itself changed in it. */
import type { ClientRuntimeState } from '@goodvibes/client-runtime';
import type { ChangingList } from '@goodvibes/contracts';
import type { ResourceInspectorModalKind } from '../commands.ts';
import { EntryScreen } from './entry-screen.ts';
import { HookScreen } from './hook-screen.ts';
import { reloadList, type InspectorModal } from './modal-keys/inspector-items.ts';
import { TemplateScreen } from './template-screen.ts';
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

/** The lists that are being read, and whether something changed since that began. */
const underWay = new WeakMap<InspectorModal, { isDue: boolean }>();

/** The list that is open, also below a page of one of its entries. */
function openList({ activeWorkspaceModal: open }: TuiSessionState): InspectorModal | undefined {
  if (open?.kind === 'inspector') return open;
  return open instanceof HookScreen || open instanceof EntryScreen || open instanceof WorkflowScreen || open instanceof TemplateScreen ? open.list : undefined;
}

function hasChanged(kind: ResourceInspectorModalKind, sessionId: string, now: ClientRuntimeState, before: ClientRuntimeState): boolean {
  if (kind === 'checkpoints') return now.checkpointsBySession[sessionId] !== before.checkpointsBySession[sessionId];
  const changes = CHANGES[kind];
  if ((changes || kind === 'browser') && now.listChanges?.modules !== before.listChanges?.modules) return true;
  return changes !== undefined && now.listChanges?.[changes] !== before.listChanges?.[changes];
}

export function followList(
  tui: TuiSessionState,
  { renderNow }: Pick<TuiSessionActions, 'renderNow'>,
  now: ClientRuntimeState,
  before: ClientRuntimeState,
): void {
  if (now.listChanges === before.listChanges && now.checkpointsBySession === before.checkpointsBySession) return;
  const list = openList(tui);
  if (!list || !hasChanged(list.resourceKind, tui.activeSessionId, now, before)) return;
  const running = underWay.get(list);
  if (running) running.isDue = true;
  else void readAgain(tui, renderNow, list);
}

/** Once at a time, so that a long list is also shown while it goes on changing. */
async function readAgain(tui: TuiSessionState, renderNow: () => void, list: InspectorModal): Promise<void> {
  const reading = { isDue: true };
  underWay.set(list, reading);
  const isShown = (): boolean => !tui.closed && openList(tui) === list;
  while (reading.isDue && isShown()) {
    reading.isDue = false;
    if (await reloadList(tui, list, isShown)) renderNow();
  }
  underWay.delete(list);
}
