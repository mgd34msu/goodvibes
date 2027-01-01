import type { GoodVibesClient, MailFileOpening } from '@goodvibes/client-runtime';
import type { AttachmentRecord, PdfQuestion } from '@goodvibes/contracts';
import { workInTurn, type Asker } from './sequential-passkey.ts';
import { loadPart } from './lazy-part.ts';
import { unwrapStepUpRawClient } from './step-up-rpc.ts';

/** The service stops working on the answer when `signal` ends the wait for it. */
export type AskAboutPdf = <T>(question: PdfQuestion, signal?: AbortSignal) => Promise<T>;

/** Two ways to ask the service about a PDF. */
export interface AskPdf {
  /** For what is fetched as somebody scrolls. */
  readonly quietly: AskAboutPdf;
  /** For what one press asks for, with the passkey where that is needed. */
  readonly byPress: () => AskAboutPdf;
}

/** A PDF for the viewer. The file stays with the service, which draws the pages that are looked at. */
export interface ShownPdf {
  readonly id: string;
  readonly name: string;
  /** What was read of the PDF is kept as long as this is. */
  readonly file: object;
  /** Missing while there is no service to ask. */
  readonly ask?: AskPdf | undefined;
}

type Client = GoodVibesClient | null | undefined;

/** A large file from a slow mail account, or with many pages on a slow computer, takes as long as it takes. */
function askAbout(client: Client, ask: <T>(from: Asker, question: PdfQuestion, signal: AbortSignal | undefined) => Promise<T>): AskPdf | undefined {
  if (!client) return undefined;
  return {
    quietly: (question, signal) => ask(unwrapStepUpRawClient(client), question, signal),
    byPress: () => {
      const inTurn = workInTurn(client);
      return (question, signal) => inTurn((from) => ask(from, question, signal));
    },
  };
}

export const pdfOfMessage = (client: Client, sessionId: string, messageId: string, file: AttachmentRecord): ShownPdf => ({
  id: `${messageId} ${file.id}`,
  name: file.name,
  file,
  ask: askAbout(client, (from, question, signal) => from.call('session.attachedPdf', { sessionId, messageId, attachmentId: file.id, ...question }, { signal })),
});

/** An attached file that is too large to stand in its message. */
export interface StoredFile {
  readonly id: string;
  readonly sizeBytes: number;
  /** Asks for the passkey where that is needed, unless `isQuiet`: then it fails. */
  readonly load: (signal: AbortSignal, isQuiet: boolean) => Promise<Uint8Array>;
}

export const storedFileOf = (client: Client, sessionId: string, messageId: string, file: AttachmentRecord): StoredFile | undefined =>
  client && file.storedAs !== undefined ? {
    id: file.storedAs,
    sizeBytes: file.sizeBytes,
    load: async (signal, isQuiet) => {
      const { getLargeFile } = await loadPart(() => import('./large-attachments.ts'));
      return new Uint8Array(await (await getLargeFile(isQuiet ? unwrapStepUpRawClient(client) : client, { sessionId, messageId, fileId: file.id }, { signal })).arrayBuffer());
    },
  } : undefined;

export const pdfOfMail = (client: Client, file: { readonly id: string; readonly filename: string }, opening: MailFileOpening): ShownPdf => ({
  id: file.id,
  name: file.filename,
  file,
  ask: askAbout(client, (from, question, signal) => opening.ask(from, 'email.attachments.pdf', { attachmentId: file.id, ...question }, signal)),
});
