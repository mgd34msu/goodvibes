/**
 * What a conversation says, for whoever sums it up: what the user wrote without what the model was told with it, and each call
 * that went on beside the conversation with what became of it.
 */
import { isSummary } from './user-messages.ts';
import { withoutHeading, withoutNote } from './concurrent-work.ts';

interface GivenMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string;
  readonly written?: string | undefined;
  readonly toolCallId?: string | undefined;
  readonly toolName?: string | undefined;
  readonly toolCalls?: ReadonlyArray<{ readonly name: string; readonly arguments: string }> | undefined;
  readonly goesOn?: true | undefined;
  readonly endsCall?: string | undefined;
  readonly takenIn?: 'to-answer' | 'answered' | undefined;
}

export interface Told {
  readonly role: 'user' | 'assistant' | 'tool' | 'earlier summary' | 'GoodVibes';
  readonly content: string;
  readonly toolName?: string | undefined;
  readonly toolCalls?: GivenMessage['toolCalls'];
}

const RESULT_COMES_LATER = '[Its result comes after this.]';
/** It stays true when the call has ended. */
const wentOn = (callId = ''): string =>
  '[It was still going on when this was written, and its result comes in a message of its own. '
  + `Until then bg_exec tells with the action "output" and the id ${callId} how far it is, and ends it with the action "stop".]`;

/**
 * Tells one message after the other of those that are summed up. `all` is the conversation they are from: the result of a call
 * can have stayed in it.
 */
export function teller<M extends GivenMessage>(all: readonly M[], summedUp: readonly M[]): (message: M) => readonly Told[] {
  const given = new Set(summedUp);
  const results = new Map(all.flatMap((m) => (m.endsCall === undefined ? [] : [[m.endsCall, m] as const])));
  const called = new Set(summedUp.flatMap(({ goesOn, toolCallId }) => (goesOn && toolCallId !== undefined ? [toolCallId] : [])));
  return (m) => {
    const { content, toolName, toolCalls } = m;
    if (m.takenIn !== undefined) {
      const { words, answer } = withoutNote(content);
      return [...(words ? [{ role: m.written === '' ? 'GoodVibes' as const : 'user' as const, content: words }] : []), ...(answer ? [{ role: 'assistant' as const, content: answer }] : [])];
    }
    // It is told with its call.
    if (m.endsCall !== undefined) return called.has(m.endsCall) ? [] : [{ role: 'tool', toolName, content }];
    if (m.goesOn) {
      const result = results.get(m.toolCallId ?? '');
      return [{ role: 'tool', toolName, content: !result ? wentOn(m.toolCallId) : given.has(result) ? withoutHeading(result.content) : RESULT_COMES_LATER }];
    }
    if (m.role === 'system') return [];
    if (m.role !== 'user') return [{ role: m.role, content, toolName, toolCalls }];
    return [{ role: isSummary(m) ? 'earlier summary' : m.written === '' ? 'GoodVibes' : 'user', content }];
  };
}
