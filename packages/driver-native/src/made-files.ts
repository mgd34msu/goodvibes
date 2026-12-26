/** What is made of the files of a conversation for a model. Each is made once and kept as long as the file is in memory. */
import { readFile } from 'node:fs/promises';
import type { LostPage } from '@goodvibes/documents/pages';
import { cutPdf, drawPdf, readPdf, type PagePictures, type PdfPage } from '@goodvibes/documents/pdf';
import { encodedPictures, type EncodedPicture, type PictureLimits } from '@goodvibes/documents/pictures';
import { pagesBefore, pagesOfWhole, type PdfOrPart } from '@goodvibes/tools-core';

/** A file with its content, or with where that lies. */
export interface FileData extends PdfOrPart {
  readonly dataBase64?: string | undefined;
  readonly storedAs?: string | undefined;
  readonly path?: string | undefined;
}

/** Where the content of a file lies that does not come with it. */
const placeOf = ({ dataBase64, storedAs, path }: FileData): string | undefined =>
  (dataBase64 === undefined && storedAs !== undefined ? path : undefined);

export const hasContent = (file: FileData): boolean => Boolean(file.dataBase64) || placeOf(file) !== undefined;

export type Made<T> = T | { readonly problem: string };
type Drawn = ReadonlyMap<number, EncodedPicture>;

interface Drawing {
  readonly pages: ReadonlySet<number>;
  readonly maxSize: number;
  readonly pictures: Promise<Made<Drawn>>;
}

async function bytesOf(file: FileData): Promise<Buffer> {
  const place = placeOf(file);
  return place === undefined ? Buffer.from(file.dataBase64 ?? '', 'base64') : readFile(place);
}

/** The result of `making`, or why there is none. Only a stop is an error. */
const madeOf = <T extends object>(making: Promise<T>, signal: AbortSignal): Promise<Made<T>> => making.catch((err: unknown) => {
  if (signal.aborted) throw err;
  return { problem: err instanceof Error ? err.message : String(err) };
});

/** Two can ask for the same at once. When the first has stopped, it is made again for the other. */
async function forAnother<T>(known: Promise<T>, signal: AbortSignal, again: () => Promise<T>): Promise<T> {
  try {
    return await known;
  } catch (err) {
    if (signal.aborted) throw err;
    return again();
  }
}

export class MadeFiles {
  private readonly made = new WeakMap<FileData, Map<string, Promise<object>>>();
  private readonly drawings = new WeakMap<FileData, Drawing>();

  /** The pages of a PDF. */
  pages(file: FileData, signal: AbortSignal): Promise<Made<{ readonly pages: readonly PdfPage[] }>> {
    return this.once(file, 'pages', signal, async () => {
      const pages = await readPdf(await bytesOf(file), signal);
      return pages.length > 0 ? { pages: pagesOfWhole(pages, file) } : { problem: 'It is damaged.' };
    });
  }

  /** A PDF with only the pages from `first` to `last`. */
  part(file: FileData, first: number, last: number, signal: AbortSignal): Promise<Made<{ readonly dataBase64: string }>> {
    const before = pagesBefore(file);
    return this.once(file, `part ${first}-${last}`, signal, async () =>
      ({ dataBase64: Buffer.from(await cutPdf(await bytesOf(file), first - before, last - before, signal)).toString('base64') }));
  }

  /** A PDF as it is. */
  async whole(file: FileData): Promise<string> {
    return file.dataBase64 ?? (await bytesOf(file)).toString('base64');
  }

  /** The picture as it can go out, or its pages, with the reason in the place of one that can't be shown. */
  pictures(file: FileData, limits: PictureLimits, signal: AbortSignal): Promise<Made<{ readonly pictures: ReadonlyArray<EncodedPicture | LostPage> }>> {
    return this.once(file, `picture ${JSON.stringify(limits)}`, signal, async () =>
      ({ pictures: await encodedPictures(file.dataBase64 ?? '', limits, signal) }));
  }

  /** At least the pages `toDraw` as pictures, in this order, as many as `maxSize` of base64 lets there be. */
  async drawn(file: FileData, toDraw: PagePictures['pages'], maxSize: number, signal: AbortSignal): Promise<Drawn> {
    if (toDraw.length === 0) return new Map();
    const known = this.drawings.get(file);
    const isKnown = known !== undefined && known.maxSize >= maxSize && toDraw.every(({ number }) => known.pages.has(number));
    const drawing = isKnown ? known : this.draw(file, toDraw, maxSize, signal);
    const pictures = await forAnother(drawing.pictures, signal, () => this.draw(file, toDraw, maxSize, signal).pictures);
    return 'problem' in pictures ? new Map() : pictures;
  }

  private draw(file: FileData, toDraw: PagePictures['pages'], maxSize: number, signal: AbortSignal): Drawing {
    const before = pagesBefore(file);
    const pages = toDraw.map(({ number, side }) => ({ number: number - before, side }));
    const making = bytesOf(file).then((bytes) => drawPdf(bytes, { pages, maxBytes: maxSize * 0.75 }, signal)).then((made): Drawn =>
      new Map([...made].map(([number, { mimeType, bytes }]) => [number + before, { mimeType, dataBase64: Buffer.from(bytes).toString('base64') }])));
    const drawing: Drawing = { pages: new Set(toDraw.map(({ number }) => number)), maxSize, pictures: madeOf(making, signal) };
    this.drawings.set(file, drawing);
    drawing.pictures.catch(() => {
      if (this.drawings.get(file) === drawing) this.drawings.delete(file);
    });
    return drawing;
  }

  private once<T extends object>(file: FileData, what: string, signal: AbortSignal, make: () => Promise<Made<T>>): Promise<Made<T>> {
    const made = this.made.get(file) ?? new Map<string, Promise<object>>();
    this.made.set(file, made);
    const known = made.get(what) as Promise<Made<T>> | undefined;
    if (known) return forAnother(known, signal, () => this.once(file, what, signal, make));
    const making = madeOf(make(), signal);
    made.set(what, making);
    making.catch(() => made.delete(what));
    return making;
  }
}
