import type { AttachmentRecord, MessageRecord } from '@goodvibes/contracts';
import { STREAM_FILES_CHARS } from '@goodvibes/contracts/chunked-rpc';

/** The same for a file in whichever message it stands. */
const keyOf = (file: Pick<AttachmentRecord, 'id' | 'name' | 'sizeBytes'>): string => `${file.id}/${file.sizeBytes}/${file.name}`;

const isLeftOut = (file: AttachmentRecord): boolean => file.dataLeftOut === true;

/**
 * The contents of files that messages come without (`dataLeftOut`) because they are large together, so that what follows
 * does not wait. Each is loaded once, and those of a message sent from here are here already.
 */
export class LateFiles {
  private readonly contents = new Map<string, string>();
  private readonly loads = new Map<string, Promise<void>>();
  /** They go one by one. The one asked for last goes first: it belongs to the message in view. */
  private readonly waiting: (() => Promise<void>)[] = [];
  private isLoading = false;
  private stop = new AbortController();

  constructor(
    private readonly load: (message: MessageRecord, file: AttachmentRecord, signal: AbortSignal) => Promise<string>,
    private readonly onLoaded: (sessionId: string) => void,
  ) {}

  /** Keeps the files that go out with a call, because their message comes back without them. */
  keep(params: unknown): void {
    const files = (params as { readonly attachments?: unknown } | null | undefined)?.attachments;
    if (!Array.isArray(files)) return;
    const sent = (files as readonly AttachmentRecord[]).filter((file) => typeof file?.dataBase64 === 'string');
    if (sent.reduce((chars, file) => chars + file.dataBase64!.length, 0) <= STREAM_FILES_CHARS) return;
    for (const file of sent) this.contents.set(keyOf(file), file.dataBase64!);
  }

  /** The messages with the contents that are here. `loadsRest`: gets the others, and tells when they have come. */
  putIn(messages: readonly MessageRecord[], loadsRest: boolean): readonly MessageRecord[] {
    if (!messages.some((m) => m.attachments?.some(isLeftOut))) return messages;
    return messages.map((message) => (message.attachments?.some(isLeftOut) ? {
      ...message,
      attachments: message.attachments.map((file) => {
        if (!isLeftOut(file)) return file;
        if (loadsRest && !this.contents.has(keyOf(file))) void this.get(message, file).catch(() => {});
        return this.withContents(file);
      }),
    } : message));
  }

  /** A message with the contents of all its files. Waits for those that are not here yet. */
  async wholeMessage(message: MessageRecord): Promise<MessageRecord> {
    if (!message.attachments?.some(isLeftOut)) return message;
    const attachments = await Promise.all(message.attachments.map(async (file) => {
      if (isLeftOut(file) && !this.contents.has(keyOf(file))) await this.get(message, file);
      return this.withContents(file);
    }));
    if (attachments.some(isLeftOut)) throw new Error('The files of this message could not be loaded');
    return { ...message, attachments };
  }

  clear(): void {
    this.stop.abort();
    this.stop = new AbortController();
    this.contents.clear();
    this.loads.clear();
  }

  private withContents(file: AttachmentRecord): AttachmentRecord {
    const dataBase64 = isLeftOut(file) ? this.contents.get(keyOf(file)) : undefined;
    if (dataBase64 === undefined) return file;
    const { dataLeftOut: _here, ...rest } = file;
    return { ...rest, dataBase64 };
  }

  private get(message: MessageRecord, file: AttachmentRecord): Promise<void> {
    const key = keyOf(file);
    const running = this.loads.get(key);
    if (running) return running;
    const { signal } = this.stop;
    const load = new Promise<void>((resolve, reject) => {
      this.waiting.push(async () => {
        try {
          signal.throwIfAborted();
          const data = await this.load(message, file, signal);
          signal.throwIfAborted();
          this.loads.delete(key);
          this.contents.set(key, data);
          resolve();
          this.onLoaded(message.sessionId);
        } catch (err) {
          if (!signal.aborted) this.loads.delete(key);
          reject(err);
        }
      });
    });
    this.loads.set(key, load);
    void this.loadWaiting();
    return load;
  }

  private async loadWaiting(): Promise<void> {
    if (this.isLoading) return;
    this.isLoading = true;
    // First let the rest of the messages ask for theirs
    await Promise.resolve();
    for (let next = this.waiting.pop(); next; next = this.waiting.pop()) await next();
    this.isLoading = false;
  }
}
