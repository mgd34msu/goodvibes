/** The ways to the user's other machines: a link of their own, or one over a machine that is linked with both. */
import { z } from 'zod';
import type { ClusterService } from '@goodvibes/mod-cluster';
import type { MeshEnvelope } from './mesh-request-client.ts';

const LINKS_KIND = 'message.links';
const PASS_KIND = 'message.pass';

const NodeIdsSchema = z.array(z.string().min(1).max(256)).max(256);
/**
 * The machines one is linked with, and those that may be linked again in a moment. `earlier` are those of the linked ones
 * that have an earlier version, which don't speak over a third machine, and whether each leads the group by its own words.
 */
const LinksSchema = z.object({
  linked: NodeIdsSchema,
  awaited: NodeIdsSchema,
  earlier: z.array(z.object({ nodeId: z.string().min(1).max(256), leads: z.boolean().optional() })).max(256).optional(),
});
type Links = z.infer<typeof LinksSchema>;
const PassSchema = z.object({ to: z.string().min(1).max(256), from: z.string().min(1).max(256).optional(), kind: z.string().max(64), payload: z.unknown() });

export interface MeshPathsPort {
  /** There is a way to that machine now. */
  found(nodeId: string): void;
  /** There is none any more. */
  lost(nodeId: string): void;
  /** That machine has an earlier version, as one that is linked with it says. */
  isEarlier(nodeId: string): void;
}

export class MeshPaths {
  /** What each machine said last about its links, also after its own link was lost. */
  private readonly links = new Map<string, Links>();
  /** What each linked machine was told last about the links here. */
  private readonly told = new Map<string, string>();
  private readonly watched = new Set<string>();
  private readonly lookers = new Set<() => void>();
  private isDisposed = false;

  constructor(private readonly svc: ClusterService, private readonly port: MeshPathsPort) {}

  dispose(): void {
    this.isDisposed = true;
    this.wakeLookers();
  }

  canReach(nodeId: string): boolean {
    return this.wayTo(nodeId) !== undefined;
  }

  /** Whether there may be a way to that machine in a moment. */
  mayReach(nodeId: string): boolean {
    return this.awaitedFor(nodeId) !== undefined;
  }

  /** Whether each of these machines has a link of its own to each other one, or may have it again in a moment. */
  areAllLinked(nodeIds: readonly string[]): boolean {
    const isLinkedHere = (nodeId: string): boolean => this.isLinked(nodeId) || this.svc.mayPeerConnect(nodeId);
    const others = nodeIds.filter((nodeId) => nodeId !== this.svc.group.nodeId);
    return (others.length === nodeIds.length || others.every(isLinkedHere))
      && others.every((nodeId) => {
        if (!this.isLinked(nodeId)) return true;
        const links = this.links.get(nodeId);
        return others.every((other) => other === nodeId || links?.linked.includes(other) === true || links?.awaited.includes(other) === true);
      });
  }

  /** The machine that what is sent there goes to first. */
  wayTo(nodeId: string): string | undefined {
    if (this.isLinked(nodeId)) return nodeId;
    if (nodeId === this.svc.group.nodeId) return undefined;
    for (const [over, { linked }] of this.links) if (linked.includes(nodeId) && this.isLinked(over)) return over;
    return undefined;
  }

  /** Settles as soon as there is a way to that machine, or it is clear that there is none. `probe` makes one that is linked say something. */
  async lookFor(nodeId: string, probe: (nodeId: string) => void): Promise<void> {
    for (let at = this.awaitedFor(nodeId); at !== undefined && !this.isDisposed; at = this.awaitedFor(nodeId)) {
      let wake: () => void = () => {};
      const changed = new Promise<void>((resolve) => { wake = resolve; });
      this.lookers.add(wake);
      // After a sleep the link may still be there, and an answer shows it.
      if (this.svc.isPeerReachableOnMesh(at)) probe(at);
      await (this.svc.mayPeerConnect(at) ? Promise.race([changed, this.svc.lookForPeer(at)]) : changed);
      this.lookers.delete(wake);
    }
  }

  /** Throws when there is no way to that machine. */
  sendEnvelope(kind: string, payload: unknown, nodeId: string): void {
    const over = this.svc.isPeerReachableOnMesh(nodeId) ? nodeId : this.wayTo(nodeId) ?? nodeId;
    if (over === nodeId) this.svc.group.sendEnvelope(kind, payload, nodeId);
    else this.svc.group.sendEnvelope(PASS_KIND, { to: nodeId, kind, payload }, over);
  }

  /** What another machine sent to this one, with the machine it began at; undefined when it is only about the ways. */
  receive(env: MeshEnvelope): MeshEnvelope | undefined {
    if (!this.told.has(env.senderId)) this.tellLinks();
    if (env.kind === LINKS_KIND) {
      const links = LinksSchema.safeParse(env.payload).data;
      if (!links) return undefined;
      const { leads } = this.svc.earlier;
      const earlier = links.earlier ?? [];
      for (const { nodeId, leads: isLeading } of earlier) {
        leads.told(nodeId, env.senderId, isLeading);
        this.port.isEarlier(nodeId);
      }
      leads.toldNoMore(env.senderId, earlier.map(({ nodeId }) => nodeId));
      this.change(() => { this.links.set(env.senderId, links); }, links.linked);
      return undefined;
    }
    if (env.kind !== PASS_KIND) return env;
    const { to, from, kind, payload } = PassSchema.safeParse(env.payload).data ?? {};
    if (to === this.svc.group.nodeId) return from && kind && this.isMember(from) ? { senderId: from, kind, payload } : undefined;
    try {
      if (to && this.isLinked(to)) this.svc.group.sendEnvelope(PASS_KIND, { to, from: env.senderId, kind, payload }, to);
    } catch {
      // The one that sent it hears of it as soon as the lost link is noticed here.
    }
    return undefined;
  }

  /** The link to that machine is gone. */
  lostLink(nodeId: string): void {
    this.told.delete(nodeId);
    this.port.lost(nodeId);
    this.svc.earlier.leads.toldNoMore(nodeId);
    // Whatever went over it is gone, too.
    for (const other of this.links.get(nodeId)?.linked ?? []) if (!this.isLinked(other) && other !== this.svc.group.nodeId) this.port.lost(other);
    this.tellLinks();
    this.wakeLookers();
  }

  /** `linked` are the machines there may be a way to afterwards. */
  private change(make: () => void, linked: readonly string[]): void {
    const before = new Set([...this.links.values()].flatMap((links) => links.linked).filter((nodeId) => this.canReach(nodeId)));
    make();
    for (const nodeId of before) if (!this.canReach(nodeId)) this.port.lost(nodeId);
    for (const nodeId of linked) if (!before.has(nodeId) && this.canReach(nodeId)) this.port.found(nodeId);
    this.wakeLookers();
  }

  private wakeLookers(): void {
    for (const wake of this.lookers) wake();
    this.lookers.clear();
  }

  /** The machine whose link, or whose word, decides whether there is a way to `nodeId`; undefined when it is clear already. */
  private awaitedFor(nodeId: string): string | undefined {
    if (nodeId === this.svc.group.nodeId || this.canReach(nodeId)) return undefined;
    if (this.svc.mayPeerConnect(nodeId)) return nodeId;
    for (const [over, { linked, awaited }] of this.links) {
      if (this.isLinked(over) ? awaited.includes(nodeId) : linked.includes(nodeId) && this.svc.mayPeerConnect(over)) return over;
    }
    return undefined;
  }

  private isLinked(nodeId: string): boolean {
    return nodeId !== this.svc.group.nodeId && this.svc.isPeerReachableOnMesh(nodeId) && !this.svc.mayPeerConnect(nodeId);
  }

  private isMember(nodeId: string): boolean {
    return this.svc.group.listMembers().some((m) => m.nodeId === nodeId && !m.revoked);
  }

  /** Tells every linked machine which others are linked here. With two machines there is nothing to say. */
  tellLinks(): void {
    if (this.isDisposed) return;
    const { earlier } = this.svc;
    const others = this.svc.group.listMembers().filter((m) => !m.revoked && m.nodeId !== this.svc.group.nodeId).map((m) => m.nodeId);
    const linked = others.filter((nodeId) => this.isLinked(nodeId));
    const awaited = others.filter((nodeId) => !linked.includes(nodeId) && this.svc.mayPeerConnect(nodeId));
    for (const nodeId of linked) {
      const those = linked.filter((other) => other !== nodeId);
      const links: Links = {
        linked: those,
        awaited,
        earlier: those.filter((other) => earlier.isEarlier(other)).map((other) => ({ nodeId: other, leads: earlier.leads.isLeading(other) })),
      };
      const text = JSON.stringify(links);
      const before = this.told.get(nodeId);
      this.told.set(nodeId, text);
      if (before === text || (before === undefined && links.linked.length + awaited.length === 0)) continue;
      try {
        this.svc.group.sendEnvelope(LINKS_KIND, links, nodeId);
      } catch {
        // It is told when it is linked again.
        this.told.delete(nodeId);
      }
    }
    for (const nodeId of awaited) {
      if (this.watched.has(nodeId)) continue;
      this.watched.add(nodeId);
      void this.svc.lookForPeer(nodeId).then(() => {
        this.watched.delete(nodeId);
        this.tellLinks();
      });
    }
  }
}
