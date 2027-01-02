/**
 * What the machines of a group know of each other also while one of them is off: how it can be turned on over the network,
 * and when it was last on. And who is linked with whom, so that one can be reached over a third one.
 */
import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import { unrefTimer, type WakeAnswer } from '@goodvibes/contracts';
import type { GroupTime } from '@goodvibes/kernel';
import { z } from 'zod';
import { broadcastOf, MachineCardsSchema, ownNetworks, readOwnCards, type MachineCards, type NetworkCard, type OwnAddress } from './network-cards.ts';
import type { GroupCalls } from './group-calls.ts';
import type { GroupRows } from './group-rows.ts';

const CARDS_KIND = 'machine.cards';
const SEEN_KIND = 'machine.seen';
const LINKS_KIND = 'machine.links';
/** Has a machine do a call at one that is linked with it and not with the one that asks. */
const PASS_CALL = 'pass';
const WAKE_CALL = 'wake';
const THERE_CALL = 'there';
/** A computer listens for the signal at any port. These two are the usual ones, so nothing on the way holds them up. */
const SIGNAL_PORTS = [9, 7];
/** The cards are looked at again after so many times, in case the user has switched the waking on. */
const LOOKS_BETWEEN = 45;
/** Signals get lost, and a computer that is just going to sleep doesn't hear one. */
const SIGNAL_EVERY_MS = 5_000;
/** A computer that was shut down has started by then, with GoodVibes on it. */
const COMES_WITHIN_MS = 180_000;

const SWITCH_ON: Readonly<Record<MachineCards['system'], (name: string, card: string) => string>> = {
  linux: (name, card) => `On ${name}, switch on Wake-on-LAN for ${card} in the network settings, and in its BIOS.`,
  mac: (name) => `On ${name}, switch on "Wake for network access" in System Settings under Energy.`,
  windows: (name, card) => `On ${name}, let "${card}" wake the computer in the Device Manager, and switch on Wake-on-LAN in its BIOS.`,
  other: (name) => `On ${name}, switch on Wake-on-LAN.`,
};

const PassSchema = z.object({ to: z.string().min(1), name: z.string().min(1), params: z.unknown() });
const WakeSchema = z.object({ nodeId: z.string().min(1) });

/** Sends the signal that turns on the computer with one of these cards into this network, once. */
export function sendWakeSignal(from: OwnAddress, cards: readonly Pick<NetworkCard, 'address'>[]): Promise<void> {
  return new Promise((resolve) => {
    const socket = createSocket('udp4');
    let open = cards.length * SIGNAL_PORTS.length;
    let isOver = false;
    const end = (): void => {
      if (isOver) return;
      isOver = true;
      socket.close();
      resolve();
    };
    // Also a second one, such as when the cable is pulled meanwhile.
    socket.on('error', end);
    socket.bind(0, from.address, () => {
      socket.setBroadcast(true);
      for (const { address } of cards) {
        const hardware = Buffer.from(address.replaceAll(':', ''), 'hex');
        const signal = Buffer.concat([Buffer.alloc(6, 0xff), ...Array.from({ length: 16 }, () => hardware)]);
        for (const port of SIGNAL_PORTS) {
          socket.send(signal, port, broadcastOf(from.network), () => {
            open -= 1;
            if (open === 0) end();
          });
        }
      }
    });
  });
}

export interface KnownMachinesPort {
  readonly nodeId: string;
  readonly rows: GroupRows;
  readonly calls: GroupCalls;
  readonly time: Pick<GroupTime, 'toHere' | 'fromHere'>;
  isInGroup(): boolean;
  isMember(nodeId: string): boolean;
  nameOf(nodeId: string): string;
  /** When something came from that machine itself last, by the clock of this computer; 0 for never. */
  heardAt(nodeId: string): number;
  /** The machines that are linked with this one. */
  linked(): readonly string[];
  /** Those of them that would still have what they lead. */
  answering(): readonly string[];
  /** Whether all rows of that linked machine have come since it was linked. */
  isHeard(nodeId: string): boolean;
  /** Whether that machine is there and refuses this one, as the user has disconnected it there. */
  isRefusing(nodeId: string): boolean;
}

export class KnownMachines {
  /** The networks of this machine as of the last look at its cards. */
  private seenNetworks = '';
  private looks = 0;
  private isLooking = false;
  private readonly comers = new Set<(nodeId: string) => void>();
  private readonly hearers = new Set<(nodeId: string) => void>();
  private readonly watchers = new Set<() => void>();

  constructor(private readonly port: KnownMachinesPort) {
    port.calls.handle(PASS_CALL, (raw, _from, signal) => {
      const { to, name, params } = PassSchema.parse(raw);
      return port.calls.call(to, name, params, signal);
    });
    port.calls.handle(WAKE_CALL, (raw) => this.signal(WakeSchema.parse(raw).nodeId));
    port.calls.handle(THERE_CALL, async () => null);
  }

  /** Asks a linked machine whether it is there. Whoever looks after the links hears of any answer. */
  ask(nodeId: string): void {
    void this.port.calls.call(nodeId, THERE_CALL, {}).catch(() => {});
  }

  /** Tells the group how this machine can be turned on, when that is different from before. */
  async tellCards(): Promise<void> {
    if (!this.port.isInGroup() || this.isLooking) return;
    const now = JSON.stringify(ownNetworks(networkInterfaces()));
    this.looks = (this.looks + 1) % LOOKS_BETWEEN;
    if (now === this.seenNetworks && this.looks !== 0) return;
    this.isLooking = true;
    try {
      const cards = await readOwnCards(this.cardsOf(this.port.nodeId)?.cards ?? []);
      this.seenNetworks = now;
      if (this.port.isInGroup()) this.port.rows.put(CARDS_KIND, this.port.nodeId, cards);
    } finally {
      this.isLooking = false;
    }
  }

  cardsOf(nodeId: string): MachineCards | undefined {
    return MachineCardsSchema.safeParse(this.port.rows.get(CARDS_KIND, nodeId)?.value).data;
  }

  /** There is a link to that machine. */
  met(nodeId: string): void {
    this.tellLinks();
    for (const comer of [...this.comers]) comer(nodeId);
  }

  /** What that linked machine says of its links is as it is now. */
  heard(): void {
    this.tellWatchers();
  }

  /** Called when a machine is linked with this one again. Gives the way to stop. */
  onMet(listener: (nodeId: string) => void): () => void {
    this.comers.add(listener);
    return () => { this.comers.delete(listener); };
  }

  /** That machine says something over its link again after it had been silent for so long that it counted as one that can't be reached. */
  back(nodeId: string): void {
    this.tellLinks();
    for (const hearer of [...this.hearers]) hearer(nodeId);
  }

  /** Called then, before what it says is heard. Gives the way to stop. */
  onBack(listener: (nodeId: string) => void): () => void {
    this.hearers.add(listener);
    return () => { this.hearers.delete(listener); };
  }

  /** Called after a machine may have come on or gone off, also one that is only linked with another. Gives the way to stop. */
  onWays(listener: () => void): () => void {
    this.watchers.add(listener);
    const stopTaking = this.port.rows.onTaken(LINKS_KIND, listener);
    return () => {
      stopTaking();
      this.watchers.delete(listener);
    };
  }

  /** The link to that machine is lost. The others may hear of it later, or not have been there. */
  lost(nodeId: string): void {
    this.tellLinks(nodeId);
    const at = this.port.heardAt(nodeId);
    if (at <= (this.lastOnAt(nodeId, 0) ?? 0)) return;
    const seenAt = this.port.time.fromHere(at);
    this.port.rows.put(SEEN_KIND, nodeId, seenAt, seenAt);
  }

  /** When any machine of the group last heard of that one, as the clock of this computer has it; undefined when none ever has. */
  lastOnAt(nodeId: string, heardHere = this.port.heardAt(nodeId)): number | undefined {
    const told = this.port.rows.get(SEEN_KIND, nodeId);
    return Math.max(heardHere, told ? this.port.time.toHere(told.rev) : 0) || undefined;
  }

  /** The machine over which that one can be reached, itself when it is linked; undefined when there is no way. */
  wayTo(nodeId: string, linked = this.port.linked()): string | undefined {
    if (linked.includes(nodeId)) return nodeId;
    if (nodeId === this.port.nodeId || !this.port.isMember(nodeId)) return undefined;
    return linked.find((over) => {
      // What it said before it was linked again is of a time when others may still have been on.
      if (!this.port.isHeard(over)) return false;
      const theirs = this.port.rows.get(LINKS_KIND, over)?.value;
      return Array.isArray(theirs) && theirs.includes(nodeId);
    });
  }

  /** Whether that machine is on and can be reached, also over another one. */
  isOn(nodeId: string): boolean {
    return nodeId === this.port.nodeId || this.wayTo(nodeId) !== undefined;
  }

  /** The same, or it is on and refuses this one, as the user has disconnected it there. */
  isUp(nodeId: string): boolean {
    return this.isOn(nodeId) || this.port.isRefusing(nodeId);
  }

  /** The same, and nobody has taken over yet what it leads because it says nothing any more. */
  isAnswering(nodeId: string): boolean {
    return nodeId === this.port.nodeId || this.wayTo(nodeId, this.port.answering()) !== undefined;
  }

  /** Has that machine do something, also when it isn't linked with this one but with another, `over`. */
  call(nodeId: string, name: string, params: unknown, signal?: AbortSignal, over = this.wayTo(nodeId) ?? nodeId): Promise<unknown> {
    return over === nodeId ? this.port.calls.call(nodeId, name, params, signal)
      : this.port.calls.call(over, PASS_CALL, { to: nodeId, name, params }, signal, name);
  }

  /** Turns that machine on, and answers when it is there or doesn't come. */
  async wake(nodeId: string, signal?: AbortSignal): Promise<WakeAnswer> {
    if (this.isUp(nodeId)) return { is: 'on' };
    const why = this.whyNoWake(nodeId);
    if (why !== undefined) return { is: 'unreachable', why };
    const { promise: isThere, resolve: come } = Promise.withResolvers<void>();
    const comeIfOn = (): void => { if (this.isUp(nodeId)) come(); };
    const stopHearing = this.onMet(comeIfOn);
    const stopWatching = this.onWays(comeIfOn);
    signal?.addEventListener('abort', () => come(), { once: true });
    try {
      for (let left = COMES_WITHIN_MS; left > 0 && !this.isUp(nodeId) && !signal?.aborted; left -= SIGNAL_EVERY_MS) {
        void this.signal(nodeId).catch(() => {});
        for (const other of this.nearTo(nodeId)) void this.call(other, WAKE_CALL, { nodeId }, signal).catch(() => {});
        const { promise: isTime, resolve } = Promise.withResolvers<void>();
        const timer = setTimeout(resolve, SIGNAL_EVERY_MS);
        unrefTimer(timer);
        await Promise.race([isThere, isTime]);
        clearTimeout(timer);
      }
    } finally {
      stopHearing();
      stopWatching();
    }
    return { is: this.isUp(nodeId) ? 'on' : 'called' };
  }

  /** Why that machine can't be turned on over the network now, and what helps; undefined when it can. */
  whyNoWake(nodeId: string): string | undefined {
    const name = this.port.nameOf(nodeId);
    if (!this.port.isMember(nodeId)) return `${name} isn't in the group, so it can't be turned on from here.`;
    const known = this.cardsOf(nodeId);
    if (!known) return `${name} hasn't told yet how it can be turned on. It does so the next time it is on.`;
    const listening = this.listeningCards(nodeId);
    if (listening.length === 0) {
      const wired = known.cards.find(({ isWireless }) => !isWireless) ?? (known.system === 'mac' ? known.cards[0] : undefined);
      if (wired) return `${name} doesn't listen for the signal that turns it on. ${SWITCH_ON[known.system](name, wired.name)}`;
      return known.cards.length > 0
        ? `${name} is in the network over Wi-Fi only, and most computers can't be turned on that way. Connect it with a cable.`
        : `${name} has no network card that could turn it on.`;
    }
    const isNear = this.sharedWith(listening).length > 0 || this.nearTo(nodeId).length > 0;
    return isNear ? undefined : `None of your machines that are on is in the same network as ${name}.`;
  }

  /** The other machines that are on and in a network of that one. */
  private nearTo(nodeId: string): string[] {
    const networks = new Set(this.listeningCards(nodeId).flatMap((card) => card.networks));
    return this.port.rows.list(CARDS_KIND).map(({ id }) => id).filter((other) => (
      other !== nodeId && other !== this.port.nodeId && this.isOn(other)
        && this.cardsOf(other)?.cards.some((card) => card.networks.some((network) => networks.has(network)))
    ));
  }

  /** The cards that can turn that machine on. */
  private listeningCards(nodeId: string): NetworkCard[] {
    const known = this.cardsOf(nodeId);
    return (known?.cards ?? []).filter(({ listens, isWireless, networks }) => (
      networks.length > 0 && (listens ?? (!isWireless || known!.system === 'mac'))
    ));
  }

  /** The networks of this machine that one of these cards is in too. */
  private sharedWith(cards: readonly NetworkCard[]): OwnAddress[] {
    return ownNetworks().filter(({ network }) => cards.some(({ networks }) => networks.includes(network)));
  }

  /** Sends the signal from this machine, into each network it shares with that one. */
  private async signal(nodeId: string): Promise<void> {
    const cards = this.listeningCards(nodeId);
    await Promise.all(this.sharedWith(cards).map((from) => sendWakeSignal(from, cards.filter(({ networks }) => networks.includes(from.network)))));
  }

  /** To be called every few seconds: no event says that a linked machine has fallen silent. */
  noticeSilence(): void {
    if (this.port.isInGroup() && this.putLinks()) this.tellWatchers();
  }

  private tellWatchers(): void {
    for (const watcher of [...this.watchers]) watcher();
  }

  /** Tells the others which machines can be reached over this one. One that says nothing any more can't, though its link is still open. */
  private putLinks(lost?: string): boolean {
    return this.port.rows.put(LINKS_KIND, this.port.nodeId, this.port.answering().filter((nodeId) => nodeId !== lost).sort());
  }

  private tellLinks(lost?: string): void {
    if (!this.port.isInGroup()) return;
    this.putLinks(lost);
    // By then a lost link doesn't count any more.
    queueMicrotask(() => this.tellWatchers());
  }
}
