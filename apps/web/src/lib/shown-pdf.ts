import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { AttachmentRecord, PdfQuestion } from '@goodvibes/contracts';
import { loadPart } from './lazy-part.ts';

export type AskAboutPdf = <T>(question: PdfQuestion) => Promise<T>;

/** A PDF for the viewer. The file stays with the service, which draws the pages that are looked at. */
export interface ShownPdf {
  readonly id: string;
  readonly name: string;
  /** What was read of the PDF is kept as long as this is. */
  readonly file: object;
  /** Missing while there is no service to ask. */
  readonly ask?: AskAboutPdf | undefined;
}

type Client = GoodVibesClient | null | undefined;

/** A large file from a slow mail account, or with many pages on a slow computer, takes as long as it takes. */
const askAbout = (client: Client, method: string, which: Readonly<Record<string, string>>): AskAboutPdf | undefined =>
  client ? (question) => client.call(method, { ...which, ...question }) : undefined;

export const pdfOfMessage = (client: Client, sessionId: string, messageId: string, file: AttachmentRecord): ShownPdf => ({
  id: `${messageId} ${file.id}`,
  name: file.name,
  file,
  ask: askAbout(client, 'session.attachedPdf', { sessionId, messageId, attachmentId: file.id }),
});

/** An attached file that is too large to stand in its message. */
export interface StoredFile {
  readonly id: string;
  readonly sizeBytes: number;
  readonly load: (signal: AbortSignal) => Promise<Uint8Array>;
}

export const storedFileOf = (client: Client, sessionId: string, messageId: string, file: AttachmentRecord): StoredFile | undefined =>
  client && file.storedAs !== undefined ? {
    id: file.storedAs,
    sizeBytes: file.sizeBytes,
    load: async (signal) => {
      const { getLargeFile } = await loadPart(() => import('./large-files.ts'));
      return new Uint8Array(await (await getLargeFile(client, { sessionId, messageId, fileId: file.id }, { signal })).arrayBuffer());
    },
  } : undefined;

export const pdfOfMail = (client: Client, file: { readonly id: string; readonly filename: string }): ShownPdf => ({
  id: file.id,
  name: file.filename,
  file,
  ask: askAbout(client, 'email.attachments.pdf', { attachmentId: file.id }),
});
