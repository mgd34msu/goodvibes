import { formatElapsed } from '@goodvibes/client-runtime';
import type { MessagePart, MessageRecord, ToolActivitySummary } from '@goodvibes/contracts';
import { agentNameIn, isBackgroundCheck, isWaitForAgent } from '@goodvibes/contracts/message-parts';

export type ReplyItem =
  /** The key stays the same while the text grows. */
  | { readonly kind: 'text'; readonly key: string; readonly text: string }
  | { readonly kind: 'call'; readonly key: string; readonly tool: ToolActivitySummary };

type Reply = Pick<MessageRecord, 'content' | 'parts' | 'tools'>;
type TextPart = Extract<MessagePart, { kind: 'text' }>;

const bare = (text: string): string => text.replace(/\s+/g, '');

/** The text of each part, and what of the content came after all of them. */
function textsOf(parts: readonly TextPart[], content: string): { readonly texts: readonly string[]; readonly rest: string } {
  if (parts.length === 0) return { texts: [], rest: content };
  const texts = parts.map(({ at, text }, i) => text ?? content.slice(i === 0 ? 0 : at, parts[i + 1]?.at));
  const written = texts.join('');
  // Some agents give only their last words in the end, or the same ones with other blanks between them.
  if (written.includes(content.trim()) || bare(written).includes(bare(content))) return { texts, rest: '' };
  // The reply ended with another text than was written. What is the same at its beginning and end tells where the calls stood.
  const shorter = Math.min(written.length, content.length);
  let before = 0;
  while (before < shorter && written[before] === content[before]) before += 1;
  let after = 0;
  while (after < shorter - before && written.at(-1 - after) === content.at(-1 - after)) after += 1;
  const placeOf = (at: number): number => {
    if (at <= before) return at;
    return content.length - Math.min(after, written.length - at);
  };
  let from = 0;
  let end = 0;
  const now = texts.map((text) => {
    const start = placeOf(from);
    end = placeOf((from += text.length));
    return content.slice(start, end);
  });
  return { texts: now, rest: content.slice(end) };
}

/**
 * The texts and calls of a reply in the order in which they came. A reply of an earlier version doesn't have that order:
 * its calls come first. `content` is what is shown of its text.
 */
export function inOrder({ parts = [], tools = [] }: Reply, content: string): readonly ReplyItem[] {
  const calls = new Map(tools.map((tool) => [tool.callId, tool]));
  const { texts, rest } = textsOf(parts.filter((part) => part.kind === 'text'), content);
  const items: ReplyItem[] = [];
  const putText = (key: string, text: string): void => {
    if (text.trim()) items.push({ kind: 'text', key, text });
  };
  let next = 0;
  for (const part of parts) {
    if (part.kind === 'text') putText(`text:${part.at}`, texts[next++]!);
    const tool = part.kind === 'tool' ? calls.get(part.callId) : undefined;
    if (!tool) continue;
    calls.delete(tool.callId);
    items.push({ kind: 'call', key: tool.callId, tool });
  }
  const last = items.at(-1);
  if (last?.kind === 'text') items[items.length - 1] = { ...last, text: last.text + rest };
  else putText('text:end', rest);
  return [...[...calls.values()].map((tool): ReplyItem => ({ kind: 'call', key: tool.callId, tool })), ...items];
}

/**
 * The agent looks after its agents and after commands in the background again and again. An agent has its one row where it
 * was started, and says there how it is getting on. Other looks at the same thing are one row, with what the last one found.
 */
export function withoutRepeats(items: readonly ReplyItem[]): readonly ReplyItem[] {
  const started = new Set(items.flatMap((item) => (item.kind === 'call' && !isWaitForAgent(item.tool.label) ? agentNameIn(item.tool.label) ?? [] : [])));
  const shown: ReplyItem[] = [];
  const places = new Map<string, number>();
  for (const item of items) {
    const { label, status } = item.kind === 'call' ? item.tool : { label: '', status: 'done' };
    if (status === 'error' || !(isWaitForAgent(label) || isBackgroundCheck(label))) {
      shown.push(item);
      continue;
    }
    const agent = agentNameIn(label);
    if (agent !== undefined && started.has(agent)) continue;
    const place = places.get(label) ?? shown.length;
    places.set(label, place);
    shown[place] = item;
  }
  return shown;
}

/** What stands above the thinking of a reply: that it goes on, or how long it took. An imported reply doesn't have the time. */
export function thinkingLine({ parts = [], deliveryState }: Pick<MessageRecord, 'parts' | 'deliveryState'>): string {
  const last = parts.at(-1);
  if (deliveryState === 'streaming' && last?.kind === 'thinking' && last.endedAt === undefined) return 'Thinking…';
  let ms = 0;
  for (const part of parts) {
    if (part.kind === 'thinking' && part.startedAt !== undefined && part.endedAt !== undefined) ms += part.endedAt - part.startedAt;
  }
  // What came in one piece has no time of its own.
  return ms < 100 ? 'Thought' : `Thought for ${formatElapsed(ms)}`;
}

/** The words of a reply as they are read on the screen: those before and after a call stand apart. */
export function wordsOf(reply: Reply, content = reply.content): string {
  if (!reply.parts) return content;
  const texts = inOrder(reply, content).flatMap((item) => (item.kind === 'text' ? [item.text] : []));
  return texts.length > 1 ? texts.map((text) => text.trimEnd().replace(/^\s*\n/, '')).join('\n\n') : texts[0] ?? '';
}
