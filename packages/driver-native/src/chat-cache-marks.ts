/**
 * Claude in OpenAI's chat format, as OpenRouter and other services give it. Claude keeps what it has read only where a
 * request marks it, so these requests get the same marks as those in Anthropic's own format.
 */
import { makeCacheControl, resolveCacheStrategy, type CacheStrategyConfig } from './prompt-cache.ts';
import type { ProviderHttpError } from './retry.ts';
import { asRecord, nonEmptyString } from './wire-shared.ts';

type Message = Record<string, unknown>;

/** The models whose service refuses the marks, by address and name. */
const WITHOUT_MARKS = new Set<string>();

export const forgetRefusedMarks = (): void => WITHOUT_MARKS.clear();

const hasText = (part: unknown): boolean => {
  const record = asRecord(part);
  return record?.['type'] === 'text' && typeof record['text'] === 'string' && record['text'].trim() !== '';
};

/** The message with a mark on the last of its text. Without text it can have none. */
function marked(message: Message, mark: object): Message {
  const { content } = message;
  const parts: unknown[] = Array.isArray(content) ? content : nonEmptyString(content) ? [{ type: 'text', text: content }] : [];
  const at = parts.findLastIndex(hasText);
  return at < 0 ? message : { ...message, content: parts.with(at, { ...asRecord(parts[at]), cache_control: mark }) };
}

const tokensOf = (value: unknown): number => Math.ceil((JSON.stringify(value) ?? '').length / 4);
const isInstruction = ({ role }: Message): boolean => role === 'system';

export class ChatCacheMarks {
  #isOn: boolean;
  #isMarked = false;
  #isTriedWithout = false;

  constructor(
    private readonly asked: string,
    model: string,
    private readonly tools: unknown,
    private readonly wanted: { readonly noCacheWrite?: boolean | undefined; readonly config?: CacheStrategyConfig | undefined },
  ) {
    this.#isOn = /claude/i.test(model) && !WITHOUT_MARKS.has(asked);
  }

  /** Marks the instructions, which stand behind the tools, the end of the conversation, and where the request before this one ended. */
  on(messages: Message[]): Message[] {
    if (!this.#isOn) return messages;
    const { breakpoints } = resolveCacheStrategy({
      provider: 'anthropic',
      systemPromptTokens: tokensOf(messages.filter(isInstruction)),
      toolTokens: tokensOf(this.tools ?? []),
      conversationTokens: tokensOf(messages.filter((message) => !isInstruction(message))),
      noCacheWrite: this.wanted.noCacheWrite,
    }, this.wanted.config);
    const all = [...messages];
    for (const { target, ttl } of breakpoints) {
      const before = all.slice(0, Math.max(0, all.findLastIndex(({ role }) => role === 'assistant')));
      const places = target === 'system_and_tools'
        ? [all.findLastIndex(isInstruction)]
        : [all.length - 1, before.findLastIndex(({ role }) => role === 'user' || role === 'tool')];
      for (const at of places) {
        const message = all[at];
        if (!message) continue;
        all[at] = marked(message, makeCacheControl(ttl));
        this.#isMarked ||= all[at] !== message;
      }
    }
    return all;
  }

  /** Whether a refusal is about them. They are left out then. */
  isRefused({ message, body }: ProviderHttpError): boolean {
    if (!this.#isOn || !this.#isMarked || !`${message} ${body}`.includes('cache_control')) return false;
    this.#isOn = false;
    return true;
  }

  /** Leaves them out to see whether that is why a request was refused, where the refusal doesn't say. */
  leaveOut(): boolean {
    if (!this.#isOn || !this.#isMarked || this.#isTriedWithout) return false;
    this.#isTriedWithout = true;
    this.#isOn = false;
    return true;
  }

  /** It was not because of them. */
  putBack(): void {
    if (this.#isTriedWithout) this.#isOn = true;
  }

  /** The service took the request. */
  taken(): void {
    if (this.#isMarked && !this.#isOn) WITHOUT_MARKS.add(this.asked);
  }
}
