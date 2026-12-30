/** What the user wrote, carried word for word through every summary of a conversation. */
import { firstChars, lastChars } from '@goodvibes/contracts';

/** The share of the model's window it may take, and the most it takes with a large one. */
const WINDOW_SHARE = 0.1;
const MAX_TOKENS = 20_000;
/** What stays of a long text for which there is no room. */
const SHORTENED_CHARS = 8_000;
/** With fewer characters for each message, the oldest but the first are left out. */
const MIN_CHARS_EACH = 200;
/** What the lines around one message take. */
const TAG_CHARS = 48;

const HEADING = '## What the user wrote';
const INTRO = 'Word for word, oldest first; a later message counts before an earlier one.';
const LEFT_OUT = /^(\d+) messages? after the first (?:is|are) left out\.$/m;

export const COMPACTION_HANDOFF_HEADER =
  'IMPORTANT: This session is not new! Context was compacted, please read the following for proper handoff so you may resume work!';
export const TRIMMED_HANDOFF_HEADER = 'Earlier conversation summary (';

interface UserMessage {
  readonly role: string;
  readonly content: string;
  /** What the user wrote of it, when it holds more than that; empty when the agent wrote it. */
  readonly written?: string | undefined;
  /** The user wrote it into a reply. */
  readonly takenIn?: 'to-answer' | 'answered' | undefined;
  /** It holds the result of a call. */
  readonly endsCall?: string | undefined;
}

/** What stands between a summary and `next`: not every provider takes two messages of the user in a row. Nobody said it, so no chat shows it. */
export const fillerBefore = (next: { readonly role: string } | undefined): { role: 'assistant'; content: string; isFiller: true }[] =>
  (next?.role === 'user' ? [{ role: 'assistant', content: 'Compacted context received. Resuming from current state.', isFiller: true }] : []);

/** The messages that somebody wrote: what is told of a conversation is told of these. */
export const withoutFillers = <M extends { readonly isFiller?: boolean | undefined }>(messages: readonly M[]): M[] =>
  messages.filter(({ isFiller }) => !isFiller);

/** How many messages there are for the user. */
export const messageCount = (messages: readonly { readonly isFiller?: boolean | undefined }[]): number => withoutFillers(messages).length;

export const isSummary = (m: UserMessage): boolean =>
  m.role === 'user' && (m.content.startsWith(COMPACTION_HANDOFF_HEADER) || m.content.startsWith(TRIMMED_HANDOFF_HEADER));

/** A question of the user that begins a reply. What is written into the reply, or told there, belongs to that. */
export const isQuestion = (m: UserMessage | undefined): boolean =>
  m?.role === 'user' && m.written !== '' && m.takenIn === undefined && m.endsCall === undefined && !isSummary(m);

/** What stays after a summary can begin with it. The result of a call alone says too little. */
export const canBeFirst = (m: UserMessage | undefined): boolean => m?.role === 'user' && m.endsCall === undefined;

/** The tokens the user's messages may take in a summary for a model with this window. */
export const userMessagesLimit = (contextWindow: number): number => Math.min(MAX_TOKENS, Math.floor(contextWindow * WINDOW_SHARE));

interface Carried {
  readonly messages: readonly string[];
  readonly leftOut: number;
  /** The rest of the summary. */
  readonly rest: string;
}

/** Takes the user's messages out of a summary. */
function readSummary(summary: string): Carried {
  const start = summary.indexOf(`\n${HEADING}\n`);
  const first = start < 0 ? -1 : summary.indexOf('<user-message ', start);
  if (first < 0) return { messages: [], leftOut: 0, rest: summary };
  const messages: string[] = [];
  const message = /\s*<user-message (\d+)>\n([\s\S]*?)\n<\/user-message \1>/y;
  let end = first;
  message.lastIndex = first;
  for (let found = message.exec(summary); found; found = message.exec(summary)) {
    messages.push(found[2] ?? '');
    end = message.lastIndex;
  }
  return {
    messages,
    leftOut: Number(LEFT_OUT.exec(summary.slice(start, first))?.[1] ?? 0),
    rest: `${summary.slice(0, start).trimEnd()}\n\n${summary.slice(end).trimStart()}`.trim(),
  };
}

/** What a message says; of a summary, what it says beside the user's messages and the line that says it is one. */
export const withoutUserMessages = (m: UserMessage): string =>
  (isSummary(m) ? readSummary(m.content).rest.replace(COMPACTION_HANDOFF_HEADER, '').trim() : m.content);

const SHORTENED = /\n\[… ([\d,]+) characters are left out here …\]\n/;
/** What the note about what is missing takes. */
const NOTE_CHARS = 56;

/** Shortened to `max` characters, with what it began and ended with. */
export function shortened(text: string, max: number): string {
  if (text.length <= max) return text;
  const kept = Math.max(0, max - NOTE_CHARS);
  const end = lastChars(text, Math.floor(kept / 3));
  const start = firstChars(text, kept - end.length);
  const cut = text.slice(start.length, text.length - end.length);
  const before = SHORTENED.exec(cut);
  const missing = cut.length + (before ? Number(before[1]?.replaceAll(',', '')) - before[0].length : 0);
  return `${start}\n[… ${missing.toLocaleString('en-US')} characters are left out here …]\n${end}`;
}

/** The longest each text may be so that all of them take `max` characters together. */
export function lengthForEach(lengths: readonly number[], max: number): number {
  let left = max;
  const ascending = [...lengths].sort((a, b) => a - b);
  for (const [i, length] of ascending.entries()) {
    const share = Math.floor(left / (ascending.length - i));
    if (length > share) return share;
    left -= length;
  }
  return Infinity;
}

/** How long each text can be so that all of them fit: the longest are shortened first. */
function fitting(texts: readonly string[], max: number): number[] {
  const lengths = texts.map((t) => t.length);
  let total = lengths.reduce((sum, length) => sum + length, 0);
  for (const [i, length] of [...lengths.entries()].sort((a, b) => b[1] - a[1])) {
    if (total <= max || length <= SHORTENED_CHARS) break;
    lengths[i] = SHORTENED_CHARS;
    total -= length - SHORTENED_CHARS;
  }
  const each = lengthForEach(lengths, max);
  return lengths.map((length) => Math.min(length, each));
}

/** The part of a summary with what the user wrote in `messages`, those of an earlier summary first. */
export function userMessagesSection(messages: readonly UserMessage[], maxTokens: number): string | undefined {
  const texts: string[] = [];
  let leftOut = 0;
  for (const m of messages) {
    if (m.role !== 'user') continue;
    if (isSummary(m)) {
      const earlier = readSummary(m.content);
      texts.push(...earlier.messages);
      leftOut += earlier.leftOut;
    } else {
      const text = m.written ?? m.content;
      if (text.trim()) texts.push(text);
    }
  }
  const max = maxTokens * 4 - HEADING.length - INTRO.length - 80;
  const most = Math.max(1, Math.floor(max / (MIN_CHARS_EACH + TAG_CHARS)));
  if (texts.length === 0 || max < MIN_CHARS_EACH) return undefined;
  if (texts.length > most) {
    leftOut += texts.length - most;
    texts.splice(1, texts.length - most);
  }
  const lengths = fitting(texts, max - texts.length * TAG_CHARS);
  return [
    HEADING,
    INTRO,
    ...(leftOut > 0 ? [`${leftOut} ${leftOut === 1 ? 'message after the first is' : 'messages after the first are'} left out.`] : []),
    ...texts.map((text, i) => {
      let n = i + 1;
      while (text.includes(`</user-message ${n}>`)) n += texts.length;
      return `\n<user-message ${n}>\n${shortened(text, lengths[i] ?? 0)}\n</user-message ${n}>`;
    }),
  ].join('\n');
}
