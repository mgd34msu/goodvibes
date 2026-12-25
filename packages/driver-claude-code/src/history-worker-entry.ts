/**
 * Reads the stored conversations of Claude Code with Anthropic's Agent SDK, in a thread of its own: a
 * long one is hundreds of megabytes, and the SDK takes Claude Code's folder from its environment only.
 */
import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import type { StoredConversation, StoredConversationPage } from '@goodvibes/driver-core';

/** What can be asked for, each with the form of its answer. */
export interface HistoryQuestions {
  /** The messages a conversation goes on from. */
  readonly messages: { readonly ask: { readonly sessionId: string; readonly cwd: string }; readonly answer: readonly unknown[] };
  readonly list: {
    readonly ask: { readonly cwd?: string | undefined; readonly offset: number; readonly limit: number };
    readonly answer: StoredConversationPage;
  };
  /** A whole conversation as GoodVibes shows it. */
  readonly conversation: { readonly ask: { readonly sessionId: string; readonly cwd: string }; readonly answer: StoredConversation };
}

export type HistoryRequest = { [K in keyof HistoryQuestions]: { readonly kind: K } & HistoryQuestions[K]['ask'] }[keyof HistoryQuestions];
export type HistoryAnswer = { readonly answer: unknown } | { readonly error: string };

declare const self: {
  onmessage: ((event: MessageEvent<HistoryRequest>) => void) | null;
  postMessage(answer: HistoryAnswer): void;
};

async function answerTo(request: HistoryRequest): Promise<HistoryQuestions[keyof HistoryQuestions]['answer']> {
  if (request.kind === 'messages') return getSessionMessages(request.sessionId, { dir: request.cwd });
  const { listClaudeConversations, readClaudeConversation } = await import('./stored-conversation.ts');
  return request.kind === 'list' ? listClaudeConversations(request) : readClaudeConversation(request.sessionId, request.cwd);
}

self.onmessage = ({ data }) => {
  void answerTo(data).then(
    (answer) => self.postMessage({ answer }),
    (err: unknown) => self.postMessage({ error: err instanceof Error ? err.message : String(err) }),
  );
};
