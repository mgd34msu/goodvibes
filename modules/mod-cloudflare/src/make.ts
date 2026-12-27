/**
 * Making something at Cloudflare without losing it. The answer can get lost after the work is done, when the connection
 * breaks or nothing comes for a minute. Then what was made is looked for by its name, and goes on as if the answer had come.
 */
import { CloudflareControlPlaneError, CloudflareUnansweredError } from './types.ts';

/** Whether Cloudflare may have done what it was asked for, although it did not say so. The error of a gateway leaves it open too. */
export const mayBeDone = (err: unknown): boolean =>
  err instanceof CloudflareUnansweredError
  || (err instanceof CloudflareControlPlaneError && err.status >= 500 && err.code !== 'CLOUDFLARE_REQUEST_FAILED');

/** What an error says, without what to do now, for more to follow behind a full stop. */
export const saidBy = (err: unknown): string =>
  (err instanceof CloudflareUnansweredError ? err.said : err instanceof Error ? err.message : String(err)).replace(/\.$/, '');
const unclear = (err: unknown, whatMayBe: string, whatToDo: string): CloudflareUnansweredError => {
  const said = `${saidBy(err)}. ${whatMayBe}`;
  return new CloudflareUnansweredError(`${said}. ${whatToDo}`, said);
};
const notDone = (err: unknown, whatFollows: string): CloudflareControlPlaneError =>
  new CloudflareControlPlaneError(`${saidBy(err)}. ${whatFollows}`, 'CLOUDFLARE_REQUEST_FAILED', 502);

/** For what is noted, so that nobody has to look for it. */
export const foundNextTime = (err: unknown): unknown =>
  (err instanceof CloudflareUnansweredError ? unclear(err, 'If so, GoodVibes finds it the next time', 'Try again.') : err);

/** The one that wasn't there before. When there are several, or it has another name, it isn't known whether one of them is it. */
export function onlyNew<T extends { readonly id: string; readonly name: string }>(
  rows: readonly T[], before: readonly { readonly id: string }[], name: string,
): T | undefined {
  const [found, ...others] = rows.filter((row) => !before.some(({ id }) => id === row.id));
  if (others.length > 0 || (found && found.name !== name)) throw new Error('It is not clear which one is new.');
  return found;
}

interface Making<T, F> {
  /** What it is called in an error: `tunnel home`. */
  readonly what: string;
  readonly make: () => Promise<T>;
  /** Looks for it among what wasn't there before. */
  readonly find: () => Promise<F | undefined>;
}

export async function makeOnce<T>({ what, make, find }: Making<T, T>): Promise<T> {
  try {
    return await make();
  } catch (err) {
    if (!mayBeDone(err)) throw err;
    const made = await find().catch(() => null);
    if (made) return made;
    if (made === undefined) throw notDone(err, `The ${what} was not made.`);
    throw unclear(err, `The ${what} may have been made all the same`, 'Look before you try again.');
  }
}

/** Two keys can have the same name at Cloudflare. This one is only for the new one, so that it can be found by it. */
export function freeKeyName(name: string, taken: readonly string[], nowMs: number): string {
  if (!taken.includes(name)) return name;
  const day = new Date(nowMs).toISOString().slice(0, 10);
  let free = `${name} (${day})`;
  for (let nth = 2; taken.includes(free); nth += 1) free = `${name} (${day}-${nth})`;
  return free;
}

/** Cloudflare gives out the value of a key once, with the answer. When that gets lost, the key is deleted and made anew. */
export async function makeKey<T, F extends { readonly id: string }>(
  { what, make, find, remove }: Making<T, F> & { readonly remove: (id: string) => Promise<void> },
): Promise<T> {
  for (let isAgain = false; ; isAgain = true) {
    try {
      return await make();
    } catch (err) {
      if (!mayBeDone(err)) throw err;
      const lost = await find().catch(() => null);
      if (lost === undefined) throw notDone(err, `The ${what} was not made.`);
      const isGone = lost !== null && await remove(lost.id).then(() => true, () => false);
      if (!isGone) throw unclear(err, `The ${what} may have been made all the same, but its value is lost`, 'Delete it at Cloudflare.');
      if (isAgain) throw notDone(err, `The ${what} was made, but its value got lost on the way, so it was deleted again.`);
    }
  }
}

/** Waits for a change. `note` keeps how it was before, to be set back: also when it isn't known whether the change was made. */
export async function changeNoted<T>(change: Promise<T>, note: () => void): Promise<T> {
  const changed = await change.catch((err: unknown): never => {
    if (mayBeDone(err)) note();
    throw err;
  });
  note();
  return changed;
}
