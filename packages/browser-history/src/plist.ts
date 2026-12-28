/** Reads the property lists of macOS, the binary ones and those in XML, as far as the bookmarks of Safari need it. */

export type PlistValue = string | number | PlistValue[] | Map<string, PlistValue>;

const XML_ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

const decodeEntities = (text: string): string =>
  text.replace(/&(amp|lt|gt|quot|apos);/g, (entity, name: string) => XML_ENTITIES[name] ?? entity);

const XML_PARTS = /<(dict|array)\s*>|<\/(dict|array)\s*>|<(dict|array|string)\s*\/>|<(key|string|integer|real|date)\s*>([^<]*)<\//gi;

const damaged = (): Error => new Error('it is damaged');

function parseXml(xml: string): PlistValue {
  const open: { readonly into: PlistValue[] | Map<string, PlistValue>; key?: string | undefined }[] = [];
  let top: PlistValue | undefined;
  const put = (value: PlistValue): void => {
    const last = open.at(-1);
    if (last === undefined) top ??= value;
    else if (Array.isArray(last.into)) last.into.push(value);
    else if (last.key !== undefined) last.into.set(last.key, value);
    if (last) last.key = undefined;
  };
  for (const [, begins, ends, empty, name, text = ''] of xml.matchAll(XML_PARTS)) {
    if (begins !== undefined || (empty !== undefined && empty.toLowerCase() !== 'string')) {
      const into = (begins ?? empty)!.toLowerCase() === 'dict' ? new Map<string, PlistValue>() : [];
      put(into);
      if (begins !== undefined) open.push({ into });
    } else if (ends !== undefined) open.pop();
    else if (empty !== undefined) put('');
    else if (name!.toLowerCase() === 'key') {
      const last = open.at(-1);
      if (last) last.key = decodeEntities(text);
    } else if (/^(?:integer|real)$/i.test(name!)) put(Number(text) || 0);
    else put(decodeEntities(text));
  }
  if (top === undefined) throw damaged();
  return top;
}

function parseBinary(file: Buffer): PlistValue | undefined {
  const uint = (at: number, size: number): number => {
    let value = 0;
    for (let i = 0; i < size; i += 1) value = value * 256 + file[at + i]!;
    return value;
  };
  const end = file.length - 32;
  if (end < 8) throw damaged();
  const [offsetSize, refSize] = [file[end + 6]!, file[end + 7]!];
  const [count, topIndex, table] = [uint(end + 8, 8), uint(end + 16, 8), uint(end + 24, 8)];
  if (offsetSize < 1 || offsetSize > 8 || refSize < 1 || refSize > 8 || topIndex >= count || table + count * offsetSize > end) throw damaged();

  // Each thing is read once, however many places it is in. In a whole file no two of them overlap, so together they are no
  // longer than the file.
  let left = file.length;
  const made = new Map<number, PlistValue>();
  const unfilled: (() => void)[] = [];
  /** Where the content begins, and how many characters or things it has. */
  const extent = (at: number): readonly [start: number, count: number] => {
    const few = file[at]! & 0x0f;
    if (few !== 0x0f) return [at + 1, few];
    const [mark, size] = [file[at + 1]!, 1 << (file[at + 1]! & 0x0f)];
    return (mark & 0xf0) === 0x10 && size <= 8 && at + 2 + size <= table ? [at + 2 + size, uint(at + 2, size)] : [table, 0];
  };
  const take = (start: number, bytes: number): Buffer => {
    const piece = file.subarray(start, Math.max(start, Math.min(table, start + bytes)));
    left -= piece.length;
    if (left < 0) throw damaged();
    return piece;
  };
  const make = (at: number): PlistValue | undefined => {
    const [kind, info] = [file[at]! & 0xf0, file[at]! & 0x0f];
    const size = 1 << info;
    if (kind === 0x10) return size <= 8 && at + 1 + size <= table ? uint(at + 1, size) : 0;
    // Numbers with a point, and dates, which are the seconds since 2001.
    if (kind === 0x20 || kind === 0x30) {
      if (at + 1 + size > table) return 0;
      return size === 4 ? file.readFloatBE(at + 1) : size === 8 ? file.readDoubleBE(at + 1) : 0;
    }
    if (kind < 0x50 || (kind > 0x60 && kind !== 0xa0 && kind !== 0xd0)) return undefined;
    const [start, many] = extent(at);
    if (kind === 0x50) return take(start, many).toString('latin1');
    if (kind === 0x60) {
      const text = Buffer.from(take(start, many * 2));
      return text.subarray(0, text.length & ~1).swap16().toString('utf16le');
    }
    const refs = take(start, many * refSize * (kind === 0xd0 ? 2 : 1));
    const things = Math.floor(refs.length / refSize);
    const thing = (i: number): PlistValue | undefined => valueOf(uint(start + i * refSize, refSize));
    if (kind === 0xa0) {
      const list: PlistValue[] = [];
      unfilled.push(() => {
        for (let i = 0; i < things; i += 1) {
          const value = thing(i);
          if (value !== undefined) list.push(value);
        }
      });
      return list;
    }
    const dict = new Map<string, PlistValue>();
    unfilled.push(() => {
      for (let i = 0; i + many < things; i += 1) {
        const [key, value] = [thing(i), thing(i + many)];
        if (typeof key === 'string' && value !== undefined) dict.set(key, value);
      }
    });
    return dict;
  };
  const valueOf = (index: number): PlistValue | undefined => {
    const known = made.get(index);
    if (known !== undefined || index >= count) return known;
    const at = uint(table + index * offsetSize, offsetSize);
    const value = at >= 8 && at < table ? make(at) : undefined;
    if (value !== undefined) made.set(index, value);
    return value;
  };
  const top = valueOf(topIndex);
  for (let fill = unfilled.pop(); fill; fill = unfilled.pop()) fill();
  return top;
}

/** The top of the list. `undefined` when there is nothing in it. A thing can be in it several times, also in itself. */
export function parsePlist(file: Buffer): PlistValue | undefined {
  return file.subarray(0, 8).toString('latin1') === 'bplist00' ? parseBinary(file) : parseXml(file.toString('utf8'));
}
