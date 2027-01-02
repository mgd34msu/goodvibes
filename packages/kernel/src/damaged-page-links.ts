import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { writeAllSync } from '@goodvibes/sandbox';

/** How SQLite marks the pages of a table: those with rows, and those that only say on which pages the rows are. */
const ROWS = 0x0d;
const LINKS = 0x05;
/** How its list of pages marks one that another page leads to. */
const HAS_PARENT = 5;
/** SQLite uses the page with this byte for its locks only. */
const LOCK_BYTE = 0x4000_0000;
/** A tree of pages is never this deep. */
const DEEPEST = 20;

/** Reads a number as SQLite stores it: seven bits in a byte, all eight in a ninth. */
function readVarint(page: Buffer, at: number): { readonly value: bigint; readonly next: number } {
  let value = 0n;
  for (let i = 0; i < 9; i += 1) {
    const byte = BigInt(page.readUInt8(at + i));
    if (i === 8) return { value: (value << 8n) | byte, next: at + 9 };
    value = (value << 7n) | (byte & 0x7fn);
    if (byte < 0x80n) return { value, next: at + i + 1 };
  }
  return { value, next: at + 9 };
}

function varint(value: bigint): Buffer {
  const bits = BigInt.asUintN(64, value);
  if (bits >> 56n) {
    const bytes = [Number(bits & 0xffn)];
    for (let rest = bits >> 8n, i = 0; i < 8; i += 1, rest >>= 7n) bytes.unshift(Number(rest & 0x7fn) | 0x80);
    return Buffer.from(bytes);
  }
  const bytes = [Number(bits & 0x7fn)];
  for (let rest = bits >> 7n; rest > 0n; rest >>= 7n) bytes.unshift(Number(rest & 0x7fn) | 0x80);
  return Buffer.from(bytes);
}

/** Of the first 100 bytes, which say how the database is stored: how large a page is, and nothing when that can't be. */
function pageSizeIn(head: Buffer): number | undefined {
  const size = head.readUInt16BE(16) === 1 ? 65_536 : head.readUInt16BE(16);
  return size < 512 ? undefined : size;
}

/**
 * The first page says how many there are. When the end of the file is missing, SQLite opens nothing of the rest because of
 * that, so it gets the number of those that are there. `path` is a copy of the database.
 */
export function countPagesAnew(path: string): void {
  const file = openSync(path, 'r+');
  try {
    const head = Buffer.alloc(100);
    const size = readSync(file, head, 0, 100, 0) < 100 ? undefined : pageSizeIn(head);
    if (size === undefined) return;
    const pages = Math.ceil(fstatSync(file).size / size);
    if (head.readUInt32BE(28) <= pages) return;
    head.writeUInt32BE(pages, 28);
    writeAllSync(file, head.subarray(28, 32), 28);
  } finally {
    closeSync(file);
  }
}

/**
 * In a large table some pages only say on which other pages the rows are. When one of them is damaged, thousands of rows can't
 * be reached although their own pages are in order. SQLite also keeps a list of which page leads to which, and from that the
 * damaged page is written anew. `path` is a copy of the database, without changes that are still in a file of their own.
 */
export function mendPageLinks(path: string): void {
  const file = openSync(path, 'r+');
  try {
    const head = Buffer.alloc(100);
    if (readSync(file, head, 0, 100, 0) < 100) return;
    const size = pageSizeIn(head);
    // Without that list there is nothing to go by.
    if (size === undefined || head.readUInt32BE(52) === 0) return;
    new PageLinks(file, size, size - head.readUInt8(20), Math.floor(fstatSync(file).size / size)).mend();
  } finally {
    closeSync(file);
  }
}

class PageLinks {
  private readonly below = new Map<number, number[]>();

  constructor(private readonly file: number, private readonly size: number, private readonly usable: number, private readonly pages: number) {}

  mend(): void {
    const perList = Math.floor(this.usable / 5);
    const lockPage = LOCK_BYTE / this.size + 1;
    for (let first = 2; first <= this.pages; first += perList + 1) {
      const at = first === lockPage ? first + 1 : first;
      const list = this.read(at);
      for (let i = 0; i < perList && at + 1 + i <= this.pages; i += 1) {
        const parent = list.readUInt32BE(i * 5 + 1);
        if (list.readUInt8(i * 5) !== HAS_PARENT || parent < 1 || parent > this.pages) continue;
        const siblings = this.below.get(parent);
        if (siblings) siblings.push(at + 1 + i);
        else this.below.set(parent, [at + 1 + i]);
      }
    }
    for (const page of this.below.keys()) this.mendOne(page, 0);
  }

  private read(page: number): Buffer {
    const bytes = Buffer.alloc(this.size);
    readSync(this.file, bytes, 0, this.size, (page - 1) * this.size);
    return bytes;
  }

  /** Writes the page anew when it is damaged and leads to pages of a table. */
  private mendOne(page: number, depth: number): void {
    const before = this.read(page);
    // The first page holds the list of tables, and without it nothing can be opened.
    if (page === 1 || this.leadsSomewhere(before)) return;
    const children = (this.below.get(page) ?? []).map((child) => ({ child, last: this.lastRowOf(child, depth + 1) }));
    const sound = children.flatMap(({ child, last }) => (last === undefined ? [] : [{ child, last }])).sort((a, b) => (a.last < b.last ? -1 : 1));
    // One that can't be read stands at the end, so that the table doesn't look whole.
    const end = children.find(({ last }) => last === undefined)?.child ?? sound.pop()?.child;
    if (end === undefined || sound.length === 0) return;
    const bytes = Buffer.alloc(this.size);
    bytes.writeUInt8(LINKS, 0);
    bytes.writeUInt16BE(sound.length, 3);
    bytes.writeUInt32BE(end, 8);
    let start = this.usable;
    for (const [i, { child, last }] of sound.entries()) {
      const key = varint(last);
      start -= 4 + key.length;
      if (start < 12 + sound.length * 2) return;
      bytes.writeUInt32BE(child, start);
      key.copy(bytes, start + 4);
      bytes.writeUInt16BE(start, 12 + i * 2);
    }
    bytes.writeUInt16BE(start % 65_536, 5);
    writeAllSync(this.file, bytes, (page - 1) * this.size);
  }

  /** Whether the page is one that leads to others, as far as can be seen. */
  private leadsSomewhere(bytes: Buffer): boolean {
    const kind = bytes.readUInt8(0);
    if (kind !== LINKS && kind !== 0x02) return false;
    const count = bytes.readUInt16BE(3);
    if (12 + count * 2 > this.usable) return false;
    const leadsTo = [bytes.readUInt32BE(8)];
    for (let i = 0; i < count; i += 1) {
      const at = bytes.readUInt16BE(12 + i * 2);
      if (at < 12 + count * 2 || at + 4 > this.usable) return false;
      leadsTo.push(bytes.readUInt32BE(at));
    }
    return leadsTo.every((page) => page > 1 && page <= this.pages);
  }

  /** The number of the last row below this page of a table, or nothing when it can't be read or belongs to no table. */
  private lastRowOf(page: number, depth: number): bigint | undefined {
    if (depth > DEEPEST) return undefined;
    if (this.below.has(page)) this.mendOne(page, depth);
    const bytes = this.read(page);
    const kind = bytes.readUInt8(0);
    if (kind === LINKS) return this.leadsSomewhere(bytes) ? this.lastRowOf(bytes.readUInt32BE(8), depth + 1) ?? this.lastLinkOf(bytes) : undefined;
    const count = bytes.readUInt16BE(3);
    if (kind !== ROWS || count === 0 || 8 + count * 2 > this.usable) return undefined;
    const at = bytes.readUInt16BE(8 + (count - 1) * 2);
    // A length and a number, each of at most nine bytes.
    if (at < 8 + count * 2 || at > this.usable - 4) return undefined;
    const whole = Buffer.concat([bytes.subarray(0, this.usable), Buffer.alloc(18)]);
    return BigInt.asIntN(64, readVarint(whole, readVarint(whole, at).next).value);
  }

  /** The rows behind it are on a page that can't be read, so it can only be said that they come later. */
  private lastLinkOf(bytes: Buffer): bigint | undefined {
    const count = bytes.readUInt16BE(3);
    if (count === 0) return undefined;
    const whole = Buffer.concat([bytes, Buffer.alloc(9)]);
    return BigInt.asIntN(64, readVarint(whole, bytes.readUInt16BE(12 + (count - 1) * 2) + 4).value);
  }
}
