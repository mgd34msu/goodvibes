import type { EventSink } from '@goodvibes/kernel';

/** A message as the hooks before a reply leave it. One they make empty stays as it was. */
export function messageAfterHooks(
  answer: { readonly updatedInput?: Readonly<Record<string, unknown>> | undefined } | undefined,
  message: string,
): string {
  const changed = answer?.updatedInput?.['prompt'];
  return typeof changed === 'string' && changed.trim() ? changed : message;
}

/**
 * What hooks tell the agent when no message is on its way to it: before a chat begins, and after a reply that failed. It
 * goes along with the next message, also when GoodVibes starts again before that.
 */
export class TextsForNextMessage {
  constructor(private readonly sink: EventSink) {}

  of(sessionId: string): readonly string[] {
    return this.sink.getSetting<readonly string[]>(this.keyOf(sessionId), []);
  }

  /** One that is there already, as after another reply that failed, is not told twice. */
  add(sessionId: string, texts: readonly (string | undefined)[]): void {
    this.change(sessionId, (before) => [...new Set([...before, ...texts.filter((text): text is string => Boolean(text?.trim()))])]);
  }

  clear(sessionId: string): void {
    this.change(sessionId, () => []);
  }

  private change(sessionId: string, to: (before: readonly string[]) => readonly string[]): void {
    try {
      const before = this.of(sessionId);
      const after = to(before);
      if (after.length === 0 && before.length > 0) this.sink.deleteSetting(this.keyOf(sessionId));
      else if (after.length > before.length) this.sink.setSetting(this.keyOf(sessionId), after);
    } catch {
      // As with a full disk. What else is to be done at the end of a reply must not wait for that.
    }
  }

  private keyOf(sessionId: string): string {
    return `hooks.told.${sessionId}`;
  }
}
