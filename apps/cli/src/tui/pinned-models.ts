/** The pinned models and those chosen last in the open list of models. The service keeps them for every app. */
import { notPinned, pinModel, withPin, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { PinnedModels } from '@goodvibes/contracts';
import { placeModels, resolveModelWorkspaceView, type ModelCatalogEntry, type ModelWorkspaceFlatEntry } from './modals/model-workspace.ts';
import { failure } from './modals/notice.ts';
import type { PickerItem } from './palette.ts';
import type { ActiveWorkspaceModal, TuiSessionActions, TuiSessionState } from './tui-state.ts';

export type ModelsModal = Extract<ActiveWorkspaceModal, { kind: 'model' }>;
type Actions = Pick<TuiSessionActions, 'renderNow'>;

/** Nothing where this connection may not see them, or the service has none. */
export const readPinnedModels = (client: Pick<GoodVibesClient, 'call'>): Promise<PinnedModels | undefined> =>
  client.call<Partial<PinnedModels>>('models.pinned', {}).then(
    ({ pinned, recent }) => (pinned && recent ? { pinned, recent } : undefined),
    () => undefined,
  );

const rowId = (row: ModelWorkspaceFlatEntry | undefined): string =>
  (row === undefined ? '' : row.kind === 'provider' ? row.provider.id : `model:${row.model.id}`);

/** Shows other models or other places in the open list. The selection stays on its row. */
export function showModels(
  wm: ModelsModal,
  { models = wm.models, places = wm.places }: { readonly models?: readonly ModelCatalogEntry[]; readonly places?: PinnedModels | undefined },
): void {
  const selected = rowId(resolveModelWorkspaceView(wm).flat[wm.selectedIndex]);
  wm.places = places;
  wm.models = places ? placeModels(models, places) : models;
  const { flat } = resolveModelWorkspaceView(wm);
  const at = flat.findIndex((row) => rowId(row) === selected);
  wm.selectedIndex = at >= 0 ? at : Math.max(0, Math.min(wm.selectedIndex, flat.length - 1));
}

/** The same for the picker of a session without windows. */
export function pinnedFirst(items: readonly PickerItem[], { pinned, recent }: PinnedModels): PickerItem[] {
  const known = new Map(items.map((item) => [item.id, item]));
  const above = new Map<string, PickerItem>();
  for (const [category, ids] of [['Pinned', pinned], ['Recent', recent]] as const) {
    for (const id of ids) {
      if (!above.has(id)) above.set(id, { ...(known.get(id) ?? { id, label: id }), category });
    }
  }
  return [...above.values(), ...items.filter(({ id }) => !above.has(id))];
}

/** They were changed in one of the apps. */
export async function followPinnedModels(tui: TuiSessionState, actions: Actions): Promise<void> {
  const { activeWorkspaceModal: wm } = tui;
  if (wm?.kind !== 'model') return;
  const places = await readPinnedModels(tui.client);
  if (tui.closed || tui.activeWorkspaceModal !== wm || !places) return;
  showModels(wm, { places });
  actions.renderNow();
}

/** Pins the selected model, or takes it down. */
export function togglePin(tui: TuiSessionState, actions: Actions, wm: ModelsModal): void {
  const row = resolveModelWorkspaceView(wm).flat[wm.selectedIndex];
  const { places } = wm;
  if (row?.kind !== 'model' || !places) return;
  const { id, pinRank } = row.model;
  const isPinned = pinRank === undefined;
  wm.statusNotice = undefined;
  showModels(wm, { places: withPin(places, id, isPinned) });
  actions.renderNow();
  void pinModel(tui.client, id, isPinned).catch((err: unknown) => {
    if (tui.closed || tui.activeWorkspaceModal !== wm) return;
    wm.statusNotice = failure(err, notPinned(id, isPinned));
    showModels(wm, { places });
    actions.renderNow();
  });
}
