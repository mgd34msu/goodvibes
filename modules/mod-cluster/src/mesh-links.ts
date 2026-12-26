/**
 * Keeps the links between the user's machines: what was opened once comes back by itself after a restart,
 * a sleep or a lost connection, until it is closed again.
 */
import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { unrefTimer } from '@goodvibes/contracts';
import type { WsMeshPeerConfig } from './mesh-types.ts';

const TICK_MS = 2_000;
/** Every machine says something at least every 20 seconds. */
const SILENT_MS = 45_000;
const FIRST_DELAY_MS = 2_000;
const MAX_DELAY_MS = 15_000;
/** Within this time a machine that is there has tried to connect again, however often it failed before. */
const LOOK_MS = MAX_DELAY_MS + 2 * TICK_MS;

const ListenSchema = z.object({ host: z.string().min(1), port: z.number().int().min(1).max(65535) });
const PeersSchema = z.array(z.object({ peerId: z.string().min(1), url: z.string().min(1) }));

export interface MeshLinkPort {
  isInGroup(): boolean;
  isRevoked(peerId: string): boolean;
  isListening(): boolean;
  listen(place: { readonly host: string; readonly port: number }): void;
  connectedPeerIds(): readonly string[];
  connect(peer: WsMeshPeerConfig): Promise<void>;
  disconnect(peerId: string): void;
}

export class MeshLinks {
  /** Where this machine is to listen for the others. */
  private place: z.infer<typeof ListenSchema> | undefined;
  /** The machines this one connects to. */
  private readonly peers = new Map<string, string>();
  private readonly links = new Map<string, { readonly since: number; heardAt: number; isUnheard?: boolean }>();
  /** When this machine began to look for the others: at its start, and after every sleep. */
  private lookingSince = 0;
  /** When the link to a machine was lost. */
  private readonly lostAt = new Map<string, number>();
  private readonly lookers = new Set<{ readonly peerId: string; readonly done: () => void }>();
  /** When something that failed is tried again; the listener has the empty key. */
  private readonly retries = new Map<string, { readonly at: number; readonly delay: number }>();
  private readonly dialing = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private tickedAt = Date.now();

  constructor(
    private readonly db: Database,
    private readonly port: MeshLinkPort,
  ) {}

  /** Opens again what was open before a restart. */
  start(): void {
    this.place = ListenSchema.safeParse(this.read('mesh.listen')).data;
    for (const { peerId, url } of PeersSchema.safeParse(this.read('mesh.peers')).data ?? []) this.peers.set(peerId, url);
    if (!this.place && this.peers.size === 0) return;
    this.lookingSince = Date.now();
    this.watch();
    this.tick();
  }

  watch(): void {
    if (this.timer) return;
    this.tickedAt = Date.now();
    this.timer = setInterval(() => this.tick(), TICK_MS);
    unrefTimer(this.timer);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.tellLookers();
  }

  keepListening(place: { readonly host: string; readonly port: number }): void {
    this.place = { host: place.host, port: place.port };
    this.write('mesh.listen', this.place);
  }

  /** Connects to a machine because the user asked for it, and keeps the link from then on. */
  async open(peer: WsMeshPeerConfig): Promise<void> {
    // The user's own attempt is not to be overtaken by one at an old address.
    this.retries.set(peer.peerId, { at: Date.now() + MAX_DELAY_MS, delay: FIRST_DELAY_MS });
    await this.port.connect(peer);
    this.peers.set(peer.peerId, peer.url);
    this.writePeers();
  }

  close(peerId: string): void {
    if (this.peers.delete(peerId)) this.writePeers();
    this.retries.delete(peerId);
  }

  closeAll(): void {
    this.peers.clear();
    this.writePeers();
    this.retries.clear();
  }

  stopListening(): void {
    this.place = undefined;
    this.write('mesh.listen', undefined);
  }

  /** The machines this one tries to reach. */
  waitingFor(connected: readonly string[]): readonly string[] {
    return [...this.peers.keys()].filter((peerId) => !connected.includes(peerId));
  }

  isSilent(peerId: string): boolean {
    const link = this.links.get(peerId);
    return link !== undefined && Date.now() - link.heardAt > SILENT_MS;
  }

  /** Whether this machine has begun, or was asleep, so lately that some of the others may be there without a link yet. */
  isLooking(): boolean {
    this.noticeSleep();
    return this.timer !== null && Date.now() - this.lookingSince <= LOOK_MS;
  }

  /** Whether that machine may be there although it has no link: one that is there connects again within `LOOK_MS`. */
  mayConnect(peerId: string): boolean {
    this.noticeSleep();
    const link = this.links.get(peerId);
    if (this.timer === null || (link && !link.isUnheard)) return false;
    return Date.now() - Math.max(this.lookingSince, this.lostAt.get(peerId) ?? 0) <= LOOK_MS;
  }

  /** Settles as soon as that machine is linked, or is known not to be there. */
  lookFor(peerId: string): Promise<void> {
    if (!this.mayConnect(peerId)) return Promise.resolve();
    return new Promise((done) => { this.lookers.add({ peerId, done }); });
  }

  connected(peerId: string): void {
    this.links.set(peerId, { since: Date.now(), heardAt: Date.now() });
    this.tellLookers();
  }

  heard(peerId: string): void {
    const link = this.links.get(peerId);
    if (!link) return;
    link.heardAt = Date.now();
    if (!link.isUnheard) return;
    delete link.isUnheard;
    this.tellLookers();
  }

  disconnected(peerId: string): void {
    const link = this.links.get(peerId);
    this.links.delete(peerId);
    if (link) this.lostAt.set(peerId, Date.now());
    if (!this.peers.has(peerId)) return;
    // One that never holds for long is not tried again every other second.
    if (link && Date.now() - link.since > MAX_DELAY_MS) this.retries.delete(peerId);
    else this.postpone(peerId);
  }

  private noticeSleep(): void {
    const now = Date.now();
    if (this.timer === null || now - this.tickedAt <= 5 * TICK_MS) return;
    // This machine was asleep or frozen: nothing could be heard of the others, and there is no reason to wait longer.
    for (const link of this.links.values()) link.isUnheard = true;
    this.retries.clear();
    this.lookingSince = now;
    this.tickedAt = now;
  }

  private tellLookers(): void {
    for (const looker of this.lookers) {
      if (this.mayConnect(looker.peerId)) continue;
      this.lookers.delete(looker);
      looker.done();
    }
  }

  private tick(): void {
    this.noticeSleep();
    this.tickedAt = Date.now();
    this.tellLookers();
    if (!this.port.isInGroup()) return;
    if (this.place && !this.port.isListening() && this.isDue('')) this.listen(this.place);
    // Whichever side opened the link: a machine that is there opens it again.
    for (const peerId of [...this.links.keys()]) if (this.isSilent(peerId)) this.port.disconnect(peerId);
    for (const peerId of this.waitingFor(this.port.connectedPeerIds())) {
      if (this.isDue(peerId) && !this.dialing.has(peerId)) void this.dial(peerId);
    }
  }

  private listen(place: { readonly host: string; readonly port: number }): void {
    try {
      this.port.listen(place);
      this.retries.delete('');
    } catch {
      // Its port may still be taken by the run before this one.
      this.postpone('');
    }
  }

  private async dial(peerId: string): Promise<void> {
    if (this.port.isRevoked(peerId)) {
      this.close(peerId);
      return;
    }
    this.dialing.add(peerId);
    try {
      await this.port.connect({ peerId, url: this.peers.get(peerId)! });
      if (!this.port.connectedPeerIds().includes(peerId)) this.postpone(peerId);
    } catch {
      this.postpone(peerId);
    } finally {
      this.dialing.delete(peerId);
    }
  }

  private isDue(key: string): boolean {
    return (this.retries.get(key)?.at ?? 0) <= Date.now();
  }

  private postpone(key: string): void {
    // As long as others may wait for that machine, it is tried at short intervals.
    const before = this.mayConnect(key) ? undefined : this.retries.get(key);
    const delay = before ? Math.min(MAX_DELAY_MS, before.delay * 2) : FIRST_DELAY_MS;
    this.retries.set(key, { at: Date.now() + delay, delay });
  }

  private writePeers(): void {
    this.write('mesh.peers', this.peers.size > 0 ? [...this.peers].map(([peerId, url]) => ({ peerId, url })) : undefined);
  }

  private read(key: string): unknown {
    const row = this.db.query<{ value_json: string }, [string]>('SELECT value_json FROM mod_cluster_meta WHERE key = ?').get(key);
    try {
      return row ? JSON.parse(row.value_json) : undefined;
    } catch {
      return undefined;
    }
  }

  private write(key: string, value: unknown): void {
    if (value === undefined) {
      this.db.query('DELETE FROM mod_cluster_meta WHERE key = ?').run(key);
      return;
    }
    this.db.query(
      'INSERT INTO mod_cluster_meta (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json',
    ).run(key, JSON.stringify(value));
  }
}
