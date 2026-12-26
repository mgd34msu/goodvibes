import type { GoodVibesClient } from './client.ts';

/**
 * Open a mail: `show` gets it as it is stored, and once more when something of it was missing and its mail server has
 * been asked for that.
 */
export async function openMail<M extends { readonly isIncomplete?: boolean | undefined }>(
  client: Pick<GoodVibesClient, 'call'>, id: string, show: (mail: M) => void,
): Promise<void> {
  const mail = await client.call<M>('email.read', { id });
  show(mail);
  if (mail.isIncomplete) show(await client.call<M>('email.read', { id, complete: true }, { timeoutMs: 0 }));
}

/** A file attached to a mail. The daemon fetches it from the mail account and hands out a very large one in pieces. */
export async function readMailFile(client: Pick<GoodVibesClient, 'call'>, attachmentId: string): Promise<Uint8Array<ArrayBuffer>> {
  const pieces: Uint8Array<ArrayBuffer>[] = [];
  let offset: number | undefined;
  do {
    const piece: { readonly contentBase64: string; readonly nextOffset?: number } = await client.call(
      'email.attachments.get',
      { attachmentId, ...(offset === undefined ? {} : { offset }) },
      // A large file from a slow mail account takes as long as it takes.
      { timeoutMs: 0 },
    );
    const text = atob(piece.contentBase64);
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
    pieces.push(bytes);
    offset = piece.nextOffset;
  } while (offset !== undefined);
  if (pieces.length === 1) return pieces[0]!;
  const whole = new Uint8Array(pieces.reduce((sum, piece) => sum + piece.length, 0));
  let at = 0;
  for (const piece of pieces) { whole.set(piece, at); at += piece.length; }
  return whole;
}
