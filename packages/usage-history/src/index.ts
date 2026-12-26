/** What the agent programs and GoodVibes' own agent have used over time, kept in a database of its own. */
import { existsSync } from 'node:fs';
import type { PriceList } from '@goodvibes/driver-core/price-list';
import type { OwnPrice } from '@goodvibes/contracts/usage';
import { endThread, startThread } from '@goodvibes/sandbox';
import type { UsageCalls, UsageMessage, UsageReply } from './usage-worker-entry.ts';

export type { UsageEntry } from './entry.ts';
export type { HistoryQuestion, NotedEntry, StoredHistory } from './engine.ts';
export type { ProgramFolders } from './reading.ts';
export { openUsageDatabase, USAGE_HISTORY_MIGRATIONS, USAGE_HISTORY_MIGRATIONS_NAMESPACE } from './store.ts';

const BUNDLED_WORKER = '/$bunfs/root/packages/usage-history/src/usage-worker-entry.js';

function workerFile(): string | URL {
  return import.meta.url.includes('/$bunfs/') && existsSync(BUNDLED_WORKER)
    ? BUNDLED_WORKER
    : new URL('./usage-worker-entry.ts', import.meta.url);
}

/** After this long without a question the thread and its memory are given back. */
const IDLE_MS = 60_000;
const IN_MEMORY = ':memory:';

interface Asked {
  readonly resolve: (result: never) => void;
  readonly reject: (err: Error) => void;
}

interface Prices {
  readonly own: readonly OwnPrice[];
  readonly list: PriceList | undefined;
}

/** Runs the usage history in a thread of its own, while somebody needs it. */
export class UsageHistoryThread {
  private worker: Worker | undefined;
  private readonly asked = new Map<number, Asked>();
  private newest = 0;
  private prices: Prices = { own: [], list: undefined };
  private idle: ReturnType<typeof setTimeout> | undefined;
  private isClosed = false;

  constructor(private readonly path: string) {}

  /** The prices to work with from now on. */
  usePrices(own: readonly OwnPrice[], list: PriceList | undefined): void {
    if (own === this.prices.own && list === this.prices.list) return;
    this.prices = { own, list };
    if (this.worker) void this.post('usePrices', [own, list]).catch(() => {});
  }

  ask<Name extends Exclude<keyof UsageCalls, 'usePrices'>>(
    call: Name,
    ...args: Parameters<UsageCalls[Name]>
  ): Promise<Awaited<ReturnType<UsageCalls[Name]>>> {
    if (this.isClosed) return Promise.reject(new Error('The usage history is closed'));
    this.start();
    return this.post(call, args);
  }

  private start(): void {
    if (this.worker) return;
    const worker = startThread(workerFile());
    worker.onmessage = ({ data }: MessageEvent<UsageReply>) => {
      const asked = this.asked.get(data.id);
      this.asked.delete(data.id);
      if ('error' in data) asked?.reject(new Error(data.error));
      else asked?.resolve(data.result as never);
      this.rest();
    };
    worker.onerror = (event) => {
      if (this.worker === worker) this.stop(event.message || 'The usage history stopped');
    };
    this.worker = worker;
    worker.postMessage({ open: this.path } satisfies UsageMessage);
    void this.post('usePrices', [this.prices.own, this.prices.list]).catch(() => {});
  }

  private post<Name extends keyof UsageCalls>(
    call: Name,
    args: Parameters<UsageCalls[Name]>,
  ): Promise<Awaited<ReturnType<UsageCalls[Name]>>> {
    clearTimeout(this.idle);
    this.newest += 1;
    const id = this.newest;
    return new Promise((resolve, reject) => {
      this.asked.set(id, { resolve, reject });
      this.worker?.postMessage({ id, call, args } satisfies UsageMessage);
    });
  }

  private rest(): void {
    if (this.asked.size > 0 || this.path === IN_MEMORY) return;
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop('The usage history was closed'), IDLE_MS);
    this.idle.unref();
  }

  private stop(reason: string): void {
    clearTimeout(this.idle);
    if (this.worker) endThread(this.worker);
    this.worker = undefined;
    const asked = [...this.asked.values()];
    this.asked.clear();
    for (const { reject } of asked) reject(new Error(reason));
  }

  close(): void {
    this.isClosed = true;
    this.stop('The usage history was closed');
  }
}
