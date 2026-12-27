/** How much models that can think do so, in the settings and the setup: what the service has, whichever app it was chosen in. */
import { isModalInFlight } from './modal-keys/loaders.ts';
import type { TuiSessionState } from './tui-state.ts';

export const LEVEL_SETTING = 'model.reasoningEffort';
export const LEVEL_ROW = 'cycle:effort';

export const thinkingLevel = ({ client }: Pick<TuiSessionState, 'client'>): string => client.getState().reasoningEffort ?? 'medium';

/** Brings the open screen up to date. What is just being chosen there stays. */
export function showThinkingLevel(tui: TuiSessionState): void {
  const open = tui.activeWorkspaceModal;
  if (open?.kind === 'settings') {
    const at = open.entries.findIndex(({ id }) => id === LEVEL_ROW);
    const row = open.entries[at];
    if (row && !isModalInFlight(open, LEVEL_ROW)) open.entries[at] = { ...row, value: thinkingLevel(tui) };
  } else if (open?.kind === 'setup') {
    const fields = open.fieldsByTopic['provider-behaviour'];
    const at = fields.findIndex(({ id }) => id === LEVEL_SETTING);
    const field = fields[at];
    if (field && !field.dirty) fields[at] = { ...field, value: thinkingLevel(tui) };
  }
}
