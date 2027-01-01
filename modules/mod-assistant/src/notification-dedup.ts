/**
 * Machines that had lost sight of each other can each have told the user of the same: the briefing of a day, an entry of the
 * list at its time, something that came in. Once they see each other again, one of these messages stays.
 */
import { createHash } from 'node:crypto';
import type { AssistantItem } from '@goodvibes/contracts';
import type { AssistantStore } from './store.ts';

/** Something a look is made for. Its name is the same on all machines. */
export interface Occasion {
  readonly name: string;
  /** The new thing or the entry it is about; the look as a whole without this. */
  readonly of?: string | undefined;
  /** The user had been told of it when the look began. */
  readonly isToldAgain?: boolean | undefined;
}

/** What a message has told the user of. */
export interface Told {
  readonly messageId: string;
  readonly lookId: string;
  readonly at: number;
  readonly names: readonly string[];
  readonly isUrgent: boolean;
  readonly isToldAgain?: boolean | undefined;
}

/** An entry whose look has failed is looked at again at this time, still for the same. */
interface Later {
  /** As it stands at the entry. */
  readonly at: number;
  /** The same moment, wherever the clock is put. */
  readonly when: number;
  readonly name: string;
}

/** One for each message and each thing it tells of. */
const TOLD = 'told';
/** The messages the user has answered. */
const ANSWERED = 'answered';
const LATER = 'later';
/** The clocks of two machines that are both right can be so far apart. */
const CLOCKS_DIFFER_MS = 60_000;

const ofItem = (id: string, at: number | string | undefined): string => `item:${id}@${at}`;
const startOf = (name: string): string => `${createHash('sha256').update(name).digest('hex').slice(0, 32)}:`;

export class ToldOnce {
  /** What another machine may have told the user of as well. */
  private readonly toCompare = new Set<string>();

  constructor(private readonly store: AssistantStore, private readonly isInChat: (messageId: string) => boolean) {}

  /** To be called before the first of the others: GoodVibes may have ended before this was compared. */
  begin(): void {
    const looks = new Map<string, string>();
    for (const { value: { names, lookId } } of this.store.list<Told>(TOLD)) {
      for (const name of names) {
        if ((looks.get(name) ?? lookId) !== lookId) this.toCompare.add(name);
        looks.set(name, lookId);
      }
    }
  }

  /** Another machine has given these rows. */
  taken(rows: ReadonlyMap<string, readonly string[]>): void {
    for (const id of rows.get(TOLD) ?? []) for (const name of this.store.get<Told>(TOLD, id)?.names ?? []) this.toCompare.add(name);
  }

  /** The time of an entry that has come. */
  timeOf({ id, lookAt, due }: AssistantItem, now: number): Occasion {
    if (lookAt === undefined || lookAt > now) return { name: ofItem(id, due), of: id };
    const later = this.store.get<Later>(LATER, id);
    return { name: later?.at === lookAt ? later.name : ofItem(id, lookAt), of: id };
  }

  /** The look at this entry has failed, and it is looked at again then. */
  isLater(id: string, occasions: readonly Occasion[], at: number): void {
    const name = occasions.find((occasion) => occasion.of === id)?.name;
    if (name !== undefined) this.store.put(LATER, id, { at, when: at, name } satisfies Later);
  }

  /** The clock may have been set since these times were noted, which were an hour or a day away then. `move` puts each to where it is now. */
  goByClock(move: (id: string, was: number, now: number) => void): void {
    for (const { id, value } of this.store.list<Later>(LATER)) {
      const { at, when } = value;
      if (Math.abs(when - at) <= CLOCKS_DIFFER_MS) continue;
      this.store.together(() => {
        move(id, at, when);
        this.store.put(LATER, id, { ...value, at: when } satisfies Later);
      });
    }
  }

  /** Those a look begins with. */
  beginWith(occasions: readonly Occasion[]): Occasion[] {
    return occasions.map((occasion) => (this.store.under(TOLD, startOf(occasion.name)).length > 0 ? { ...occasion, isToldAgain: true } : occasion));
  }

  /** A message of a look, which says itself what of it all it tells of. Undefined when that isn't clear. */
  note({ occasions, named, ...message }: Pick<Told, 'messageId' | 'lookId' | 'at' | 'isUrgent'> & {
    readonly occasions: readonly Occasion[];
    readonly named: ReadonlySet<string | undefined>;
  }): Told | undefined {
    const whole = occasions.filter(({ of }) => of === undefined);
    const those = whole.length > 0 ? whole : occasions.filter(({ of }) => named.has(of));
    // Entries whose time has come are what such a look is for, and with only one of anything there is nothing to tell apart.
    const isForAll = occasions.length === 1 || occasions.every(({ of, name }) => of !== undefined && name.startsWith(ofItem(of, '')));
    const all = those.length > 0 || !isForAll ? those : occasions;
    if (all.length === 0) return undefined;
    const told: Told = { ...message, names: all.map(({ name }) => name), ...(all.some(({ isToldAgain }) => isToldAgain) ? { isToldAgain: true } : {}) };
    for (const name of told.names) this.store.put(TOLD, `${startOf(name)}${told.messageId}`, told);
    return told;
  }

  /** The user has answered these messages. */
  answered(messageIds: readonly string[]): void {
    for (const id of messageIds) if (!this.store.knows(ANSWERED, id)) this.store.put(ANSWERED, id, true);
  }

  /** Whether another look has told the user all of this meanwhile. */
  isToldBesides({ lookId, names, isToldAgain }: Told): boolean {
    return !isToldAgain && names.every((name) => this.toldOf(name).some((other) => other.lookId !== lookId));
  }

  /**
   * The messages another one stands for. The one the user has answered stays, or else the first. When they have answered
   * more than one, those stay.
   */
  twice(): string[] {
    const found = new Map([...this.toCompare].flatMap((name) => this.toldOf(name)).map((told) => [told.messageId, told]));
    return [...found.values()].filter(({ lookId, names, isToldAgain }) => !isToldAgain && names.every((name) => !this.staying(name).has(lookId)))
      .map(({ messageId }) => messageId);
  }

  /** The messages that tell the same, together, each of another look. */
  *same(): Generator<readonly string[]> {
    for (const name of this.toCompare) {
      const all = this.toldOf(name);
      const [first] = all;
      if (new Set(all.map(({ lookId }) => lookId)).size !== all.length || all.length < 2) continue;
      if (all.every(({ isUrgent, isToldAgain }) => isUrgent === first?.isUrgent && !isToldAgain)) yield all.map(({ messageId }) => messageId);
    }
  }

  /** All of it has been compared. */
  compared(): void {
    this.toCompare.clear();
  }

  /** The looks whose messages about this stay. */
  private staying(name: string): ReadonlySet<string> {
    const all = this.toldOf(name);
    const answered = all.filter(({ messageId }) => this.store.knows(ANSWERED, messageId));
    return new Set((answered.length > 0 ? answered : all.slice(0, 1)).map(({ lookId }) => lookId));
  }

  /** The messages in the chat that tell of this, the first one first. */
  private toldOf(name: string): Told[] {
    return this.store.under<Told>(TOLD, startOf(name)).map(({ value }) => value).filter(({ messageId }) => this.isInChat(messageId))
      .sort((a, b) => a.at - b.at || (a.messageId < b.messageId ? -1 : 1));
  }
}
