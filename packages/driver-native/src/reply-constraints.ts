/** What a program asks of a whole reply: where it ends, how long and in which form it is, and how many of it there are. */
import { firstChars } from '@goodvibes/contracts';
import { inForm, type AnswerForm } from './structured-output.ts';
import type { AskedLevel } from './thinking-capabilities.ts';
import type { Sampling, WishedFields } from './sampling-options.ts';
import { deduplicateToolCallIds, isTruncatedStopReason, type ConversationMessage, type ParsedLlmResponse } from './wire-shared.ts';

export interface ReplyWishes {
  /** The reply ends before the first of these. */
  readonly stop?: readonly string[] | undefined;
  /** The most tokens of its text. What the model writes for its work with tools doesn't count: that can be long before the first word of the answer. */
  readonly longest?: number | undefined;
  readonly sampling?: Sampling | undefined;
  /** How much the model is to think for this reply, in place of what is set for the chat. */
  readonly effort?: AskedLevel | undefined;
  readonly form?: AnswerForm | undefined;
  /** How many answers there are to be. The work before the answer is done once. */
  readonly answers?: number | undefined;
}

export interface AskedAnswer {
  readonly text: string;
  /** It could have gone on. */
  readonly isCutOff: boolean;
  /** Why it is not in the form that was asked for, though it came to its end. */
  readonly wrong?: string | undefined;
}

export interface AskedReply {
  readonly wishes: ReplyWishes;
  /** Gets the answers of a reply that came to its end, the one in the chat first. */
  readonly onAnswers: (answers: readonly AskedAnswer[]) => void;
}

/** How often an answer in the wrong form is asked for again. */
export const MAX_FORM_REPAIRS = 2;

export const askForForm = (wrong: string): string =>
  `[Completion Repair] The program that asked can't read your answer: ${wrong} Write the whole answer again, as JSON and nothing else.`;

export const GO_ON_FROM_CUT = '[Completion Repair] Your previous response was truncated at the token limit. Continue seamlessly from exactly where you stopped without repeating earlier text.';

export const GO_ON_FROM_LOST = '[Completion Repair] The connection was lost in the middle of your previous response. Continue seamlessly from exactly where it stopped without repeating earlier text.';

export interface ModelCallbacks {
  readonly onDelta: (delta: string) => void;
  readonly onThinkingDelta?: ((delta: string) => void) | undefined;
  /** The model has begun to write a call of a tool. */
  readonly onCallBegun?: (() => void) | undefined;
}

type AskModel = (signal: AbortSignal, callbacks: ModelCallbacks, wished: WishedFields | undefined) => Promise<ParsedLlmResponse>;

/** Keeps one answer to where it is to end. */
export class WishKeeper {
  /** Why the answer ends here, once it does. */
  end: 'stop' | 'length' | undefined;
  /** All of the text that has gone out; only kept when a stop text or a length was asked for. */
  written = '';
  /** The tokens the text can still have. */
  left: number | undefined;
  /** Whether the last request came only as far as the model's thinking, because of the limit. It goes out once more, without one. */
  isToRepeat = false;
  /** A step of the work was longer than the text may be, so the provider is told no limit any more. */
  #isWorkLonger = false;
  /** The end of the text so far, when a stop text may begin in it. */
  #held = '';
  #before = '';
  readonly #stop: readonly string[];

  constructor(readonly wishes: ReplyWishes, left = wishes.longest) {
    this.left = left;
    this.#stop = wishes.stop ?? [];
  }

  /** What the chat says of an answer that ended for a wish. */
  get why(): string {
    return this.end === 'stop'
      ? `The program that asked wants the reply to end before ${JSON.stringify(firstChars(this.#before, 100))}, so it ends here.`
      : `The program that asked wants at most ${this.wishes.longest} tokens, so the reply ends here.`;
  }

  /** What of the next text goes out now. */
  pass(text: string): string {
    if (this.end) return '';
    let out = text;
    if (this.#stop.length > 0) {
      const all = this.#held + text;
      let found: { readonly from: number; readonly to: number } | undefined;
      for (const stop of this.#stop) {
        const from = all.indexOf(stop);
        const to = from + stop.length;
        if (from < 0 || (found && (to > found.to || (to === found.to && from > found.from)))) continue;
        found = { from, to };
        this.#before = stop;
      }
      if (found) this.end = 'stop';
      const held = found ? 0 : Math.max(0, ...this.#stop.map((stop) => beginningAtEnd(all, stop)));
      out = all.slice(0, found?.from ?? all.length - held);
      this.#held = all.slice(all.length - held);
    }
    if (this.#stop.length > 0 || this.left !== undefined) this.written += out;
    return out;
  }

  /** What was held back and turned out to be no stop text, when nothing more comes for now. */
  rest(): string {
    const out = this.#held;
    this.#held = '';
    this.written += out;
    return out;
  }

  /** Sends a request and ends it where the answer is to end. */
  async ask(signal: AbortSignal, callbacks: ModelCallbacks, request: AskModel): Promise<ParsedLlmResponse> {
    const { left } = this;
    const { sampling } = this.wishes;
    if (left === undefined && this.#stop.length === 0) return request(signal, callbacks, sampling);
    const over = new AbortController();
    const told = this.#isWorkLonger ? undefined : left;
    let taken: number | undefined;
    let chars = 0;
    const onDelta = (piece: string): void => {
      if (this.#isOver()) return;
      // When the provider knows of no limit, the tokens are estimated here.
      const part = firstChars(piece, left === undefined || taken !== undefined ? Infinity : left * 4 - chars);
      chars += part.length;
      if (part) callbacks.onDelta(part);
      if (part.length < piece.length && !this.#isOver()) this.end = 'length';
      if (this.#isOver()) over.abort();
    };
    let res: ParsedLlmResponse;
    try {
      res = await request(
        AbortSignal.any([signal, over.signal]),
        { ...callbacks, onDelta },
        // Some formats always name a limit, which is the model's own when none is told here.
        { ...sampling, longest: told, onTaken: (longest) => { taken = told && longest; } },
      );
    } catch (err) {
      if (!this.#isOver() || signal.aborted) throw err;
      res = { text: '', toolCalls: [] };
    }
    this.isToRepeat = false;
    if (left !== undefined) {
      const said = res.usage?.outputTokens || Infinity;
      this.left = Math.max(0, left - Math.min(said, Math.ceil(chars / 4)));
      // Models have limits of their own, after which the reply goes on in another answer. Not every provider counts to the last token.
      if (!this.#isOver() && taken === left && said >= left * 0.9 && isTruncatedStopReason(res.finishReason)) {
        this.isToRepeat = chars === 0 && res.toolCalls.length === 0;
        this.#isWorkLonger = this.isToRepeat || res.toolCalls.length > 0;
        if (!this.#isWorkLonger) this.end = 'length';
      }
    }
    // Thinking that belongs to a longer answer is of no use with a shorter one.
    return this.#isOver() ? { ...res, toolCalls: [], ...(this.end === 'stop' ? { thinkingBlocks: undefined } : {}) } : res;
  }

  #isOver(): boolean {
    return this.end !== undefined;
  }
}

/** How much of a stop text stands at the very end of a text. */
function beginningAtEnd(text: string, stop: string): number {
  for (let length = Math.min(stop.length - 1, text.length); length > 0; length -= 1) {
    if (stop.startsWith(text.slice(text.length - length))) return length;
  }
  return 0;
}

/** An answer as the program gets it: `all` of the reply, or what has the form of `last`, the text at its end. */
export function answerAs({ wishes, end }: WishKeeper, all: string, last: string, isTruncated: boolean): AskedAnswer {
  const isCutOff = end === 'length' || isTruncated;
  if (!wishes.form) return { text: all, isCutOff };
  const found = inForm(wishes.form, last);
  if ('text' in found) return { text: found.text, isCutOff };
  return { text: last, isCutOff, ...(isCutOff || end ? {} : { wrong: found.wrong }) };
}

/** The request an answer came of, and what stood before it. */
export interface LastRequest {
  readonly messages: readonly ConversationMessage[];
  readonly left: number | undefined;
  /** The text of the reply up to there, and of it what the answer goes on from. */
  readonly all: string;
  readonly last: string;
}

/** Another answer to the same request. The tools were used for the first one; here they are not called again. */
export async function anotherAnswer(
  wishes: ReplyWishes,
  from: LastRequest,
  signal: AbortSignal,
  request: (messages: readonly ConversationMessage[], ...call: Parameters<AskModel>) => Promise<ParsedLlmResponse>,
): Promise<AskedAnswer | undefined> {
  const keeper = new WishKeeper(wishes, from.left);
  let { messages, all, last } = from;
  for (let tries = 0; ; tries += 1) {
    const sent = messages;
    let text = '';
    const res = await keeper.ask(signal, { onDelta: (delta) => { text += keeper.pass(delta); } }, (...call) => request(sent, ...call));
    if (keeper.isToRepeat) {
      // Once at most.
      tries -= 1;
      continue;
    }
    const isTruncated = isTruncatedStopReason(res.finishReason);
    const isLast = keeper.end !== undefined || keeper.left === 0 || tries >= MAX_FORM_REPAIRS;
    const isGoingOn = isTruncated && !isLast && res.toolCalls.length === 0;
    if (!isGoingOn) text += keeper.rest();
    const answer = answerAs(keeper, all + text, last + text, isTruncated);
    const isWorking = res.toolCalls.length > 0 && !isLast;
    if (!isWorking && !isGoingOn && (answer.wrong === undefined || isLast)) {
      return keeper.end || (last + text).trim() ? answer : undefined;
    }
    const written = { content: res.text, ...(res.thinkingBlocks?.length ? { thinkingBlocks: res.thinkingBlocks } : {}) };
    if (isWorking) {
      const calls = deduplicateToolCallIds(res.toolCalls, new Set(messages.flatMap((m) => (m.toolCalls ?? []).map((call) => call.id))));
      messages = [
        ...messages,
        {
          role: 'assistant',
          ...written,
          toolCalls: calls.map((call) => ({
            id: call.id, name: call.name, arguments: JSON.stringify(call.args),
            ...(call.thoughtSignature ? { thoughtSignature: call.thoughtSignature } : {}),
          })),
        },
        ...calls.map((call): ConversationMessage => ({
          role: 'tool', toolCallId: call.id, toolName: call.name, isError: true,
          content: 'Error: No tool can be used any more for this answer. Write it now, from what you already know.',
        })),
      ];
      continue;
    }
    messages = [...messages, { role: 'assistant', ...written }, { role: 'user', written: '', content: isGoingOn ? GO_ON_FROM_CUT : askForForm(answer.wrong ?? '') }];
    // What was held back comes with the next text.
    all = isGoingOn ? all + text : all;
    last = isGoingOn ? last + text : '';
  }
}
