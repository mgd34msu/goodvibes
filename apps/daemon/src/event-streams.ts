import type { SessionDetailSnapshot } from '@goodvibes/contracts';
import { toPrincipalKey, type AuthPrincipal } from './principal-isolation.ts';

type OnLoads = (detail: SessionDetailSnapshot) => void;

/**
 * The connections over which apps get their events, by the names that the apps gave them (`stream=`). An app that loads a
 * session says that name, and the events that were still to come then don't bring it the same texts once more. The answer
 * may well go another way than the events.
 */
export class EventStreams {
  private readonly byName = new Map<string, Set<OnLoads>>();

  /** Gives what is to be called when the connection ends. */
  add(principal: AuthPrincipal, name: string, onLoads: OnLoads): () => void {
    const key = this.keyOf(principal, name);
    const streams = this.byName.get(key) ?? new Set();
    this.byName.set(key, streams.add(onLoads));
    return () => {
      streams.delete(onLoads);
      if (streams.size === 0 && this.byName.get(key) === streams) this.byName.delete(key);
    };
  }

  loads(principal: AuthPrincipal, name: string, detail: SessionDetailSnapshot): void {
    for (const onLoads of this.byName.get(this.keyOf(principal, name)) ?? []) onLoads(detail);
  }

  private keyOf(principal: AuthPrincipal, name: string): string {
    return `${toPrincipalKey(principal)}\0${name}`;
  }
}
