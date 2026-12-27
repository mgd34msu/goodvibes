/** The thread that deletes old decisions: it waits for the disk again and again, and no conversation may wait with it. */
import { SqliteDecisionLog } from './sqlite.ts';

export interface ForgetJob {
  /** Where the log is stored. */
  readonly path: string;
  /** What was recorded before this time goes. */
  readonly before: string;
  /** What was recorded before this one was gone through earlier. */
  readonly from: string;
}

export type ForgetReply = { readonly isDone: boolean } | { readonly error: string };

declare const self: {
  onmessage: ((event: MessageEvent<ForgetJob | 'stop'>) => void) | null;
  postMessage(reply: ForgetReply): void;
};

/** For each part of the time at work, so many without it. A decision that is made meanwhile finds the log free. */
const RESTS = 4;
let isStopped = false;

async function forget({ path, before, from }: ForgetJob): Promise<boolean> {
  using log = new SqliteDecisionLog(path);
  const work = log.forget(before, from);
  for (;;) {
    const begun = performance.now();
    if (work.next().done) return true;
    const took = performance.now() - begun;
    await new Promise((resolve) => { setTimeout(resolve, took * RESTS); });
    if (isStopped) return false;
  }
}

self.onmessage = ({ data }) => {
  if (data === 'stop') {
    isStopped = true;
    return;
  }
  forget(data).then(
    (isDone) => self.postMessage({ isDone }),
    (err: unknown) => self.postMessage({ error: err instanceof Error ? err.message : String(err) }),
  );
};
