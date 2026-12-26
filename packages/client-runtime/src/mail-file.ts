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
  if (mail.isIncomplete) show(await client.call<M>('email.read', { id, complete: true }));
}

/**
 * What one press opens of the files of a mail. Away from home that can need the passkey, and the service asks for it
 * once: its first answer gives the opening a name, and what is asked for with that name goes on with it.
 */
export class MailFileOpening {
  private readonly names: string[] = [];
  private isOpen = true;
  private underWay = 0;

  /** `shown` has the ids of the files when they are shown: these stay open until `close`. */
  constructor(private readonly shown?: readonly string[]) {}

  ask<T>(client: Pick<GoodVibesClient, 'call'>, method: string, params: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<T> {
    return this.during(client, async () => {
      const opening = this.names.at(-1);
      const answer = await client.call<T & { readonly opening?: string }>(method, {
        ...params,
        ...(this.shown ? { shown: this.shown } : {}),
        ...(opening === undefined ? {} : { opening }),
      }, signal && { signal });
      if (answer.opening !== undefined) this.names.push(answer.opening);
      return answer;
    });
  }

  /** Several calls that belong together. They go on to their end when it is closed meanwhile. */
  async during<T>(client: Pick<GoodVibesClient, 'call'>, work: () => Promise<T>): Promise<T> {
    this.underWay += 1;
    try {
      return await work();
    } finally {
      this.underWay -= 1;
      this.endWhenDone(client);
    }
  }

  /** It is on the screen, also once more after `close`. */
  open(): void {
    this.isOpen = true;
  }

  close(client: Pick<GoodVibesClient, 'call'>): void {
    this.isOpen = false;
    this.endWhenDone(client);
  }

  private endWhenDone(client: Pick<GoodVibesClient, 'call'>): void {
    if (this.isOpen || this.underWay > 0) return;
    for (const opening of this.names.splice(0)) client.call('email.attachments.close', { opening }).catch(() => {});
  }
}

/** A file attached to a mail. The daemon fetches it from the mail account and hands out a very large one in pieces. */
export const readMailFile = (
  client: Pick<GoodVibesClient, 'call'>, attachmentId: string, opening = new MailFileOpening(), signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> => opening.during(client, async () => {
  const pieces: Uint8Array<ArrayBuffer>[] = [];
  let offset: number | undefined;
  do {
    const piece: { readonly contentBase64: string; readonly nextOffset?: number } = await opening.ask(
      client,
      'email.attachments.get',
      { attachmentId, ...(offset === undefined ? {} : { offset }) },
      signal,
    );
    signal?.throwIfAborted();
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
});
