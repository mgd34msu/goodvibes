/** In an envelope of its own, as an event has one: that something changed, told to every app that is open. It isn't in the event log. */
export type Note = Readonly<Record<string, unknown>>;

/** So much of them waits for one app. */
const MOST_CHARS = 65_536;

export interface NoteReader {
  /** Whether it has read nearly all it was given. */
  hasRoom(): boolean;
  /** How the note goes out. */
  textOf(note: Note): string;
  send(text: string): void;
  /** An app that connects anew loads by itself what the notes are about. */
  connectAnew(): void;
}

/** Notes for one app. While it has much to read first they wait. Of those that say the same it gets the last. */
export class HeldNotes {
  private readonly held = new Map<string, string>();
  private chars = 0;

  constructor(private readonly reader: NoteReader) {}

  /** `whenFull` waits in the place of `note`, for one of many that together are as good as it. */
  send(note: Note, whenFull = note): void {
    if (this.held.size === 0 && this.reader.hasRoom()) {
      this.reader.send(this.reader.textOf(note));
      return;
    }
    const text = this.reader.textOf(whenFull);
    const says = JSON.stringify(whenFull['event'], (key, value: unknown) => (key === 'timestamp' ? undefined : value));
    this.chars += text.length - (this.held.get(says)?.length ?? 0);
    this.held.delete(says);
    this.held.set(says, text);
    if (this.chars > MOST_CHARS) this.reader.connectAnew();
  }

  /** To be called when the app has room again. */
  goOn(): void {
    for (const [says, text] of this.held) {
      if (!this.reader.hasRoom()) return;
      this.held.delete(says);
      this.chars -= text.length;
      this.reader.send(text);
    }
  }

  clear(): void {
    this.held.clear();
    this.chars = 0;
  }
}
