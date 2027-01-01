/**
 * What the machines of a group tell each other about where they can be reached. Each one signs its own card, so that
 * the card can also come over another machine, and two that were never linked find each other.
 */
import { z } from 'zod';
import { verifyWithIdentity } from './group-crypto.ts';
import { AddressesSchema } from './local-addresses.ts';

const CardSchema = z.object({
  id: z.string().min(1).max(128),
  addresses: AddressesSchema,
  /** The later one counts. */
  at: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 1),
  signature: z.string().max(200),
});
type Card = z.infer<typeof CardSchema>;

/** Cards of machines this one doesn't know yet: that they were let into the group can arrive a moment later. */
const MAX_EARLY = 64;

export interface AddressCardsPort {
  readonly nodeId: string;
  now(): number;
  groupId(): string | null;
  /** The key by which the group knows an active machine. */
  keyOf(nodeId: string): string | undefined;
  sign(payload: string): string;
  /** To one linked machine, or to all of them. */
  send(card: Card, target: string): void;
  learned(nodeId: string, addresses: readonly string[]): void;
}

export class AddressCards {
  private readonly cards = new Map<string, Card>();
  private readonly early = new Map<string, Card>();
  private groupId: string | null = null;

  constructor(private readonly port: AddressCardsPort) {}

  /** Tells the linked machines when this one is reached elsewhere than before. */
  tell(addresses: readonly string[]): void {
    this.noticeGroup();
    const { nodeId } = this.port;
    if (this.groupId === null || !this.port.keyOf(nodeId)) return;
    const former = this.cards.get(nodeId);
    if (former && JSON.stringify(former.addresses) === JSON.stringify(addresses)) return;
    this.renew(addresses, former?.at ?? 0);
  }

  /** A machine is linked now: it gets the cards of all others. */
  greet(peerId: string): void {
    for (const card of this.all()) if (card.id !== peerId) this.port.send(card, peerId);
  }

  /** The cards of all machines of the group, as far as they are known here. */
  all(): Card[] {
    return [...this.cards.values()].filter(({ id }) => this.port.keyOf(id) !== undefined);
  }

  hear(raw: unknown): void {
    const read = CardSchema.safeParse(raw);
    if (!read.success) return;
    this.noticeGroup();
    const card = read.data;
    const known = this.cards.get(card.id);
    if (known && known.at >= card.at) return;
    const key = this.port.keyOf(card.id);
    if (!key) {
      if (this.early.size < MAX_EARLY) this.early.set(card.id, card);
      return;
    }
    if (!verifyWithIdentity(key, this.signedPart(card), card.signature)) return;
    // One from before this machine was restarted or its clock was set back.
    if (card.id === this.port.nodeId) {
      if (known) this.renew(known.addresses, card.at);
      return;
    }
    this.cards.set(card.id, card);
    this.port.send(card, '*');
    this.port.learned(card.id, card.addresses);
  }

  /** The group has changed: it may know more machines now. */
  groupChanged(): void {
    this.noticeGroup();
    for (const card of [...this.early.values()]) {
      if (!this.port.keyOf(card.id)) continue;
      this.early.delete(card.id);
      this.hear(card);
    }
  }

  private renew(addresses: readonly string[], formerAt: number): void {
    const { nodeId } = this.port;
    const part = { id: nodeId, addresses: [...addresses], at: Math.max(this.port.now(), formerAt + 1) };
    const card: Card = { ...part, signature: this.port.sign(this.signedPart(part)) };
    this.cards.set(nodeId, card);
    this.port.send(card, '*');
  }

  private noticeGroup(): void {
    const groupId = this.port.groupId();
    if (groupId === this.groupId) return;
    this.groupId = groupId;
    this.cards.clear();
    this.early.clear();
  }

  private signedPart({ id, addresses, at }: Omit<Card, 'signature'>): string {
    return `goodvibes-addresses:${JSON.stringify([this.groupId, id, at, addresses])}`;
  }
}
