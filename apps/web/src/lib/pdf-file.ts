/** The objects a PDF is made of, read without its table of contents, so a damaged file opens too. */
import { DocumentSafetyLimitError, inflateStreamBytes } from '@goodvibes/documents';

const MAX_STREAM_BYTES = 8 * 1024 * 1024;
const MAX_INFLATED_BYTES = 24 * 1024 * 1024;
const MAX_INFLATE_RATIO = 100;
const MAX_NESTING = 50;

export class PdfName {
  constructor(readonly name: string) {}
}

/** One character for each byte. */
export class PdfString {
  constructor(readonly bytes: string) {}
}

export class PdfRef {
  constructor(readonly id: number) {}
}

/** An operator or another bare word. */
export class PdfWord {
  constructor(readonly word: string) {}
}

export type PdfDict = ReadonlyMap<string, PdfValue>;
export type PdfValue = number | boolean | null | PdfName | PdfString | PdfRef | PdfWord | readonly PdfValue[] | PdfDict;

const isDict = (value: PdfValue | undefined): value is PdfDict => value instanceof Map;
export const isList = (value: PdfValue | undefined): value is readonly PdfValue[] => Array.isArray(value);

export interface PdfStream {
  readonly dict: PdfDict;
  readonly text: string;
}

interface PdfObject {
  readonly at: number;
  readonly value: PdfValue;
  /** Where the bytes of a stream begin, and where the word is that ends them. */
  readonly stream?: { readonly start: number; readonly limit: number } | undefined;
}

const PERCENT = 37;
const LINE_END = /[\r\n]/g;
const WORD = /[^\0\t\n\f\r ()<>[\]{}/%]*/y;
const ESCAPES: Readonly<Record<string, string>> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };

/** Reads values one after another from a text that holds one character for each byte. */
export class PdfReader {
  constructor(readonly text: string, public at = 0) {}

  skipSpace(): void {
    for (;;) {
      const code = this.text.charCodeAt(this.at);
      if (code === 32 || code === 10 || code === 13 || code === 9 || code === 12 || code === 0) this.at += 1;
      else if (code === PERCENT) {
        LINE_END.lastIndex = this.at;
        this.at = LINE_END.exec(this.text)?.index ?? this.text.length;
      } else return;
    }
  }

  /** The next value or operator, or `undefined` at the end. */
  next(depth = 0): PdfValue | undefined {
    for (;;) {
      this.skipSpace();
      const first = this.text[this.at];
      if (first === undefined) return undefined;
      if (first === '/') {
        this.at += 1;
        return new PdfName(this.word().replace(/#([0-9a-f]{2})/gi, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))));
      }
      if (first === '(') return this.literal();
      if (first === '[') {
        this.at += 1;
        return this.values(']', depth + 1);
      }
      if (first === '<') {
        if (this.text[this.at + 1] !== '<') return this.hex();
        this.at += 2;
        const values = this.values('>>', depth + 1);
        const dict = new Map<string, PdfValue>();
        for (let i = 0; i + 1 < values.length; i += 2) {
          const key = values[i];
          if (key instanceof PdfName) dict.set(key.name, values[i + 1] ?? null);
        }
        return dict;
      }
      const word = this.word();
      if (!word) {
        // A bracket that closes nothing.
        this.at += 1;
        continue;
      }
      const number = Number.parseFloat(word);
      if (!Number.isNaN(number)) return number;
      if (/^[+-]+\d/.test(word)) return Number.parseFloat(word.replace(/^[+-]*(?=[+-])/, ''));
      if (word === 'true' || word === 'false') return word === 'true';
      return word === 'null' ? null : new PdfWord(word);
    }
  }

  private word(): string {
    const from = this.at;
    WORD.lastIndex = from;
    WORD.test(this.text);
    this.at = WORD.lastIndex;
    return this.text.slice(from, this.at);
  }

  private values(close: ']' | '>>', depth: number): readonly PdfValue[] {
    const values: PdfValue[] = [];
    for (;;) {
      this.skipSpace();
      if (this.text.startsWith(close, this.at)) {
        this.at += close.length;
        break;
      }
      const start = this.at;
      const value = this.next(depth);
      if (value === undefined) break;
      if (value instanceof PdfWord) {
        if (value.word === 'endobj' || value.word === 'endstream') {
          this.at = start;
          break;
        }
        const id = values.at(-2);
        if (value.word === 'R' && typeof id === 'number') {
          values.splice(-2, 2, new PdfRef(id));
          continue;
        }
      }
      values.push(value);
    }
    return depth > MAX_NESTING ? [] : values;
  }

  private literal(): PdfString {
    const special = /[()\\\r]/g;
    let from = this.at + 1;
    let open = 1;
    let bytes = '';
    special.lastIndex = from;
    for (let m = special.exec(this.text); m; m = special.exec(this.text)) {
      if (m[0] === '(') {
        open += 1;
        continue;
      }
      if (m[0] === ')') {
        open -= 1;
        if (open > 0) continue;
        this.at = m.index + 1;
        return new PdfString(bytes + this.text.slice(from, m.index));
      }
      bytes += this.text.slice(from, m.index);
      from = m.index + 1;
      if (m[0] === '\r') {
        bytes += '\n';
        if (this.text[from] === '\n') from += 1;
      } else {
        const octal = /[0-7]{1,3}/y;
        octal.lastIndex = from;
        const code = octal.exec(this.text)?.[0];
        const next = this.text[from] ?? '';
        if (code) {
          bytes += String.fromCharCode(Number.parseInt(code, 8) & 0xff);
          from += code.length;
        } else {
          from += next === '\r' && this.text[from + 1] === '\n' ? 2 : 1;
          if (next !== '\r' && next !== '\n') bytes += ESCAPES[next] ?? next;
        }
      }
      special.lastIndex = from;
    }
    this.at = this.text.length;
    return new PdfString(bytes + this.text.slice(from));
  }

  private hex(): PdfString {
    const found = this.text.indexOf('>', this.at);
    const end = found < 0 ? this.text.length : found;
    let digits = this.text.slice(this.at + 1, end);
    if (/[^0-9a-f]/i.test(digits)) digits = digits.replace(/[^0-9a-f]/gi, '');
    this.at = end + 1;
    let bytes = '';
    for (let i = 0; i < digits.length; i += 2) bytes += String.fromCharCode(Number.parseInt(digits.slice(i, i + 2).padEnd(2, '0'), 16));
    return new PdfString(bytes);
  }
}

function textOfBytes(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x8000) parts.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)));
  return parts.join('');
}

function bytesOfText(text: string): Uint8Array {
  return Uint8Array.from(text, (letter) => letter.charCodeAt(0));
}

function decodeAscii85(text: string): string {
  let out = '';
  let digits: number[] = [];
  const flush = (): void => {
    const missing = 5 - digits.length;
    let value = 0;
    for (let i = 0; i < 5; i += 1) value = value * 85 + (digits[i] ?? 84);
    const four = [value / 2 ** 24, value / 2 ** 16, value / 2 ** 8, value].map((v) => Math.floor(v) & 0xff);
    out += String.fromCharCode(...four.slice(0, 4 - missing));
    digits = [];
  };
  for (const letter of text.replace(/^\s*<~/, '')) {
    const code = letter.charCodeAt(0);
    if (letter === '~') break;
    if (letter === 'z' && digits.length === 0) out += '\0\0\0\0';
    else if (code >= 33 && code <= 117) digits.push(code - 33);
    if (digits.length === 5) flush();
  }
  if (digits.length > 1) flush();
  return out;
}

export class PdfFile {
  readonly version: string;
  private readonly text: string;
  private readonly objects = new Map<number, PdfObject>();
  private readonly opened = new Map<number, Promise<PdfStream | undefined>>();
  private readonly trailer = new Map<string, PdfValue>();
  private inflatedBytes = 0;

  private constructor(private readonly bytes: Uint8Array) {
    this.text = textOfBytes(bytes);
    const version = /%PDF-(\d+\.\d+)/.exec(this.text.slice(0, 1024))?.[1];
    if (!version) throw new Error('it is not a PDF, or it is damaged at its beginning.');
    this.version = version;
  }

  static async open(bytes: Uint8Array): Promise<PdfFile> {
    const file = new PdfFile(bytes);
    file.findObjects();
    if (file.resolve(file.trailer.get('Encrypt') ?? null) !== null) {
      throw new Error('it is protected. Open it in another program to read it.');
    }
    await file.unpackObjects();
    return file;
  }

  /** What a value stands for once references are followed. */
  resolve(value: PdfValue | undefined): PdfValue {
    let current = value;
    for (let i = 0; current instanceof PdfRef && i < 10; i += 1) current = this.objects.get(current.id)?.value;
    return current === undefined || current instanceof PdfRef ? null : current;
  }

  dict(value: PdfValue | undefined): PdfDict | undefined {
    const found = this.resolve(value);
    return isDict(found) ? found : undefined;
  }

  list(value: PdfValue | undefined): readonly PdfValue[] | undefined {
    const found = this.resolve(value);
    return isList(found) ? found : undefined;
  }

  name(value: PdfValue | undefined): string | undefined {
    const found = this.resolve(value);
    return found instanceof PdfName ? found.name : undefined;
  }

  number(value: PdfValue | undefined): number | undefined {
    const found = this.resolve(value);
    return typeof found === 'number' ? found : undefined;
  }

  /** The object everything else hangs from. */
  get root(): PdfDict | undefined {
    return this.dict(this.trailer.get('Root')) ?? this.ofType('Catalog').at(-1);
  }

  ofType(type: string): readonly PdfDict[] {
    return [...this.objects.values()].flatMap(({ value }) => (isDict(value) && this.name(value.get('Type')) === type ? [value] : []));
  }

  /** What a stream holds, or `undefined` when it cannot be read. Each is read once. */
  stream(ref: PdfValue | undefined): Promise<PdfStream | undefined> {
    if (!(ref instanceof PdfRef)) return Promise.resolve(undefined);
    const known = this.opened.get(ref.id) ?? this.readStream(ref.id);
    this.opened.set(ref.id, known);
    return known;
  }

  private findObjects(): void {
    const start = /(\d+)[\0\t\n\f\r ]+\d+[\0\t\n\f\r ]+obj(?![a-z])|\btrailer\b/g;
    for (let m = start.exec(this.text); m; m = start.exec(this.text)) {
      const reader = new PdfReader(this.text, start.lastIndex);
      const value = reader.next() ?? null;
      start.lastIndex = Math.max(start.lastIndex, reader.at);
      if (isDict(value) && (m[1] === undefined || this.name(value.get('Type')) === 'XRef')) {
        for (const [key, entry] of value) this.trailer.set(key, entry);
      }
      if (m[1] === undefined) continue;
      const id = Number(m[1]);
      reader.skipSpace();
      if (!isDict(value) || !this.text.startsWith('stream', reader.at)) {
        this.objects.set(id, { at: m.index, value });
        continue;
      }
      let from = reader.at + 'stream'.length;
      if (this.text[from] === '\r') from += 1;
      if (this.text[from] === '\n') from += 1;
      const length = this.number(value.get('Length')) ?? 0;
      const near = /[\0\t\n\f\r ]*endstream/y;
      near.lastIndex = from + length;
      const limit = length > 0 && near.test(this.text) ? near.lastIndex - 'endstream'.length : this.text.indexOf('endstream', from);
      if (limit < 0) break;
      this.objects.set(id, { at: m.index, value, stream: { start: from, limit } });
      start.lastIndex = limit;
    }
  }

  /** Newer files keep most of their objects packed together in streams. */
  private async unpackObjects(): Promise<void> {
    const packed = [...this.objects].filter(([, { value, stream }]) => stream && isDict(value) && this.name(value.get('Type')) === 'ObjStm');
    for (const [id, { at }] of packed) {
      const stream = await this.stream(new PdfRef(id));
      if (!stream) continue;
      const first = this.number(stream.dict.get('First')) ?? 0;
      const index = new PdfReader(stream.text.slice(0, first));
      for (let i = this.number(stream.dict.get('N')) ?? 0; i > 0; i -= 1) {
        const inner = index.next();
        const offset = index.next();
        if (typeof inner !== 'number' || typeof offset !== 'number') break;
        // What was changed later stands further down in the file.
        if ((this.objects.get(inner)?.at ?? -1) > at) continue;
        this.objects.set(inner, { at, value: new PdfReader(stream.text, first + offset).next() ?? null });
      }
    }
  }

  private async readStream(id: number): Promise<PdfStream | undefined> {
    const object = this.objects.get(id);
    const dict = object?.value;
    if (!object?.stream || !isDict(dict)) return undefined;
    const { start, limit } = object.stream;
    const length = this.number(dict.get('Length')) ?? -1;
    // A stated length that ends elsewhere is wrong: the line break before the closing word is then not part of the data.
    const isRight = length >= 0 && start + length <= limit && /^\s*$/.test(this.text.slice(start + length, limit));
    const end = isRight ? start + length : limit - (/\r\n$/.test(this.text.slice(limit - 2, limit)) ? 2 : /[\r\n]$/.test(this.text.slice(limit - 1, limit)) ? 1 : 0);
    let data = this.bytes.subarray(start, end);
    const filter = this.resolve(dict.get('Filter'));
    for (const entry of isList(filter) ? filter : filter === null ? [] : [filter]) {
      const kind = this.name(entry);
      if (kind === 'ASCII85Decode') data = bytesOfText(decodeAscii85(textOfBytes(data)));
      else if (kind === 'ASCIIHexDecode') data = bytesOfText(readHex(textOfBytes(data)));
      else if (kind === 'FlateDecode') {
        const inflated = await this.inflate(data, id);
        if (!inflated) return undefined;
        data = inflated;
      } else return undefined;
    }
    return { dict, text: textOfBytes(data) };
  }

  private async inflate(data: Uint8Array, id: number): Promise<Uint8Array | undefined> {
    const left = MAX_INFLATED_BYTES - this.inflatedBytes;
    if (left <= 0) throw new DocumentSafetyLimitError(`PDF total decompressed size exceeds safety limit (${MAX_INFLATED_BYTES} bytes)`);
    let inflated: Uint8Array;
    try {
      inflated = await inflateStreamBytes(data, 'deflate', Math.min(MAX_STREAM_BYTES, left));
    } catch (err) {
      if (err instanceof DocumentSafetyLimitError) throw err;
      return undefined;
    }
    if (inflated.byteLength / Math.max(1, data.byteLength) > MAX_INFLATE_RATIO) {
      throw new DocumentSafetyLimitError(`PDF object ${id} stream rejected (suspicious compression ratio)`);
    }
    this.inflatedBytes += inflated.byteLength;
    return inflated;
  }
}

function readHex(text: string): string {
  const value = new PdfReader(`<${text.replace(/>[\s\S]*$/, '')}>`).next();
  return value instanceof PdfString ? value.bytes : '';
}
