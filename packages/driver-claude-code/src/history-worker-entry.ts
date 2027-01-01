/**
 * Reads the stored conversations of Claude Code with Anthropic's Agent SDK, in a thread of its own: a
 * long one is hundreds of megabytes, and the SDK takes Claude Code's folder from its environment only.
 */
import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import type { AddedMessages, StoredConversation, StoredConversationPage } from '@goodvibes/driver-core';
import { inBackground } from '@goodvibes/sandbox/worker-thread-state';
import type { ClaudeAdditionsQuestion } from './stored-conversation.ts';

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
  /** What the user added to one of GoodVibes in a terminal; the messages come in the same way. */
  readonly added: { readonly ask: ClaudeAdditionsQuestion; readonly answer: Omit<AddedMessages, 'messages'> };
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
  if (request.kind === 'messages') return inBackground(() => getSessionMessages(request.sessionId, { dir: request.cwd }));
  const { listClaudeConversations, readClaudeAdditions, readClaudeConversation } = await inBackground(() => import('./stored-conversation.ts'));
  if (request.kind === 'list') return inBackground(() => listClaudeConversations(request));
  const { messages, ...about } = await inBackground(async () => (
    request.kind === 'added' ? readClaudeAdditions(request) : readClaudeConversation(request.sessionId, request.cwd)
  ));
  await handOver(messages);
  return about;
}

self.onmessage = ({ data }) => {
  void answerTo(data).then(
    (answer) => self.postMessage({ answer }),
    (err: unknown) => self.postMessage({ error: err instanceof Error ? err.message : String(err) }),
  );
};
