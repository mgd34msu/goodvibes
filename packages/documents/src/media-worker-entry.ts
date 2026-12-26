/** Reads pictures, PDFs and web pages, in the process that `media-worker.ts` starts for it. */
import { takePart } from './packed-files.ts';
import { cleanedPage, type CleanedPage, type UnsafePage } from './page-cleaner.ts';
import type { PagePictures, PdfPage, PdfPagePart, PdfWords } from './pdf.ts';
import { pagesOfPdf, partOfPdf, picturesOfPdf } from './pdf-reader.ts';
import { pageSizesOfPdf, pictureOfPart, wordsOfPdf } from './pdf-view-reader.ts';
import { decodePictures } from './picture-decoders.ts';
import type { Picture, PicturePage } from './pictures.ts';

/** What it can do: what it is given for it, and what comes of it. */
export interface MediaTasks {
  readonly pictures: { readonly given: { readonly mimeType: string; readonly bytes: Uint8Array; readonly maxSide: number }; readonly result: readonly PicturePage[] };
  readonly pdfPages: { readonly given: { readonly bytes: Uint8Array }; readonly result: readonly PdfPage[] };
  readonly pdfPictures: { readonly given: PagePictures & { readonly bytes: Uint8Array }; readonly result: ReadonlyMap<number, Picture> };
  readonly pdfCut: { readonly given: { readonly bytes: Uint8Array; readonly first: number; readonly last: number }; readonly result: Uint8Array };
  readonly pdfSizes: { readonly given: { readonly path: string } | { readonly bytes: Uint8Array }; readonly result: ReadonlyArray<readonly [number, number]> };
  readonly pdfPart: { readonly given: PdfPagePart & { readonly path: string }; readonly result: Picture };
  readonly pdfWords: { readonly given: { readonly path: string; readonly first: number; readonly last: number }; readonly result: ReadonlyArray<readonly PdfWords[]> };
  readonly page: { readonly given: UnsafePage; readonly result: CleanedPage };
}

export type MediaTask = keyof MediaTasks;
export type MediaRequest = { readonly [T in MediaTask]: { readonly task: T; readonly given: MediaTasks[T]['given'] } }[MediaTask];
/** It may want a part of the program first. */
export type MediaAnswer<K extends MediaTask = MediaTask> =
  { readonly result: MediaTasks[K]['result'] } | { readonly error: string } | { readonly wants: string };

declare const self: {
  onmessage: ((event: MessageEvent<MediaRequest | { readonly path: string; readonly file: Uint8Array }>) => void) | null;
  postMessage(answer: MediaAnswer): void;
};

async function done(request: MediaRequest): Promise<MediaTasks[MediaTask]['result']> {
  const fileAt = (path: string): Promise<Uint8Array> => Bun.file(path).bytes();
  switch (request.task) {
    case 'pictures': return decodePictures(request.given.mimeType, request.given.bytes, request.given.maxSide);
    case 'pdfPages': return pagesOfPdf(request.given.bytes);
    case 'pdfPictures': return picturesOfPdf(request.given.bytes, request.given);
    case 'pdfCut': return partOfPdf(request.given.bytes, request.given.first, request.given.last);
    case 'pdfSizes': return pageSizesOfPdf('bytes' in request.given ? request.given.bytes : await fileAt(request.given.path));
    case 'pdfPart': return pictureOfPart(await fileAt(request.given.path), request.given);
    case 'pdfWords': return wordsOfPdf(await fileAt(request.given.path), request.given.first, request.given.last);
    case 'page': return cleanedPage(request.given);
  }
}

// The decoders print what they find odd about a file.
console.log = () => {};
console.error = () => {};

/** The thread ends by itself once it listens no longer and nothing is being done for it. */
function finish(answer: MediaAnswer): void {
  self.postMessage(answer);
  self.onmessage = null;
}

self.onmessage = ({ data }) => {
  if ('file' in data) return takePart(data);
  void done(data).then(
    (result) => finish({ result }),
    (err: unknown) => finish({ error: err instanceof Error ? err.message : String(err) }),
  );
};
