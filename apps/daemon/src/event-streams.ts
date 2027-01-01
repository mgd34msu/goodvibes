import type { SessionDetailSnapshot } from '@goodvibes/contracts';
import type { Note } from './http/change-notifications.ts';
import { toPrincipalKey, type AuthPrincipal } from './principal-isolation.ts';

export interface EventStream {
  readonly loads: (detail: SessionDetailSnapshot) => void;
  readonly tell: (note: Note) => void;
}

/**
 * The connections over which apps get their events, by the names that the apps gave them (`stream=`). An app that loads a
 * session says that name, and the events that were still to come then don't bring it the same texts once more. The answer
 * may well go another way than the events. With a call it says the name to be told there when that has ended.
 */
export class EventStreams {
  private readonly byName = new Map<string, Set<EventStream>>();

  /** Gives what is to be called when the connection ends. */
  add(principal: AuthPrincipal, name: string, stream: EventStream): () => void {
    const key = this.keyOf(principal, name);
    const streams = this.byName.get(key) ?? new Set();
    this.byName.set(key, streams.add(stream));
    return () => {
      streams.delete(stream);
      if (streams.size === 0 && this.byName.get(key) === streams) this.byName.delete(key);
    };
  }

  has(principal: AuthPrincipal, name: string): boolean {
    return this.byName.has(this.keyOf(principal, name));
  }

  loads(principal: AuthPrincipal, name: string, detail: SessionDetailSnapshot): void {
    for (const stream of this.byName.get(this.keyOf(principal, name)) ?? []) stream.loads(detail);
  }

  tell(principal: AuthPrincipal, name: string, note: Note): void {
    for (const stream of [...this.byName.get(this.keyOf(principal, name)) ?? []]) stream.tell(note);
  }

  private keyOf(principal: AuthPrincipal, name: string): string {
    return `${toPrincipalKey(principal)}\0${name}`;
  }
}
