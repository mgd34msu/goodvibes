/** Keeps an attached picture next to itself as PNG or JPEG, for programs whose models do not read its kind and for browsers. */
import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { picturesWithin, type Picture, type PictureLimits } from './pictures.ts';

export interface PictureFile extends Picture {
  readonly path: string;
}

type KeptFile = Omit<PictureFile, 'bytes'>;

const running = new Map<string, Promise<readonly PictureFile[]>>();

async function kept(path: string): Promise<readonly KeptFile[]> {
  const start = `${basename(path)}.`;
  const numbered = (await readdir(dirname(path))).flatMap((name) => {
    const [, number, ending] = name.startsWith(start) ? /^(\d+)\.(png|jpg)$/.exec(name.slice(start.length)) ?? [] : [];
    return number ? [{ number: Number(number), path: join(dirname(path), name), mimeType: ending === 'png' ? 'image/png' : 'image/jpeg' }] : [];
  }).sort((a, b) => a.number - b.number);
  // The first is written last: with it, all are there.
  return numbered[0]?.number === 1 ? numbered : [];
}

const withBytes = async ({ path, mimeType }: KeptFile): Promise<PictureFile> => ({ path, mimeType, bytes: await readFile(path) });

/** What the names of the files made of the one at `path` begin with. */
const startOf = (path: string, limits: PictureLimits | undefined): string => (limits ? `${path}.small` : path);

async function make(start: string, bytes: Uint8Array, limits: PictureLimits | undefined): Promise<readonly PictureFile[]> {
  const files = (await picturesWithin(bytes, { ...limits, alsoTakes: ['image/webp', 'image/gif'] }))
    .map((picture, i) => ({ ...picture, path: `${start}.${i + 1}.${picture.mimeType === 'image/png' ? 'png' : 'jpg'}` }));
  for (const file of files.toReversed()) {
    await writeFile(`${file.path}.part`, file.bytes, { mode: 0o600 });
    await rename(`${file.path}.part`, file.path);
  }
  return files;
}

/**
 * The pictures made of the one kept at `path`: more than one when it has pages. Fails when it cannot be read. Without
 * `bytes` they are read from there. All calls with `limits` have to have the same.
 */
export async function pictureFiles(path: string, bytes?: Uint8Array, limits?: PictureLimits): Promise<readonly PictureFile[]> {
  const start = startOf(path, limits);
  const known = running.get(start);
  if (known) return known;
  const making = kept(start)
    .then(async (files) => (files.length > 0 ? Promise.all(files.map(withBytes)) : make(start, bytes ?? await readFile(path), limits)))
    .finally(() => running.delete(start));
  running.set(start, making);
  return making;
}

/** One page of the picture kept at `path`, counted from 1. Fails when it cannot be read. */
export async function picturePage(path: string, bytes: Uint8Array | undefined, page: number, limits?: PictureLimits): Promise<{ readonly picture: Picture | undefined; readonly pageCount: number }> {
  const start = startOf(path, limits);
  const files = running.has(start) ? [] : await kept(start);
  if (files.length === 0) {
    const made = await pictureFiles(path, bytes, limits);
    return { picture: made[page - 1], pageCount: made.length };
  }
  const file = files[page - 1];
  return { picture: file && await withBytes(file), pageCount: files.length };
}
