/** JSON that can be a whole conversation, many megabytes in one piece. It is read in steps, so that the thread is free in between. */
import { Pace } from '@goodvibes/sandbox';

/** Read at once, this takes a millisecond or two. */
const AT_ONCE_CHARS = 256 * 1024;

const QUOTE = 34;
const BACKSLASH = 92;
const OPENING = new Set([91, 123]);
const CLOSING = new Set([93, 125]);

export const isLongJson = (text: string): boolean => text.length > AT_ONCE_CHARS;

/** What `JSON.parse` gives, and it fails where that fails. */
export function parseLongJson(text: string, atOnceChars = AT_ONCE_CHARS): Promise<unknown> {
  return new LongJson(text, atOnceChars).read();
}

/**
 * Hands on the message in a line of a program, or the line itself when it is none. A short one is handed on at once;
 * a long one is read in steps, and what comes after it has to wait for the promise.
 */
export function readJsonLine(line: string, onMessage: (message: unknown) => void, onText: (line: string) => void = () => {}): Promise<void> | undefined {
  if (isLongJson(line)) return parseLongJson(line).then(onMessage, () => onText(line));
  let message: unknown;
  try {
    message = JSON.parse(line);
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

  constructor(private readonly text: string, private readonly atOnceChars: number) {}

  async read(): Promise<unknown> {
    const value = await this.value();
    this.skipSpace();
    if (this.at < this.text.length) throw this.wrong();
    return value;
  }

  /** `JSON.parse` reads what is short. Only objects and lists that are longer are taken apart here. */
  private async value(): Promise<unknown> {
    this.skipSpace();
    const end = this.endOf(this.at);
    if (end === undefined) return this.text[this.at] === '{' ? this.object() : this.list();
    const value: unknown = JSON.parse(this.text.slice(this.at, end));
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
