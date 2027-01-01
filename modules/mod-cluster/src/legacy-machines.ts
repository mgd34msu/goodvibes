/**
 * The machines of the group with an earlier version, which up to 4.4.0 answer the chats whenever they lead.
 *
 * So the lead passes between such a machine and this one only when it is clear which of the two has got which message:
 * one that leads, or is about to, isn't told that this machine is there too until `beforeLeading` has settled, and
 * before GoodVibes ends here, it goes on until the other one leads.
 */
import type { ClusterEnvelope } from './protocol-envelope.ts';
import { CLUSTER_ROLE_NAMES, clusterRoleSurface, compareVersions, DEFAULT_ELECTION_TIMING, isValidElectionMessage, surfaceIdFor, type ElectionMessage } from './election.ts';
import { HeardLeads, LeftLeadSchema } from './lead-history.ts';
import type { LeadRules } from './mesh-types.ts';

/** Whoever has this one answers the chats. */
export const LEAD = surfaceIdFor(clusterRoleSurface('automation'));
/** Another machine that was told of the lead now has it by then, if it is there at all. */
const TAKEN_MS = DEFAULT_ELECTION_TIMING.peerTimeoutMs;
const REMIND_MS = 200;
/** A machine with an earlier version hands the lead on to one that seems to have less to do. */
const BUSY = CLUSTER_ROLE_NAMES.length;

export interface EarlierMachinesPort {
  readonly version: string;
  /** The highest number of the lead that is known here. */
  number(): number;
  linkedPeers(): readonly string[];
  /** Whether this machine was asleep, and has not heard of that one since. */
  isUnheard(nodeId: string): boolean;
  isLeading(): boolean;
  /** Tells the others once more how this machine stands to the lead. */
  announceLead(): void;
  giveUpLead(): void;
  readLeftLead(): unknown;
  keepLeftLead(left: unknown): void;
}

export class EarlierMachines implements LeadRules {
  readonly leads: HeardLeads;
  /** Settles when a machine that leads may hear that this one is there. Without it nobody waits. */
  beforeLeading: ((nodeId: string) => Promise<void>) | undefined;
  /** What each machine is, as soon as it has said so on its link. */
  private readonly isEarlierBy = new Map<string, boolean>();
  private readonly versions = new Map<string, string>();
  /** Those that don't know yet that this machine is there, and may lead. */
  private readonly untold = new Set<string>();
  /** Those that take the lead within a few seconds, unless they hear of another machine that wants it. */
  private readonly contesting = new Set<string>();
  private readonly beingTold = new Set<string>();
  /** When one of them was told last. */
  private toldAt = 0;
  private readonly waiting = new Set<() => void>();

  constructor(private readonly port: EarlierMachinesPort) {
    this.leads = new HeardLeads(
      () => port.number(),
      (nodeId) => port.isUnheard(nodeId),
      LeftLeadSchema.safeParse(port.readLeftLead()).data,
    );
  }

  linked(nodeId: string): void {
    // Two machines that connect to each other at the same time are linked twice for a moment.
    if (this.leads.isLinked(nodeId)) return;
    this.isEarlierBy.delete(nodeId);
    this.versions.delete(nodeId);
    this.contesting.delete(nodeId);
    this.leads.linked(nodeId, this.port.isLeading());
    // One that has just started takes the lead if it doesn't hear at once who has it.
    if (this.port.isLeading()) this.port.announceLead();
    else if (this.beforeLeading) this.untold.add(nodeId);
  }

  lost(nodeId: string): void {
    this.leads.lost(nodeId);
    this.untold.delete(nodeId);
    this.beingTold.delete(nodeId);
    this.wake();
  }

  receive({ senderId, sentAt, kind, payload }: ClusterEnvelope): void {
    const message = kind === 'election' && isValidElectionMessage(payload) && payload.nodeId === senderId ? payload : undefined;
    this.leads.heard(senderId, sentAt, message?.surfaceId === LEAD ? message : undefined);
    if (kind === 'node.heartbeat') {
      const hasThisVersion = (payload as { readonly takesParts?: unknown } | null)?.takesParts === true;
      this.isEarlierBy.set(senderId, !hasThisVersion);
      if (hasThisVersion) this.leads.hasThisVersion(senderId);
    } else if (kind === 'election.fencing.sync') {
      const { fencingTokens } = payload as { readonly fencingTokens?: Readonly<Record<string, unknown>> };
      const number = fencingTokens?.[LEAD];
      this.leads.saidNumber(senderId, typeof number === 'number' ? number : 0);
    } else if (message) {
      this.versions.set(senderId, message.version);
      if (message.surfaceId === LEAD) {
        if (message.type === 'announce' && message.state === 'contesting') this.contesting.add(senderId);
        else this.contesting.delete(senderId);
      }
      // A machine with this version says what it is before anything else.
      if (!this.isEarlierBy.has(senderId)) this.isEarlierBy.set(senderId, true);
    }
    if (this.untold.has(senderId)) void this.tell(senderId);
    this.wake();
  }

  /** Whether that machine has an earlier version; undefined until it has said something on its link. */
  isEarlier(nodeId: string): boolean | undefined {
    return this.isEarlierBy.get(nodeId);
  }

  /** Whether that machine has said a version below this one. */
  isOlderThan(nodeId: string, version: string): boolean {
    const said = this.versions.get(nodeId);
    return said !== undefined && compareVersions(said, version) < 0;
  }

  tells(message: ElectionMessage): ReadonlyMap<string, ElectionMessage | undefined> | undefined {
    if (message.surfaceId !== LEAD || (this.untold.size === 0 && ![...this.isEarlierBy.values()].includes(true))) return undefined;
    return new Map(this.port.linkedPeers().map((nodeId) => [nodeId, this.toldTo(nodeId, message)] as const));
  }

  private toldTo(nodeId: string, message: ElectionMessage): ElectionMessage | undefined {
    const isUntold = this.untold.has(nodeId);
    if (message.type === 'yield') return isUntold ? undefined : message;
    if (isUntold) return { ...message, state: 'standby', fencingToken: 0, holdings: BUSY };
    return this.isEarlier(nodeId) ? { ...message, holdings: BUSY } : message;
  }

  mayLead(surfaceId: string): boolean {
    if (surfaceId !== LEAD) return true;
    // One with the same number takes the lead itself then, and only says so a few seconds later.
    const isLeftToThem = Date.now() - this.toldAt < TAKEN_MS
      && this.port.linkedPeers().some((nodeId) => this.isEarlier(nodeId) && !this.isOlderThan(nodeId, this.port.version));
    return this.untold.size === 0 && !isLeftToThem;
  }

  mayHandOn(surfaceId: string, nodeId: string): boolean {
    return surfaceId !== LEAD || this.isEarlier(nodeId) !== true;
  }

  /** The same number that those machines are told, or two of the same version would both take the lead. */
  holdingsFor(surfaceId: string): number | undefined {
    return surfaceId === LEAD && this.port.linkedPeers().some((nodeId) => this.isEarlier(nodeId)) ? BUSY : undefined;
  }

  /** Gives the lead up for good, and settles once one of these machines has it, or none of them can take it any more. */
  async handOver(nodeIds: readonly string[]): Promise<void> {
    if (nodeIds.length === 0) return;
    this.port.giveUpLead();
    this.leads.givesUp(true);
    let isLate = false;
    const timer = setTimeout(() => {
      isLate = true;
      this.wake();
    }, TAKEN_MS);
    // It looks whether it may have the lead by now each time it hears of it.
    const reminder = setInterval(() => this.port.announceLead(), REMIND_MS);
    for (;;) {
      const leader = nodeIds.find((nodeId) => this.leads.isLeading(nodeId));
      if (leader !== undefined) {
        const now = Date.now();
        this.port.keepLeftLead({ nodeId: leader, ...(this.leads.tookLead(leader) ?? { from: now, at: now }), number: this.port.number() });
      }
      if (leader !== undefined || isLate || !nodeIds.some((nodeId) => this.port.linkedPeers().includes(nodeId))) break;
      await new Promise<void>((resolve) => { this.waiting.add(resolve); });
    }
    clearTimeout(timer);
    clearInterval(reminder);
    this.leads.givesUp(false);
  }

  private async tell(nodeId: string): Promise<void> {
    if (this.beingTold.has(nodeId)) return;
    if (this.isEarlier(nodeId) !== false) {
      const isLeading = this.leads.isLeading(nodeId);
      // Told now, it might take the lead all the same and lose it again at once, and nobody would know what it answered.
      if (isLeading === undefined || this.contesting.has(nodeId)) return;
      if (isLeading) {
        this.beingTold.add(nodeId);
        await this.beforeLeading?.(nodeId).catch(() => {});
        // The link was lost meanwhile.
        if (!this.beingTold.delete(nodeId)) return;
      }
    }
    if (!this.untold.delete(nodeId)) return;
    this.toldAt = Date.now();
    this.port.announceLead();
  }

  private wake(): void {
    const waiting = [...this.waiting];
    this.waiting.clear();
    for (const resolve of waiting) resolve();
  }
}
