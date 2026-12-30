/**
 * Carries what changes on one machine to all others of the group at once, and to one that was off what it missed. Each
 * machine keeps how far it has taken what another one has. The next part goes when the one before has been taken, so
 * nothing is lost with a link, and what came twice changes nothing.
 */
import type { Database } from 'bun:sqlite';
import { AssistantChangeSchema, unrefTimer, type AssistantChange, type AssistantCopy } from '@goodvibes/contracts';
import { z } from 'zod';
import { DEFAULT_ELECTION_TIMING } from './election.ts';

/** A machine that is on has said by then that it has something. */
const ANSWERS_WITHIN_MS = DEFAULT_ELECTION_TIMING.contestWindowMs;
/** About so much goes in one message. */
const PART_BYTES = 512 * 1024;
/** The first thing a machine sends is how far it is. */
const SPEAKS_WITHIN_MS = 10_000;
/** What couldn't be stored, for example because the disk was full, is asked for again. */
const AGAIN_MS = 30_000;
const LOOKS_AGAIN_MS = 1_000;

const CopyFrameSchema = z.discriminatedUnion('what', [
  /** How far that machine has what this one has; without a cursor it has nothing yet. */
  z.object({ what: z.literal('have'), source: z.string().min(1), cursor: z.string().optional() }),
  /** `isAll`: nothing else waits to go there. */
  z.object({
    what: z.literal('changes'), source: z.string().min(1), changes: z.array(AssistantChangeSchema), cursor: z.string(), isAll: z.boolean(),
  }),
  z.object({ what: z.literal('taken'), source: z.string().min(1), cursor: z.string() }),
  /** That machine has nothing of the kind, such as one where the assistant is switched off. */
  z.object({ what: z.literal('none'), source: z.string().min(1) }),
]);
type CopyMessage = z.infer<typeof CopyFrameSchema>;
export type GroupCopyFrame = CopyMessage & { readonly kind: 'group.copy' };

export interface CopyLink {
  linked(): readonly string[];
  /** Fails when there is no way to that machine. */
  send(frame: GroupCopyFrame, nodeId: string): void;
}

/** What goes to one machine from one source, once that machine has said how far it is. */
interface Outgoing {
  cursor: string | undefined;
  /** The part that is on its way. */
  waitsFor: string | undefined;
  /** The last part went there, or is on its way. */
  hasTold: boolean;
  isDone: boolean;
  /** The number of the part that is on its way, when it is the last one. */
  last: number | undefined;
  /** The number of the last part that arrived there and had all that was here when it was made. */
  arrived: number;
}

const rowKey = ({ kind, id }: Pick<AssistantChange, 'kind' | 'id'>): string => `${kind}\0${id}`;
const stateOf = ({ rev, origin }: Pick<AssistantChange, 'rev' | 'origin'>): string => `${rev} ${origin}`;

export class GroupCopies {
  private readonly sources = new Map<string, { readonly source: AssistantCopy; readonly stop: () => void }>();
  private readonly outgoing = new Map<string, Outgoing>();
  /** What a machine is known to have because it has just come from there. */
  private readonly cameFrom = new Map<string, Map<string, string>>();
  /** The machines all of which was taken here, by source. */
  private readonly takenAll = new Set<string>();
  /** The machines that have nothing of a source, by source. */
  private readonly lacks = new Set<string>();
  /** The machines that were linked just now and haven't said anything yet, with when. */
  private readonly silentSince = new Map<string, number>();
  private readonly waiting = new Set<() => void>();
  private link: CopyLink | undefined;
  /** How many parts were made so far. */
  private parts = 0;

  constructor(private readonly db: Database, private readonly failed: (err: unknown) => void) {}

  /** There is a way to the other machines. */
  connect(link: CopyLink): void {
    this.link = link;
    for (const nodeId of link.linked()) this.met(nodeId);
  }

  disconnect(): void {
    this.link = undefined;
    this.outgoing.clear();
    this.cameFrom.clear();
    this.takenAll.clear();
    this.lacks.clear();
    this.silentSince.clear();
    this.settle();
  }

  /** From now on the other machines get what this source has, and it takes what they have. Gives the way to stop. */
  add(name: string, source: AssistantCopy): () => void {
    this.sources.get(name)?.stop();
    const stopHearing = source.onChange(() => this.goOnSoon(name));
    const stop = (): void => {
      if (this.sources.get(name)?.source !== source) return;
      stopHearing();
      this.sources.delete(name);
      for (const key of [...this.outgoing.keys(), ...this.takenAll]) {
        if (!key.startsWith(`${name}\0`)) continue;
        this.outgoing.delete(key);
        this.takenAll.delete(key);
      }
      for (const nodeId of this.link?.linked() ?? []) this.send({ kind: 'group.copy', what: 'none', source: name }, nodeId);
      this.settle();
    };
    this.sources.set(name, { source, stop });
    for (const nodeId of this.link?.linked() ?? []) this.ask(name, nodeId);
    return stop;
  }

  met(nodeId: string): void {
    // What it has said may have come before this.
    if (![...this.outgoing.keys(), ...this.lacks].some((key) => key.endsWith(`\0${nodeId}`))) this.silentSince.set(nodeId, performance.now());
    for (const name of this.sources.keys()) this.ask(name, nodeId);
  }

  lost(nodeId: string): void {
    this.silentSince.delete(nodeId);
    for (const kept of [this.outgoing, this.takenAll, this.cameFrom, this.lacks]) {
      for (const key of [...kept.keys()]) if (key.endsWith(`\0${nodeId}`)) kept.delete(key);
    }
    this.settle();
  }

  /** That machine left the group. Should it come back, it gets all from the beginning. */
  forget(nodeId: string): void {
    this.lost(nodeId);
    this.db.query('DELETE FROM mod_cluster_copied WHERE node_id = ?').run(nodeId);
  }

  /** Whether each linked machine that has this too has been heard to the end. */
  hasAll(name: string): boolean {
    return (this.link?.linked() ?? []).every((nodeId) => {
      const key = `${name}\0${nodeId}`;
      if (this.takenAll.has(key) || this.lacks.has(key)) return true;
      const silentSince = this.silentSince.get(nodeId);
      // One that says nothing at all has an earlier version, which knows nothing of this.
      return silentSince !== undefined && performance.now() - silentSince > SPEAKS_WITHIN_MS;
    });
  }

  /** Whether that linked machine takes what this one has of the source. */
  isTakenBy(name: string, nodeId: string): boolean {
    return this.outgoing.has(`${name}\0${nodeId}`);
  }

  /** Settles when these linked machines have what is here, or their links are lost. Without `among` all of them. */
  async untilTaken(name: string, among?: () => readonly string[]): Promise<void> {
    const isBehind = (): boolean => {
      const these = among?.();
      return [...this.outgoing].some(([key, to]) => key.startsWith(`${name}\0`) && !to.isDone && (these?.includes(key.slice(name.length + 1)) ?? true));
    };
    // Nothing says when one of them stops being among them.
    while (isBehind()) await this.settled(among ? LOOKS_AGAIN_MS : undefined);
  }

  /** Settles when this linked machine has what is here right now, however much changes meanwhile, or its link is lost. */
  async untilHasThis(name: string, nodeId: string): Promise<void> {
    const key = `${name}\0${nodeId}`;
    const { parts } = this;
    for (let to = this.outgoing.get(key); to && !to.isDone && to.arrived <= parts; to = this.outgoing.get(key)) await this.settled();
  }

  /** Until something has come of what is on its way, or so long. */
  private settled(withinMs?: number): Promise<void> {
    return new Promise((resolve) => {
      const settle = (): void => {
        clearTimeout(timer);
        this.waiting.delete(settle);
        resolve();
      };
      const timer = withinMs === undefined ? undefined : setTimeout(settle, withinMs);
      if (timer) unrefTimer(timer);
      this.waiting.add(settle);
    });
  }

  /**
   * Settles when the linked machines that had everything until now have what is new too, or their links are lost. One that
   * says nothing, as a computer that sleeps, is waited for only once, and then not before it has answered again.
   */
  async untilFollowed(name: string): Promise<void> {
    const until = performance.now() + ANSWERS_WITHIN_MS;
    for (;;) {
      const behind = [...this.outgoing].filter(([key, to]) => key.startsWith(`${name}\0`) && to.hasTold && !to.isDone);
      if (behind.length === 0) return;
      const leftMs = until - performance.now();
      if (leftMs <= 0) {
        for (const [, to] of behind) to.hasTold = false;
        return;
      }
      await this.settled(leftMs);
    }
  }

  /** Whether all that this linked machine has of the source was taken here since it was linked. */
  isHeard(name: string, nodeId: string): boolean {
    return this.takenAll.has(`${name}\0${nodeId}`);
  }

  /** Settles when that is so, or that machine has nothing of it, or its link is lost. */
  async untilHeard(name: string, nodeId: string): Promise<void> {
    while (this.link?.linked().includes(nodeId) && !this.isHeard(name, nodeId) && !this.lacks.has(`${name}\0${nodeId}`)) {
      await new Promise<void>((resolve) => { this.waiting.add(resolve); });
    }
  }

  receive(senderId: string, raw: unknown): void {
    const read = CopyFrameSchema.safeParse(raw);
    if (!read.success) return;
    const message = read.data;
    if (!this.link?.linked().includes(senderId)) return;
    this.silentSince.delete(senderId);
    const key = `${message.source}\0${senderId}`;
    if (message.what === 'none') {
      this.lacks.add(key);
      this.outgoing.delete(key);
      this.takenAll.delete(key);
      this.settle();
      return;
    }
    const source = this.sources.get(message.source)?.source;
    if (!source) {
      if (message.what === 'have') this.send({ kind: 'group.copy', what: 'none', source: message.source }, senderId);
      return;
    }
    if (message.what === 'have') {
      // It has just been switched on there.
      if (this.lacks.delete(key)) this.ask(message.source, senderId);
      this.outgoing.set(key, { cursor: message.cursor, waitsFor: undefined, hasTold: false, isDone: false, last: undefined, arrived: 0 });
      this.goOn(message.source, senderId);
      return;
    }
    if (message.what === 'taken') {
      const to = this.outgoing.get(key);
      if (!to || to.waitsFor !== message.cursor) return;
      to.waitsFor = undefined;
      to.cursor = message.cursor;
      if (to.last !== undefined) {
        to.arrived = to.last;
        this.settle();
      }
      this.goOn(message.source, senderId);
      return;
    }
    try {
      this.take(source, key, senderId, message);
    } catch (err) {
      this.failed(err);
      unrefTimer(setTimeout(() => {
        // It says anew how far it is, and is sent the same part again.
        if (this.sources.get(message.source)?.source === source && this.link?.linked().includes(senderId)) this.ask(message.source, senderId);
      }, AGAIN_MS));
    }
  }

  private take(source: AssistantCopy, key: string, senderId: string, { source: name, changes, cursor, isAll }: Extract<CopyMessage, { readonly what: 'changes' }>): void {
    const known = this.cameFrom.get(key) ?? new Map<string, string>();
    this.cameFrom.set(key, known);
    for (const change of changes) known.set(rowKey(change), stateOf(change));
    source.take(changes);
    this.db.query('INSERT OR REPLACE INTO mod_cluster_copied (source, node_id, cursor) VALUES (?, ?, ?)').run(name, senderId, cursor);
    if (isAll) this.takenAll.add(key);
    this.send({ kind: 'group.copy', what: 'taken', source: name, cursor }, senderId);
    this.settle();
  }

  private ask(name: string, nodeId: string): void {
    const known = this.db.query<{ cursor: string }, [string, string]>('SELECT cursor FROM mod_cluster_copied WHERE source = ? AND node_id = ?').get(name, nodeId);
    this.send({ kind: 'group.copy', what: 'have', source: name, ...(known ? { cursor: known.cursor } : {}) }, nodeId);
  }

  private goOnSoon(name: string): void {
    for (const [key, to] of this.outgoing) if (key.startsWith(`${name}\0`)) to.isDone = false;
    // What changes in one go goes together.
    queueMicrotask(() => { for (const nodeId of this.link?.linked() ?? []) this.goOn(name, nodeId); });
  }

  private goOn(name: string, nodeId: string): void {
    const key = `${name}\0${nodeId}`;
    const to = this.outgoing.get(key);
    const source = this.sources.get(name)?.source;
    if (!to || !source || to.waitsFor !== undefined) return;
    try {
      const { changes, cursor, isAll } = source.changesSince(to.cursor, PART_BYTES);
      const known = this.cameFrom.get(key);
      const going = changes.flatMap((change) => {
        const row = rowKey(change);
        const isKnown = known?.get(row) === stateOf(change);
        known?.delete(row);
        return isKnown ? [] : change;
      });
      if (going.length === 0 && (to.hasTold || !isAll)) {
        to.cursor = cursor;
        if (isAll) {
          to.isDone = true;
          this.settle();
        } else {
          setTimeout(() => this.goOn(name, nodeId), 0);
        }
        return;
      }
      this.parts += 1;
      to.last = isAll ? this.parts : undefined;
      to.waitsFor = cursor;
      to.hasTold = isAll;
      this.send({ kind: 'group.copy', what: 'changes', source: name, changes: going, cursor, isAll }, nodeId);
    } catch (err) {
      this.failed(err);
    }
  }

  private send(frame: GroupCopyFrame, nodeId: string): void {
    try {
      this.link?.send(frame, nodeId);
    } catch {
      // The link was lost. With the next one that machine says again how far it is.
    }
  }

  private settle(): void {
    const waiting = [...this.waiting];
    this.waiting.clear();
    for (const done of waiting) done();
  }
}
