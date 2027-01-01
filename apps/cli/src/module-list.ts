/** What is printed as text about modules. */
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { failedModuleText, isSwitchedOn } from '@goodvibes/contracts/module-start-failures';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

/** An entry of `modules.list`. */
export interface ListedModule {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly builtIn?: boolean | undefined;
  readonly bootError?: string | undefined;
}

export function moduleMark(listed: ListedModule): string {
  return isSwitchedOn(listed) ? '[on ]' : '[off]';
}

/** Its name, and why it does not start. */
export function moduleText({ name, bootError }: ListedModule): string {
  return sanitizeDisplayText(bootError === undefined ? name : `${name} (does not start: ${bootError})`);
}

/** Writes a line for every module that does not start, now and later. Gives a function that ends this. */
export function noteFailedModules(client: Pick<GoodVibesClient, 'getState' | 'subscribeState'>, write: (text: string) => void): () => void {
  let noted: readonly string[] = [];
  const note = ({ failedModules = [] }: Pick<ClientRuntimeState, 'failedModules'>): void => {
    const lines = failedModules.map((failed) => `${sanitizeDisplayText(failedModuleText(failed))}\nSee /modules.\n`);
    const added = lines.filter((line) => !noted.includes(line));
    noted = lines;
    if (added.length > 0) write(added.join(''));
  };
  note(client.getState());
  return client.subscribeState(note);
}
