/** What stands in the list of an inspector: all its items, those the typed text filters, or what a search found. */
import { DATE_LANGUAGE, hookStageText, type HooksThatCannotRun, type RunningHook } from '@goodvibes/contracts';
import { filterInspectorItems, type ResourceInspectorItem } from '../modals.ts';
import { failure, isListNotLoaded } from '../modals/notice.ts';
import type { ActiveWorkspaceModal, TuiSessionActions, TuiSessionState } from '../tui-state.ts';
import { JUST_SHOWN_MS } from '../keypress-guard.ts';
import {
  callAutoEnableRpc, inspectorRefreshTicketMap, loadResourceInspector, memoryItem,
  type MemoryEntry, type ModalKeyEvent, type ModalNav, type ResourceInspectorList,
} from './loaders.ts';
import { newEntriesOf } from './list-add-rows.ts';

export type InspectorModal = Extract<ActiveWorkspaceModal, { kind: 'inspector' }>;

const NEW_SCHEDULE: ResourceInspectorItem = {
  id: 'new',
  isNew: true,
  label: 'New schedule…',
  detailLines: ['Runs what you write once at a date and time, on days of the week, every so often, or by a cron line.'],
};

const NEW_HOOK: ResourceInspectorItem = {
  id: 'new',
  isNew: true,
  label: 'New hook…',
  detailLines: ['Runs by itself before or after a tool or a reply. It can warn, refuse or ask.'],
};

const NEW_CHANNEL: ResourceInspectorItem = {
  id: 'new',
  isNew: true,
  label: 'New channel…',
  detailLines: ['Lets you write to GoodVibes from Slack, Discord, Telegram and others, or lets GoodVibes write to you there.'],
};

const NEW_TEMPLATE: ResourceInspectorItem = {
  id: 'new',
  isNew: true,
  label: 'New template…',
  detailLines: ['A message to use again. You are asked for whatever stands in double braces, such as {{name}}.'],
};

/** The last rows of the other lists. Skills and workflows are not made here. */
function newEntryRow(wm: InspectorModal): ResourceInspectorItem[] {
  return wm.isOnlyShown ? [] : Object.entries(newEntriesOf(wm.resourceKind)).map(([id, { row, about }]) => ({ id, isNew: true, label: row, detailLines: [about] }));
}

const runningHookItem = ({ id, name, stage, target, startedAt, isBackground }: RunningHook): ResourceInspectorItem => ({
  id,
  isRunning: true,
  label: name,
  desc: `began at ${new Date(startedAt).toLocaleTimeString(DATE_LANGUAGE)}`,
  right: 'running',
  status: 'warn',
  detailLines: [`${hookStageText(stage)}: ${target}`, ...(isBackground ? ['It runs in the background.'] : []), '', 'Press Enter to stop it.'],
});

const hooksOfPlugin = ({ name, why }: HooksThatCannotRun): ResourceInspectorItem => ({
  id: `cannot-run:${name}`,
  isNote: true,
  label: name,
  desc: 'hooks of a plugin',
  right: 'do not run',
  status: 'warn',
  detailLines: [why],
});

const SEARCHING = 'Searching…';
/** The most hits a daemon up to 4.4.0 gives at a time. */
const HITS_PER_CALL = 100;

/** What the search for the typed text found, once it has. */
export function foundItems(wm: InspectorModal): InspectorModal['found'] {
  return wm.found && wm.found.query === wm.query.trim() ? wm.found : undefined;
}

export function shownItems(wm: InspectorModal): readonly ResourceInspectorItem[] {
  const found = foundItems(wm);
  if (found) return [...found.items, ...newEntryRow(wm)];
  const filtered = filterInspectorItems(wm.items, wm.query);
  if (wm.resourceKind === 'schedules') return wm.isOnlyShown ? filtered : [...filtered, NEW_SCHEDULE];
  if (wm.resourceKind === 'channels') return [...filtered, NEW_CHANNEL];
  if (wm.resourceKind === 'templates') return [...filtered, NEW_TEMPLATE];
  if (wm.resourceKind === 'hooks') {
    const { runningHooks = [], hooksThatCannotRun = [], query } = wm;
    return [
      ...filterInspectorItems(runningHooks.map(runningHookItem), query),
      ...filtered,
      ...filterInspectorItems(hooksThatCannotRun.map(hooksOfPlugin), query),
      NEW_HOOK,
    ];
  }
  const query = wm.query.trim();
  if (wm.resourceKind !== 'memory' || !query) return [...filtered, ...newEntryRow(wm)];
  return [...filtered, {
    id: 'search',
    isSearch: true,
    label: `Search memories for "${query}"`,
    detailLines: ['Finds the memories that have any of these words or are similar, best match first.'],
  }, ...newEntryRow(wm)];
}

const isSame = (a: ResourceInspectorItem | undefined, b: ResourceInspectorItem | undefined): boolean => a?.id === b?.id && a?.project === b?.project;

/**
 * Changes what stands in the list. The selected item stays selected, and open if it was, as long as it is among them. A list
 * that comes late begins at its first entry like any other, not at the row that was there without it. What the person just
 * made is selected.
 */
export function keepSelected(wm: InspectorModal, change: () => void): void {
  const before = shownItems(wm)[wm.selectedIndex];
  change();
  const shown = shownItems(wm);
  const made = wm.justMade === undefined ? -1 : shown.findIndex((item) => item.id === wm.justMade);
  const at = made >= 0
    ? made
    : !wm.isTouched && (before?.isNew || before?.isSearch)
      ? shown.findIndex((item) => !item.isRunning)
      : shown.findIndex((item) => isSame(item, before));
  if (made >= 0) wm.justMade = undefined;
  if (at < 0) wm.readFrom = undefined;
  wm.selectedIndex = at < 0 ? Math.max(0, Math.min(wm.selectedIndex, shown.length - 1)) : at;
  if (before && !isSame(shown[wm.selectedIndex], before)) wm.cameUnderAt = Date.now();
}

/** To be called with each key of the list. Whether it was still meant for the item that stood under the selection before; the next one counts. */
export function isForItemBefore(wm: InspectorModal, { name, ctrl = false }: ModalKeyEvent, nav: ModalNav): boolean {
  if (ctrl && name === 'r') return false;
  const { cameUnderAt = 0 } = wm;
  wm.cameUnderAt = undefined;
  const isForItem = nav === 'choose' || name === 'return' || name === 'delete' || (nav === null && ctrl && name !== 'u');
  if (!isForItem) {
    wm.isTouched = true;
    wm.justMade = undefined;
  }
  return isForItem && Date.now() - cameUnderAt < JUST_SHOWN_MS;
}

/** Shows the items as they are now, or those of before when they could not be loaded. */
export function showItems(wm: InspectorModal, { items, subtitle, emptyMessage, primaryHint, problem }: ResourceInspectorList): void {
  if (problem !== undefined) return;
  wm.subtitle = subtitle;
  wm.emptyMessage = emptyMessage;
  wm.primaryHint = primaryHint;
  if (isListNotLoaded(wm.statusNotice)) wm.statusNotice = undefined;
  keepSelected(wm, () => {
    wm.items = items;
    if (!wm.found) return;
    const now = new Map(items.map((item) => [item.id, item]));
    const still = wm.found.items.flatMap((item) => now.get(item.id) ?? []);
    wm.found = { ...wm.found, items: still, total: wm.found.total - (wm.found.items.length - still.length) };
  });
}

/** Reads a list again. When it is being read once more by then, that counts and this answers `false`. */
export async function reloadList(tui: TuiSessionState, list: InspectorModal, isShown: () => boolean): Promise<boolean> {
  const ticket = (inspectorRefreshTicketMap.get(list) ?? 0) + 1;
  inspectorRefreshTicketMap.set(list, ticket);
  const fresh = await loadResourceInspector(tui, list.resourceKind);
  if (!isShown() || inspectorRefreshTicketMap.get(list) !== ticket) return false;
  showItems(list, fresh);
  return true;
}

const searches = new WeakMap<InspectorModal, object>();

/** Searches the memories for the typed text. The best hits are shown at once, the others follow. */
export async function searchMemories(tui: TuiSessionState, actions: Pick<TuiSessionActions, 'renderNow'>, wm: InspectorModal): Promise<void> {
  const query = wm.query.trim();
  if (!query) return;
  const search = {};
  searches.set(wm, search);
  const hostGen = tui.hostGen;
  const isWanted = (): boolean =>
    !tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && searches.get(wm) === search && wm.query.trim() === query;
  wm.statusNotice = SEARCHING;
  actions.renderNow();
  let read = 0;
  try {
    for (;;) {
      const page = await callAutoEnableRpc<{ memories: MemoryEntry[]; total?: number }>(
        tui, 'mod-memory', 'memory.search', { query, limit: HITS_PER_CALL, offset: read },
      );
      if (!isWanted()) break;
      const before = read > 0 ? wm.found?.items ?? [] : [];
      const known = new Set(before.map(({ id }) => id));
      const items = [...before, ...page.memories.map(memoryItem).filter(({ id }) => !known.has(id))];
      if (read === 0) {
        wm.selectedIndex = 0;
        wm.readFrom = undefined;
      }
      read += page.memories.length;
      // A daemon up to 4.4.0 gives no total, and only the first hits
      const isLast = page.memories.length === 0 || read >= (page.total ?? 0);
      wm.found = { query, items, total: isLast ? items.length : page.total ?? items.length };
      if (wm.statusNotice === SEARCHING) wm.statusNotice = undefined;
      actions.renderNow();
      if (isLast) return;
    }
  } catch (err) {
    if (isWanted()) wm.statusNotice = failure(err, 'Search failed');
  }
  if (searches.get(wm) === search && wm.statusNotice === SEARCHING) wm.statusNotice = undefined;
  if (!tui.closed && tui.activeWorkspaceModal === wm) actions.renderNow();
}
