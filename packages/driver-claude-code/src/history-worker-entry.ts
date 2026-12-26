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
  /** A whole conversation as GoodVibes shows it. Its messages come before the answer, in parts. */
  readonly conversation: {
    readonly ask: { readonly sessionId: string; readonly cwd: string };
    readonly answer: Omit<StoredConversation, 'messages'>;
  };
}

export type HistoryRequest = { [K in keyof HistoryQuestions]: { readonly kind: K } & HistoryQuestions[K]['ask'] }[keyof HistoryQuestions];
/** After a part, any message asks for what comes next. */
export type HistoryAnswer = { readonly answer: unknown } | { readonly part: StoredConversation['messages'] } | { readonly error: string };

/** What the other thread takes over in a few milliseconds. */
const PART_CHARS = 1024 * 1024;

declare const self: {
  onmessage: ((event: MessageEvent<HistoryRequest>) => void) | null;
  postMessage(answer: HistoryAnswer): void;
};

async function handOver(messages: StoredConversation['messages']): Promise<void> {
  for (let from = 0, to = 0; from < messages.length; from = to) {
    for (let chars = 0; to < messages.length && chars < PART_CHARS; to += 1) {
      const { content, thinking = '', outputs, attachments } = messages[to]!;
      chars += content.length + thinking.length + outputs.reduce((sum, { text }) => sum + text.length, 0);
      chars += attachments.reduce((sum, { dataBase64 = '' }) => sum + dataBase64.length, 0);
    }
    const isTaken = new Promise<void>((resolve) => { self.onmessage = () => resolve(); });
    self.postMessage({ part: messages.slice(from, to) });
    await isTaken;
  }
}

async function answerTo(request: HistoryRequest): Promise<HistoryQuestions[keyof HistoryQuestions]['answer']> {
  if (request.kind === 'messages') return getSessionMessages(request.sessionId, { dir: request.cwd });
  const { listClaudeConversations, readClaudeConversation } = await import('./stored-conversation.ts');
  if (request.kind === 'list') return listClaudeConversations(request);
  const { messages, ...about } = await readClaudeConversation(request.sessionId, request.cwd);
  await handOver(messages);
  return about;
}

/** The thread ends by itself once it listens no longer and nothing is being done for it. */
function finish(answer: HistoryAnswer): void {
  self.postMessage(answer);
  self.onmessage = null;
}

self.onmessage = ({ data }) => {
  void answerTo(data).then(
    (answer) => finish({ answer }),
    (err: unknown) => finish({ error: err instanceof Error ? err.message : String(err) }),
  );
};
