/** The messages of a program or a server, put together from the pieces they come in. */
import { hasRoomForText, LONGEST_TEXT, roomForGrowing } from './free-memory.ts';
import { sizeText } from './free-space.ts';
import { boundedPieces, jsonOfAnswer, TooLargeError } from './ssrf.ts';

/** What is known of a message that was not kept. */
export interface TooLargeMessage {
  readonly chars: number;
  /** The request it answers; missing when it is no answer. */
  readonly answers?: number | undefined;
  /** What it is about, for one that is no answer. */
  readonly method?: string | undefined;
  /** The id under which it wants an answer. */
  readonly asks?: number | string | undefined;
}

export type RoomFor = (chars: number) => boolean;

/** A message of this length always has room. */
const ALWAYS_KEPT = 16 * 1024 * 1024;

/** Whether a text of this length can be kept and read. */
export const hasRoom: RoomFor = (chars) => chars <= ALWAYS_KEPT || hasRoomForText(chars);

/** For who made a call that there was no room for, or for a program that did. */
export const noRoomText = (chars: number): string => `This has ${sizeText(chars)} or more, ${
  chars < LONGEST_TEXT ? 'too much for the free memory of the computer GoodVibes runs on' : `and GoodVibes can take in ${sizeText(LONGEST_TEXT)} at once`
}.`;

/** Counts what is kept of something that goes on and on, and fails when the free memory has no room for more. */
export class KeptInMemory {
  private chars = 0;
  private readonly hasRoom = roomForGrowing();

  /** `what` begins the sentence that says why it failed. */
  constructor(private readonly what: string) {}

  add(chars: number): void {
    this.chars += chars;
    if (!this.hasRoom(this.chars)) throw new TooLargeError(`${this.what} is too large for the free memory of this computer (more than ${sizeText(this.chars)}).`);
  }

  /** How much came, in characters. */
  get length(): number {
    return this.chars;
  }

  /** Nothing of it is kept any more. */
  clear(): void {
    this.chars = 0;
  }
}

/** The whole text of an answer; `what` names it when there is no room for it. */
export async function readFittingText(resp: Response, what: string): Promise<string> {
  const kept = new KeptInMemory(what);
  const decoder = new TextDecoder();
  let text = '';
  try {
    for await (const piece of boundedPieces(resp, Number.POSITIVE_INFINITY, what)) {
      kept.add(piece.byteLength);
      text += decoder.decode(piece, { stream: true });
    }
  } catch (err) {
    await resp.body?.cancel().catch(() => {});
    throw err;
  }
  return text + decoder.decode();
}

/** The JSON that `who` answers with, however large it is. */
export async function readFittingJson(resp: Response, who: string): Promise<unknown> {
  return jsonOfAnswer(await readFittingText(resp, `The answer of ${who}`), who);
}

export class IncomingMessage {
  private parts: string[] = [];
  private chars = 0;
  private looksAgainAt = ALWAYS_KEPT;
  private head: MessageHead | undefined;

  constructor(private readonly roomFor: RoomFor = hasRoomForText) {}

  /** What is known of it so far, once it is too large. */
  get tooLarge(): TooLargeMessage | undefined {
    return this.head && { chars: this.chars, ...this.head.about() };
  }

  get isEmpty(): boolean {
    return this.chars === 0;
  }

  add(piece: string): void {
    this.chars += piece.length;
    if (this.head) {
      this.head.read(piece);
      return;
    }
    this.parts.push(piece);
    if (this.chars <= this.looksAgainAt) return;
    this.looksAgainAt = this.chars + ALWAYS_KEPT;
    if (this.roomFor(this.chars)) return;
    this.head = new MessageHead();
    for (const part of this.parts) this.head.read(part);
    this.parts = [];
  }

  /** The message, or what is known of it when it was too large; what comes next is another one. */
  take(): string | TooLargeMessage {
    const { tooLarge, parts } = this;
    this.parts = [];
    this.chars = 0;
    this.looksAgainAt = ALWAYS_KEPT;
    this.head = undefined;
    return tooLarge ?? parts.join('');
  }
}

/** How much is read of a name and of a value at the top of a message. */
const MAX_NAME_CHARS = 16;
const MAX_VALUE_CHARS = 256;

/** Finds what a message is about without keeping the message: reads the names, the `id` and the `method` at the top of its JSON. */
class MessageHead {
  private depth = 0;
  private isInText = false;
  private isEscaped = false;
  /** The name or value that is being read, as far as it can matter; a value as it is written. */
  private word = '';
  private name = '';
  private isName = true;
  private id: unknown;
  private method: unknown;
  private isAnswer = false;

  about(): Omit<TooLargeMessage, 'chars'> {
    const { id, method, isAnswer } = this;
    if (isAnswer) return typeof id === 'number' ? { answers: id } : {};
    return {
      ...(typeof method === 'string' ? { method } : {}),
      ...(typeof method === 'string' && (typeof id === 'number' || typeof id === 'string') ? { asks: id } : {}),
    };
  }

  read(piece: string): void {
    let nextEscape = -2;
    for (let at = 0; at < piece.length;) {
      if (this.isEscaped) {
        this.isEscaped = false;
        this.keep(piece, at, at + 1);
        at += 1;
        continue;
      }
      if (this.isInText) {
        const end = piece.indexOf('"', at);
        if (nextEscape !== -1 && nextEscape < at) nextEscape = piece.indexOf('\\', at);
        const escape = nextEscape !== -1 && (end === -1 || nextEscape < end) ? nextEscape : -1;
        const stop = escape !== -1 ? escape : end === -1 ? piece.length : end;
        // An escape sign belongs to what is kept, and so does the end of a value
        this.keep(piece, at, escape !== -1 || (end !== -1 && !this.isName) ? stop + 1 : stop);
        at = stop + 1;
        if (escape !== -1) this.isEscaped = true;
        else if (end !== -1) this.isInText = false;
        continue;
      }
      this.readSign(piece, at);
      at += 1;
    }
  }

  private keep(piece: string, from: number, to: number): void {
    if (this.depth !== 1) return;
    const room = (this.isName ? MAX_NAME_CHARS : MAX_VALUE_CHARS) - this.word.length;
    if (room > 0) this.word += piece.slice(from, Math.min(to, from + room));
  }

  private readSign(piece: string, at: number): void {
    const sign = piece[at]!;
    if (sign === '"') {
      this.isInText = true;
      if (this.isName) this.word = '';
      else this.keep(piece, at, at + 1);
    } else if (sign === '{' || sign === '[') {
      this.depth += 1;
    } else if (sign === '}' || sign === ']') {
      this.depth -= 1;
      if (this.depth === 0) this.endValue();
    } else if (this.depth === 1 && sign === ':') {
      this.name = this.word;
      this.word = '';
      this.isName = false;
      if (this.name === 'result' || this.name === 'error') this.isAnswer = true;
    } else if (this.depth === 1 && sign === ',') {
      this.endValue();
    } else if (!this.isName) {
      this.keep(piece, at, at + 1);
    }
  }

  private endValue(): void {
    if (!this.isName && (this.name === 'id' || this.name === 'method')) this[this.name] = this.value();
    this.name = '';
    this.word = '';
    this.isName = true;
  }

  private value(): unknown {
    try {
      return JSON.parse(this.word);
    } catch {
      return undefined;
    }
  }
}

export interface ParsedSseEvent {
  readonly event: string;
  readonly data: string;
  /** Its data was too large to be kept. */
  readonly tooLarge?: TooLargeMessage | undefined;
  readonly id?: string | undefined;
  readonly retryMs?: number | undefined;
}

/** What is kept of a line that holds no data. */
const MAX_OTHER_LINE_CHARS = 64 * 1024;
/** `data: ` */
const FIELD_CHARS = 6;

export class SseFrameParser {
  private readonly data: IncomingMessage;
  private dataLines = 0;
  private isData = false;
  /** The line so far, unless it holds data. */
  private line = '';
  private isAfterCr = false;
  private eventName = 'message';
  private lastId: string | undefined;
  private retryMs: number | undefined;
  private hasFields = false;

  constructor(roomFor?: RoomFor) {
    this.data = new IncomingMessage(roomFor);
  }

  /** What is known of the event that is coming in, once its data is too large. */
  get tooLarge(): TooLargeMessage | undefined {
    return this.data.tooLarge;
  }

  push(chunk: string): ParsedSseEvent[] {
    const out: ParsedSseEvent[] = [];
    let at = this.isAfterCr && chunk.startsWith('\n') ? 1 : 0;
    if (chunk) this.isAfterCr = false;
    let cr = -2;
    let nl = -2;
    while (at < chunk.length) {
      if (nl !== -1 && nl < at) nl = chunk.indexOf('\n', at);
      if (cr !== -1 && cr < at) cr = chunk.indexOf('\r', at);
      const end = nl === -1 || (cr !== -1 && cr < nl) ? cr : nl;
      if (end === -1) {
        this.addToLine(chunk.slice(at));
        break;
      }
      this.addToLine(chunk.slice(at, end));
      const event = this.endLine();
      if (event) out.push(event);
      at = end + 1;
      if (end !== cr) continue;
      if (at === chunk.length) this.isAfterCr = true;
      else if (chunk[at] === '\n') at += 1;
    }
    return out;
  }

  flush(): ParsedSseEvent[] {
    this.isAfterCr = false;
    const event = this.line || this.isData ? this.endLine() : undefined;
    const last = this.endEvent();
    return [event, last].filter((one) => one !== undefined);
  }

  private addToLine(piece: string): void {
    if (this.isData) {
      this.data.add(piece);
      return;
    }
    const isKnown = this.line.length >= FIELD_CHARS;
    if (isKnown && this.line.length >= MAX_OTHER_LINE_CHARS) return;
    this.line += isKnown ? piece.slice(0, MAX_OTHER_LINE_CHARS) : piece;
    if (isKnown || this.line.length < FIELD_CHARS) return;
    if (this.line.startsWith('data:')) this.beginData(this.line.slice('data:'.length));
    else this.line = this.line.slice(0, MAX_OTHER_LINE_CHARS);
  }

  private beginData(value: string): void {
    this.line = '';
    this.isData = true;
    if (this.dataLines > 0) this.data.add('\n');
    this.dataLines += 1;
    this.data.add(value.startsWith(' ') ? value.slice(1) : value);
  }

  private endLine(): ParsedSseEvent | undefined {
    const { line } = this;
    if (this.isData) {
      this.isData = false;
      this.hasFields = true;
      return undefined;
    }
    this.line = '';
    if (line === '') return this.endEvent();
    if (line.startsWith(':')) return undefined;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'data') {
      this.beginData(value);
      this.isData = false;
      this.hasFields = true;
    } else if (field === 'event') {
      this.eventName = value || 'message';
      this.hasFields = true;
    } else if (field === 'id' && !value.includes('\0')) {
      this.lastId = value;
      this.hasFields = true;
    } else if (field === 'retry' && /^\d+$/.test(value)) {
      this.retryMs = Math.min(60_000, Number(value));
      this.hasFields = true;
    }
    return undefined;
  }

  private endEvent(): ParsedSseEvent | undefined {
    const data = this.data.take();
    const { eventName, hasFields, retryMs } = this;
    this.eventName = 'message';
    this.dataLines = 0;
    this.retryMs = undefined;
    this.hasFields = false;
    if (!hasFields) return undefined;
    return {
      event: eventName,
      ...(typeof data === 'string' ? { data } : { data: '', tooLarge: data }),
      ...(this.lastId !== undefined ? { id: this.lastId } : {}),
      ...(retryMs !== undefined ? { retryMs } : {}),
    };
  }
}
