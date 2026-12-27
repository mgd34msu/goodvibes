/** What a viewer shows of a PDF: a part of a page as a picture, and where the words stand on it. Loaded only by the worker that does it. */
import type { PDFiumDocument, PDFiumPage } from '@hyzyla/pdfium';
import type { PdfPagePart, PdfWords } from './pdf.ts';
import { opened, wholePage } from './pdf-reader.ts';
import { plainPng } from './picture-decoders.ts';
import type { Picture } from './pictures.ts';

const JPEG_QUALITY = 85;
/** More than any screen shows of a page. */
const MAX_PIXELS = 40_000_000;
/** PDFium leads a line to a wrong place when one of its ends is more pixels away from the picture than this. */
const MAX_DISTANCE = 50_000;
/** What an ordinary sheet has, for a page that does not say its size. */
const SHEET = [612, 792] as const;
/** An answer with many pages ends after the page with which it has so many letters. */
const LETTERS_AT_ONCE = 500_000;
/** The words of a page are measured in this part of its width. */
const UNITS = 10_000;

/** What PDFium has beside what its package has classes for. The numbers are addresses in its memory. */
interface Pdfium {
  readonly HEAPU8: Uint8Array;
  readonly wasmExports: { malloc(size: number): number; free(address: number): void };
  _FPDF_GetPageSizeByIndexF(document: number, index: number, size: number): number;
  _FPDF_PageToDevice(page: number, left: number, top: number, width: number, height: number, turn: number, x: number, y: number, intoX: number, intoY: number): number;
  _FPDF_RenderPageBitmap(bitmap: number, page: number, left: number, top: number, width: number, height: number, turn: number, flags: number): void;
  _FPDF_FFLDraw(form: number, bitmap: number, page: number, left: number, top: number, width: number, height: number, turn: number, flags: number): void;
  _FPDFBitmap_CreateEx(width: number, height: number, format: number, pixels: number, stride: number): number;
  _FPDFBitmap_FillRect(bitmap: number, left: number, top: number, width: number, height: number, colour: number): void;
  _FPDFBitmap_Destroy(bitmap: number): void;
  _FORM_OnAfterLoadPage(page: number, form: number): void;
  _FORM_OnBeforeClosePage(page: number, form: number): void;
  _FPDFText_LoadPage(page: number): number;
  _FPDFText_ClosePage(text: number): void;
  _FPDFText_CountChars(text: number): number;
  _FPDFText_GetUnicode(text: number, index: number): number;
  _FPDFText_GetCharAngle(text: number, index: number): number;
  _FPDFText_GetFontSize(text: number, index: number): number;
  _FPDFText_GetMatrix(text: number, index: number, matrix: number): number;
  _FPDFText_GetCharOrigin(text: number, index: number, x: number, y: number): number;
  _FPDFText_GetLooseCharBox(text: number, index: number, box: number): number;
}

const RGBA = 4;
const WITH_NOTES = 0x01;
const RED_FIRST = 0x10;
const WHITE = 0xffffffff;

const moduleOf = (document: PDFiumDocument): Pdfium => document['module'];
const handleOf = (page: PDFiumPage): number => page['pageIdx'];

/** How wide and high each page is, in points. */
export async function pageSizesOfPdf(bytes: Uint8Array): Promise<Array<readonly [number, number]>> {
  const document = await opened(bytes);
  const pdfium = moduleOf(document);
  const handle: number = document['documentIdx'];
  const at = pdfium.wasmExports.malloc(8);
  return Array.from({ length: document.getPageCount() }, (_, i) => {
    if (!pdfium._FPDF_GetPageSizeByIndexF(handle, i, at)) return SHEET;
    const view = new DataView(pdfium.HEAPU8.buffer, at, 8);
    const [width, height] = [view.getFloat32(0, true), view.getFloat32(4, true)];
    return width > 0 && height > 0 ? [width, height] : SHEET;
  });
}

/** How many pixels a page has, and which of them are drawn. */
interface Drawing {
  readonly pageWidth: number;
  readonly pageHeight: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** The same part of the page in fewer pixels, when so many cannot be drawn. */
function drawable(asked: Drawing): Drawing {
  const { pageWidth, pageHeight, x, y, width, height } = asked;
  const farthest = Math.max(x, pageWidth - x, y, pageHeight - y);
  const scale = Math.min(1, MAX_DISTANCE / farthest, Math.sqrt(MAX_PIXELS / (width * height)));
  const smaller = (side: number): number => Math.max(1, Math.round(side * scale));
  return {
    pageWidth: smaller(pageWidth),
    pageHeight: smaller(pageHeight),
    x: Math.round(x * scale),
    y: Math.round(y * scale),
    width: smaller(width),
    height: smaller(height),
  };
}

/**
 * A part of a page as a picture. It has fewer pixels than asked for when so many cannot be drawn, and shows the same.
 * Fails when the page cannot be drawn.
 */
export async function pictureOfPart(bytes: Uint8Array, { page: number, width: askedWidth, part }: PdfPagePart): Promise<Picture> {
  const document = await opened(bytes);
  const pdfium = moduleOf(document);
  if (number > document.getPageCount()) throw new Error('It has no such page.');
  const form = document.initializeFormFields();
  const page = document.getPage(number - 1);
  const handle = handleOf(page);
  const { originalWidth, originalHeight } = page.getOriginalSize();
  if (!(originalWidth > 0 && originalHeight > 0)) throw new Error('This page is damaged.');
  const askedHeight = Math.max(1, Math.round(askedWidth * originalHeight / originalWidth));
  const { pageWidth, pageHeight, x, y, width, height } = drawable({
    pageWidth: askedWidth, pageHeight: askedHeight, ...(part ?? { x: 0, y: 0, width: askedWidth, height: askedHeight }),
  });
  pdfium._FORM_OnAfterLoadPage(handle, form);
  const size = width * height * 4;
  const pixels = pdfium.wasmExports.malloc(size);
  if (pixels === 0) throw new Error('This file is too large.');
  const bitmap = pdfium._FPDFBitmap_CreateEx(width, height, RGBA, pixels, width * 4);
  pdfium._FPDFBitmap_FillRect(bitmap, 0, 0, width, height, WHITE);
  pdfium._FPDF_RenderPageBitmap(bitmap, handle, -x, -y, pageWidth, pageHeight, 0, WITH_NOTES | RED_FIRST);
  pdfium._FPDF_FFLDraw(form, bitmap, handle, -x, -y, pageWidth, pageHeight, 0, RED_FIRST);
  const rgba = pdfium.HEAPU8.subarray(pixels, pixels + size);
  const picture = new Bun.Image(plainPng({ width, height, rgba })).jpeg({ quality: JPEG_QUALITY });
  return { mimeType: 'image/jpeg', bytes: await picture.bytes() };
}

/** The words of the pages from `first` to `last`, or fewer pages when there are very many. */
export async function wordsOfPdf(bytes: Uint8Array, first: number, last: number): Promise<PdfWords[][]> {
  const document = await opened(bytes);
  const pdfium = moduleOf(document);
  const form = document.initializeFormFields();
  const pages: PdfWords[][] = [];
  let letters = 0;
  for (let number = first; number <= Math.min(last, document.getPageCount()) && letters < LETTERS_AT_ONCE; number += 1) {
    let words: PdfWords[] = [];
    try {
      const page = wholePage(document, form, number - 1);
      words = new PageWords(pdfium, page).read();
      page.close();
    } catch {
      // A damaged page does not take the others along.
    }
    pages.push(words);
    letters += words.reduce((sum, [text]) => sum + text.length, 0);
  }
  return pages;
}

interface Point {
  readonly x: number;
  readonly y: number;
}

/** From where to where something goes along a line and across it. */
interface Extent {
  readonly from: number;
  readonly to: number;
  readonly top: number;
  readonly bottom: number;
}

const union = (a: Extent, b: Extent): Extent =>
  ({ from: Math.min(a.from, b.from), to: Math.max(a.to, b.to), top: Math.min(a.top, b.top), bottom: Math.max(a.bottom, b.bottom) });

/** Letters that stand in one row, close to each other. */
interface Row {
  text: string;
  readonly angle: number;
  /** Which way they run on the shown page. */
  readonly way: Point;
  extent: Extent;
  /** A space came since the last letter. */
  isParted: boolean;
  /** Its last word goes on in the next row. */
  isPartOfWord: boolean;
}

const isUpright = (angle: number): boolean => {
  const quarters = angle / (Math.PI / 2);
  return Math.abs(quarters - Math.round(quarters)) < 0.01;
};

class PageWords {
  private readonly page: number;
  private readonly text: number;
  /** Room for what PDFium hands over. */
  private readonly room: number;
  private readonly origin: Point;
  private readonly right: Point;
  private readonly up: Point;
  private readonly words: PdfWords[] = [];
  private row: Row | undefined;

  constructor(private readonly pdfium: Pdfium, page: PDFiumPage) {
    this.page = handleOf(page);
    this.text = pdfium._FPDFText_LoadPage(this.page);
    this.room = pdfium.wasmExports.malloc(64);
    const { originalWidth, originalHeight } = page.getOriginalSize();
    const shown = (x: number, y: number): Point => {
      // In whole numbers, so a hundred times larger.
      const width = UNITS * 100;
      pdfium._FPDF_PageToDevice(this.page, 0, 0, width, Math.round(width * originalHeight / originalWidth), 0, x, y, this.room, this.room + 8);
      const view = this.view();
      return { x: view.getInt32(0, true) / 100, y: view.getInt32(8, true) / 100 };
    };
    this.origin = shown(0, 0);
    const [right, up] = [shown(1000, 0), shown(0, 1000)];
    this.right = { x: (right.x - this.origin.x) / 1000, y: (right.y - this.origin.y) / 1000 };
    this.up = { x: (up.x - this.origin.x) / 1000, y: (up.y - this.origin.y) / 1000 };
  }

  read(): PdfWords[] {
    const count = this.text ? this.pdfium._FPDFText_CountChars(this.text) : 0;
    for (let i = 0; i < count; i += 1) this.take(i);
    this.end(true);
    this.pdfium.wasmExports.free(this.room);
    if (this.text) this.pdfium._FPDFText_ClosePage(this.text);
    return this.words;
  }

  private view(): DataView {
    return new DataView(this.pdfium.HEAPU8.buffer, this.room, 64);
  }

  private shownWay(x: number, y: number): Point {
    return { x: this.right.x * x + this.up.x * y, y: this.right.y * x + this.up.y * y };
  }

  private shown(x: number, y: number): Point {
    const way = this.shownWay(x, y);
    return { x: this.origin.x + way.x, y: this.origin.y + way.y };
  }

  private take(index: number): void {
    const code = this.pdfium._FPDFText_GetUnicode(this.text, index);
    if (code === 0x0a || code === 0x0d) {
      this.end(true);
      return;
    }
    // U+0002 and U+FFFE stand where a word is parted at the end of a line.
    if (code === 2 || code === 0xfffe) {
      if (this.row) this.row.isPartOfWord = true;
      return;
    }
    if (code === 0 || code > 0x10ffff) return;
    const letter = String.fromCodePoint(code);
    if (!letter.trim()) {
      if (this.row) this.row.isParted = true;
      return;
    }
    const angle = this.pdfium._FPDFText_GetCharAngle(this.text, index);
    const isSameWay = this.row !== undefined && Math.abs(this.row.angle - angle) < 0.001;
    const way = isSameWay && this.row ? this.row.way : this.wayOf(index);
    const extent = isUpright(angle) ? this.extentOfBox(index, way) : this.extentOfTurned(index, way);
    if (!extent) return;
    if (!isSameWay || !this.isNextTo(extent)) this.end(false);
    const row = this.row;
    if (!row) {
      this.row = { text: letter, angle, way, extent, isParted: false, isPartOfWord: false };
      return;
    }
    row.text += row.isParted ? ` ${letter}` : letter;
    row.isParted = false;
    row.extent = union(row.extent, extent);
  }

  /** Columns and the cells of tables are not one row, though no line ends between them. */
  private isNextTo({ from, to, top, bottom }: Extent): boolean {
    if (!this.row) return true;
    const { extent } = this.row;
    const size = Math.max(extent.bottom - extent.top, bottom - top);
    const gap = Math.max(from - extent.to, extent.from - to);
    const step = Math.abs((top + bottom) / 2 - (extent.top + extent.bottom) / 2);
    return gap < size && step < size / 2;
  }

  private wayOf(index: number): Point {
    if (!this.pdfium._FPDFText_GetMatrix(this.text, index, this.room)) return { x: 1, y: 0 };
    const view = this.view();
    const way = this.shownWay(view.getFloat32(0, true), view.getFloat32(4, true));
    const length = Math.hypot(way.x, way.y);
    return length > 0 ? { x: way.x / length, y: way.y / length } : { x: 1, y: 0 };
  }

  private extentOfBox(index: number, way: Point): Extent | undefined {
    if (!this.pdfium._FPDFText_GetLooseCharBox(this.text, index, this.room)) return undefined;
    const view = this.view();
    const [left, top, right, bottom] = [0, 4, 8, 12].map((at) => view.getFloat32(at, true)) as [number, number, number, number];
    const [a, b] = [this.shown(left, top), this.shown(right, bottom)];
    const [alongA, alongB] = [a.x * way.x + a.y * way.y, b.x * way.x + b.y * way.y];
    const [acrossA, acrossB] = [a.y * way.x - a.x * way.y, b.y * way.x - b.x * way.y];
    return { from: Math.min(alongA, alongB), to: Math.max(alongA, alongB), top: Math.min(acrossA, acrossB), bottom: Math.max(acrossA, acrossB) };
  }

  /** The box of a letter that stands aslant is larger than the letter: its place comes from where it begins. */
  private extentOfTurned(index: number, way: Point): Extent | undefined {
    if (!this.pdfium._FPDFText_GetCharOrigin(this.text, index, this.room, this.room + 8)) return undefined;
    const place = this.view();
    const at = this.shown(place.getFloat64(0, true), place.getFloat64(8, true));
    if (!this.pdfium._FPDFText_GetMatrix(this.text, index, this.room)) return undefined;
    const matrix = this.view();
    const upright = this.shownWay(matrix.getFloat32(8, true), matrix.getFloat32(12, true));
    const size = this.pdfium._FPDFText_GetFontSize(this.text, index) * Math.hypot(upright.x, upright.y);
    const along = at.x * way.x + at.y * way.y;
    const across = at.y * way.x - at.x * way.y;
    return { from: along, to: along + size / 2, top: across - size * 0.8, bottom: across + size * 0.2 };
  }

  private end(isLineEnd: boolean): void {
    const row = this.row;
    this.row = undefined;
    if (!row) {
      const last = this.words.at(-1);
      if (last && isLineEnd) last[6] = 1;
      return;
    }
    const { from, to, top, bottom } = row.extent;
    const { way } = row;
    this.words.push([
      isLineEnd || row.isPartOfWord ? row.text : `${row.text} `,
      Math.round(from * way.x - top * way.y),
      Math.round(from * way.y + top * way.x),
      Math.max(1, Math.round(to - from)),
      Math.max(1, Math.round(bottom - top)),
      Math.round(Math.atan2(way.y, way.x) * 180 / Math.PI * 10) / 10,
      isLineEnd ? 1 : 0,
    ]);
  }
}
