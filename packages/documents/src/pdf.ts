/** What is on the pages of a PDF, as text and as pictures, for models and for a viewer, and some of its pages as a PDF of their own. */
import { inMediaWorker } from './media-worker.ts';
import type { Picture } from './pictures.ts';

export interface PdfPage {
  readonly text: string;
  /** Something is on it. Without a text it is only a picture, as a scanned page is. */
  readonly isDrawn: boolean;
}

export interface PagePictures {
  /** Which pages, from 1 on, and how many pixels the longer side of their picture has. */
  readonly pages: ReadonlyArray<{ readonly number: number; readonly side: number }>;
  /** All pictures together: when it is reached, the pages after it get none. */
  readonly maxBytes: number;
}

/** A page of a PDF drawn `width` pixels wide, or only this part of it. */
export interface PdfPagePart {
  readonly page: number;
  readonly width: number;
  readonly part?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | undefined;
}

/**
 * Words that stand in a row on a page: where they begin, at the top, and how far they are turned from there. The width of
 * the page is 10,000.
 */
export type PdfWords = [text: string, x: number, y: number, length: number, height: number, degrees: number, isLineEnd: 0 | 1];

/**
 * What a viewer gets of the PDF in this file: a page drawn as a picture, or the words on the pages from `first` to `last`,
 * which can be fewer pages when they hold very much. Without either: how wide and high each page is, in points. Fails
 * with the reason when the file or the page cannot be read, and as soon as `signal` says that nobody waits any more.
 */
export async function answerAboutPdf(path: string, { draw, words }: {
  readonly draw?: PdfPagePart | undefined;
  readonly words?: { readonly first: number; readonly last: number } | undefined;
}, signal?: AbortSignal): Promise<object> {
  if (draw) {
    const { mimeType, bytes } = await inMediaWorker('pdfPart', { path, ...draw }, signal);
    return { mimeType, dataBase64: Buffer.from(bytes).toString('base64') };
  }
  return { pages: words ? await inMediaWorker('pdfWords', { path, ...words }, signal) : await inMediaWorker('pdfSizes', { path }, signal) };
}

export const countPdfPages = async (bytes: Uint8Array, signal?: AbortSignal): Promise<number> => (await inMediaWorker('pdfSizes', { bytes }, signal)).length;

/** The pages of a PDF. Fails with the reason when it cannot be opened. */
export const readPdf = (bytes: Uint8Array, signal?: AbortSignal): Promise<readonly PdfPage[]> =>
  inMediaWorker('pdfPages', { bytes }, signal);

/** Pages of a PDF as pictures, by their numbers. One that cannot be drawn has none. */
export const drawPdf = (bytes: Uint8Array, which: PagePictures, signal?: AbortSignal): Promise<ReadonlyMap<number, Picture>> =>
  inMediaWorker('pdfPictures', { bytes, ...which }, signal);

/** A PDF with only the pages from `first` to `last`. */
export const cutPdf = (bytes: Uint8Array, first: number, last: number, signal?: AbortSignal): Promise<Uint8Array> =>
  inMediaWorker('pdfCut', { bytes, first, last }, signal);
