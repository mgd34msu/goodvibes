/**
 * Keeps the links between the user's machines: what was opened once comes back by itself after a restart,
 * a sleep or a lost connection, until it is closed again.
 */
import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { unrefTimer } from '@goodvibes/contracts';
import { elapsedMs } from '@goodvibes/kernel';
import { DEFAULT_ELECTION_TIMING } from './election.ts';
import { DisconnectedThereError, OtherProgramError, type WsMeshPeerConfig } from './mesh-types.ts';
import { ownNetworks } from './network-cards.ts';

const TICK_MS = 2_000;
/** Every machine says something at least every 20 seconds. */
const SILENT_MS = 45_000;
const FIRST_DELAY_MS = 2_000;
const MAX_DELAY_MS = 15_000;
/** Within this time a machine that is there has tried to connect again, however often it failed before. */
const LOOK_MS = MAX_DELAY_MS + 2 * TICK_MS;
/** A machine that is asked something at once has answered by then, as in the election. */
const ANSWERS_WITHIN_MS = DEFAULT_ELECTION_TIMING.contestWindowMs;
/** One that has to open the link itself, as it can't be reached from here, tries that all the time, and has got through by then. */
const COMES_WITHIN_MS = ANSWERS_WITHIN_MS + TICK_MS;
/** After so long without a word the others may have taken over what this machine leads: they wait since it spoke last, which it does every few seconds. */
const SLEPT_MS = DEFAULT_ELECTION_TIMING.peerTimeoutMs - DEFAULT_ELECTION_TIMING.heartbeatIntervalMs;
/** A computer that wakes up is back in its network after a few seconds. */
const NETWORK_LOOK_MS = 500;

const DEFAULT_PORT = 4890;

const PortSchema = z.number().int().min(1).max(65535);
const ListenSchema = z.object({ host: z.string().min(1), port: PortSchema });
const UrlSchema = z.string().min(1);
const PeersSchema = z.array(z.object({
  peerId: z.string().min(1),
  /** The address that answered last. */
  url: UrlSchema,
  /** The one the user typed in. */
  typed: UrlSchema.optional(),
  /** Those the machine gave itself. */
  said: z.array(UrlSchema).optional(),
}));
type Peer = Omit<z.infer<typeof PeersSchema>[number], 'peerId'>;

const addressesOf = ({ url, typed, said = [] }: Peer): string[] => [...new Set([url, ...(typed ? [typed] : []), ...said])];
const networksNow = (): Set<string> => new Set(ownNetworks().map(({ network }) => network));

export interface MeshLinkPort {
  isInGroup(): boolean;
  /** Whether the group has other machines. */
  knowsOthers(): boolean;
  /** Whether machines of a group that this one is no longer in may still ask for it. */
  isAwaited(): boolean;
  isRevoked(peerId: string): boolean;
  isListening(): boolean;
  listen(place: { readonly host: string; readonly port: number }): void;
  connectedPeerIds(): readonly string[];
  /**
   * Fails with a `DisconnectedThereError` if the user has disconnected this machine on that one. When the user asked for it,
   * it fails with an `OtherProgramError` if something answers there that is no GoodVibes.
   */
  connect(peer: WsMeshPeerConfig, isAsked: boolean): Promise<void>;
  disconnect(peerId: string): void;
  /** Asks that machine whether it is there. Its answer comes to `hasAnswered`. */
  ask(peerId: string): void;
  /** That machine says something again after it had been silent for so long that it counted as one that can't be reached. */
  back(peerId: string): void;
  /** Something the user sees has changed: a link, or whether this machine listens. */
  changed(): void;
  /** The links have been looked at, which happens every few seconds. One of them may have been silent for long by now. */
  looked(): void;
}

export class MeshLinks {
  /** Where this machine is to listen for the others. */
  private place: z.infer<typeof ListenSchema> | undefined;
  /** Why it doesn't, although it is to. */
  private listenProblem: string | undefined;
  /** The machines this one connects to. */
  private readonly peers = new Map<string, Peer>();
  /** Those the user has disconnected. */
  private readonly closed = new Set<string>();
  /** Those on which the user has disconnected this one. It still tries them, as they let it in again once the user connects it there. */
  private readonly closedThere = new Set<string>();
  /** Those of them that were there when this machine tried last, and said so. */
  private readonly refusing = new Set<string>();
  private readonly links = new Map<string, { readonly since: number; heardAt: number; isUnheard?: boolean }>();
  /** When this machine began to look for the others: at its start, and after every sleep. */
  private lookingSince = -Infinity;
  /** How often it was asleep since its start. */
  private sleeps = 0;
  /** The networks it was in before it was off or asleep last, or is in now. */
  private networks: ReadonlySet<string> = new Set();
  /** When the link to a machine was lost. */
  private readonly lostAt = new Map<string, number>();
  private readonly lookers = new Set<{ readonly peerId: string; readonly done: () => void }>();
  /** Those who wait for the attempt of this very moment. */
  private readonly seekers = new Set<{ readonly peerId: string; readonly done: () => void }>();
  /** When something that failed is tried again; the listener has the empty key. */
  private readonly retries = new Map<string, { readonly at: number; readonly delay: number }>();
  /** The machines it is just trying, each with that attempt. */
  private readonly dialing = new Map<string, { readonly isByHand: boolean }>();
  /** The machines that something else has all addresses of now, as the user has heard. They are left alone until there is reason to look again. */
  private readonly gone = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private tickedAt = elapsedMs();

  constructor(
    private readonly db: Database,
    private readonly port: MeshLinkPort,
  ) {}

  /** Opens again what was open before a restart. */
  start(): void {
    this.place = ListenSchema.safeParse(this.read('mesh.listen')).data;
    for (const { peerId, ...peer } of PeersSchema.safeParse(this.read('mesh.peers')).data ?? []) {
      // Up to 4.4.0 every address was typed in.
      this.peers.set(peerId, peer.typed === undefined && peer.said === undefined ? { ...peer, typed: peer.url } : peer);
    }
    for (const [key, peers] of [['mesh.closed', this.closed], ['mesh.closedThere', this.closedThere]] as const) {
      for (const peerId of z.array(z.string()).safeParse(this.read(key)).data ?? []) peers.add(peerId);
    }
    this.networks = new Set(z.array(z.string()).safeParse(this.read('mesh.networks')).data);
    if (!this.place && this.peers.size === 0) return;
    this.lookingSince = elapsedMs();
    this.watch();
    this.tick();
  }

  /** Looks after the links from now on, as long as there is something to look after. */
  watch(): void {
    if (this.timer || !this.isNeeded()) return;
    this.tickedAt = elapsedMs();
    this.timer = setInterval(() => this.tick(), TICK_MS);
    unrefTimer(this.timer);
  }

  private isNeeded(): boolean {
    const isToListen = this.place !== undefined && !this.port.isListening();
    if (!this.port.isInGroup()) return isToListen && this.port.isAwaited();
    // Without another machine there is nobody to look for.
    return isToListen || this.port.knowsOthers();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.tellLookers();
    for (const { done } of [...this.seekers]) done();
  }

  keepListening(place: { readonly host: string; readonly port: number }): void {
    this.place = { host: place.host, port: place.port };
    this.listenProblem = undefined;
    this.retries.delete('');
    this.write('mesh.listen', this.place);
    this.write('mesh.port', place.port);
    this.port.changed();
  }

  /** Where this machine is to listen, or would when the user turns it on: at the port chosen last. */
  listenState(): { readonly place: { readonly host: string; readonly port: number } | undefined; readonly port: number; readonly problem: string | undefined } {
    const { place, listenProblem: problem } = this;
    return { place, port: place?.port ?? PortSchema.safeParse(this.read('mesh.port')).data ?? DEFAULT_PORT, problem };
  }

  /** Connects to a machine because the user asked for it, and keeps the link from then on. Without an address where it can be reached as far as is known. */
  async open({ peerId, url }: { readonly peerId: string; readonly url?: string | undefined }): Promise<void> {
    if (url === undefined) return this.reopen(peerId);
    // The user's own attempt is not to be overtaken by one at another address.
    const attempt = { isByHand: true };
    this.dialing.set(peerId, attempt);
    const wasClosed = this.closed.delete(peerId);
    let refusal: DisconnectedThereError | undefined;
    try {
      await this.port.connect({ peerId, url }, true);
    } catch (err) {
      // That machine may have opened the link itself meanwhile.
      if (!this.port.connectedPeerIds().includes(peerId)) {
        if (err instanceof DisconnectedThereError) refusal = err;
        else {
          if (wasClosed) this.closed.add(peerId);
          throw err;
        }
      }
    } finally {
      if (this.dialing.get(peerId) === attempt) this.dialing.delete(peerId);
    }
    const { said } = this.peers.get(peerId) ?? {};
    this.peers.set(peerId, { url, typed: url, ...(said ? { said } : {}) });
    this.gone.delete(peerId);
    this.writePeers();
    if (!refusal) return;
    // The address is right: this machine tries there until the user connects it on that one.
    this.noteRefusal(peerId, true);
    this.watch();
    throw refusal;
  }

  /**
   * Links with that machine again, whichever of the two can reach the other. Settles when they are linked or it is known
   * that one of its addresses does not answer, and fails when something else than GoodVibes answers at all of them, or when
   * the user has disconnected this machine there.
   */
  private reopen(peerId: string): Promise<void> {
    this.closed.delete(peerId);
    this.gone.delete(peerId);
    this.writePeers();
    this.retries.delete(peerId);
    this.port.changed();
    const isTried = this.isNeeded() && this.waitingFor(this.port.connectedPeerIds()).includes(peerId);
    const settled = new Promise<void>((resolve, reject) => {
      const settle = (): void => {
        if (this.closedPeersThere(this.port.connectedPeerIds()).includes(peerId)) reject(new DisconnectedThereError());
        else resolve();
      };
      if (!isTried) return settle();
      void this.dial(peerId, settle).then((others) => {
        // It may have been disconnected or linked, or have said another address meanwhile.
        if (others.length === 0 || !this.waitingFor(this.port.connectedPeerIds()).includes(peerId)) return settle();
        this.gone.add(peerId);
        this.port.changed();
        reject(new Error(
          `Something else than GoodVibes answers at ${others.join(' and ')} now, so this machine doesn't try that any more. Enter the address the other machine has now, or connect them from there.`,
        ));
      });
    });
    this.watch();
    this.tick();
    return settled;
  }

  /** Connects to a machine in the background when one of the two was let into the group. It may not be there or not have joined yet. */
  keep(peerId: string, addresses: readonly string[]): void {
    this.closed.delete(peerId);
    this.closedThere.delete(peerId);
    this.gone.delete(peerId);
    this.writePeers();
    this.learn(peerId, addresses);
    this.watch();
  }

  addressesOf(peerId: string): readonly string[] {
    const peer = this.peers.get(peerId);
    return peer ? addressesOf(peer) : [];
  }

  /** A machine of the group said where it can be reached from now on. */
  learn(peerId: string, addresses: readonly string[]): void {
    const peer = this.peers.get(peerId);
    if (JSON.stringify(peer?.said ?? []) === JSON.stringify(addresses)) return;
    // Something else may be at an address it had before.
    const isCurrent = peer !== undefined && (peer.url === peer.typed || addresses.includes(peer.url));
    const url = isCurrent ? peer.url : addresses[0] ?? peer?.url;
    if (url === undefined) return;
    this.peers.set(peerId, { ...peer, url, said: [...addresses] });
    this.gone.delete(peerId);
    this.writePeers();
    this.retries.delete(peerId);
    if (this.dialing.get(peerId)?.isByHand === false) this.dialing.delete(peerId);
    this.watch();
    this.tick();
  }

  /** The user doesn't want this link, whichever of the two would open it. */
  close(peerId: string): void {
    this.closed.add(peerId);
    this.dialing.delete(peerId);
    this.writePeers();
    this.port.changed();
  }

  isClosed(peerId: string): boolean {
    return this.closed.has(peerId);
  }

  closedPeers(): readonly string[] {
    return [...this.closed].filter((peerId) => !this.port.isRevoked(peerId));
  }

  /** That machine has said that the user disconnected this one there. */
  closedByOther(peerId: string): void {
    if (this.closedThere.has(peerId)) return;
    this.closedThere.add(peerId);
    this.writePeers();
    this.port.changed();
  }

  /** The machines on which the user has disconnected this one. */
  closedPeersThere(connected: readonly string[]): readonly string[] {
    return [...this.closedThere].filter((peerId) => !connected.includes(peerId) && !this.port.isRevoked(peerId));
  }

  /** Whether that machine is one of them and was there when this one tried last. */
  isRefusing(peerId: string): boolean {
    return this.refusing.has(peerId);
  }

  private noteRefusal(peerId: string, isRefused: boolean): void {
    const isNew = isRefused !== this.refusing.has(peerId);
    if (isRefused) {
      this.refusing.add(peerId);
      this.closedByOther(peerId);
    } else this.refusing.delete(peerId);
    if (isNew) this.port.changed();
  }

  private drop(peerId: string): void {
    this.peers.delete(peerId);
    this.closedThere.delete(peerId);
    this.refusing.delete(peerId);
    this.writePeers();
    this.retries.delete(peerId);
  }

  closeAll(): void {
    this.closed.clear();
    this.closedThere.clear();
    this.refusing.clear();
    this.peers.clear();
    this.writePeers();
    this.retries.clear();
  }

  stopListening(): void {
    this.place = undefined;
    this.listenProblem = undefined;
    this.write('mesh.listen', undefined);
    this.port.changed();
  }

  /** The machines this one tries to reach. */
  waitingFor(connected: readonly string[]): readonly string[] {
    return [...this.peers.keys()].filter((peerId) => !connected.includes(peerId) && !this.closed.has(peerId) && !this.gone.has(peerId));
  }

  isSilent(peerId: string, sinceMs = SILENT_MS): boolean {
    const link = this.links.get(peerId);
    return link !== undefined && elapsedMs() - link.heardAt > sinceMs;
  }

  /** How often this machine was asleep since its start, or stood still for so long that others may have taken it for off. */
  timesAsleep(): number {
    this.noticeSleep();
    return this.sleeps;
  }

  /** Whether this machine has begun, or was asleep, so lately that some of the others may be there without a link yet. */
  isLooking(): boolean {
    this.noticeSleep();
    return this.timer !== null && elapsedMs() - this.lookingSince <= LOOK_MS;
  }

  /** Whether that machine may be there although it has no link: one that is there connects again within `LOOK_MS`. */
  mayConnect(peerId: string): boolean {
    this.noticeSleep();
    const link = this.links.get(peerId);
    if (this.timer === null || (link && !link.isUnheard)) return false;
    return elapsedMs() - Math.max(this.lookingSince, this.lostAt.get(peerId) ?? -Infinity) <= LOOK_MS;
  }

  /** Settles as soon as that machine is linked, or is known not to be there. */
  lookFor(peerId: string): Promise<void> {
    if (!this.mayConnect(peerId)) return Promise.resolve();
    return new Promise((done) => { this.lookers.add({ peerId, done }); });
  }

  /** The same after trying once more at this very moment, however lately that failed. */
  async reach(peerId: string): Promise<void> {
    await this.lookFor(peerId);
    if (this.timer === null || !this.waitingFor(this.port.connectedPeerIds()).includes(peerId)) return;
    await this.seek(peerId, ANSWERS_WITHIN_MS, () => this.dial(peerId));
  }

  /**
   * Links with that machine if it is there right now, also instead of a link over which nothing has come since this machine
   * was asleep. Gives whether they are linked. One that is off is waited for only as long as it takes one to answer, and one
   * that can't be reached from here as long as it takes to come by itself.
   */
  async meet(peerId: string): Promise<boolean> {
    if (this.links.get(peerId)?.isUnheard) this.port.disconnect(peerId);
    const isLinked = (): boolean => this.port.connectedPeerIds().includes(peerId);
    while (!isLinked() && this.timer !== null && !this.closed.has(peerId)) {
      if (this.waitingFor([]).includes(peerId)) await this.seek(peerId, ANSWERS_WITHIN_MS, () => this.dial(peerId));
      else await this.seek(peerId, COMES_WITHIN_MS);
      if (isLinked() || !this.isOutOfNetwork()) break;
      await this.seek(peerId, NETWORK_LOOK_MS);
    }
    return isLinked();
  }

  /** Until that machine is linked, or `trying` is over, or so long. */
  private seek(peerId: string, withinMs: number, trying?: () => Promise<unknown>): Promise<void> {
    return new Promise((resolve) => {
      const settle = (): void => {
        clearTimeout(timer);
        this.seekers.delete(seeker);
        resolve();
      };
      const seeker = { peerId, done: settle };
      // One that is off doesn't even refuse.
      const timer = setTimeout(settle, withinMs);
      unrefTimer(timer);
      this.seekers.add(seeker);
      void trying?.().then(settle);
    });
  }

  /** Whether this computer has just started or woken up and isn't back in a network yet, so that nobody can be reached. */
  private isOutOfNetwork(): boolean {
    if (!this.isLooking()) return false;
    const now = networksNow();
    return [...this.networks].some((network) => !now.has(network)) && [...now].every((network) => this.networks.has(network));
  }

  private noteNetworks(): void {
    const now = networksNow();
    if (now.size === this.networks.size && [...now].every((network) => this.networks.has(network))) return;
    this.networks = now;
    this.write('mesh.networks', [...now]);
  }

  connected(peerId: string): void {
    this.links.set(peerId, { since: elapsedMs(), heardAt: elapsedMs() });
    this.gone.delete(peerId);
    this.refusing.delete(peerId);
    if (this.closedThere.delete(peerId)) this.writePeers();
    // It was being connected when the user disconnected it.
    if (this.closed.has(peerId)) this.port.disconnect(peerId);
    this.watch();
    this.tellLookers();
    for (const seeker of [...this.seekers]) if (seeker.peerId === peerId) seeker.done();
    this.port.changed();
  }

  heard(peerId: string): void {
    this.noticeSleep();
    const link = this.links.get(peerId);
    // What comes in the first moments after a sleep may have lain in the connection since before it.
    if (!link || (link.isUnheard && elapsedMs() - this.lookingSince < ANSWERS_WITHIN_MS)) return;
    this.isThere(peerId, link);
  }

  /** That machine has answered something it was asked at that time, by `elapsedMs`. */
  hasAnswered(peerId: string, askedAt: number): void {
    const link = this.links.get(peerId);
    if (link?.isUnheard && askedAt >= this.lookingSince) this.isThere(peerId, link);
  }

  private isThere(peerId: string, link: { heardAt: number; isUnheard?: boolean }): void {
    const now = elapsedMs();
    const wasSilent = now - link.heardAt > DEFAULT_ELECTION_TIMING.peerTimeoutMs;
    link.heardAt = now;
    if (link.isUnheard) {
      delete link.isUnheard;
      this.tellLookers();
    }
    if (wasSilent) this.port.back(peerId);
  }

  /** Whether a link to that machine is open, and nothing has proved yet that it is still there since this one was asleep. */
  isUnheard(peerId: string): boolean {
    return this.links.get(peerId)?.isUnheard === true;
  }

  disconnected(peerId: string): void {
    const link = this.links.get(peerId);
    this.links.delete(peerId);
    if (link) this.lostAt.set(peerId, elapsedMs());
    this.port.changed();
    if (!this.peers.has(peerId)) return;
    // One that never holds for long is not tried again every other second.
    if (link && elapsedMs() - link.since > MAX_DELAY_MS) this.retries.delete(peerId);
    else this.postpone(peerId, true);
  }

  private noticeSleep(): void {
    const now = elapsedMs();
    if (this.timer === null || now - this.tickedAt <= SLEPT_MS) return;
    // This machine was asleep or frozen: nothing could be heard of the others, and there is no reason to wait longer.
    this.sleeps += 1;
    for (const link of this.links.values()) link.isUnheard = true;
    this.retries.clear();
    // It may be in another network now.
    this.gone.clear();
    this.lookingSince = now;
    this.tickedAt = now;
    for (const peerId of [...this.links.keys()]) this.port.ask(peerId);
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
    this.tickedAt = elapsedMs();
    if (!this.isLooking()) this.noteNetworks();
    this.tellLookers();
    if (!this.isNeeded()) {
      this.stop();
      return;
    }
    if (this.place && !this.port.isListening() && this.isDue('')) this.listen(this.place);
    // Whichever side opened the link: a machine that is there opens it again.
    for (const peerId of [...this.links.keys()]) if (this.isSilent(peerId)) this.port.disconnect(peerId);
    this.port.looked();
    for (const peerId of this.waitingFor(this.port.connectedPeerIds())) {
      if (this.isDue(peerId) && !this.dialing.has(peerId)) void this.dial(peerId);
    }
  }

  private listen(place: { readonly host: string; readonly port: number }): void {
    try {
      this.port.listen(place);
      this.listenProblem = undefined;
      this.retries.delete('');
    } catch (err) {
      // Its port may still be taken by the run before this one.
      this.listenProblem = err instanceof Error ? err.message : String(err);
      this.postpone('');
    }
    this.port.changed();
  }

  /** Gives the addresses back when something else than GoodVibes answers at all of them. Any other failure is told to `onAway`. */
  private async dial(peerId: string, onAway?: () => void): Promise<readonly string[]> {
    if (this.port.isRevoked(peerId)) {
      this.drop(peerId);
      return [];
    }
    const attempt = { isByHand: false };
    this.dialing.set(peerId, attempt);
    const addresses = addressesOf(this.peers.get(peerId)!);
    const others: string[] = [];
    let isRefused = false;
    for (const url of addresses) {
      const failure = await this.port.connect({ peerId, url }, onAway !== undefined).then(() => undefined, (err: unknown) => ({ err }));
      // The user may have connected or disconnected it meanwhile.
      if (this.dialing.get(peerId) !== attempt) return [];
      if (!this.peers.has(peerId)) break;
      if (!this.port.connectedPeerIds().includes(peerId)) {
        isRefused = failure?.err instanceof DisconnectedThereError;
        if (isRefused) break;
        if (failure?.err instanceof OtherProgramError) others.push(new URL(url).host);
        else onAway?.();
        continue;
      }
      // The link may also have come from the other side.
      if (!failure) this.answered(peerId, url);
      this.dialing.delete(peerId);
      return [];
    }
    this.dialing.delete(peerId);
    if (this.peers.has(peerId)) {
      this.postpone(peerId);
      this.noteRefusal(peerId, isRefused);
    }
    return others.length === addresses.length ? others : [];
  }

  private answered(peerId: string, url: string): void {
    const peer = this.peers.get(peerId);
    if (!peer || peer.url === url) return;
    this.peers.set(peerId, { ...peer, url });
    this.writePeers();
  }

  private isDue(key: string): boolean {
    return (this.retries.get(key)?.at ?? -Infinity) <= elapsedMs();
  }

  private postpone(key: string, hasBroken = false): void {
    // As long as others may wait for that machine, it is tried at short intervals.
    const before = this.mayConnect(key) ? undefined : this.retries.get(key);
    // One that wakes up can't open the link itself and waits for this machine, which it can't reach.
    const isOnlyWay = key !== '' && !hasBroken && !this.port.isListening();
    const delay = isOnlyWay ? 0 : before ? Math.min(MAX_DELAY_MS, Math.max(FIRST_DELAY_MS, before.delay * 2)) : FIRST_DELAY_MS;
    this.retries.set(key, { at: elapsedMs() + delay, delay });
  }

  private writePeers(): void {
    this.write('mesh.closed', this.closed.size > 0 ? [...this.closed] : undefined);
    this.write('mesh.closedThere', this.closedThere.size > 0 ? [...this.closedThere] : undefined);
    this.write('mesh.peers', this.peers.size > 0 ? [...this.peers].map(([peerId, peer]) => ({ peerId, ...peer })) : undefined);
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
