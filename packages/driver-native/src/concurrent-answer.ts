/**
 * A step of the work during which the user can talk to the model: while it thinks, or writes a file, a second request answers
 * what the user writes, from the same conversation. The step goes on meanwhile and shows its own words after that answer.
 * A text that is being written is written to its end first, and the message is read right after it.
 */
import { WishKeeper, type ModelCallbacks } from './reply-constraints.ts';
import type { MessageIn, WorkBeside } from './concurrent-work.ts';
import type { ConversationMessage, ParsedLlmResponse } from './wire-shared.ts';

/** With this at its end an answer gives up the step that is under way. It is not shown. */
const GIVE_UP = '[give up this step]';

const NOTE = '[The user wrote this while you are at work, and the step you are at goes on while you answer. Answer in a sentence or two; when the user asks how far you are, say it. '
  + 'You can\'t use a tool in this answer: what has to be done for the message, you do right after the step, so only say that you will. '
  + `When the message makes the step pointless, end your answer with ${GIVE_UP}, and the step is dropped at once.]`;

export interface TalkDuringStep {
  readonly beside: WorkBeside;
  readonly signal: AbortSignal;
  /** Sends the request of the step once more, with these messages after it. */
  readonly ask: (more: readonly ConversationMessage[], onDelta: (delta: string) => void, signal: AbortSignal) => Promise<unknown>;
  /** The model has read the messages: its answer stands below them. */
  readonly onRead: () => void;
  readonly write: (text: string) => void;
  /** The whole answer, before anything else of the step is shown. */
  readonly onAnswered: (text: string) => void;
  /** The answer broke off after this text. */
  readonly onBrokenOff: (text: string, error: unknown) => void;
}

interface AnswerUnderWay {
  readonly dropped: AbortController;
  ended: Promise<void>;
  isSpeaking: boolean;
}

/** What a step came to; without an answer when it was given up, or cut off for a message. */
export async function stepWithTalk(
  { beside, signal, ask, onRead, write, onAnswered, onBrokenOff }: TalkDuringStep,
  shown: ModelCallbacks,
  step: (callbacks: ModelCallbacks, signal: AbortSignal) => Promise<ParsedLlmResponse>,
): Promise<ParsedLlmResponse | undefined> {
  const cut = new AbortController();
  /** Whether the step writes a text now. Nobody is interrupted in the middle of a sentence. */
  let isWriting = false;
  let isOver = false;
  /** What the step says while an answer is being written. */
  const held: Array<() => void> = [];
  let answer: AnswerUnderWay | undefined;
  /** The messages that could not be answered during this step. */
  const left = new Set<string>();

  const say = (what: () => void): void => {
    if (answer?.isSpeaking) held.push(what);
    else what();
  };
  /** An answer that has not begun yet is not waited for. */
  const dropSilent = (): void => {
    if (!answer || answer.isSpeaking) return;
    answer.dropped.abort();
    answer = undefined;
  };

  const answerNow = async (messages: readonly MessageIn[], now: AnswerUnderWay): Promise<void> => {
    const keeper = new WishKeeper({ stop: [GIVE_UP] });
    let said = '';
    const speak = (text: string): void => {
      if (now.dropped.signal.aborted || !text || (!now.isSpeaking && !text.trim())) return;
      if (!now.isSpeaking) {
        now.isSpeaking = true;
        onRead();
      }
      said += text;
      write(text);
    };
    let failure: { readonly error: unknown } | undefined;
    try {
      await ask(beside.conversation(NOTE), (delta) => { speak(keeper.pass(delta)); }, AbortSignal.any([signal, now.dropped.signal]));
      speak(keeper.rest());
    } catch (error) {
      if (!signal.aborted && !keeper.end) failure = { error };
    }
    if (said && !failure) {
      beside.answer(messages, said);
      onAnswered(said);
    } else if (!now.dropped.signal.aborted) {
      // The next step reads the message.
      for (const { id } of messages) left.add(id);
      if (said && failure) onBrokenOff(said, failure.error);
    }
    if (keeper.end) cut.abort();
  };

  const look = (): void => {
    if (answer || isWriting || isOver || cut.signal.aborted || signal.aborted) return;
    const messages = beside.unanswered();
    if (messages.every(({ id }) => left.has(id))) return;
    const begun: AnswerUnderWay = { dropped: new AbortController(), ended: Promise.resolve(), isSpeaking: false };
    answer = begun;
    begun.ended = answerNow(messages, begun).finally(() => {
      if (answer !== begun) return;
      answer = undefined;
      if (cut.signal.aborted) return;
      for (const what of held.splice(0)) what();
      look();
    });
  };

  beside.onMessage = ({ endsText }) => {
    if (isWriting && endsText) cut.abort();
    else look();
  };
  try {
    const running = step({
      onDelta: (delta) => {
        if (delta) {
          isWriting = true;
          dropSilent();
        }
        say(() => shown.onDelta(delta));
      },
      onThinkingDelta: shown.onThinkingDelta && ((delta) => {
        if (delta) isWriting = false;
        say(() => shown.onThinkingDelta?.(delta));
        look();
      }),
      onCallBegun: () => {
        isWriting = false;
        look();
      },
    }, AbortSignal.any([signal, cut.signal]));
    look();
    return await running;
  } catch (err) {
    if (!cut.signal.aborted || signal.aborted) throw err;
    return undefined;
  } finally {
    isOver = true;
    beside.onMessage = undefined;
    dropSilent();
    await answer?.ended;
  }
}
