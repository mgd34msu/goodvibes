/** Bytes from anywhere in a text file, which of UTF-16 are those it would have as UTF-8. */
import { fstatSync, read, readSync } from 'node:fs';

export type Utf16 = 'utf-16le' | 'utf-16be';

export const utf16Of = (head: Uint8Array): Utf16 | undefined =>
  (head[0] === 0xff && head[1] === 0xfe ? 'utf-16le' : head[0] === 0xfe && head[1] === 0xff ? 'utf-16be' : undefined);

/** The place before `at` where no character of UTF-8 is cut in two. */
export function characterStart(bytes: Uint8Array, at: number): number {
  let start = at;
  while (start > 0 && at - start < 3 && ((bytes[start] ?? 0) & 0xc0) === 0x80) start -= 1;
  return ((bytes[start] ?? 0) & 0xc0) === 0x80 ? at : start;
}

/**
 * Gives `length` bytes from `at` on, or as many as there are. They are there until the next are asked for, and count from
 * the beginning of the file without the mark that some begin with.
 */
export type Content = (at: number, length: number) => Promise<Buffer>;

/** So much more is read than was asked for, as what comes next is asked for next. */
const READ_AHEAD = 64 * 1024;
const DECODED_AT_ONCE = 1024 * 1024;
const MARK = Buffer.from('\ufeff');
const NOTHING: Buffer = Buffer.alloc(0);

const readAt = (fd: number, bytes: Buffer, from: number, at: number): Promise<number> => new Promise((done, failed) => {
  read(fd, bytes, from, bytes.length - from, at, (err, count) => (err ? failed(err) : done(count)));
});

/** The content of an open file as long as it was when it was opened. A pipe, which may be in the place of a file, has none. */
export function contentAt(fd: number): Content {
  const file = fstatSync(fd);
  const size = file.isFile() ? file.size : 0;
  const head = Buffer.alloc(MARK.length);
  if (size > 0) readSync(fd, head, 0, head.length, 0);
  const wide = utf16Of(head);
  const mark = head.equals(MARK) ? MARK.length : 0;
  let place: Buffer = NOTHING;
  let [from, held] = [0, NOTHING];

  const readInto = async (at: number, length: number): Promise<Buffer> => {
    const wanted = Math.max(0, Math.min(length, size - at));
    if (place.length < wanted) place = Buffer.allocUnsafeSlow(wanted);
    const bytes = place.subarray(0, wanted);
    let count = 0;
    while (count < wanted) {
      // Another thread takes longer to hear of so little than it takes to read it.
      const more = wanted <= READ_AHEAD ? readSync(fd, bytes, count, wanted - count, at + count) : await readAt(fd, bytes, count, at + count);
      if (more === 0) break;
      count += more;
    }
    return bytes.subarray(0, count);
  };

  /** UTF-16 can only be counted from its beginning on. */
  let decoder: TextDecoder | undefined;
  let decodedTo = 0;
  const decodeTo = async (at: number, end: number): Promise<void> => {
    if (at < from || !decoder) [from, held, decoder, decodedTo] = [0, NOTHING, new TextDecoder(wide), 0];
    while (end > from + held.length) {
      const bytes = await readInto(decodedTo, DECODED_AT_ONCE);
      if (bytes.length === 0) return;
      decodedTo += bytes.length;
      const passed = Math.max(0, Math.min(held.length, at - READ_AHEAD - from));
      held = Buffer.concat([held.subarray(passed), Buffer.from(decoder.decode(bytes, { stream: true }))]);
      from += passed;
    }
  };

  return async (at, length) => {
    if (at < from || Math.min(at + length, wide ? Infinity : size - mark) > from + held.length) {
      if (wide) await decodeTo(at, at + length);
      else [from, held] = [at, await readInto(mark + at, Math.max(length, READ_AHEAD))];
    }
    return held.subarray(Math.max(0, at - from), Math.max(0, at - from + length));
  };
}
