/** The thread of the usage history: reading many thousand files must not hold up the conversations. */
import { UsageEngine } from './engine.ts';

/** What can be asked of the thread. */
export type UsageCalls = Pick<UsageEngine,
  'usePrices' | 'prices' | 'notedUpTo' | 'addNoted' | 'startReading' | 'readingEnded' | 'readNow' | 'history' | 'days' | 'conversation'>;

export type UsageMessage =
  | { readonly open: string }
  | { readonly id: number; readonly call: keyof UsageCalls; readonly args: unknown[] };

export type UsageReply = { readonly id: number } & ({ readonly result: unknown } | { readonly error: string });

declare const self: {
  onmessage: ((event: MessageEvent<UsageMessage>) => void) | null;
  postMessage(reply: UsageReply): void;
};

let path = '';
let engine: UsageEngine | undefined;

self.onmessage = async ({ data }) => {
  if ('open' in data) {
    path = data.open;
    return;
  }
  const { id, call, args } = data;
  try {
    engine ??= new UsageEngine(path);
    const act = engine[call] as (...args: unknown[]) => unknown;
    self.postMessage({ id, result: await act.apply(engine, args) });
  } catch (err) {
    self.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
  }
};
