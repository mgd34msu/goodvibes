/**
 * What a model thinks on the way to an answer in OpenAI's chat format. Several services want it back with the calls that
 * came of it and refuse the next request without it; the models of the others go on from it. It goes back as it came, in
 * the field it came in, and only to the service it came from.
 */
import { serviceMark, tokensOfHidden } from './openai-reasoning-replay.ts';
import type { ProviderHttpError } from './retry.ts';
import { asRecord, nonEmptyString, type ThinkingBlockRecord, type WireMessage } from './wire-shared.ts';

type Item = Record<string, unknown>;

/** The fields services have for it, the one that counts first when there are several. */
const TEXT_FIELDS = ['reasoning_content', 'reasoning', 'reasoning_text'] as const;

export interface KeptReasoning {
  /** Which service gave it, and which of its models. */
  readonly from: string;
  readonly model: string;
  readonly field?: (typeof TEXT_FIELDS)[number] | undefined;
  readonly text?: string | undefined;
  /** `reasoning_details`, piece by piece. Parts of it are signed, and only the same model can read them. */
  readonly details?: readonly Item[] | undefined;
  /** `reasoning_opaque`, which only the service can read. */
  readonly opaque?: string | undefined;
  /** The block of thinking that the answer itself began with. */
  readonly inText?: string | undefined;
  /** What was a part of its own in the answer. */
  readonly part?: string | undefined;
  /** What stood beside each call of the answer, such as the signature Google gives it. */
  readonly calls?: ReadonlyArray<Item | null> | undefined;
}

/** An answer as Mistral gives it while a model thinks: in parts, and the thinking in parts of its own among them. */
export function answerIn(content: unknown): { readonly text: string; readonly thinking: string } {
  if (!Array.isArray(content)) return { text: nonEmptyString(content) ?? '', thinking: '' };
  const textIn = (parts: unknown): string =>
    (Array.isArray(parts) ? parts.map((part) => nonEmptyString(asRecord(part)?.['text']) ?? '').join('') : nonEmptyString(parts) ?? '');
  const isThinking = (part: unknown): boolean => asRecord(part)?.['type'] === 'thinking';
  return {
    text: textIn(content.filter((part) => !isThinking(part))),
    thinking: content.filter(isThinking).map((part) => textIn(asRecord(part)?.['thinking'])).join(''),
  };
}

const wordsIn = (detail: Item): string => nonEmptyString(detail['text']) ?? nonEmptyString(detail['summary']) ?? '';

/** Reads what stands beside the text of an answer, which can come in many pieces. */
export class ReasoningReader {
  #field: KeptReasoning['field'];
  #text = '';
  #part = '';
  #opaque: string | undefined;
  readonly #details: Item[] = [];

  /** Takes the next piece, and gives what of it can be shown. */
  take(piece: Item | null): string {
    const field = TEXT_FIELDS.find((name) => nonEmptyString(piece?.[name]));
    const said = field === undefined ? '' : piece![field] as string;
    if (said) {
      this.#field ??= field;
      this.#text += said;
    }
    this.#opaque = nonEmptyString(piece?.['reasoning_opaque']) ?? this.#opaque;
    const given = piece?.['reasoning_details'];
    const details = (Array.isArray(given) ? given : []).map(asRecord).filter((detail) => detail !== null);
    for (const detail of details) this.#addDetail(detail);
    const part = answerIn(piece?.['content']).thinking;
    this.#part += part;
    return `${said || details.map(wordsIn).join('')}${part}`;
  }

  /** The pieces of one thought are put together again. */
  #addDetail(detail: Item): void {
    const last = this.#details.at(-1);
    const words = detail['type'] === 'reasoning.text' ? 'text' : detail['type'] === 'reasoning.summary' ? 'summary' : undefined;
    if (words === undefined || !last || last['type'] !== detail['type'] || (last['index'] ?? 0) !== (detail['index'] ?? 0)) {
      this.#details.push(detail);
      return;
    }
    const news = Object.fromEntries(Object.entries(detail).filter(([, value]) => value !== null && value !== undefined));
    this.#details[this.#details.length - 1] = { ...last, ...news, [words]: `${nonEmptyString(last[words]) ?? ''}${nonEmptyString(detail[words]) ?? ''}` };
  }

  /** What to keep of a whole answer. `calls` is what stood beside each of them. In one that was cut off, the signature can be missing. */
  kept({ baseUrl, model, inText, calls, isCutOff }: {
    readonly baseUrl: string;
    readonly model: string;
    readonly inText: string;
    readonly calls: ReadonlyArray<Item | undefined>;
    readonly isCutOff: boolean;
  }): ThinkingBlockRecord[] {
    const details = isCutOff ? [] : this.#details;
    // OpenRouter says the same twice.
    const isSaidTwice = this.#field === 'reasoning' && details.some((detail) => wordsIn(detail) !== '');
    const chat: KeptReasoning = {
      from: serviceMark(baseUrl),
      model,
      ...(this.#text && !isSaidTwice ? { field: this.#field, text: this.#text } : {}),
      ...(details.length > 0 ? { details } : {}),
      ...(this.#opaque && !isCutOff ? { opaque: this.#opaque } : {}),
      ...(inText ? { inText } : {}),
      ...(this.#part ? { part: this.#part } : {}),
      ...(calls.some(Boolean) ? { calls: calls.map((beside) => beside ?? null) } : {}),
    };
    return chat.text || chat.details || chat.opaque || chat.inText || chat.part || chat.calls ? [{ thinking: '', chat }] : [];
  }
}

/** About how many tokens it takes in a request. */
export const tokensOfReasoning = ({ text = '', details = [], opaque = '', inText = '', part = '', calls = [] }: KeptReasoning): number =>
  Math.ceil((text.length + inText.length + part.length + details.reduce((sum, detail) => sum + wordsIn(detail).length, 0)) / 4)
  + [opaque, ...details.map((detail) => nonEmptyString(detail['data']) ?? ''), ...calls.map((beside) => (beside ? JSON.stringify(beside) : ''))]
    .reduce((sum, hidden) => sum + tokensOfHidden(hidden), 0);

/** The models that don't take it back, by address and name. */
const NOT_TAKEN = new Set<string>();
/** Those that want some with every answer in the conversation, also with one that another model gave. */
const WANTED = new Set<string>();

export function forgetRefusedReasoning(): void {
  NOT_TAKEN.clear();
  WANTED.clear();
}

/** How a service speaks of it when it refuses one of the messages. "Reasoning" alone means the thinking level. */
const NAMES_IT = /reasoning_(?:content|details|text|opaque)|\bmessages\b[^{}]{0,80}\breasoning\b|signature|encrypted/i;
/** Something in this conversation is wrong with it. In another one the service takes it. */
const NAMES_THIS_ONE = /signature|encrypted|different conversation/i;

/** What goes back of it with one request, which goes out again in another way when it is refused because of that. */
export class SentReasoning {
  readonly #from: string;
  readonly #goesFrom: number;
  readonly #onThinkingRefused: (() => void) | undefined;
  #way: 'as it came' | 'with every answer' | 'left out';
  #isOnlyHere = false;

  constructor(
    private readonly asked: string,
    private readonly model: string,
    private readonly messages: readonly WireMessage[],
    { baseUrl, isWithoutThinking, onThinkingRefused }: {
      readonly baseUrl: string;
      readonly isWithoutThinking?: boolean | undefined;
      readonly onThinkingRefused?: (() => void) | undefined;
    },
  ) {
    this.#from = serviceMark(baseUrl);
    this.#goesFrom = isWithoutThinking ? messages.length : messages.findLastIndex((m) => m.isEarlierThinkingRefused);
    this.#way = NOT_TAKEN.has(asked) ? 'left out' : WANTED.has(asked) ? 'with every answer' : 'as it came';
    this.#onThinkingRefused = onThinkingRefused;
  }

  #keptOf(message: WireMessage, at: number): KeptReasoning | undefined {
    return at < this.#goesFrom ? undefined : message.thinkingBlocks?.find(({ chat }) => chat?.from === this.#from)?.chat;
  }

  /** What goes with an answer of the conversation, before its text, as a part before it, and with each of its calls. */
  with(message: WireMessage, at: number): { readonly fields: Item; readonly inText: string; readonly part: string; readonly calls: ReadonlyArray<Item | null> } {
    if (this.#way === 'left out') return { fields: {}, inText: '', part: '', calls: [] };
    const kept = this.#keptOf(message, at);
    const isReadable = kept?.model === this.model;
    const fields = {
      ...(kept?.field && kept.text ? { [kept.field]: kept.text } : {}),
      ...(isReadable && kept.details ? { reasoning_details: kept.details } : {}),
      ...(isReadable && kept.opaque ? { reasoning_opaque: kept.opaque } : {}),
    };
    return {
      // Without a word in it, some take it for missing.
      fields: Object.keys(fields).length === 0 && this.#way === 'with every answer' ? { reasoning_content: ' ' } : fields,
      inText: isReadable ? kept.inText ?? '' : '',
      part: isReadable ? kept.part ?? '' : '',
      calls: isReadable && kept.calls?.length === message.toolCalls?.length ? kept.calls ?? [] : [],
    };
  }

  #goesAlong(): boolean {
    return this.#way !== 'left out' && this.messages.some((m, at) => {
      const { fields, inText, part, calls } = this.with(m, at);
      return m.role === 'assistant' && (Object.keys(fields).length > 0 || inText !== '' || part !== '' || calls.length > 0);
    });
  }

  /** Whether a refusal is about it, and it can go out in another way. */
  changeAfter({ message, body }: ProviderHttpError): boolean {
    const said = `${message} ${body}`;
    const isMissing = this.#way === 'as it came' && /reasoning_content/i.test(said)
      && this.messages.some((m, at) => m.role === 'assistant' && Object.keys(this.with(m, at).fields).length === 0);
    if (isMissing) {
      this.#way = 'with every answer';
      return true;
    }
    if (!NAMES_IT.test(said) || !this.#goesAlong()) return false;
    this.#way = 'left out';
    this.#isOnlyHere = NAMES_THIS_ONE.test(said);
    return true;
  }

  /** Leaves it out to see whether that is why a request was refused, where the refusal doesn't say. */
  leaveOut(): boolean {
    if (!this.#goesAlong()) return false;
    this.#way = 'left out';
    this.#isOnlyHere = true;
    return true;
  }

  /** The service took the request. */
  taken(): void {
    if (this.#isOnlyHere) this.#onThinkingRefused?.();
    else if (this.#way === 'left out') NOT_TAKEN.add(this.asked);
    else if (this.#way === 'with every answer') WANTED.add(this.asked);
    this.#isOnlyHere = false;
  }
}
