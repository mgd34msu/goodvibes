/**
 * Reads one stored conversation of Claude Code with Anthropic's Agent SDK, in a thread of its own: a
 * long one is hundreds of megabytes, and the SDK takes Claude Code's folder from its environment only.
 */
import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk';

export interface HistoryRequest {
  readonly sessionId: string;
  readonly cwd: string;
}

export type HistoryAnswer = { readonly messages: readonly unknown[] } | { readonly error: string };

declare const self: {
  onmessage: ((event: MessageEvent<HistoryRequest>) => void) | null;
  postMessage(answer: HistoryAnswer): void;
};

self.onmessage = ({ data }) => {
  void getSessionMessages(data.sessionId, { dir: data.cwd }).then(
    (messages) => self.postMessage({ messages }),
    (err: unknown) => self.postMessage({ error: err instanceof Error ? err.message : String(err) }),
  );
};
