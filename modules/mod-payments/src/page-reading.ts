/** Reads the pages of shops in a thread. */
import { existsSync } from 'node:fs';
import { KeptThread } from '@goodvibes/sandbox';
import type { PageQuestion, PageReaders } from './page-worker-entry.ts';

const BUNDLED_WORKER = '/$bunfs/root/modules/mod-payments/src/page-worker-entry.js';

function workerFile(): string | URL {
  return import.meta.url.includes('/$bunfs/') && existsSync(BUNDLED_WORKER)
    ? BUNDLED_WORKER
    : new URL('./page-worker-entry.ts', import.meta.url);
}

/** After this long without a page the thread and its memory are given back. */
const IDLE_MS = 60_000;
const thread = new KeptThread<PageQuestion, unknown>(workerFile, IDLE_MS);

/** Fails when the thread fails. */
export async function readPage<K extends keyof PageReaders>(reader: K, ...about: Parameters<PageReaders[K]>): Promise<ReturnType<PageReaders[K]>> {
  return await thread.ask({ reader, about } as PageQuestion) as ReturnType<PageReaders[K]>;
}
