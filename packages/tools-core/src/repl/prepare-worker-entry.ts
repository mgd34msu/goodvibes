/** Prepares one script or query for the REPL in a thread of its own, while the conversations go on. */
import type { FromScriptThread } from '../script-thread.ts';
import { prepareCode, type PreparedCode, type ReplCode } from './prepare.ts';

declare const self: {
  onmessage: ((event: MessageEvent<ReplCode>) => void) | null;
  postMessage(answer: FromScriptThread<PreparedCode>): void;
};

self.onmessage = async ({ data }) => {
  try {
    self.postMessage({ answer: await prepareCode(data) });
  } catch (err) {
    self.postMessage({ problem: err instanceof Error ? err.message : String(err) });
  }
  // The syntax trees take up megabytes that Bun does not know of, so that it would collect them much later. Nobody waits now.
  if (data.runtime !== 'graphql') Bun.gc(true);
};
