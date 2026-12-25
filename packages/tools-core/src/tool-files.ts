import type { AttachmentRecord } from '@goodvibes/contracts';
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
    dataBase64 && id.startsWith(idPrefix(callId)) && /^(?:image\/(?:png|jpeg|gif|webp)|application\/pdf)$/.test(mimeType)
      ? [{ mimeType, dataBase64, path: name, fileId: id }]
      : []));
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
