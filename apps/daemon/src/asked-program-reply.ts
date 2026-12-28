/**
 * Keeps a reply of Codex, Claude Code and the like to what was asked for at `/v1`: where it ends, how long it is and its
 * form. GoodVibes' own agent does that in its requests to the model, these programs know nothing of it.
 */
import { addCosts } from '@goodvibes/contracts';
import type { DriverTurnCallbacks, DriverTurnResult, DriverTurnUsage } from '@goodvibes/driver-core';
import { answerAs, askForForm, MAX_FORM_REPAIRS, WishKeeper, type AskedReply } from '@goodvibes/driver-native';

const plus = (before: number | undefined, more: number | undefined): number | undefined =>
  (more === undefined ? before : (before ?? 0) + more);

function together(before: DriverTurnUsage | undefined, more: DriverTurnUsage): DriverTurnUsage {
  if (!before) return more;
  return {
    ...more,
    inputTokens: before.inputTokens + more.inputTokens,
    outputTokens: before.outputTokens + more.outputTokens,
    cacheReadTokens: plus(before.cacheReadTokens, more.cacheReadTokens),
    cacheWriteTokens: plus(before.cacheWriteTokens, more.cacheWriteTokens),
    thinkingTokens: plus(before.thinkingTokens, more.thinkingTokens),
    withoutCost: [...before.withoutCost ?? [], ...more.withoutCost ?? []],
    ...addCosts(before, more),
  };
}

/** The same as `signal`, a moment later: a program must not be stopped while it hands over the text that is the reason. */
function rightAfter(signal: AbortSignal): AbortSignal {
  const stop = new AbortController();
  const pass = (): void => queueMicrotask(() => { stop.abort(signal.reason); });
  if (signal.aborted) stop.abort(signal.reason);
  else signal.addEventListener('abort', pass, { once: true });
  return stop.signal;
}

/** Has the program reply with `send`, and stops it where the reply is to end. A reply in the wrong form is asked for again. */
export async function replyAsAsked(
  { wishes, onAnswers }: AskedReply,
  prompt: string,
  callbacks: DriverTurnCallbacks,
  signal: AbortSignal,
  send: (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal) => Promise<DriverTurnResult>,
): Promise<DriverTurnResult> {
  const { stop = [], longest, form } = wishes;
  if (stop.length === 0 && longest === undefined && !form) return send(prompt, callbacks, signal);
  const keeper = new WishKeeper(wishes);
  const calls = new Set<string>();
  /** All of the reply, and what came of it after the last call. */
  let all = '';
  let last = '';
  let isNewPart = false;
  let isApart = false;
  const write = (text: string): void => {
    if (!text) return;
    if (isNewPart) last = '';
    const out = isApart ? `\n\n${text}` : text;
    isNewPart = isApart = false;
    all += out;
    last += text;
    callbacks.onDelta(out);
  };

  let told = form ? `${prompt}\n\n[${form.note}]` : prompt;
  let usedBefore: DriverTurnUsage | undefined;
  for (let tries = 0; ; tries += 1) {
    const allBefore = all;
    const before = usedBefore;
    let used = before;
    let said = '';
    let result: DriverTurnResult = { content: '', cancelled: false };
    await keeper.ask(signal, { onDelta: (delta) => { write(keeper.pass(delta)); } }, async (untilThere, { onDelta }) => {
      const hear = (delta: string): void => {
        said += delta;
        onDelta(delta);
      };
      result = await send(told, {
        ...callbacks,
        // The program has them, and has begun to reply.
        ...(tries > 0 ? { attachments: undefined, continuesCutOff: undefined } : {}),
        onDelta: hear,
        onToolCall: (tool) => {
          if (!calls.has(tool.callId)) {
            calls.add(tool.callId);
            write(keeper.rest());
            isNewPart = true;
          }
          callbacks.onToolCall(tool);
        },
        onUsage: (usage) => {
          used = together(before, usage);
          callbacks.onUsage?.(used);
        },
        onLateCost: (cost) => callbacks.onLateCost?.({
          ...addCosts(before ?? {}, cost),
          withoutCost: [...before?.withoutCost ?? [], ...cost.withoutCost ?? []],
        }),
      }, rightAfter(untilThere));
      // Some give their text only at the end.
      if (result.content.startsWith(said)) hear(result.content.slice(said.length));
      return { text: result.content, toolCalls: [] };
    });
    if (result.usage) used = together(before, result.usage);
    const whole = [allBefore, result.content].filter(Boolean).join('\n\n');
    if (signal.aborted || (result.cancelled && !keeper.end)) return { ...result, content: whole, usage: used };
    write(keeper.rest());
    // What the program says at the end that it has written counts.
    if (!keeper.end && !result.content.startsWith(said)) all = whole;
    const answer = answerAs(keeper, all, last, false);
    if (answer.wrong !== undefined && keeper.left !== 0 && tries < MAX_FORM_REPAIRS) {
      told = askForForm(answer.wrong);
      usedBefore = used;
      isNewPart = true;
      isApart = all !== '';
      continue;
    }
    if (keeper.end) callbacks.onNote?.(keeper.why);
    onAnswers([answer]);
    return { ...result, content: all, cancelled: false, isComplete: true, usage: used };
  }
}
