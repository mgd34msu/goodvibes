/** JSON that can be a whole conversation, many megabytes in one piece. It is read in steps, so that the thread is free in between. */
import { JsonReader } from '@goodvibes/contracts/large-json';
import { joinText } from './string-join-thread.ts';
import { Pace } from './cooperative-scheduling.ts';

/** Read at once, this takes a millisecond or two. */
export const JSON_AT_ONCE_CHARS = 256 * 1024;
/** Of a long text in the JSON, so much is read at once. */
const PIECE_CHARS = 64 * 1024;

const QUOTE = 34;
const BACKSLASH = 92;
const OPENING = new Set([91, 123]);
const CLOSING = new Set([93, 125]);

/** `JSON.parse`, or what reads numbers in its own way. */
export type ReadJson = (text: string) => unknown;

export const isLongJson = (text: string): boolean => text.length > JSON_AT_ONCE_CHARS;

/** What `JSON.parse` gives, and it fails where that fails. */
export const parseLongJson = (text: string, read: ReadJson = JSON.parse, atOnceChars = JSON_AT_ONCE_CHARS): Promise<unknown> =>
  readJsonPieces(cut(text), (json) => readRestOfJson(json, read, atOnceChars));

/** Reads messages that come one after the other. What comes behind a long one waits until that is read. */
export class JsonInOrder {
  private reading: Promise<unknown> | undefined;

  constructor(private readonly parse: ReadJson = JSON.parse) {}

  /** The message, or a promise for it. */
  read(text: string): unknown {
    if (!this.reading && !isLongJson(text)) return this.parse(text);
    const parse = (): unknown => (isLongJson(text) ? parseLongJson(text, this.parse) : this.parse(text));
    const mine = this.reading ? this.reading.then(parse, parse) : parseLongJson(text, this.parse);
    this.reading = mine;
    const isDone = (): void => {
      if (this.reading === mine) this.reading = undefined;
    };
    mine.then(isDone, isDone);
    return mine;
  }
}

function* cut(text: string): Generator<string> {
  for (let at = 0; at < text.length; at += PIECE_CHARS) yield text.slice(at, at + PIECE_CHARS);
}

/** What `read` gives for a body, in the pieces it came in. A long one is read in steps. */
export async function readJsonBytes(pieces: readonly Uint8Array[], read: ReadJson = JSON.parse): Promise<unknown> {
  const decoder = new TextDecoder();
  if (pieces.reduce((bytes, piece) => bytes + piece.byteLength, 0) > JSON_AT_ONCE_CHARS) {
    return readJsonPieces(decoded(pieces, decoder), (json) => readRestOfJson(json, read));
  }
  return read(pieces.map((piece) => decoder.decode(piece, { stream: true })).join('') + decoder.decode());
}

/** Reads long texts as they come, and then `readRest` what is around them. */
async function readJsonPieces(pieces: Iterable<string>, readRest: (json: string) => Promise<unknown>): Promise<unknown> {
  const reader = new JsonReader();
  const pace = new Pace();
  for (const piece of pieces) {
    reader.add(piece);
    if (pace.isDue()) await pace.rest();
  }
  return reader.endInSteps(readRest, joinText);
}

/** For `JsonReader.endInSteps`: long lists and objects are taken apart, and `read` reads what is in them. */
export const readRestOfJson = (json: string, read: ReadJson = JSON.parse, atOnceChars = JSON_AT_ONCE_CHARS): Promise<unknown> =>
  new LongJson(json, read, atOnceChars).read();

function* decoded(pieces: readonly Uint8Array[], decoder: TextDecoder): Generator<string> {
  for (const piece of pieces) {
    for (let at = 0; at < piece.byteLength; at += PIECE_CHARS) yield decoder.decode(piece.subarray(at, at + PIECE_CHARS), { stream: true });
  }
  yield decoder.decode();
}

/**
 * Hands on the message in a line of a program, or the line itself when it is none. A short one is handed on at once;
 * a long one is read in steps, and what comes after it has to wait for the promise.
 */
export function readJsonLine(
  line: string, onMessage: (message: unknown) => void, onText: (line: string) => void = () => {}, read: ReadJson = JSON.parse,
): Promise<void> | undefined {
  if (isLongJson(line)) return parseLongJson(line, read).then(onMessage, () => onText(line));
  let message: unknown;
  try {
    message = read(line);
  } catch {
    onText(line);
    return undefined;
  }
  onMessage(message);
  return undefined;
}

class LongJson {
  private at = 0;
  private readonly pace = new Pace();

  constructor(private readonly text: string, private readonly readJson: ReadJson, private readonly atOnceChars: number) {}

  async read(): Promise<unknown> {
    const value = await this.value();
    this.skipSpace();
    if (this.at < this.text.length) throw this.wrong();
    return value;
  }

  /** `readJson` reads what is short. Only objects and lists that are longer are taken apart here. */
  private async value(): Promise<unknown> {
    this.skipSpace();
    const end = this.endOf(this.at);
    if (end === undefined) return this.text[this.at] === '{' ? this.object() : this.list();
    const value = this.readJson(this.text.slice(this.at, end));
    this.at = end;
    if (this.pace.isDue()) await this.pace.rest();
    return value;
  }

  private async object(): Promise<unknown> {
    const entries: Array<readonly [string, unknown]> = [];
    this.at += 1;
    while (!this.takes('}')) {
      if (entries.length > 0) this.expect(',');
      this.skipSpace();
      const end = this.endOfString(this.at);
      const name = String(JSON.parse(this.text.slice(this.at, end)));
      this.at = end;
      this.expect(':');
      entries.push([name, await this.value()]);
    }
    return Object.fromEntries(entries);
  }

  private async list(): Promise<unknown> {
    const values: unknown[] = [];
    this.at += 1;
    while (!this.takes(']')) {
      if (values.length > 0) this.expect(',');
      values.push(await this.value());
    }
    return values;
  }

  /** Where the value that begins here ends; undefined for an object or a list that is too long to be read at once. */
  private endOf(from: number): number | undefined {
    const { text } = this;
    const first = text.charCodeAt(from);
    if (first === QUOTE) return this.endOfString(from);
    if (!OPENING.has(first)) {
      let end = from;
      while (end < text.length && !',]} \t\r\n'.includes(text[end]!)) end += 1;
      return end;
    }
    let open = 0;
    const last = Math.min(text.length, from + this.atOnceChars);
    for (let at = from; at < last; at += 1) {
      const char = text.charCodeAt(at);
      if (char === QUOTE) at = this.endOfString(at) - 1;
      else if (OPENING.has(char)) open += 1;
      else if (CLOSING.has(char)) {
        open -= 1;
        if (open === 0) return at + 1;
      }
    }
    return undefined;
  }

  private endOfString(from: number): number {
    const { text } = this;
    for (let end = text.indexOf('"', from + 1); end !== -1; end = text.indexOf('"', end + 1)) {
      let before = end - 1;
      while (text.charCodeAt(before) === BACKSLASH) before -= 1;
      if ((end - before) % 2 === 1) return end + 1;
    }
    throw this.wrong();
  }

  private skipSpace(): void {
    while (' \t\r\n'.includes(this.text[this.at] ?? 'end')) this.at += 1;
  }

  private takes(char: string): boolean {
    this.skipSpace();
    if (this.text[this.at] !== char) return false;
    this.at += 1;
    return true;
  }

  private expect(char: string): void {
    if (!this.takes(char)) throw this.wrong();
  }

  private wrong(): Error {
    return new SyntaxError(`Not valid JSON at ${this.at}`);
  }
}
