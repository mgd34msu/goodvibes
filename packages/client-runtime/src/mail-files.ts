/** The files that are added to a mail while it is written. They go to the service at once, also while another mail or page is open. */
import type { GoodVibesClient } from './client.ts';
import { addMailFile, dropMailFile, type FileAtHand } from './large-files.ts';
import type { MailFile, UnsentMail } from './mail-writing.ts';
import { newIdempotencyKey } from './rpc-error.ts';

/** A mail that is written, where the app keeps it. */
export interface MailInWork {
  /** No other mail has it, on any machine. */
  readonly key: string;
  /** Nothing when it is sent, saved or discarded. */
  readonly read: () => UnsentMail | undefined;
  readonly keep: (mail: UnsentMail) => void;
}

export interface FileOnTheWay extends MailFile {
  readonly sentBytes: number;
  readonly stop: () => void;
}

/** What is to be shown of the files of a mail besides those it has. */
export interface MailFilesNow {
  readonly onTheWay: readonly FileOnTheWay[];
  /** Why files could not be added or taken off. */
  readonly problems: readonly string[];
}

type Client = Pick<GoodVibesClient, 'call'>;

const NOTHING: MailFilesNow = { onTheWay: [], problems: [] };

export class FilesOfMails {
  private readonly now = new Map<string, MailFilesNow>();

  /** `during` does a change of what is shown, and shows it. */
  constructor(private readonly during: (change: () => void) => void) {}

  /** Another object after each change, also of the files the mail is kept with. */
  of(key: string): MailFilesNow {
    return this.now.get(key) ?? NOTHING;
  }

  private set(key: string, part: Partial<MailFilesNow>): void {
    this.now.set(key, { ...this.of(key), ...part });
  }

  /** Why something the person gave for a mail is not among its files. */
  tell(mail: MailInWork, problems: readonly string[]): void {
    this.during(() => this.set(mail.key, { problems }));
  }

  /** Adds files, one after the other, to a mail that is kept. `accountId` is the account it is to go out from. */
  async add(client: Client, mail: MailInWork, accountId: string | undefined, files: readonly FileAtHand[]): Promise<void> {
    const { key } = mail;
    const added = files.map((content) => ({
      content,
      stopper: new AbortController(),
      file: { id: `att_${newIdempotencyKey()}`, name: content.name, sizeBytes: content.sizeBytes },
    }));
    this.during(() => this.set(key, {
      onTheWay: [...this.of(key).onTheWay, ...added.map(({ file, stopper }) => ({ ...file, sentBytes: 0, stop: () => stopper.abort() }))],
      problems: [],
    }));
    for (const { content, stopper: { signal }, file } of added) {
      let problem: string | undefined;
      try {
        await addMailFile(client, { ...file, read: content.read }, accountId, {
          signal,
          onBytes: (sentBytes) => this.during(() => this.set(key, {
            onTheWay: this.of(key).onTheWay.map((one) => (one.id === file.id ? { ...one, sentBytes } : one)),
          })),
        });
      } catch (err) {
        if (!signal.aborted) problem = err instanceof Error ? err.message : String(err);
      }
      const now = mail.read();
      const isAdded = now !== undefined && problem === undefined && !signal.aborted;
      this.during(() => {
        if (isAdded) mail.keep({ ...now, files: [...(now.files ?? []), file] });
        const { onTheWay, problems } = this.of(key);
        this.set(key, {
          onTheWay: onTheWay.filter(({ id }) => id !== file.id),
          ...(problem !== undefined && now ? { problems: [...problems, problem] } : {}),
        });
      });
      if (!isAdded) await dropMailFile(client, file).catch(() => {});
    }
  }

  /** Takes a file off a mail that is kept: one that was added, or one of the stored draft. */
  async remove(client: Client, mail: MailInWork, file: MailFile): Promise<void> {
    const before = mail.read();
    if (!before) return;
    const at = before.files?.findIndex(({ id }) => id === file.id) ?? -1;
    this.during(() => {
      mail.keep({
        ...before,
        ...(at >= 0 ? { files: before.files?.toSpliced(at, 1) } : { takenOff: [...(before.takenOff ?? []), file.id] }),
      });
      this.set(mail.key, { problems: [] });
    });
    try {
      await dropMailFile(client, file);
    } catch (err) {
      // A service that doesn't know this call would send a file of the draft all the same.
      const now = mail.read();
      if (!now) return;
      this.during(() => {
        mail.keep({
          ...now,
          ...(at >= 0 ? { files: (now.files ?? []).toSpliced(at, 0, file) } : { takenOff: now.takenOff?.filter((id) => id !== file.id) }),
        });
        this.set(mail.key, { problems: [err instanceof Error ? err.message : String(err)] });
      });
    }
  }

  /** The mail was sent, or kept as a draft. What is still on its way does not come into it any more. */
  forget({ key }: Pick<MailInWork, 'key'>): void {
    for (const { stop } of this.of(key).onTheWay) stop();
    this.during(() => this.set(key, { problems: [] }));
  }

  /** The mail is discarded, and its files with it. Those of a stored draft stay with the draft. */
  discard(client: Client, mail: MailInWork): void {
    const files = mail.read()?.files ?? [];
    this.forget(mail);
    for (const file of files) void dropMailFile(client, file).catch(() => {});
  }
}
