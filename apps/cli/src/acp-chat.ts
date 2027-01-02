import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { AcpReply, type AcpChatOfReply, type AcpEditor, type AcpOutcome } from './acp-reply.ts';

interface QuestionInChat {
  readonly take: (line: string) => void;
  /** Over once its card has all its answers and GoodVibes has them. */
  readonly answered: Promise<void>;
}

/**
 * A chat of GoodVibes in an editor. An editor can send its next message only once the one before has ended. So a question that is
 * to be answered in the chat ends its message, and what the editor has not got by then comes with the next one.
 */
export class AcpChat implements AcpChatOfReply {
  editor: AcpEditor = { onDelta: () => {} };
  lastGiven: AcpReply | undefined;
  readonly cardsAsked = new Set<string>();
  private replies: readonly AcpReply[] = [];
  /** Ends the editor's message. None while the editor waits for nothing. */
  private endMessage: ((outcome: AcpOutcome) => void) | undefined;
  private nextMessage = Promise.withResolvers<void>();
  private question: QuestionInChat | undefined;
  /** Ends with the last of the questions for the chat. */
  private lastQuestion: Promise<unknown> | undefined;
  private stops = new AbortController();

  constructor(
    private readonly client: GoodVibesClient,
    private readonly sessionId: string,
  ) {}

  /** Takes a message of the editor: the answer to the question in the chat, or else one for the agent. */
  async send(content: string, editor: AcpEditor): Promise<AcpOutcome> {
    const signal = editor.extra?.signal;
    if (signal?.aborted) return { outcome: 'cancelled' };
    this.editor = editor;
    this.lastGiven = undefined;
    const ended = Promise.withResolvers<AcpOutcome>();
    this.endMessage = ended.resolve;
    const onStop = (): void => { void this.cancel(); };
    signal?.addEventListener('abort', onStop, { once: true });
    const { question, nextMessage } = this;
    this.question = undefined;
    this.nextMessage = Promise.withResolvers<void>();
    const outcome = question ? this.takeAnswer(content, question) : this.takeMessage(content);
    nextMessage.resolve();
    try {
      return await Promise.race([ended.promise, outcome]);
    } finally {
      signal?.removeEventListener('abort', onStop);
      if (this.endMessage === ended.resolve) this.endMessage = undefined;
    }
  }

  /** The message ends with the last reply that the editor doesn't have to its end yet. */
  private async takeAnswer(content: string, question: QuestionInChat): Promise<AcpOutcome> {
    const missed = this.replies.filter(({ isGiven }) => !isGiven);
    const last = missed.pop();
    for (const reply of missed) void this.giveMissed(reply);
    const end = last?.takeUp();
    end?.catch(() => {});
    question.take(content);
    await question.answered;
    return end ?? { outcome: 'completed' };
  }

  private async takeMessage(content: string): Promise<AcpOutcome> {
    // What stands in the editor from a reply before is asked again with this message, where it is seen.
    for (const reply of this.replies) if (reply.isGiven) reply.takeQuestionsBack([]);
    const missed = this.replies.filter(({ isGiven }) => !isGiven);
    const reply = new AcpReply(this.client, this.sessionId, this);
    this.replies = [...missed, reply];
    for (const before of missed) {
      const { isOver } = before;
      const given = this.giveMissed(before);
      // What was said before this message comes first. One that still works goes on beside it, and this message waits for its end.
      if (isOver) await given;
    }
    return reply.send(content);
  }

  /** Ends with the reply. Its own message has ended before, so that it failed is said in the chat. */
  private async giveMissed(reply: AcpReply): Promise<void> {
    const { editor } = this;
    const problem = await reply.takeUp().then(
      (outcome) => (outcome.outcome === 'failed' ? outcome.error : ''),
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    if (problem) editor.onDelta(`\n\n${problem}\n\n`);
  }

  async ask(text: string, answered: Promise<void>, signal: AbortSignal): Promise<string | undefined> {
    const { promise, resolve, reject } = Promise.withResolvers<string | undefined>();
    const over = promise.catch(() => {});
    const before = this.lastQuestion;
    this.lastQuestion = over;
    const question: QuestionInChat = { take: resolve, answered };
    const { signal: stopped } = this.stops;
    const onOver = (): void => resolve(undefined);
    const onStop = (): void => reject(new Error('The reply was stopped.'));
    signal.addEventListener('abort', onOver, { once: true });
    stopped.addEventListener('abort', onStop, { once: true });
    try {
      // The next message can answer only one.
      if (before) {
        await before;
        // That one was answered elsewhere, and the editor shows nothing until the next message.
        if (!this.endMessage) await Promise.race([this.nextMessage.promise, over]);
      }
      if (signal.aborted || stopped.aborted) return undefined;
      this.question = question;
      this.editor.onDelta(`\n\n${text}\n\n`);
      for (const reply of this.replies) reply.pause();
      this.endMessage?.({ outcome: 'completed' });
      this.endMessage = undefined;
      return await promise;
    } finally {
      signal.removeEventListener('abort', onOver);
      stopped.removeEventListener('abort', onStop);
      resolve(undefined);
      if (this.question === question) this.question = undefined;
      if (this.lastQuestion === over) this.lastQuestion = undefined;
    }
  }

  /** Stops what this editor sent and still waits for. Ends when GoodVibes knows it. */
  async cancel(): Promise<void> {
    if (!this.endMessage && !this.question) return;
    this.stops.abort();
    this.stops = new AbortController();
    await Promise.all(this.replies.map((reply) => reply.cancel()));
  }

  /** The editor doesn't wait any longer. */
  abort(): void {
    for (const reply of this.replies) reply.abort();
  }
}
