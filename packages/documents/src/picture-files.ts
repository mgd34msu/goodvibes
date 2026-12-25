/** Keeps an attached picture next to itself as PNG or JPEG, for programs whose models do not read its kind. */
import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { picturesWithin, type Picture } from './pictures.ts';

export interface PictureFile extends Picture {
  readonly path: string;
}

const running = new Map<string, Promise<readonly PictureFile[]>>();

async function kept(path: string): Promise<readonly PictureFile[]> {
  const start = `${basename(path)}.`;
  const numbered = (await readdir(dirname(path))).flatMap((name) => {
    const [, number, ending] = name.startsWith(start) ? /^(\d+)\.(png|jpg)$/.exec(name.slice(start.length)) ?? [] : [];
    return number ? [{ number: Number(number), path: join(dirname(path), name), mimeType: ending === 'png' ? 'image/png' : 'image/jpeg' }] : [];
  }).sort((a, b) => a.number - b.number);
  // The first is written last: with it, all are there.
  if (numbered[0]?.number !== 1) return [];
  return Promise.all(numbered.map(async ({ path: at, mimeType }) => ({ path: at, mimeType, bytes: await readFile(at) })));
}

async function make(path: string, bytes: Uint8Array): Promise<readonly PictureFile[]> {
  const files = (await picturesWithin(bytes, { alsoTakes: ['image/webp', 'image/gif'] }))
    .map((picture, i) => ({ ...picture, path: `${path}.${i + 1}.${picture.mimeType === 'image/png' ? 'png' : 'jpg'}` }));
  for (const file of files.toReversed()) {
    await writeFile(`${file.path}.part`, file.bytes, { mode: 0o600 });
    await rename(`${file.path}.part`, file.path);
  }
  return files;
}

/** The pictures made of the one kept at `path`: more than one when it has pages. Fails when it cannot be read. */
export async function pictureFiles(path: string, bytes: Uint8Array): Promise<readonly PictureFile[]> {
  const known = running.get(path);
  if (known) return known;
  const making = kept(path).then((files) => (files.length > 0 ? files : make(path, bytes))).finally(() => running.delete(path));
  running.set(path, making);
  return making;
}
