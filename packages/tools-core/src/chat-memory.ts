/** What the tools keep for a chat between their calls: its plan, what scripts stored, and the edits that can be taken back. */

/** `edits` goes with the files the chat works on, so a copy of the chat has none. */
export type KindOfMemory = 'plan' | 'store' | 'edits' | 'python';

export interface KeptItem {
  readonly name: string;
  readonly value: string;
}

export interface ItemToKeep {
  readonly name: string;
  /** Without one it is no longer kept. */
  readonly value: string | undefined;
}

export interface ItemWithBody extends KeptItem {
  /** What can be large, one part behind the other. It is only read when it is asked for. */
  readonly body: readonly Uint8Array[];
}

export interface ChatMemory {
  /** What is kept, all of it or what has names that begin like this, in the order in which it came. A later value of a name stays in its place. */
  list(sessionId: string, kind: KindOfMemory, beginning?: string): readonly KeptItem[];
  /** What came last of all whose names begin like this. */
  last(sessionId: string, kind: KindOfMemory, beginning: string): KeptItem | undefined;
  body(sessionId: string, kind: KindOfMemory, name: string): Promise<Uint8Array | undefined>;
  /** All of it or, when it throws, none. What has a body goes on having it. */
  keep(sessionId: string, kind: KindOfMemory, items: readonly ItemToKeep[]): void;
  /** The name has to be a new one. */
  keepWithBody(sessionId: string, kind: KindOfMemory, item: ItemWithBody): Promise<void>;
  forget(sessionId: string): void;
}

interface HeldHere {
  readonly value: string;
  readonly body?: readonly Uint8Array[] | undefined;
}

/** For as long as the program runs, where there is no service that has a database for it. */
export class ChatMemoryHere implements ChatMemory {
  private readonly kept = new Map<string, Map<string, HeldHere>>();

  private static keyOf(sessionId: string, kind: KindOfMemory): string {
    return `${kind}:${sessionId}`;
  }

  list(sessionId: string, kind: KindOfMemory, beginning = ''): KeptItem[] {
    return [...this.kept.get(ChatMemoryHere.keyOf(sessionId, kind)) ?? []]
      .flatMap(([name, { value }]) => (name.startsWith(beginning) ? [{ name, value }] : []));
  }

  last(sessionId: string, kind: KindOfMemory, beginning: string): KeptItem | undefined {
    return this.list(sessionId, kind, beginning).at(-1);
  }

  async body(sessionId: string, kind: KindOfMemory, name: string): Promise<Uint8Array | undefined> {
    const body = this.kept.get(ChatMemoryHere.keyOf(sessionId, kind))?.get(name)?.body;
    return body && Buffer.concat(body);
  }

  keep(sessionId: string, kind: KindOfMemory, items: readonly ItemToKeep[]): void {
    this.change(sessionId, kind, (held) => {
      for (const { name, value } of items) {
        if (value === undefined) held.delete(name);
        else held.set(name, { ...held.get(name), value });
      }
    });
  }

  async keepWithBody(sessionId: string, kind: KindOfMemory, { name, value, body }: ItemWithBody): Promise<void> {
    this.change(sessionId, kind, (held) => held.set(name, { value, body }));
  }

  forget(sessionId: string): void {
    for (const kind of ['plan', 'store', 'edits', 'python'] as const) this.kept.delete(ChatMemoryHere.keyOf(sessionId, kind));
  }

  private change(sessionId: string, kind: KindOfMemory, how: (held: Map<string, HeldHere>) => void): void {
    const key = ChatMemoryHere.keyOf(sessionId, kind);
    const held = this.kept.get(key) ?? new Map<string, HeldHere>();
    how(held);
    if (held.size > 0) this.kept.set(key, held);
    else this.kept.delete(key);
  }
}
