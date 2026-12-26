/** Reads pictures, PDFs and Office files, in the process that `media-worker.ts` starts for it. */
import { NoRoomError } from './archive.ts';
import { officeText } from './office-text.ts';
import type { OfficeKind } from './office.ts';
import { takePart } from './packed-files.ts';
import type { PagePictures, PdfPage, PdfPagePart, PdfWords } from './pdf.ts';
import { pagesOfPdf, partOfPdf, picturesOfPdf } from './pdf-reader.ts';
import { pageSizesOfPdf, pictureOfPart, wordsOfPdf } from './pdf-view-reader.ts';
import { decodePictures } from './picture-decoders.ts';
import type { Picture, PicturePage } from './pictures.ts';

/** What it can do: what it is given for it, and what comes of it. */
export interface MediaTasks {
  readonly pictures: { readonly given: { readonly mimeType: string; readonly bytes: Uint8Array }; readonly result: readonly PicturePage[] };
  readonly pdfPages: { readonly given: { readonly bytes: Uint8Array }; readonly result: readonly PdfPage[] };
  readonly pdfPictures: { readonly given: PagePictures & { readonly bytes: Uint8Array }; readonly result: ReadonlyMap<number, Picture> };
  readonly pdfCut: { readonly given: { readonly bytes: Uint8Array; readonly first: number; readonly last: number }; readonly result: Uint8Array };
  readonly pdfSizes: { readonly given: { readonly path: string } | { readonly bytes: Uint8Array }; readonly result: ReadonlyArray<readonly [number, number]> };
  readonly pdfPart: { readonly given: PdfPagePart & { readonly path: string }; readonly result: Picture };
  readonly pdfWords: { readonly given: { readonly path: string; readonly first: number; readonly last: number }; readonly result: ReadonlyArray<readonly PdfWords[]> };
  readonly officeText: {
    readonly given: {
      readonly kind: OfficeKind;
      /** Where the file is, or the file itself. */
      readonly file: string | Uint8Array;
      readonly maxUnpackedBytes: number;
    };
    /** `problem`: the file itself is at fault, so another try gives the same. */
    readonly result: { readonly text: string } | { readonly problem: string };
  };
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
    case 'pictures': return decodePictures(request.given.mimeType, request.given.bytes);
    case 'pdfPages': return pagesOfPdf(request.given.bytes);
    case 'pdfPictures': return picturesOfPdf(request.given.bytes, request.given);
    case 'pdfCut': return partOfPdf(request.given.bytes, request.given.first, request.given.last);
    case 'pdfSizes': return pageSizesOfPdf('bytes' in request.given ? request.given.bytes : await fileAt(request.given.path));
    case 'pdfPart': return pictureOfPart(await fileAt(request.given.path), request.given);
    case 'pdfWords': return wordsOfPdf(await fileAt(request.given.path), request.given.first, request.given.last);
    case 'officeText': {
      const { kind, file, maxUnpackedBytes } = request.given;
      return officeText(kind, typeof file === 'string' ? await fileAt(file) : file, maxUnpackedBytes)
        .then((text) => ({ text }), (err: unknown) => {
          if (err instanceof NoRoomError) throw err;
          return { problem: err instanceof Error ? err.message : String(err) };
        });
    }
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
