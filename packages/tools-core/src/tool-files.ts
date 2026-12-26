import type { AttachmentRecord } from '@goodvibes/contracts';
import { isLost, notesOnLostPages } from '@goodvibes/documents/pages';
import { drawPdf, readPdf } from '@goodvibes/documents/pdf';
import { encodedPictures, pictureTypeOf, type EncodedPicture } from '@goodvibes/documents/pictures';
import type { ReadImage, ToolExecutionContext, ToolFile, ToolRunOutput } from './index.ts';
import { choosePages, pagesBefore, pagesOfWhole, pagesToDraw, partsOfPages, readWithTool, tokensOfPage, type PagesOfFile } from './pdf-pages.ts';

const idPrefix = (callId: string): string => `${callId.slice(0, 240)}_file`;

/** What a call brought, as attachments of the reply it belongs to. */
export function toolAttachments(callId: string, files: readonly ToolFile[] | undefined): AttachmentRecord[] {
  return (files ?? []).map(({ name, mimeType, dataBase64 }, at) => ({
    id: `${idPrefix(callId)}${at + 1}`,
    name,
    mimeType,
    sizeBytes: Buffer.byteLength(dataBase64, 'base64'),
    dataBase64,
  }));
}

/** The pictures and PDFs a call brought, those that are kept in the conversation with the attachment they are. */
export function withFileIds(images: readonly ReadImage[] | undefined, attachments: readonly AttachmentRecord[]): readonly ReadImage[] | undefined {
  if (attachments.length === 0) return images;
  return images?.map((image) => {
    const fileId = attachments.find((a) => a.dataBase64 === image.dataBase64)?.id;
    return fileId === undefined ? image : { ...image, fileId };
  });
}

/** The pictures and PDFs among the attachments of a reply that one of its calls brought. */
export function imagesOfCall(callId: string, attachments: readonly AttachmentRecord[] | undefined): ReadImage[] {
  return (attachments ?? []).flatMap(({ id, name, mimeType, dataBase64 }) => (
    dataBase64 && id.startsWith(idPrefix(callId)) && (mimeType === 'application/pdf' || pictureTypeOf(Buffer.from(dataBase64.slice(0, 172), 'base64')))
      ? [{ mimeType, dataBase64, path: name, fileId: id }]
      : []));
}

/** What the files of one result can take: programs shorten what is much longer. */
const MCP_FILE_TOKENS = 20_000;
/** Of the pictures of a PDF's pages. */
const MCP_PICTURE_BYTES = 5 * 1024 * 1024;

type McpContent = Record<string, unknown>;

const mcpPicture = ({ mimeType, dataBase64 }: EncodedPicture): McpContent => ({ type: 'image', data: dataBase64, mimeType });

/** A PDF as the text and the pictures of its pages, as MCP has no form for the file itself that models get to see. */
async function mcpPages(file: ReadImage, howToRead: PagesOfFile['howToRead'], signal?: AbortSignal): Promise<McpContent[]> {
  const { dataBase64, path, pages: range } = file;
  const bytes = Buffer.from(dataBase64, 'base64');
  const read = await readPdf(bytes, signal);
  if (read.length === 0) throw new Error('It is damaged.');
  const pages = pagesOfWhole(read, file);
  const before = pagesBefore(file);
  if (range && range.first > pages.length) throw new Error(`It has only ${pages.length} ${pages.length === 1 ? 'page' : 'pages'}.`);
  const choice = choosePages(pages, range, { maxTokens: MCP_FILE_TOKENS, maxPictures: Infinity, tokensOf: tokensOfPage });
  const toDraw = pagesToDraw(choice).map(({ number, side }) => ({ number: number - before, side }));
  const drawn = await drawPdf(bytes, { pages: toDraw, maxBytes: MCP_PICTURE_BYTES }, signal);
  const pictures = new Map([...drawn].map(([number, picture]) => [number + before, { mimeType: picture.mimeType, dataBase64: Buffer.from(picture.bytes).toString('base64') }]));
  return partsOfPages({ name: path ?? 'document.pdf', choice, pictures, hasPictures: true, howToRead }).flatMap((part) => (
    part.type === 'text' ? [{ type: 'text', text: part.text }] : part.type === 'picture' ? [mcpPicture(part)] : []));
}

/**
 * The pictures and PDFs of a result as another program gets them. `keep` puts one that no file on disk holds where the
 * program can open it, and gives the path.
 */
export async function mcpFiles(
  { images, files }: Pick<ToolRunOutput, 'images' | 'files'>,
  signal?: AbortSignal,
  keep?: (file: ToolFile) => Promise<string | undefined>,
): Promise<McpContent[]> {
  return (await Promise.all((images ?? []).map(async (image) => {
    const { mimeType, dataBase64, path } = image;
    const isPdf = mimeType === 'application/pdf';
    if (!isPdf && !mimeType.startsWith('image/')) return [];
    try {
      if (!isPdf) {
        const pages = await encodedPictures(dataBase64, { alsoTakes: ['image/webp', 'image/gif'] }, signal);
        return [
          ...pages.flatMap((page) => (isLost(page) ? [] : [mcpPicture(page)])),
          ...notesOnLostPages(path ?? 'the picture', pages).map((note) => ({ type: 'text', text: `[${note}]` })),
        ];
      }
      const brought = files?.find((file) => file.dataBase64 === dataBase64);
      const keptAt = brought ? await keep?.(brought) : undefined;
      const howToRead = keptAt !== undefined ? () => `The whole file is at "${keptAt}".` : brought || path === undefined ? undefined : readWithTool(path);
      return await mcpPages(image, howToRead, signal);
    } catch (err) {
      signal?.throwIfAborted();
      return [{ type: 'text', text: `[The ${isPdf ? 'PDF' : 'picture'}${path ? ` "${path}"` : ''} cannot be shown to you. ${err instanceof Error ? err.message : String(err)}]` }];
    }
  }))).flat();
}

/** For a tool that runs a script: keeps the pictures and files the script's own calls bring, which it only gets the text of. */
export function keepScriptFiles(ctx: ToolExecutionContext): {
  readonly passFiles: NonNullable<ToolExecutionContext['passFiles']>;
  readonly images: readonly ReadImage[];
  readonly files: readonly ToolFile[];
} {
  const images: ReadImage[] = [];
  const files: ToolFile[] = [];
  return {
    images,
    files,
    passFiles: (given: Pick<ToolRunOutput, 'images' | 'files'>) => {
      images.push(...(given.images ?? []));
      files.push(...(given.files ?? []));
      // A script can be run by another one.
      ctx.passFiles?.(given);
    },
  };
}
