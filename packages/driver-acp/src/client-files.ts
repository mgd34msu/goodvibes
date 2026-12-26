/** `fs/read_text_file`: a file an agent has GoodVibes read instead of opening it itself. */
import { closeSync, fstatSync, readFileSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { isGoodVibesDatabaseFile, isPathAtOrInside, openInPlace, whyNotThere } from '@goodvibes/sandbox';
import { AcpRequestError } from './protocol.ts';

const BAD_REQUEST = -32602;
const NOT_FOUND = -32002;
const FAILED = -32603;

const MAX_MEBIBYTES = 8;

/**
 * Where a path leads, every link followed. For a file that is not there it is the nearest folder that
 * is, so that the agent only learns from inside the session's folders what is missing. Undefined when
 * the way there cannot be followed: a link that leads nowhere may be filled in later.
 */
async function leadsTo(path: string): Promise<{ readonly place: string; readonly isMissing: boolean } | undefined> {
  for (let part = path; ; part = dirname(part)) {
    try {
      return { place: await realpath(part), isMissing: part !== path };
    } catch {
      const isAbsent = await lstat(part).then(() => false, (err: NodeJS.ErrnoException) => err.code === 'ENOENT');
      if (!isAbsent || dirname(part) === part) return undefined;
    }
  }
}

/** A place in the text that is given as a number of lines; anything else says nothing. */
function lineCount(value: unknown, least: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(least, Math.floor(value)) : undefined;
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

  const [found, ...folders] = await Promise.all([
    leadsTo(resolve(cwd, asked)),
    ...roots.map((root) => realpath(root).catch(() => undefined)),
  ]);
  for (const [i, folder] of folders.entries()) {
    const why = folder === undefined ? undefined : whyNotThere(roots[i]!, folder, true);
    if (why) throw new AcpRequestError(why.message, FAILED);
  }
  if (!found || !folders.some((folder) => folder !== undefined && isPathAtOrInside(found.place, folder))) {
    return refuse('is outside the folders of this session');
  }
  if (found.isMissing) return refuse('does not exist', NOT_FOUND);
  if (isGoodVibesDatabaseFile(found.place)) return refuse('is not a text file');

  // What was looked at is what is read: the place itself, not the path that led there.
  let bytes: Buffer;
  try {
    const fd = openInPlace(found.place);
    try {
      const info = fstatSync(fd);
      if (!info.isFile()) return refuse('is not a file');
      if (info.size > MAX_MEBIBYTES * 1024 * 1024) return refuse(`is larger than ${MAX_MEBIBYTES} MB`);
      bytes = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    if (err instanceof AcpRequestError) throw err;
    return refuse('could not be read', FAILED);
  }
  if (bytes.includes(0)) return refuse('is not a text file');
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return refuse('is not a text file in UTF-8');
  }

  const from = lineCount(params['line'], 1);
  const limit = lineCount(params['limit'], 0);
  if (from === undefined && limit === undefined) return { content };
  const start = (from ?? 1) - 1;
  return { content: content.split('\n').slice(start, limit === undefined ? undefined : start + limit).join('\n') };
}
