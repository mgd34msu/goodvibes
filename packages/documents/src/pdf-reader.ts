/** Reads and draws PDFs with PDFium, and makes new ones of some of their pages. Loaded only by the worker that does it. */
import type { PDFiumDocument, PDFiumPage } from '@hyzyla/pdfium';
import pdfiumWasm from '@hyzyla/pdfium/pdfium.wasm' with { type: 'file' };
import { partOfProgram } from './packed-files.ts';
import type { PagePictures, PdfPage } from './pdf.ts';
import { plainPng } from './picture-decoders.ts';
import type { Picture } from './pictures.ts';

const JPEG_QUALITY = 80;

/** What PDFium has beside what its package has classes for. The numbers are addresses in its memory. */
interface Pdfium {
  readonly HEAPU8: Uint8Array;
  readonly HEAP32: Int32Array;
  _malloc(size: number): number;
  addFunction(run: (...values: number[]) => number, signature: string): number;
  _FPDFPage_GetAnnotCount(page: number): number;
  _FPDFPage_Flatten(page: number, usage: number): number;
  _FORM_OnAfterLoadPage(page: number, form: number): void;
  _FORM_OnBeforeClosePage(page: number, form: number): void;
  _FPDF_CreateNewDocument(): number;
  _FPDF_ImportPagesByIndex(into: number, from: number, indices: number, count: number, at: number): number;
  _FPDF_SaveAsCopy(document: number, writer: number, flags: number): number;
}

/** A line can begin and end so many pixels away from the picture. */
export const FARTHEST = 1_000_000;

/** A number as it stands in a WebAssembly program. */
function numberInProgram(value: number): Buffer {
  const bytes = Buffer.from([0x43, 0, 0, 0, 0]);
  bytes.writeFloatLE(value, 1);
  return bytes;
}

/**
 * PDFium 3.0.1 pulls each point of a line that is more than 32,000 pixels away from the picture nearer, so that on an
 * enlarged plan a slanted line goes another way. It can count much farther. The number stands in it only for that.
 */
function seeingFar(program: ArrayBuffer): ArrayBuffer {
  const bytes = Buffer.from(program);
  for (const side of [1, -1]) {
    const near = numberInProgram(side * 32_000);
    const far = numberInProgram(side * FARTHEST);
    for (let at = bytes.indexOf(near); at >= 0; at = bytes.indexOf(near, at)) bytes.set(far, at);
  }
  return program;
}

export async function opened(bytes: Uint8Array): Promise<PDFiumDocument> {
  const { PDFiumLibrary } = await import('@hyzyla/pdfium');
  const library = await PDFiumLibrary.init({ wasmBinary: seeingFar(await partOfProgram(pdfiumWasm)) });
  try {
    return await library.loadDocument(bytes);
  } catch (err) {
    throw new Error(/password|security/i.test(String(err)) ? 'It is locked with a password.' : 'It is damaged.');
  }
}

/** U+FFFE stands where a word is parted at the end of a line. */
const cleanText = (text: string): string => text.replace(/\r\n?/g, '\n').replace(/[\ufffe\0]/g, '').trim();

/** The page with what is filled into its form and what was written on it later as a part of it: only that counts as its text. */
export function wholePage(document: PDFiumDocument, form: number, index: number): PDFiumPage {
  const page = document.getPage(index);
  const module: Pdfium = page['module'];
  const handle: number = page['pageIdx'];
  if (module._FPDFPage_GetAnnotCount(handle) <= 0) return page;
  module._FORM_OnAfterLoadPage(handle, form);
  const isChanged = module._FPDFPage_Flatten(handle, 0) === 1;
  module._FORM_OnBeforeClosePage(handle, form);
  if (!isChanged) return page;
  page.close();
  return document.getPage(index);
}

export async function pagesOfPdf(bytes: Uint8Array): Promise<PdfPage[]> {
  const document = await opened(bytes);
  const form = document.initializeFormFields();
  return Array.from({ length: document.getPageCount() }, (_, i): PdfPage => {
    try {
      const page = wholePage(document, form, i);
      const read = { text: cleanText(page.getText()), isDrawn: page.getObjectCount() > 0 };
      page.close();
      return read;
    } catch {
      // A damaged page does not take the others along.
      return { text: '', isDrawn: true };
    }
  });
}

/** A PDF of its own with these pages of the other, from `first` to `last`. */
export async function partOfPdf(bytes: Uint8Array, first: number, last: number): Promise<Uint8Array> {
  const document = await opened(bytes);
  const form = document.initializeFormFields();
  const module: Pdfium = document['module'];
  const whole: number = document['documentIdx'];
  const indices = Array.from({ length: last - first + 1 }, (_, i) => first - 1 + i);
  // The new file has no form, so what is filled in has to be on the pages.
  for (const index of indices) wholePage(document, form, index).close();
  const part = module._FPDF_CreateNewDocument();
  const list = module._malloc(indices.length * 4);
  // The memory can have moved while it grew.
  module.HEAP32.set(indices, list / 4);
  if (!module._FPDF_ImportPagesByIndex(part, whole, list, indices.length, 0)) throw new Error('It is damaged.');
  const pieces: Uint8Array[] = [];
  const write = module.addFunction((_writer, from = 0, size = 0) => {
    pieces.push(module.HEAPU8.slice(from, from + size));
    return 1;
  }, 'iiii');
  const writer = module._malloc(8);
  module.HEAP32.set([1, write], writer / 4);
  if (!module._FPDF_SaveAsCopy(part, writer, 0)) throw new Error('It is damaged.');
  return new Uint8Array(withoutTime(Buffer.concat(pieces)));
}

/**
 * PDFium writes into a new file when it was made and an ID that is never the same. Without them the same pages are the
 * same file each time, and a provider knows a conversation again that it has in its cache.
 */
function withoutTime(made: Buffer): Buffer {
  const date = /\/CreationDate\(D:(?=\d{14}[^)]*\)\/Creator\(PDFium\))/.exec(made.toString('latin1', 0, 4096));
  if (date) made.write('20000101000000', date.index + date[0].length, 'latin1');
  const trailer = made.lastIndexOf('trailer');
  const id = trailer < 0 ? null : /\/ID\[<([0-9A-F]+)><\1>\]/.exec(made.toString('latin1', trailer));
  if (id) made.write(`/ID[<${'0'.repeat(id[1]!.length)}><${'0'.repeat(id[1]!.length)}>]`, trailer + id.index, 'latin1');
  return made;
}

async function drawn(document: PDFiumDocument, number: number, side: number): Promise<Picture | undefined> {
  try {
    const page = document.getPage(number - 1);
    const { originalWidth, originalHeight } = page.getOriginalSize();
    const { width, height, data } = await page.render({ scale: side / Math.max(originalWidth, originalHeight), render: 'bitmap', renderFormFields: true });
    page.close();
    const picture = new Bun.Image(plainPng({ width, height, rgba: data })).jpeg({ quality: JPEG_QUALITY });
    return { mimeType: 'image/jpeg', bytes: await picture.bytes() };
  } catch {
    return undefined;
  }
}

export async function picturesOfPdf(bytes: Uint8Array, { pages, maxBytes }: PagePictures): Promise<Map<number, Picture>> {
  const document = await opened(bytes);
  const pictures = new Map<number, Picture>();
  let left = maxBytes;
  for (const { number, side } of pages) {
    const picture = await drawn(document, number, side);
    if (!picture) continue;
    left -= picture.bytes.length;
    if (left < 0) break;
    pictures.set(number, picture);
  }
  return pictures;
}
