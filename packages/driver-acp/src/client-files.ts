/** `fs/read_text_file`: a file an agent has GoodVibes read instead of opening it itself. */
import { closeSync, readSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { hasRoom, isGoodVibesDatabaseFile, isPathAtOrInside, openInPlace, Pace, realPath, roomForGrowing, sizeText, whenWhole, whyNotThere } from '@goodvibes/sandbox';
import { AcpRequestError } from './protocol.ts';

const BAD_REQUEST = -32602;
const NOT_FOUND = -32002;
const FAILED = -32603;

const PIECE_BYTES = 1024 * 1024;

/**
 * Where a path leads, every link followed. For a file that is not there it is the nearest folder that
 * is, so that the agent only learns from inside the session's folders what is missing. Undefined when
 * the way there cannot be followed: a link that leads nowhere may be filled in later.
 */
async function leadsTo(path: string): Promise<{ readonly place: string; readonly isMissing: boolean } | undefined> {
  for (let part = path; ; part = dirname(part)) {
    const place = realPathIfThere(part);
    if (place !== undefined) return { place, isMissing: part !== path };
    const isAbsent = await lstat(part).then(() => false, (err: NodeJS.ErrnoException) => err.code === 'ENOENT');
    if (!isAbsent || dirname(part) === part) return undefined;
  }
}

function realPathIfThere(path: string): string | undefined {
  try {
    return realPath(path);
  } catch {
    return undefined;
  }
}

/** A place in the text that is given as a number of lines; anything else says nothing. */
function lineCount(value: unknown, least: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(least, Math.floor(value)) : undefined;
}

/** Some lines of a text that comes in pieces: those from `first` on, the first being 0, and before `end`. */
class Lines {
  private line = 0;

  constructor(private readonly first: number, private readonly end: number) {}

  /** What comes now is not asked for any more. */
  get isOver(): boolean {
    return this.line >= this.end;
  }

  of(piece: string): string {
    let from = 0;
    for (; this.line < this.first; this.line += 1) {
      const end = piece.indexOf('\n', from);
      if (end < 0) return '';
      from = end + 1;
    }
    if (this.end === Infinity) return piece.slice(from);
    for (let at = from; !this.isOver; this.line += 1) {
      const end = piece.indexOf('\n', at);
      if (end < 0) return piece.slice(from);
      // The break after the last line is not part of it.
      if (this.line === this.end - 1) {
        this.line = this.end;
        return piece.slice(from, end);
      }
      at = end + 1;
    }
    return '';
  }
}

/** `roots`: the folders an agent may read from. */
export async function readClientFile(
  params: Readonly<Record<string, unknown>>,
  cwd: string,
  roots: readonly string[],
): Promise<{ readonly content: string }> {
  const asked = params['path'];
  if (typeof asked !== 'string' || asked === '') throw new AcpRequestError('The request names no file.', BAD_REQUEST);
  const refuse = (why: string, code = BAD_REQUEST): never => {
    throw new AcpRequestError(`${asked} ${why}.`, code);
  };

  const found = await leadsTo(resolve(cwd, asked));
  const folders = roots.map(realPathIfThere);
  for (const [i, folder] of folders.entries()) {
    const why = folder === undefined ? undefined : whyNotThere(roots[i]!, folder, true);
    if (why) throw new AcpRequestError(why.message, FAILED);
  }
  if (!found || !folders.some((folder) => folder !== undefined && isPathAtOrInside(found.place, folder))) {
    return refuse('is outside the folders of this session');
  }
  if (found.isMissing) return refuse('does not exist', NOT_FOUND);
  if (isGoodVibesDatabaseFile(found.place)) return refuse('is not a text file');

  const first = (lineCount(params['line'], 1) ?? 1) - 1;
  const limit = lineCount(params['limit'], 0);
  const lines = new Lines(first, first + (limit ?? Infinity));
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const hasRoomFor = roomForGrowing();
  let content = '';
  try {
    // What was looked at is what is read: the place itself, not the path that led there.
    const fd = openInPlace(found.place);
    try {
      const info = await whenWhole(fd, found.place);
      if (!info.isFile()) return refuse('is not a file');
      const refuseSize = (): never => refuse(
        `is too large for the free memory of this computer (${sizeText(info.size)}). Ask for a part of it with "line" and "limit"`,
        FAILED,
      );
      if (first === 0 && limit === undefined && !hasRoom(info.size)) return refuseSize();
      const piece = Buffer.alloc(Math.min(PIECE_BYTES, Math.max(4096, info.size + 1)));
      const pace = new Pace();
      while (!lines.isOver) {
        const bytes = piece.subarray(0, readSync(fd, piece));
        if (bytes.includes(0)) return refuse('is not a text file');
        let text: string;
        try {
          text = decoder.decode(bytes, { stream: bytes.length > 0 });
        } catch {
          return refuse('is not a text file in UTF-8');
        }
        content += lines.of(text);
        if (!hasRoomFor(content.length)) return refuseSize();
        if (bytes.length === 0) break;
        if (pace.isDue()) await pace.rest();
      }
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    if (err instanceof AcpRequestError) throw err;
    return refuse('could not be read', FAILED);
  }
  return { content };
}
