/** What the command line asks of a module, which can be switched off. */
import { isUnknownMethod, type GoodVibesClient } from '@goodvibes/client-runtime';
import { failedModuleText } from '@goodvibes/contracts/module-start-failures';
import type { ListedModule } from './module-list.ts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

type Client = Pick<GoodVibesClient, 'call'>;

async function listedModule(client: Client, moduleId: string): Promise<ListedModule | undefined> {
  const { modules } = await client.call<{ readonly modules?: readonly ListedModule[] }>('modules.list', {});
  return modules?.find(({ id }) => id === moduleId);
}

/** Asks a module for something. One that is off stays off, and the error says how it is switched on. */
export async function askModule<T>(client: Client, moduleId: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
  try {
    return await client.call<T>(method, params);
  } catch (err) {
    if (!isUnknownMethod(err)) throw err;
    const { name, bootError } = await listedModule(client, moduleId).catch(() => undefined) ?? {};
    throw new Error(name !== undefined && bootError !== undefined
      ? `${failedModuleText({ name, reason: bootError })}\nThis tries it once more: goodvibes modules enable ${moduleId}`
      : `The module "${moduleId}" is switched off. This switches it on: goodvibes modules enable ${moduleId}`);
  }
}

/**
 * Does something that needs a module, with `act`. A module that is off is switched on for that, and `say` is told of it. It is
 * off again when nothing came of it.
 */
export async function doWithModule<T>(client: Client, moduleId: string, say: (line: string) => void, act: () => Promise<T>): Promise<T> {
  try {
    return await act();
  } catch (err) {
    if (!isUnknownMethod(err)) throw err;
  }
  const before = await listedModule(client, moduleId);
  await client.call('modules.setEnabled', { moduleId, enabled: true });
  // One that the person has on and that did not start is no news, and stays as they have it.
  const sayIsOn = (): void => {
    if (before?.bootError === undefined) say(`${sanitizeDisplayText(before?.name ?? moduleId)} was switched off and is on now. This switches it off again: goodvibes modules disable ${moduleId}\n`);
  };
  let done: T;
  try {
    done = await act();
  } catch (err) {
    if (before?.bootError === undefined) await client.call('modules.setEnabled', { moduleId, enabled: false }).catch(sayIsOn);
    throw err;
  }
  sayIsOn();
  return done;
}
