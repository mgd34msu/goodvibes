/**
 * Reads the XML of an Office file in one pass, while it comes in pieces. However it is made, it takes no longer than its
 * length: nothing in it is looked for again and again.
 */
import { DamagedDocument, LONGEST_PART } from './archive.ts';

const SLASH = 47;
const COLON = 58;
const TAG_END = 62;
const BLANK = 32;
const DOUBLE_QUOTE = 34;
const SINGLE_QUOTE = 39;
const CDATA = '<![CDATA[';

const NAMED: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** A long text is worked through in parts, or millions of signs in it would take a gigabyte. */
const PART = 256 * 1024;
/** Longer than any sign for a character. */
const LONGEST_SIGN = 100;

export function decodeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  if (raw.length > PART) {
    const parts: string[] = [];
    for (let at = 0; at < raw.length;) {
      let end = Math.min(raw.length, at + PART);
      const sign = raw.lastIndexOf('&', end - 1);
      if (end < raw.length && sign > end - LONGEST_SIGN) end = sign;
      parts.push(decodeXmlEntities(raw.slice(at, end)));
      at = end;
    }
    return parts.join('');
  }
  return raw.replace(/&(?:#(\d+)|#x([\da-f]+)|(amp|lt|gt|quot|apos));/gi, (_whole, decimal?: string, hex?: string, name?: string) => {
    if (name !== undefined) return NAMED[name.toLowerCase()] ?? '';
    const code = hex === undefined ? Number.parseInt(decimal ?? '', 10) : Number.parseInt(hex, 16);
    // XML has no character 0.
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

const ATTRIBUTE = /\s([^\s=<>"'/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function findAttribute(tag: string, name: string, isPrefixed: boolean): string | undefined {
  // Most tags that are asked don't have it.
  if (!tag.includes(name)) return undefined;
  ATTRIBUTE.lastIndex = 0;
  for (let found = ATTRIBUTE.exec(tag); found; found = ATTRIBUTE.exec(tag)) {
    const [, key = '', double, single] = found;
    if ((key === name && !isPrefixed) || (key.endsWith(name) && key.charCodeAt(key.length - name.length - 1) === COLON)) return decodeXmlEntities(double ?? single ?? '');
  }
  return undefined;
}

/** An attribute of a tag, whatever prefix it has. */
export const attribute = (tag: string, name: string): string | undefined => findAttribute(tag, name, false);

/** The id by which a tag refers to another part of the file. It always has a prefix, unlike an id of the element itself. */
export const relationId = (tag: string): string => findAttribute(tag, 'id', true) ?? '';

/** Whether something is switched on: a tag that only stands there says so too. */
export const isOn = (tag: string): boolean => !/^(?:0|false|off)$/.test(attribute(tag, 'val') ?? '');

/** Gets the elements in their order, by their names without a prefix. */
export interface XmlHandler {
  /** Whether the text is wanted that stands here. */
  readonly wantsText: boolean;
  /** Says `false` when nothing in this element is of interest. It is not told of its end then. */
  open(name: string, tag: string): boolean | void;
  close(name: string): void;
  text(text: string): void;
}

/** Where the tag that begins before `at` ends. The sign for it can also stand in quotes. */
function endOfTag(xml: string, at: number): number {
  let quote = 0;
  for (let i = at; i < xml.length; i += 1) {
    const char = xml.charCodeAt(i);
    if (quote !== 0) {
      if (char === quote) quote = 0;
    } else if (char === TAG_END) return i;
    else if (char === DOUBLE_QUOTE || char === SINGLE_QUOTE) quote = char;
  }
  return -1;
}

/** The name that begins at `from`, without its prefix. */
function nameAt(xml: string, from: number, tagEnd: number): string {
  let start = from;
  let end = from;
  for (; end < tagEnd; end += 1) {
    const char = xml.charCodeAt(end);
    if (char <= BLANK || char === SLASH) break;
    if (char === COLON) start = end + 1;
  }
  return xml.slice(start, end);
}

export class XmlReader {
  /** What has begun and isn't over, and what has come since. */
  private rest = '';
  private since: string[] = [];
  private sinceChars = 0;
  /** So many elements are open. */
  private depth = 0;
  /** Nothing is of interest until only so many are open. */
  private skipsTo: number | undefined;

  constructor(private readonly handler: XmlHandler) {}

  /** So much has come that the handler wasn't told of. */
  get waiting(): number {
    return this.rest.length + this.sinceChars;
  }

  push(piece: string): void {
    this.since.push(piece);
    this.sinceChars += piece.length;
    if (this.waiting > LONGEST_PART) throw new DamagedDocument('The file is refused: one text in it is too long to be real.');
    // Something long is looked at again when there is twice as much of it, not with each piece.
    if (this.sinceChars >= this.rest.length) this.readOn();
  }

  /** To be called when all has come. */
  end(): void {
    this.readOn();
    if (this.depth > 0 || this.rest.trim() !== '') throw new DamagedDocument('The file is damaged: the text in it ends too early.');
  }

  private readOn(): void {
    const xml = [this.rest, ...this.since].join('');
    this.since = [];
    this.sinceChars = 0;
    this.rest = xml.slice(this.read(xml));
  }

  /** Reads as far as everything is there, and says up to where that was. */
  private read(xml: string): number {
    for (let at = 0; ;) {
      const open = xml.indexOf('<', at);
      const isWanted = this.skipsTo === undefined && this.handler.wantsText;
      if (open < 0) return isWanted ? at : xml.length;
      if (!isWanted) at = open;
      const isSpecial = xml.startsWith('<!', open) || xml.startsWith('<?', open);
      if (isSpecial && xml.length - open < CDATA.length) return at;
      const isRaw = isSpecial && xml.startsWith(CDATA, open);
      const closing = isRaw ? ']]>' : xml.startsWith('<!--', open) ? '-->' : '>';
      const end = isSpecial ? xml.indexOf(closing, open + 2) : endOfTag(xml, open + 1);
      if (end < 0) return at;
      if (isWanted && open > at) this.handler.text(decodeXmlEntities(xml.slice(at, open)));
      at = end + closing.length;
      if (isRaw && isWanted) this.handler.text(xml.slice(open + CDATA.length, end));
      if (!isSpecial) this.tag(xml, open, end);
    }
  }

  private tag(xml: string, open: number, end: number): void {
    if (xml.charCodeAt(open + 1) === SLASH) {
      this.depth = Math.max(0, this.depth - 1);
      if (this.skipsTo === undefined) this.handler.close(nameAt(xml, open + 2, end));
      else if (this.depth <= this.skipsTo) this.skipsTo = undefined;
      return;
    }
    const isEmpty = xml.charCodeAt(end - 1) === SLASH;
    if (this.skipsTo === undefined) {
      const name = nameAt(xml, open + 1, end);
      if (this.handler.open(name, xml.slice(open, end + 1)) === false) {
        if (!isEmpty) this.skipsTo = this.depth;
      } else if (isEmpty) this.handler.close(name);
    }
    if (!isEmpty) this.depth += 1;
  }
}

/** Reads a whole text. */
export function readXml(xml: string, handler: XmlHandler): void {
  const reader = new XmlReader(handler);
  reader.push(xml);
  reader.end();
}

/** The opening tag everything else is in. */
export function rootTag(xml: string): string {
  const begin = xml.search(/<[A-Za-z_]/);
  const end = begin < 0 ? -1 : endOfTag(xml, begin + 1);
  return end < 0 ? '' : xml.slice(begin, end + 1);
}

/** With the texts that stand in it raw written like the others. */
export function withoutRawTexts(xml: string): string {
  let plain = '';
  let from = 0;
  for (let at = xml.indexOf(CDATA); at >= 0; at = xml.indexOf(CDATA, from)) {
    const end = xml.indexOf(']]>', at);
    if (end < 0) break;
    plain += xml.slice(from, at) + xml.slice(at + CDATA.length, end).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    from = end + 3;
  }
  return plain + xml.slice(from);
}

export interface XmlElement {
  readonly name: string;
  readonly tag: string;
  /** What stands in it, without what stands in elements within. */
  readonly text: string;
}

/** The elements with these names, in their order. One within another is missing. */
export function elementsIn(xml: string, ...names: readonly string[]): readonly XmlElement[] {
  const wanted = new Set(names);
  const found: XmlElement[] = [];
  let now: { readonly name: string; readonly tag: string; text: string } | undefined;
  let inside = 0;
  readXml(xml, {
    get wantsText() { return now !== undefined && inside === 0; },
    open: (name, tag) => {
      if (now) inside += 1;
      else if (wanted.has(name)) now = { name, tag, text: '' };
    },
    close: () => {
      if (inside > 0) inside -= 1;
      else if (now) {
        found.push(now);
        now = undefined;
      }
    },
    text: (text) => { if (now) now.text += text; },
  });
  return found;
}
