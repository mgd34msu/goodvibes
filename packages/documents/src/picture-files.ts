/** Keeps an attached picture next to itself in a kind that every model and browser reads. */
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isLost, type LostPage } from './pages.ts';
import { picturesWithin, type Picture, type PictureLimits, type PicturePage } from './pictures.ts';
import { writeWhole } from './atomic-files.ts';

export interface PictureFile extends Picture {
  readonly path: string;
}

export type PagesOfPicture = ReadonlyArray<PictureFile | LostPage>;

interface KeptFile {
  readonly path: string;
  /** Missing where the reason stands why the page can't be shown. */
  readonly mimeType?: string | undefined;
}

const running = new Map<string, Promise<PagesOfPicture>>();

/** What the endings of the files say. A GIF or WebP within the limits stays what it is. */
const TYPES: Readonly<Record<string, string>> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
const endingOf = (mimeType: string): string => Object.keys(TYPES).find((ending) => TYPES[ending] === mimeType) ?? 'jpg';

/** The name of a file without what `pictureFiles` puts behind it, for one that it has made. */
export const withoutPageEnding = (name: string): string => name.replace(/\.\d+\.(?:png|jpg|webp|gif|txt)$/, '');

async function kept(path: string): Promise<readonly KeptFile[]> {
  const start = `${basename(path)}.`;
  const numbered = (await readdir(dirname(path))).flatMap((name) => {
    const [, number, ending = ''] = name.startsWith(start) ? /^(\d+)\.(png|jpg|webp|gif|txt)$/.exec(name.slice(start.length)) ?? [] : [];
    return number ? [{ number: Number(number), path: join(dirname(path), name), mimeType: TYPES[ending] }] : [];
  }).sort((a, b) => a.number - b.number);
  // The first is written last: with it, all are there.
  if (numbered[0]?.number !== 1) return [];
  // A later version can perhaps read what this one could not.
  const reasons = await Promise.all(numbered.filter((file) => file.mimeType === undefined).map((file) => stat(file.path)));
  return reasons.some(({ mtimeMs }) => mtimeMs < performance.timeOrigin) ? [] : numbered;
}

const withContent = async ({ path, mimeType }: KeptFile): Promise<PictureFile | LostPage> =>
  (mimeType === undefined ? { problem: await readFile(path, 'utf8') } : { path, mimeType, bytes: await readFile(path) });

/** What the names of the files made of the one at `path` begin with. */
const startOf = (path: string, limits: PictureLimits | undefined): string => (limits ? `${path}.small` : path);

async function make(start: string, bytes: Uint8Array, limits: PictureLimits | undefined): Promise<PagesOfPicture> {
  const pages = (await picturesWithin(bytes, { ...limits, alsoTakes: ['image/webp', 'image/gif'] }))
    .map((page, i) => (isLost(page) ? page : { ...page, path: `${start}.${i + 1}.${endingOf(page.mimeType)}` }));
  for (const [i, page] of [...pages.entries()].toReversed()) {
    const reasonAt = `${start}.${i + 1}.txt`;
    if (isLost(page)) {
      await writeWhole(reasonAt, page.problem);
    } else {
      await writeWhole(page.path, page.bytes);
      await rm(reasonAt, { force: true });
    }
  }
  return pages;
}

/**
 * The pictures made of the one kept at `path`: more than one when it has pages, with the reason in the place of a page that
 * can't be shown. Fails when none can. Without `bytes` they are read from there. All calls with `limits` have to have the same.
 */
export async function pictureFiles(path: string, bytes?: Uint8Array, limits?: PictureLimits): Promise<PagesOfPicture> {
  const start = startOf(path, limits);
  const known = running.get(start);
  if (known) return known;
  const making = kept(start)
    .then(async (files) => (files.length > 0 ? Promise.all(files.map(withContent)) : make(start, bytes ?? await readFile(path), limits)))
    .finally(() => running.delete(start));
  running.set(start, making);
  return making;
}

/** One page of the picture kept at `path`, counted from 1, or why it can't be shown. Fails when none can. */
export async function picturePage(path: string, bytes: Uint8Array | undefined, page: number, limits?: PictureLimits): Promise<{ readonly picture: PicturePage | undefined; readonly pageCount: number }> {
  const start = startOf(path, limits);
  const files = running.has(start) ? [] : await kept(start);
  if (files.length === 0) {
    const made = await pictureFiles(path, bytes, limits);
    return { picture: made[page - 1], pageCount: made.length };
  }
  const file = files[page - 1];
  return { picture: file && await withContent(file), pageCount: files.length };
}
