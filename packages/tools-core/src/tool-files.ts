import type { AttachmentRecord } from '@goodvibes/contracts';
import { encodedPictures, pictureTypeOf } from '@goodvibes/documents/pictures';
import type { ReadImage, ToolExecutionContext, ToolFile, ToolRunOutput } from './index.ts';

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

/** The pictures of a result as another program gets them: those that not every model reads as PNG or JPEG. */
export async function mcpPictures(images: readonly ReadImage[] | undefined, signal?: AbortSignal): Promise<Array<Record<string, unknown>>> {
  const pictures = (images ?? []).filter((image) => image.mimeType.startsWith('image/'));
  return (await Promise.all(pictures.map(async ({ dataBase64, path }) => {
    try {
      const made = await encodedPictures(dataBase64, { alsoTakes: ['image/webp', 'image/gif'] }, signal);
      return made.map((picture) => ({ type: 'image', data: picture.dataBase64, mimeType: picture.mimeType }));
    } catch (err) {
      return [{ type: 'text', text: `[The picture${path ? ` "${path}"` : ''} cannot be shown to you. ${err instanceof Error ? err.message : String(err)}]` }];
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
