import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { AttachmentRecord, PdfQuestion } from '@goodvibes/contracts';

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
  client ? (question) => client.call(method, { ...which, ...question }, { timeoutMs: 0 }) : undefined;

export const pdfOfMessage = (client: Client, sessionId: string, messageId: string, file: AttachmentRecord): ShownPdf => ({
  id: `${messageId} ${file.id}`,
  name: file.name,
  file,
  ask: askAbout(client, 'session.attachedPdf', { sessionId, messageId, attachmentId: file.id }),
});

export const pdfOfMail = (client: Client, file: { readonly id: string; readonly filename: string }): ShownPdf => ({
  id: file.id,
  name: file.filename,
  file,
  ask: askAbout(client, 'email.attachments.pdf', { attachmentId: file.id }),
});
