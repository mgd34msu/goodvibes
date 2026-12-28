/** Reads one long script of code mode in a thread of its own, while the conversations go on. */
import type { FromScriptThread } from '../script-thread.ts';
import { transpileCodemodeTypeScript } from './transpile.ts';

declare const self: {
  onmessage: ((event: MessageEvent<string>) => void) | null;
  postMessage(answer: FromScriptThread<string>): void;
};

self.onmessage = ({ data }) => {
  try {
    self.postMessage({ answer: transpileCodemodeTypeScript(data) });
  } catch (err) {
    self.postMessage({ problem: err instanceof Error ? err.message : String(err) });
  }
  // The syntax trees take up megabytes that Bun does not know of, so that it would collect them much later. Nobody waits now.
  Bun.gc(true);
};
