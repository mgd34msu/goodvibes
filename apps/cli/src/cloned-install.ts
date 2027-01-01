/** What the terminal says and offers in an installation that was copied. */
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { COPIED_HOME_SAID, copiedHomeText, type CopiedHome } from '@goodvibes/contracts/cloned-install';

/** What it is called in the menu. */
export const COPIED_HOME_ENTRY = 'Copied Installation';
export const COPIED_HOME_ABOUT = 'Whether what came with the copy and runs by itself does so here too';

export interface CopiedHomeChoice {
  readonly id: string;
  readonly label: string;
  readonly runsHere: boolean;
}

export const copiedHomeChoices = ({ running, stopped, isOpen }: CopiedHome): readonly CopiedHomeChoice[] => [
  ...(running.length > 0 ? [{ id: 'stop', label: 'Stop them here', runsHere: false }] : []),
  ...(isOpen ? [{ id: 'both', label: 'Let both run', runsHere: true }] : stopped.length > 0 ? [{ id: 'start', label: 'Start them here', runsHere: true }] : []),
];

/** Stands above the message box until the user has said how it should be. */
export const copiedHomeNotice = (copiedHome: CopiedHome): string =>
  `${copiedHomeText(copiedHome)} Stop them here or let both run in the menu under ${COPIED_HOME_ENTRY}.`;

/** Carries it out, and gives what is said then. */
export async function decideOnCopy(client: Pick<GoodVibesClient, 'call'>, { runsHere }: CopiedHomeChoice): Promise<string> {
  await client.call('daemon.copy.decide', { runsHere });
  return `${COPIED_HOME_SAID[runsHere ? 'run' : 'stop']}.`;
}

/** Writes the same as a line of its own, now and whenever something else is so. Gives a function that ends this. */
export function noteCopiedHome(client: Pick<GoodVibesClient, 'getState' | 'subscribeState'>, write: (text: string) => void): () => void {
  let noted = '';
  const note = ({ copiedHome }: Pick<ClientRuntimeState, 'copiedHome'>): void => {
    const text = copiedHome?.isOpen ? copiedHomeNotice(copiedHome) : '';
    if (text === noted) return;
    noted = text;
    if (text) write(`${text}\n`);
  };
  note(client.getState());
  return client.subscribeState(note);
}
