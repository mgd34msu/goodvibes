/** The history and the bookmarks of the browsers on this computer, however large they are and also while the browser is open. */
import { existsSync } from 'node:fs';
import { KeptThread } from '@goodvibes/sandbox';
import type { DomainsQuestion, HistoryAnswer, HistoryPart, PackedDomains, PartQuestion } from './history-worker-entry.ts';
import type { DomainPages, NotRead, PageFilter } from './pages.ts';
import type { BrowserProfile } from './profiles.ts';

export type { HistoryPart } from './history-worker-entry.ts';
export type { BrowserEntry, DomainPages, NotRead, PageFilter } from './pages.ts';
export { findBrowserProfiles, type BrowserFamily, type BrowserProfile } from './profiles.ts';

const BUNDLED_WORKER = '/$bunfs/root/packages/browser-history/src/history-worker-entry.js';

function workerFile(): string | URL {
  return import.meta.url.includes('/$bunfs/') && existsSync(BUNDLED_WORKER)
    ? BUNDLED_WORKER
    : new URL('./history-worker-entry.ts', import.meta.url);
}

/** After this long without a question the thread and its memory are given back. */
const IDLE_MS = 60_000;
const thread = new KeptThread<PartQuestion | DomainsQuestion, HistoryAnswer>(workerFile, IDLE_MS);

/** Does not wait any longer once `signal` stops it. The thread itself reads on to the end. */
async function ask(question: PartQuestion | DomainsQuestion, signal?: AbortSignal): Promise<HistoryPart | PackedDomains> {
  signal?.throwIfAborted();
  const { promise: stopped, reject } = Promise.withResolvers<never>();
  const stop = (): void => reject(signal?.reason);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const answer = await Promise.race([thread.ask(question), stopped]);
    if ('problem' in answer) throw new Error(answer.problem);
    return answer.answer;
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

interface Reading extends PageFilter {
  /**
   * A folder that nobody else writes to, for what has to be copied. On the same disk as the folders of the browsers nothing
   * large does. Without it the folder for temporary files is taken.
   */
  readonly ownFolder?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** `limit` pages of a profile from `offset` on, the newest first. */
export async function readHistory(profile: BrowserProfile, { ownFolder, signal, offset = 0, limit, ...filter }: Reading & {
  readonly offset?: number | undefined;
  readonly limit: number;
}): Promise<HistoryPart> {
  return await ask({ asks: 'part', profile, filter, offset, limit, ownFolder }, signal) as HistoryPart;
}

export interface HistoryDomains {
  /** Some domains at a time, each unpacked when it is asked for. */
  readonly parts: Iterable<readonly DomainPages[]>;
  readonly notRead: readonly NotRead[];
}

/** The pages of all these profiles together by their domains. `newest`: only so many pages of each profile. `most`: how many of a domain are named. */
export async function readHistoryByDomain(profiles: readonly BrowserProfile[], { ownFolder, signal, newest, most, ...filter }: Reading & {
  readonly newest?: number | undefined;
  readonly most: number;
}): Promise<HistoryDomains> {
  const { packed, notRead } = await ask({ asks: 'domains', profiles, filter, newest, most, ownFolder }, signal) as PackedDomains;
  const unpacked = function* (): Generator<readonly DomainPages[]> {
    for (const some of packed) yield JSON.parse(new TextDecoder().decode(some)) as readonly DomainPages[];
  };
  return { parts: unpacked(), notRead };
}

/** What to say about a profile whose history or bookmarks couldn't be read. */
export const notReadText = (notRead: readonly NotRead[]): string =>
  notRead.map(({ path, reason }) => `${path} couldn't be read: ${reason.replace(/\.$/, '')}.`).join('\n');
