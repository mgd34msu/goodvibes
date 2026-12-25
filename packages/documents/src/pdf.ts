/** What is on the pages of a PDF, as text and as pictures, and some of its pages as a PDF of their own. */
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

/** The pages of a PDF. Fails with the reason when it cannot be opened. */
export const readPdf = (bytes: Uint8Array, signal?: AbortSignal): Promise<readonly PdfPage[]> =>
  inMediaWorker('pdfPages', { bytes }, signal);

/** Pages of a PDF as pictures, by their numbers. One that cannot be drawn has none. */
export const drawPdf = (bytes: Uint8Array, which: PagePictures, signal?: AbortSignal): Promise<ReadonlyMap<number, Picture>> =>
  inMediaWorker('pdfPictures', { bytes, ...which }, signal);

/** A PDF with only the pages from `first` to `last`. */
export const cutPdf = (bytes: Uint8Array, first: number, last: number, signal?: AbortSignal): Promise<Uint8Array> =>
  inMediaWorker('pdfPart', { bytes, first, last }, signal);
