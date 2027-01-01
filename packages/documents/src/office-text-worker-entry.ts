/** Reads one Office file in a thread of its own, which can be ended when nobody waits for its text any more. */
import { closeSync, fstatSync, openSync, readSync, writeSync } from 'node:fs';
import { crc32, createInflateRaw } from 'node:zlib';
import { inBackground } from '@goodvibes/sandbox/worker-thread-state';
import { DamagedDocument, partsOf, type FileParts } from './archive.ts';
import { officeTextPieces } from './office-text.ts';
import type { OfficeKind } from './office.ts';

export interface OfficeTextRequest {
  /** Where the file is, or the file itself. */
  readonly file: string | Uint8Array;
  readonly kind: OfficeKind;
  /** The file its text goes into. Without one it comes back in pieces. */
  readonly textPath?: string | undefined;
}

/**
 * `isReading`: a sign that it goes on. `keeps`: so many more characters are in memory here. `isRejected`: the file itself is
 * at fault, so another try gives the same.
 */
export type OfficeTextAnswer =
  | { readonly text: string }
  | { readonly isReading: true; readonly keeps?: number | undefined }
  | { readonly isDone: true }
  | { readonly error: string; readonly isRejected: boolean };

declare const self: {
  onmessage: ((event: MessageEvent<OfficeTextRequest>) => void) | null;
  postMessage(answer: OfficeTextAnswer): void;
};

/** So much text is written, or sent back, at once. */
const PIECE_CHARS = 1024 * 1024;

async function* inflate(packed: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  const pieces: Uint8Array[] = [];
  const stream = createInflateRaw({ chunkSize: 256 * 1024 });
  const { promise: ended, resolve: end, reject: fail } = Promise.withResolvers<void>();
  ended.catch(() => {});
  stream.on('data', (piece: Uint8Array) => pieces.push(piece)).on('end', end).on('error', fail);
  for await (const piece of packed) {
    await inBackground(() => Promise.race([ended, new Promise<void>((done) => { stream.write(piece, () => done()); })]));
    self.postMessage({ isReading: true });
    yield* pieces.splice(0);
  }
  await inBackground(() => {
    stream.end();
    return ended;
  });
  yield* pieces;
}

function openFile(path: string): FileParts & { readonly close: () => void } {
  const fd = openSync(path, 'r');
  const part = (from: number, to: number): Uint8Array => {
    const bytes = new Uint8Array(to - from);
    return bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, from));
  };
  return { size: fstatSync(fd).size, part, close: () => closeSync(fd) };
}

function openText(path: string): { readonly put: (text: string) => void; readonly close: () => void } {
  const fd = openSync(path, 'w', 0o600);
  const put = (text: string): void => {
    const bytes = Buffer.from(text);
    for (let at = 0; at < bytes.length;) at += writeSync(fd, bytes, at);
  };
  return { put, close: () => closeSync(fd) };
}

async function read({ file, kind, textPath }: OfficeTextRequest): Promise<void> {
  const from = typeof file === 'string' ? openFile(file) : { ...partsOf(file), close: () => {} };
  const to = textPath === undefined ? { put: (text: string) => self.postMessage({ text }), close: () => {} } : openText(textPath);
  try {
    let text = '';
    for await (const piece of officeTextPieces(kind, from, { inflate, checksum: crc32, keeps: (keeps) => self.postMessage({ isReading: true, keeps }) })) {
      text += piece;
      if (text.length < PIECE_CHARS) continue;
      to.put(text);
      text = '';
    }
    to.put(text);
  } finally {
    from.close();
    to.close();
  }
}

self.onmessage = ({ data }) => {
  void read(data).then(
    () => self.postMessage({ isDone: true }),
    (err: unknown) => self.postMessage({ error: err instanceof Error ? err.message : String(err), isRejected: err instanceof DamagedDocument }),
  );
};
