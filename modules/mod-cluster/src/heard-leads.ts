/**
 * When each of the other machines led the group, by its own words.
 *
 * One with an earlier version answers a chat only while it leads. It asks nobody and can't be asked, so what it does with
 * a message only shows in whether it led when the message came, and in the chat.
 */
import { z } from 'zod';
import { DEFAULT_ELECTION_TIMING, type ElectionMessage } from './election.ts';

/** What happens on two machines so close together may have come in the other order there: one of them may be busy. */
const CLOSE_MS = 1_000;
/** One that is told of by a third machine is heard of later. */
const CLOSE_OVER_MS = 2_500;
/** Nobody has the lead sooner after it was given up. */
const VACANT_MS = DEFAULT_ELECTION_TIMING.contestWindowMs;
/** Every machine says something three times as often. After a longer silence this one was asleep, or the other one was. */
const SILENCE_MS = DEFAULT_ELECTION_TIMING.peerTimeoutMs;
/** One that has begun anew may be linked and lead before it hears its chats. */
const BEGINS_MS = 10_000;
const KEPT_STRETCHES = 4;

/** `soon`: it is linked and says so within a few seconds. `away`: it was not there then, and has not been since. */
export type Led = 'yes' | 'no' | 'soon' | 'unknown' | 'away';

/** Whether a machine led at some time. When that is unknown, `near` tells whether its lead began or ended about then. */
export interface LeadAt {
  readonly led: Led;
  readonly near?: 'beginning' | 'end' | undefined;
}

/** When something has happened on another machine: not before `from`, and it was heard of here at `at`. */
export interface Moment {
  readonly from: number;
  readonly at: number;
}

/** The machine that took the lead when this one gave it up to end, when that was, and the number of that lead. */
export const LeftLeadSchema = z.object({ nodeId: z.string(), from: z.number(), at: z.number(), number: z.number() });
type LeftLead = z.infer<typeof LeftLeadSchema>;

/** A time in which another machine was linked and heard of. */
interface Stretch {
  readonly from: number;
  to?: number;
  /** The number of the lead that was known here before. Whoever takes the lead gets a higher one. */
  readonly numberBefore: number;
  /** The number that machine knew when the link began, if it has said so. */
  numberThere?: number;
  /** This machine led when the link began. */
  readonly isLedHere: boolean;
  /** Whether it led when this time began; undefined until it has said something. */
  ledAtFirst?: boolean;
  /** Each time that changed, the oldest first. */
  readonly changes: (Moment & { readonly leads: boolean })[];
  /** When something came from it last. */
  aliveAt: number;
  /** How far its clock seems to be behind this one: the least that anything from it has taken. */
  behind?: number;
  /** It has said that it ends. */
  isEnding?: boolean;
  /** It had this version then, and settled with the others which of them answers. */
  hasThisVersion?: boolean;
  /** Not linked itself, but told of by this one, which is linked with it. */
  readonly over?: string | undefined;
}

export class HeardLeads {
  private readonly stretches = new Map<string, Stretch[]>();
  private readonly numberAtStart: number;
  /** The number of the lead when each machine was heard of last. */
  private readonly numbersAtEnd = new Map<string, number>();
  /** This machine has given up the lead then, and nobody has taken it yet. */
  private givenUpAt: number | undefined;

  constructor(
    /** The highest number of the lead that is known here. */
    private readonly number: () => number,
    /** Whether this machine was asleep, and has not heard of that one since. */
    private readonly isUnheard: (nodeId: string) => boolean,
    private readonly leftLead: LeftLead | undefined,
  ) {
    this.numberAtStart = number();
  }

  givesUp(isGivenUp: boolean): void {
    this.givenUpAt = isGivenUp ? Date.now() : undefined;
  }

  /** Whether another machine may lead at that time without this one having heard of it, because this one has given up the lead. */
  mayBeTaken(time: number): boolean {
    return this.givenUpAt !== undefined && time >= this.givenUpAt + VACANT_MS - CLOSE_MS;
  }

  linked(nodeId: string, isLedHere: boolean): void {
    this.begin(nodeId, undefined, isLedHere);
  }

  isLinked(nodeId: string): boolean {
    const last = this.lastOf(nodeId);
    return last !== undefined && last.to === undefined && last.over === undefined;
  }

  lost(nodeId: string): void {
    const last = this.lastOf(nodeId);
    if (last && last.to === undefined) this.end(nodeId, last, Date.now());
  }

  /** A machine says once, at the beginning of a link, which number of the lead it knows. */
  saidNumber(nodeId: string, number: number): void {
    const last = this.lastOf(nodeId);
    if (last && last.ledAtFirst === undefined) last.numberThere = number;
  }

  /** That machine has this version, so that it doesn't matter here whether it leads. */
  hasThisVersion(nodeId: string): void {
    const last = this.lastOf(nodeId);
    if (last && last.to === undefined) last.hasThisVersion = true;
  }

  /** Whether that machine had this version at that time, before it went back to an earlier one. */
  hadThisVersion(nodeId: string, time: number): boolean {
    return (this.stretches.get(nodeId) ?? []).some((stretch) => (
      stretch.hasThisVersion === true && time >= stretch.from - CLOSE_MS && time <= (stretch.to ?? Infinity) + CLOSE_MS
    ));
  }

  /** Something has come from that machine, which it sent at `sentAt` by its own clock; with `message`, about its lead. */
  heard(nodeId: string, sentAt: number, message?: ElectionMessage): void {
    let last = this.lastOf(nodeId);
    if (!last || last.to !== undefined || last.over !== undefined) return;
    const at = Date.now();
    if (at - last.aliveAt > SILENCE_MS && !last.isEnding) {
      this.end(nodeId, last, last.aliveAt);
      last = this.begin(nodeId, undefined, false);
    }
    last.behind = Math.min(last.behind ?? Infinity, at - sentAt);
    last.aliveAt = at;
    if (!message) return;
    if (message.type === 'yield' && message.reason === 'shutdown') last.isEnding = true;
    const leads = message.type === 'announce' && message.state === 'holding';
    // Only one that led says that it gives the lead up. One that has just taken it has a new number; but when this machine
    // led too, that one has not taken the lead since, and only counts on so that its own holds.
    last.ledAtFirst ??= message.type === 'yield'
      || (leads && (last.isLedHere || (message.fencingToken ?? 0) <= (last.numberThere ?? last.numberBefore)));
    if (leads !== leadsNow(last)) last.changes.push({ from: sentAt + last.behind, at, leads });
  }

  /** What a machine that is linked with that one tells of it; `leads` is undefined while that is not known there. */
  told(nodeId: string, over: string, leads: boolean | undefined): void {
    let last = this.lastOf(nodeId);
    if (last && last.to === undefined && last.over === undefined) return;
    if (!last || last.to !== undefined || last.over !== over) last = this.begin(nodeId, over, false);
    if (leads === undefined) return;
    last.ledAtFirst ??= leads;
    const at = Date.now();
    if (leads !== leadsNow(last)) last.changes.push({ from: at, at, leads });
  }

  /** `over` tells nothing more of the machines it told of, apart from these. */
  toldNoMore(over: string, except: readonly string[] = []): void {
    for (const [nodeId, stretches] of this.stretches) if (stretches.at(-1)?.over === over && !except.includes(nodeId)) this.lost(nodeId);
  }

  /** What it says now; undefined when it has not said anything yet, or is not there. */
  isLeading(nodeId: string): boolean | undefined {
    const last = this.lastOf(nodeId);
    return last && last.to === undefined && !this.isOutdated(nodeId, last, Date.now()) ? leadsNow(last) : undefined;
  }

  /** When the machine that leads now has taken the lead. */
  tookLead(nodeId: string): Moment | undefined {
    return this.lastOf(nodeId)?.changes.at(-1);
  }

  /** Until when that machine may have led, if it doesn't now; undefined when it has not, as far as that is known here. */
  ledUntil(nodeId: string): number | undefined {
    for (const stretch of (this.stretches.get(nodeId) ?? []).toReversed()) {
      if (stretch.hasThisVersion) return undefined;
      const change = stretch.changes.at(-1);
      if (change && !change.leads) return change.at;
      if (leadsNow(stretch)) return stretch.to ?? Date.now();
      // It may have taken the lead without this machine, and lost it again.
      if (!hasNobodyTakenLeadBefore(stretch)) return stretch.from;
    }
    return undefined;
  }

  /**
   * Whether that machine led when the message came. With `since` the message came then, and that machine has fetched it
   * between the others; one that was started anew meanwhile had fetched it before and doesn't do so twice.
   */
  leadAt(nodeId: string, came: { readonly from: number; readonly to: number; readonly since?: number | undefined }): LeadAt {
    const { to, since = came.from } = came;
    const from = since >= came.from || this.hasGoneOn(nodeId, since) === 'yes' ? came.from : since;
    const isClose = (moment: Moment, margin = CLOSE_MS): boolean => moment.at >= from - margin && moment.from <= to + margin;
    const stretches = this.stretches.get(nodeId) ?? [];
    const index = stretches.findLastIndex((stretch) => stretch.from <= from);
    const lastIndex = stretches.findLastIndex((stretch) => stretch.from <= to);
    if (lastIndex !== index) {
      const first = this.leadAt(nodeId, { from, to: from });
      const last = this.leadAt(nodeId, { from: to, to });
      if (last.led === 'soon') return last;
      const hasChanged = first.led !== last.led || first.led === 'unknown'
        || stretches.slice(Math.max(index, 0), lastIndex + 1).some(({ changes }) => changes.some((change) => isClose(change)));
      if (hasChanged) return { led: 'unknown', near: last.near ?? (last.led === 'yes' ? 'beginning' : 'end') };
    }
    const during = stretches[index];
    if (during && (during.to === undefined || from <= during.to)) {
      if (during.hasThisVersion) return { led: 'no' };
      if (during.ledAtFirst === undefined) return { led: during.to === undefined ? 'soon' : 'unknown' };
      const change = during.changes.findLast((c) => isClose(c, during.over === undefined ? CLOSE_MS : CLOSE_OVER_MS));
      if (change) return { led: 'unknown', near: change.leads ? 'beginning' : 'end' };
      const led = during.changes.findLast((c) => c.at <= from)?.leads ?? during.ledAtFirst;
      if (during.to === undefined && ((!led && this.mayBeTaken(to)) || this.isOutdated(nodeId, during, to))) return { led: 'soon' };
      if (led && from - during.from < BEGINS_MS && hasBegunAnew(stretches[index - 1], during)) return { led: 'unknown', near: 'beginning' };
      return { led: yesOrNo(led) };
    }
    const next = stretches[index + 1];
    if (!next) return { led: 'away' };
    if (next.ledAtFirst === undefined) return { led: next.to === undefined ? 'soon' : 'unknown' };
    if (!hasNobodyTakenLeadBefore(next)) return { led: 'unknown', near: next.ledAtFirst ? 'beginning' : 'end' };
    const { leftLead } = this;
    if (next.ledAtFirst && leftLead?.nodeId === nodeId && leftLead.number === next.numberBefore) {
      return isClose(leftLead) ? { led: 'unknown', near: 'beginning' } : { led: yesOrNo(from > leftLead.at) };
    }
    // Whoever had the lead has kept it.
    return { led: yesOrNo(next.ledAtFirst) };
  }

  /** Whether a machine that led at that time still runs as it did then, so that it goes on with what it has begun. */
  hasGoneOn(nodeId: string, time: number): 'yes' | 'no' | 'soon' | 'unknown' {
    const stretches = this.stretches.get(nodeId) ?? [];
    const first = Math.max(0, stretches.findIndex((stretch) => stretch.to === undefined || stretch.to >= time));
    for (const [index, stretch] of stretches.slice(first).entries()) {
      if (index > 0) {
        if (stretch.ledAtFirst === undefined) {
          if (stretch.to === undefined) return 'soon';
          continue;
        }
        if (!leadsNow(stretches[first + index - 1]!)) return 'unknown';
        if (!stretch.ledAtFirst || !hasNobodyTakenLeadBefore(stretch)) return 'no';
      }
      // It may still bring something to an end until its link is gone.
      if (stretch.isEnding) return stretch.to === undefined ? 'soon' : 'no';
      if (stretch.to === undefined) return 'yes';
    }
    return 'no';
  }

  /** Whether another machine may have taken the lead before that time while this one was asleep. */
  private isOutdated(nodeId: string, { aliveAt, over }: Stretch, time: number): boolean {
    return over === undefined && time - aliveAt > SILENCE_MS && this.isUnheard(nodeId);
  }

  private lastOf(nodeId: string): Stretch | undefined {
    return this.stretches.get(nodeId)?.at(-1);
  }

  private begin(nodeId: string, over: string | undefined, isLedHere: boolean): Stretch {
    this.lost(nodeId);
    const now = Date.now();
    const before = this.stretches.get(nodeId) ?? [];
    const numberBefore = this.numbersAtEnd.get(nodeId) ?? this.numberAtStart;
    const stretch: Stretch = { from: now, aliveAt: now, numberBefore, isLedHere, changes: [], over };
    this.stretches.set(nodeId, [...before.slice(1 - KEPT_STRETCHES), stretch]);
    return stretch;
  }

  private end(nodeId: string, stretch: Stretch, at: number): void {
    stretch.to = at;
    this.numbersAtEnd.set(nodeId, this.number());
  }
}

const yesOrNo = (led: boolean): 'yes' | 'no' => (led ? 'yes' : 'no');

function leadsNow({ changes, ledAtFirst }: Stretch): boolean | undefined {
  return changes.at(-1)?.leads ?? ledAtFirst;
}

/** Whether the lead stayed where it was in the time before this one. */
function hasNobodyTakenLeadBefore({ numberBefore, numberThere, ledAtFirst }: Stretch): boolean {
  // One that leads with the known number has said it by that.
  return numberThere === undefined ? ledAtFirst === true : numberThere === numberBefore;
}

/** Whether that machine was started anew between these two times. One that led and goes on still leads. */
function hasBegunAnew(before: Stretch | undefined, { ledAtFirst }: Stretch): boolean {
  return before !== undefined && (before.isEnding === true || (leadsNow(before) === true && ledAtFirst === false));
}
