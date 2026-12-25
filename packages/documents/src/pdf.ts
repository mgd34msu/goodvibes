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

/** How wide and high each page of the PDF in this file is, in points. Fails with the reason when it cannot be opened. */
export const pdfPageSizes = (path: string, signal?: AbortSignal): Promise<ReadonlyArray<readonly [number, number]>> =>
  inMediaWorker('pdfSizes', { path }, signal);

/** A page of the PDF in this file as a picture. */
export const drawPdfPart = (path: string, which: PdfPagePart, signal?: AbortSignal): Promise<Picture> =>
  inMediaWorker('pdfPart', { path, ...which }, signal);

/** The words on the pages from `first` to `last` of the PDF in this file. It can be fewer pages when they hold very much. */
export const pdfWords = (path: string, first: number, last: number, signal?: AbortSignal): Promise<ReadonlyArray<readonly PdfWords[]>> =>
  inMediaWorker('pdfWords', { path, first, last }, signal);

/** The pages of a PDF. Fails with the reason when it cannot be opened. */
export const readPdf = (bytes: Uint8Array, signal?: AbortSignal): Promise<readonly PdfPage[]> =>
  inMediaWorker('pdfPages', { bytes }, signal);

/** Pages of a PDF as pictures, by their numbers. One that cannot be drawn has none. */
export const drawPdf = (bytes: Uint8Array, which: PagePictures, signal?: AbortSignal): Promise<ReadonlyMap<number, Picture>> =>
  inMediaWorker('pdfPictures', { bytes, ...which }, signal);

/** A PDF with only the pages from `first` to `last`. */
export const cutPdf = (bytes: Uint8Array, first: number, last: number, signal?: AbortSignal): Promise<Uint8Array> =>
  inMediaWorker('pdfCut', { bytes, first, last }, signal);
