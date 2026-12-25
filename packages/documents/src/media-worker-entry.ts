/** Reads pictures and PDFs in a thread of its own, which can be ended in the middle of the work. */
import type { PagePictures, PdfPage } from './pdf.ts';
import { pagesOfPdf, partOfPdf, picturesOfPdf } from './pdf-reader.ts';
import { decodePictures } from './picture-decoders.ts';
import type { Picture } from './pictures.ts';

/** What the thread can do: what it is given for it, and what comes of it. */
export interface MediaTasks {
  readonly pictures: { readonly given: { readonly mimeType: string; readonly bytes: Uint8Array }; readonly result: readonly Picture[] };
  readonly pdfPages: { readonly given: { readonly bytes: Uint8Array }; readonly result: readonly PdfPage[] };
  readonly pdfPictures: { readonly given: PagePictures & { readonly bytes: Uint8Array }; readonly result: ReadonlyMap<number, Picture> };
  readonly pdfPart: { readonly given: { readonly bytes: Uint8Array; readonly first: number; readonly last: number }; readonly result: Uint8Array };
}

export type MediaTask = keyof MediaTasks;
export type MediaRequest = { readonly [T in MediaTask]: { readonly task: T; readonly given: MediaTasks[T]['given'] } }[MediaTask];
export type MediaAnswer<K extends MediaTask = MediaTask> = { readonly result: MediaTasks[K]['result'] } | { readonly error: string };

declare const self: {
  onmessage: ((event: MessageEvent<MediaRequest>) => void) | null;
  postMessage(answer: MediaAnswer): void;
};

function done(request: MediaRequest): Promise<MediaTasks[MediaTask]['result']> {
  switch (request.task) {
    case 'pictures': return decodePictures(request.given.mimeType, request.given.bytes);
    case 'pdfPages': return pagesOfPdf(request.given.bytes);
    case 'pdfPictures': return picturesOfPdf(request.given.bytes, request.given);
    case 'pdfPart': return partOfPdf(request.given.bytes, request.given.first, request.given.last);
  }
}

// The decoders print what they find odd about a file.
console.log = () => {};
console.error = () => {};

self.onmessage = ({ data }) => {
  void done(data).then(
    (result) => self.postMessage({ result }),
    (err: unknown) => self.postMessage({ error: err instanceof Error ? err.message : String(err) }),
  );
};
