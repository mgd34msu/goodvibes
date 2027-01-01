/** What the agent's tool for reading gives of a file, the same for one on this computer and one on another. */
import { fileSizeText, MAX_ATTACHMENT_BYTES } from '@goodvibes/contracts';
import { isArchive, officeKindOf, REMARK_CHARS, remarkAtEnd } from '@goodvibes/documents';
import { isLost, notesOnLostPages } from '@goodvibes/documents/pages';
import { countPdfPages, cutPdf } from '@goodvibes/documents/pdf';
import { mediaTypeOf, picturesWithin } from '@goodvibes/documents/pictures';
import { officeTextIn } from '@goodvibes/documents/text-file';
import { freeMemory } from '@goodvibes/sandbox';
import type { ReadImage, ToolRunOutput } from './index.ts';
import type { PageRange } from './pdf-pages.ts';
import { linesOfText, rangeOf, showLines, type ReadInput, type SomeLines } from './text-lines.ts';

/** Files that can be larger than a text. What is in them is told by their bytes. */
const LARGER_THAN_TEXT = /\.(?:png|jpe?g|webp|gif|bmp|tiff?|hei[cf]|avif|ico|pdf|docx|xlsx|pptx)$/i;
export const MAX_TEXT_READ_BYTES = 10 * 1024 * 1024;

/** Up to this size a file is taken as a whole. Of a larger one come some lines, some pages, or a smaller picture. */
export const wholeSize = (path: string): number => (LARGER_THAN_TEXT.test(path) ? MAX_ATTACHMENT_BYTES : MAX_TEXT_READ_BYTES);

/** So many bytes at the beginning of a file say what it is. */
export const HEAD_BYTES = 1024;

export interface FileToShow {
  /** Its first bytes, `HEAD_BYTES` of them. */
  readonly head: Uint8Array;
  readonly sizeBytes: number;
  /** Whether a picture or a PDF goes along as it is. */
  readonly fitsWhole: boolean;
  readonly whole: () => Promise<Buffer>;
  /** The lines that are asked for; `undefined` when it holds no text. */
  readonly lines: () => Promise<SomeLines | undefined>;
  /** Where a command finds it, when that is not the path the agent gave. */
  readonly forCommands?: string | undefined;
}

const PDF = 'application/pdf';
/** What every model reads that reads pictures; for a model with a smaller limit it is made smaller still. */
const SMALLER_PICTURE = { alsoTakes: ['image/webp', 'image/gif'], maxSide: 8_000, maxBytes: 5 * 1024 * 1024 } as const;
const MOST_PAGES = 100;
/** Opening a picture or a PDF takes about this many times the size of its file. */
const IN_MEMORY = 4;

function pageRange(pages: string): PageRange | undefined {
  const [, from, dash, to] = /^\s*(\d{1,7})\s*(?:([-–])\s*(\d{1,7})?)?\s*$/.exec(pages) ?? [];
  const first = Number(from);
  const last = to === undefined ? (dash ? undefined : first) : Number(to);
  return first >= 1 && (last ?? first) >= first ? { first, last } : undefined;
}

/** Pages of a PDF as one of their own, no larger than one result can be. */
async function pagesOf(bytes: Uint8Array, first: number, last: number, signal: AbortSignal | undefined): Promise<{ readonly last: number; readonly dataBase64: string }> {
  for (let end = last; ; end = first + Math.floor((end - first) / 2)) {
    const part = await cutPdf(bytes, first, end, signal);
    if (part.length <= MAX_ATTACHMENT_BYTES) return { last: end, dataBase64: Buffer.from(part).toString('base64') };
    if (end === first) throw new Error(`Page ${first} alone has ${fileSizeText(part.length)}, which is more than a model can take.`);
  }
}

const expectMemoryFor = (sizeBytes: number): void => {
  if (sizeBytes * IN_MEMORY > freeMemory()) throw new Error('There is not enough free memory to open it.');
};

/** The text of a Word, Excel or PowerPoint file, unless it is something else. */
async function officeTextOf(path: string, { head, sizeBytes, whole }: FileToShow, signal: AbortSignal | undefined): Promise<string | undefined> {
  if (officeKindOf(path) === undefined || !isArchive(head)) return undefined;
  expectMemoryFor(sizeBytes);
  return officeTextIn(path, await whole(), signal);
}

/** A PDF or a picture that is too large for one result: some of its pages, or a smaller one; or else why there is none. */
async function lessOf(path: string, { sizeBytes, whole }: FileToShow, pages: PageRange | undefined, isPdf: boolean, signal: AbortSignal | undefined): Promise<Pick<ToolRunOutput, 'output' | 'images' | 'summary'> | string> {
  expectMemoryFor(sizeBytes);
  const size = fileSizeText(sizeBytes);
  const bytes = await whole();
  if (!isPdf) {
    const pictures = await picturesWithin(bytes, SMALLER_PICTURE, signal);
    // One that can't be opened comes back as it is.
    if (pictures.some((picture) => !isLost(picture) && picture.bytes === bytes)) {
      return `"${path}" (${size}) is too large to be shown as it is, and it can't be opened to make it smaller. It may be damaged.`;
    }
    return {
      output: [`Attached the picture "${path}" (${size}), made smaller for you.`, ...notesOnLostPages(path, pictures)].join(' '),
      images: pictures.flatMap((picture): ReadImage[] =>
        (isLost(picture) ? [] : [{ mimeType: picture.mimeType, dataBase64: Buffer.from(picture.bytes).toString('base64'), path }])),
      summary: `${path} (${size})`,
    };
  }
  const partOf = await countPdfPages(bytes, signal);
  const first = pages?.first ?? 1;
  if (first > partOf) return `"${path}" has only ${partOf} ${partOf === 1 ? 'page' : 'pages'}.`;
  const wanted = Math.min(pages?.last ?? partOf, partOf, first + MOST_PAGES - 1);
  const { last, dataBase64 } = await pagesOf(bytes, first, wanted, signal);
  const which = first === last ? `Page ${first}` : `Pages ${first}-${last}`;
  const others = last < partOf ? ` Read it again with pages like "${last + 1}-${Math.min(partOf, last + 20)}" for others.` : '';
  return {
    output: `${which} of ${partOf} of the PDF "${path}" (${size}) came along.${others}`,
    images: [{ mimeType: PDF, dataBase64, path, pages: { first, last }, partOf }],
    summary: `${path} (pages ${first}-${last} of ${partOf})`,
  };
}

export async function showFile(input: ReadInput, file: FileToShow, signal?: AbortSignal): Promise<ToolRunOutput> {
  const { path } = input;
  const { head, sizeBytes } = file;
  const notes = file.forCommands === undefined ? [] : [`Commands find the file at "${file.forCommands}".`];
  const refused = (why: string): ToolRunOutput => ({ ok: false, output: '', error: [why, ...notes].join(' ') });
  try {
    // Something can stand before the head of a PDF.
    const holdsPdf = Buffer.from(head.buffer, head.byteOffset, head.byteLength).includes('%PDF-');
    const type = mediaTypeOf(head) ?? (holdsPdf && /\.pdf$/i.test(path) ? PDF : undefined);
    if (type === undefined) {
      const text = await officeTextOf(path, file, signal);
      const lines = text === undefined ? await file.lines() : { ...linesOfText(text, rangeOf(input)), remark: remarkAtEnd(text.slice(-REMARK_CHARS)) };
      if (lines) return showLines(input, lines, notes);
      if (!holdsPdf) return refused(`"${path}" (${fileSizeText(sizeBytes)}) holds no text that can be read. Use commands for it.`);
    }
    const mimeType = type ?? PDF;
    if (input.pages !== undefined && mimeType !== PDF) return refused(`"${path}" is not a PDF and has no pages.`);
    const pages = input.pages === undefined ? undefined : pageRange(input.pages);
    if (input.pages !== undefined && !pages) return refused(`"${input.pages}" is not a range of pages. Pass one like "12" or "12-30".`);
    if (!file.fitsWhole) {
      const less = await lessOf(path, file, pages, mimeType === PDF, signal);
      return typeof less === 'string' ? refused(less) : { ...less, ok: true, output: [less.output, ...notes].join(' ') };
    }
    // The file goes beside the text, which would be flooded by it.
    const which = pages ? `pages ${input.pages}` : `${sizeBytes} bytes`;
    return {
      ok: true,
      output: `Attached ${mimeType} file "${path}" (${which}) as structured multimodal input.`,
      images: [{ mimeType, dataBase64: (await file.whole()).toString('base64'), path, ...(pages ? { pages } : {}) }],
      summary: `${path} (${mimeType}, ${which})`,
    };
  } catch (err) {
    if (signal?.aborted) throw err;
    return refused(`"${path}" can't be shown. ${err instanceof Error ? err.message : String(err)}`);
  }
}
