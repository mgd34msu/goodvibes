/** JSON with very long texts in it, made and read piece by piece, so that nothing else has to wait for all of it. */

const LONG_TEXT_CHARS = 256 * 1024;
const PIECE_CHARS = 64 * 1024;
/** Deeper than any call nests its texts. */
const MAX_DEPTH = 12;

/** As it stands in JSON, without the quotes around it. */
const inJson = (text: string): string => JSON.stringify(text).slice(1, -1);

/** A text of any size that is written piece by piece. It is put together only where somebody needs all of it at once. */
export class PiecedText {
  /** How many characters it takes in JSON. */
  jsonChars = 0;
  private readonly written: string[] = [];

  add(piece: string): void {
    this.written.push(inJson(piece));
    this.jsonChars += this.written.at(-1)!.length;
  }

  addBefore(piece: string): void {
    this.written.unshift(inJson(piece));
    this.jsonChars += this.written[0]!.length;
  }

  get isLong(): boolean {
    return this.jsonChars > LONG_TEXT_CHARS;
  }

  /** The pieces of its JSON, without the quotes around it. */
  inJson(): Iterable<string> {
    return this.written;
  }

  toString(): string {
    return JSON.parse(`"${this.written.join('')}"`) as string;
  }

  toJSON(): string {
    return this.toString();
  }
}

export function hasLongText(value: unknown, depth = 0): boolean {
  if (typeof value === 'string') return value.length > LONG_TEXT_CHARS;
  if (!value || typeof value !== 'object' || depth > MAX_DEPTH) return false;
  if (value instanceof PiecedText) return value.isLong;
  for (const part of Array.isArray(value) ? value : Object.values(value)) if (hasLongText(part, depth + 1)) return true;
  return false;
}

/** Stands for a long text and occurs in no other one. */
const newMark = (): string => `long-text-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-`;

/** A long text as it stands in JSON, without the quotes around it. */
function* piecesOf(text: string | PiecedText): Generator<string> {
  if (typeof text !== 'string') yield* text.inJson();
  else for (let at = 0; at < text.length; at += PIECE_CHARS) yield inJson(text.slice(at, at + PIECE_CHARS));
}

/** The JSON of a value as it was when this was made. Its long texts are only written when they are gone through. */
export class LongJson implements Iterable<string> {
  private readonly mark = newMark();
  /** Each stands in the JSON as a name: the mark and its number. */
  private readonly texts: Array<string | PiecedText> = [];
  private nameChars = 0;
  private readonly json: string;
  private chars: number | undefined;

  constructor(value: unknown, space?: number) {
    this.json = JSON.stringify(value, (_key, part: unknown) =>
      (typeof part === 'string' && part.length > LONG_TEXT_CHARS ? this.nameOf(part) : this.withNames(part)), space);
  }

  private nameOf(text: string | PiecedText): string {
    const name = `${this.mark}${this.texts.push(text) - 1}`;
    this.nameChars += name.length;
    return name;
  }

  /** `JSON.stringify` would put the pieces of a text together as soon as it gets to it. */
  private withNames(part: unknown): unknown {
    if (!part || typeof part !== 'object') return part;
    const isPieced = (one: unknown): one is PiecedText => one instanceof PiecedText;
    if (Array.isArray(part)) return part.some(isPieced) ? part.map((one: unknown) => (isPieced(one) ? this.nameOf(one) : one)) : part;
    return Object.values(part).some(isPieced)
      ? Object.fromEntries(Object.entries(part).map(([key, one]) => [key, isPieced(one) ? this.nameOf(one) : one]))
      : part;
  }

  *[Symbol.iterator](): Generator<string> {
    let at = 0;
    for (let from = this.json.indexOf(`"${this.mark}`); from >= 0; from = this.json.indexOf(`"${this.mark}`, at)) {
      yield this.json.slice(at, from + 1);
      at = this.json.indexOf('"', from + 1);
      yield* piecesOf(this.texts[Number(this.json.slice(from + 1 + this.mark.length, at))]!);
    }
    yield this.json.slice(at);
  }

  /** The JSON has at least as many characters: its long texts as they are, without what is written in another way. */
  get leastChars(): number {
    return this.texts.reduce((chars, text) => chars + (typeof text === 'string' ? text.length : text.jsonChars), this.json.length - this.nameChars);
  }

  isLongerThan(chars: number): boolean {
    // A character takes six at most.
    if (this.leastChars * 6 <= chars) return false;
    if (this.leastChars > chars) return true;
    this.chars ??= this.countChars();
    return this.chars > chars;
  }

  private countChars(): number {
    let chars = this.json.length - this.nameChars;
    for (const text of this.texts) {
      if (typeof text !== 'string') chars += text.jsonChars;
      else for (const { length } of piecesOf(text)) chars += length;
    }
    return chars;
  }
}

/** JSON as a text, or in pieces where there is a very long text in the value. */
export const jsonOf = (value: unknown, space?: number): string | LongJson =>
  (hasLongText(value) ? new LongJson(value, space) : JSON.stringify(value, null, space));

export const isLongerThan = (json: string | LongJson, chars: number): boolean =>
  (typeof json === 'string' ? json.length > chars : json.isLongerThan(chars));

/** Pieces of a text cut anew: each has as many characters as `chars` says for it, and the last one what is left. */
export function* cutAnew(pieces: Iterable<string>, chars: () => number): Generator<{ readonly data: string; readonly final: boolean }> {
  let held = '';
  let next = chars();
  for (const piece of pieces) {
    held += piece;
    let at = 0;
    while (held.length - at > next) {
      yield { data: held.slice(at, at + next), final: false };
      at += next;
      next = chars();
    }
    held = held.slice(at);
  }
  yield { data: held, final: true };
}

/** Up to where a part of a JSON text has no escape sequence that it cuts off. */
function wholeEscapes(json: string): number {
  const last = json.lastIndexOf('\\');
  if (last < 0 || last < json.length - 6) return json.length;
  let first = last;
  while (first > 0 && json[first - 1] === '\\') first -= 1;
  // Of an even number each two are one backslash.
  if ((last - first) % 2 === 1) return json.length;
  return last + 1 < json.length && json[last + 1] !== 'u' ? json.length : last;
}

/** The next quote that begins or ends a text, or -1. */
function nextQuote(json: string, from: number): number {
  for (let at = json.indexOf('"', from); at >= 0; at = json.indexOf('"', at + 1)) {
    let first = at;
    while (first > 0 && json[first - 1] === '\\') first -= 1;
    if ((at - first) % 2 === 0) return at;
  }
  return -1;
}

/** Reads a JSON text that comes in parts. What is in the middle of a long text is read at once, and only the rest at the end. */
export class JsonReader {
  private readonly parts: string[] = [];
  private readonly texts: string[][] = [];
  private readonly mark = newMark();
  private cutOff = '';
  /** Whether the first `known` parts end in the middle of a text. */
  private isInText = false;
  private known = 0;
  private isLastText = false;

  add(json: string): void {
    const all = this.cutOff + json;
    const end = wholeEscapes(all);
    this.cutOff = all.slice(end);
    const part = all.slice(0, end);
    if (part.length < PIECE_CHARS / 2 || nextQuote(part, 0) >= 0 || !this.endsInText()) {
      this.parts.push(part);
      this.isLastText = false;
      return;
    }
    const text = JSON.parse(`"${part}"`) as string;
    if (this.isLastText) {
      this.texts.at(-1)!.push(text);
      return;
    }
    this.parts.push(`${this.mark}${this.texts.length};`);
    this.known = this.parts.length;
    this.texts.push([text]);
    this.isLastText = true;
  }

  private endsInText(): boolean {
    for (; this.known < this.parts.length; this.known += 1) {
      const part = this.parts[this.known]!;
      for (let at = nextQuote(part, 0); at >= 0; at = nextQuote(part, at + 1)) this.isInText = !this.isInText;
    }
    return this.isInText;
  }

  /** What `JSON.parse` gives for all of it. */
  end(): unknown {
    const json = this.rest().join('');
    const root = { value: JSON.parse(json) as unknown };
    const marked = this.marked(root);
    if (!marked) return JSON.parse(this.withoutMarks(json));
    for (const { holder, key, pieces } of marked) holder[key] = pieces.join('');
    return root.value;
  }

  /** The same, for a rest that is long too: `read` reads it in steps, and `join` puts texts of any size together without holding up the rest. */
  async endInSteps(read: (json: string) => Promise<unknown>, join: (pieces: readonly string[]) => Promise<string>): Promise<unknown> {
    const json = await join(this.rest());
    const root = { value: await read(json) };
    const marked = this.marked(root);
    if (!marked) return read(this.withoutMarks(json));
    for (const { holder, key, pieces } of marked) holder[key] = await join(pieces);
    return root.value;
  }

  /** All of it, with a mark in the place of each text that is read already. */
  private rest(): readonly string[] {
    return [...this.parts, this.cutOff];
  }

  /** The JSON as it came. */
  private withoutMarks(json: string): string {
    return this.texts.reduce((all, parts, i) => all.replace(`${this.mark}${i};`, () => JSON.stringify(parts.join('')).slice(1, -1)), json);
  }

  /** Where in what was read of the rest the long texts belong, and what each consists of. Undefined when one of them is a name instead of a value. */
  private marked(root: Record<string, unknown>): readonly MarkedText[] | undefined {
    const found: MarkedText[] = [];
    let left = this.texts.length;
    const piecesOf = (value: string): string[] => {
      const pieces: string[] = [];
      let from = 0;
      for (let at = value.indexOf(this.mark); at >= 0; at = value.indexOf(this.mark, from)) {
        const end = value.indexOf(';', at);
        pieces.push(value.slice(from, at));
        for (const piece of this.texts[Number(value.slice(at + this.mark.length, end))]!) pieces.push(piece);
        from = end + 1;
        left -= 1;
      }
      if (from > 0) pieces.push(value.slice(from));
      return pieces;
    };
    const look = (holder: Record<string, unknown>): void => {
      for (const key of Object.keys(holder)) {
        if (left === 0) return;
        const value = holder[key];
        if (typeof value === 'string') {
          const pieces = piecesOf(value);
          if (pieces.length > 0) found.push({ holder, key, pieces });
        } else if (value && typeof value === 'object') {
          look(value as Record<string, unknown>);
        }
      }
    };
    look(root);
    return left === 0 ? found : undefined;
  }
}

interface MarkedText {
  readonly holder: Record<string, unknown>;
  readonly key: string;
  readonly pieces: readonly string[];
}
