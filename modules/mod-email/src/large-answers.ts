/** Reads files that a mail service sends, however large they are, with everything else going on in between. */
import { boundedPieces, Pace } from '@goodvibes/sandbox';
import { decodeTransferEncoding } from './mime.ts';

/** Many pieces as one. */
export async function joinPieces(pieces: readonly Uint8Array[]): Promise<Buffer> {
  const whole = Buffer.allocUnsafe(pieces.reduce((sum, piece) => sum + piece.length, 0));
  const pace = new Pace();
  let at = 0;
  for (const piece of pieces) {
    whole.set(piece, at);
    at += piece.length;
    if (pace.isDue()) await pace.rest();
  }
  return whole;
}

export async function readFile(resp: Response, who: string): Promise<Buffer> {
  const pieces: Uint8Array[] = [];
  for await (const piece of boundedPieces(resp, Infinity, who)) pieces.push(piece);
  return joinPieces(pieces);
}

const DECODED_AT_ONCE = 1024 * 1024;

/** A file as it stands in a mail. */
export async function decodeFile(raw: Buffer, encoding: string): Promise<Buffer> {
  if (encoding.trim().toLowerCase() !== 'base64') return decodeTransferEncoding(raw, encoding);
  const pieces: Uint8Array[] = [];
  const pace = new Pace();
  let text = '';
  for (let at = 0; at < raw.length; at += DECODED_AT_ONCE) {
    text += raw.toString('latin1', at, at + DECODED_AT_ONCE).replace(/\s+/g, '');
    const whole = text.length - (text.length % 4);
    pieces.push(Buffer.from(text.slice(0, whole), 'base64'));
    text = text.slice(whole);
    if (pace.isDue()) await pace.rest();
  }
  pieces.push(Buffer.from(text, 'base64'));
  return joinPieces(pieces);
}

/** What stands before the file is a size and an id. */
const MAX_HEAD_CHARS = 64 * 1024;

/** The file in an answer like `{"size":5,"data":"<base64url>"}`, or undefined when it holds none. It is decoded while it arrives. */
export async function readFileInJson(resp: Response, who: string): Promise<Buffer | undefined> {
  const pieces: Uint8Array[] = [];
  /** What came and is not decoded yet: the head, at most three characters of the file, or what comes from its last ones on. */
  let text = '';
  let at: 'head' | 'file' | 'end' = 'head';
  for await (const piece of boundedPieces(resp, Infinity, who)) {
    text += Buffer.from(piece.buffer, piece.byteOffset, piece.length).toString('latin1');
    if (at === 'head') {
      const mark = /"data"\s*:\s*"/.exec(text);
      if (mark) {
        text = text.slice(mark.index + mark[0].length);
        at = 'file';
      } else if (text.length > MAX_HEAD_CHARS) {
        throw new Error(`${who} sent something other than the file`);
      }
    }
    if (at !== 'file') continue;
    const end = text.search(/[^\w+/-]/);
    if (end !== -1) at = 'end';
    const size = end === -1 ? text.length : end;
    const whole = size - (size % 4);
    pieces.push(Buffer.from(text.slice(0, whole), 'base64url'));
    text = text.slice(whole);
  }
  try {
    const rest = JSON.parse(at === 'head' ? text : `{"data":"${text}`) as { readonly data?: string };
    if (rest.data === undefined) return undefined;
    pieces.push(Buffer.from(rest.data, 'base64url'));
  } catch {
    throw new Error(`${who} sent only a part of the file`);
  }
  return joinPieces(pieces);
}
