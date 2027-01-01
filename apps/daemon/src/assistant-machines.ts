/**
 * Which of the user's machines the assistant works on. The machines of a group elect one, and its main machine has it
 * whenever that one is on. One that has the program or the provider of its chat goes before one that hasn't, unless the
 * user has chosen the other. It goes from one to the other at once when that one has everything. What goes on in its chat
 * by then goes on to its end where it is, and the chat follows after that. Two that can't see each other may both have the
 * assistant. When they meet again, one of them keeps it, and what both did becomes one. So one that was asleep or had lost
 * sight of another begins nothing before it has asked the others whether it still has it.
 */
import {
  ASSISTANT_CALLS,
  AssistantChangeSchema,
  ChangeMarkSchema,
  RefusedError,
  STOPPED_CODE,
  StoppedError,
  computerTimeZone,
  notAskedNow,
  unrefTimer,
  type AssistantMachines,
  type AssistantPart,
  type ChangeMark,
  type HandedOff,
  type KnownProject,
  type RefusalCode,
  type RpcOutcome,
  type StartAssistant,
  type StateOfLook,
  type WakeAnswer,
} from '@goodvibes/contracts';
import type { ClusterService } from '@goodvibes/mod-cluster';
import { regularJob } from '@goodvibes/sandbox';
import { z } from 'zod';
import { ARRIVED_CALL } from './assistant-channels.ts';
import { answeredCard } from './assistant-chat-calls.ts';
import { asCaller, limitedCaller, LimitedCallerSchema } from './caller-limits.ts';
import { machineName } from './mesh-request-client.ts';
import type { OwnChoices } from './machine-local-settings.ts';
import { messageIn, type PassedMessage, type PassedMessages } from './assistant-message-relay.ts';

/** What is copied, and the call that is passed on, under these names. */
const COPY = 'assistant';
const FILES = 'assistant.files';
const PASSED_CALL = 'assistant';
const LOOK_CALL = 'assistant.look';
const STOP_CALL = 'assistant.stop';
/** Asks a machine whether it has the assistant, and to give all that it has of it. */
const STAND_CALL = 'assistant.stand';
const GIVE_CALL = 'assistant.give';
const PLACE_KIND = 'machine.assistant';
/** No event says that a machine has fallen silent, or that its time to come back is over. */
const LOOKS_EVERY_MS = 2_000;
/** Over a link that has held through a sleep it answers at once. After that the link is taken for dead, and a new one is tried. */
const LINK_ANSWERS_MS = 1_000;
/** A machine that is at a look says by itself when that has ended. It is only asked again in case it has forgotten it. */
const ASKS_AGAIN_MS = 60_000;
/** One that is off for months takes part in none of what the first of them say, so they may go. */
const MAX_TAKEN_OVER = 100;

const LookSchema = z.object({ lookId: z.string().min(1) });
const StateOfLookSchema = z.enum(['works', 'waits', 'gone']);
const StopSchema = z.object({ turnId: z.string().min(1).optional() });

/** What each machine tells the others, for those that hear of it only over a third one, or when it is off. */
const PlaceSchema = z.object({
  isHere: z.boolean(),
  /** Where its chat is at work as far as this machine is concerned. While it is `going`, the others don't have all of it yet. Missing when that is so where the assistant is. */
  chat: z.enum(['here', 'going', 'elsewhere']).optional(),
  /** What the machine is called in the changes of the assistant. */
  origin: z.string().optional(),
  /** GoodVibes has ended there, and nothing goes on any more. */
  isOff: z.boolean().optional(),
  /** It goes before the one that still has the assistant, and has all it needs. */
  isWaiting: z.boolean(),
  /** It has the outside program of the assistant's chat, or the provider of its model. */
  canAnswer: z.boolean().optional(),
  /** GoodVibes was stopped there in the middle of what the assistant was at. */
  isCutOff: z.boolean().optional(),
  /** The time zone of that computer. */
  zone: z.string().optional(),
  /** The replies, messages and cards it has gone on with, as the machine that was at them couldn't be reached. They stay here until all others have them in `left`. */
  tookOver: z.array(z.string()).optional(),
  /** The entries of the work that was handed off in these before, waits for a machine, and was known to this one. */
  knew: z.array(z.string()).optional(),
  /** Those of `tookOver` that it has brought to their end. */
  done: z.array(z.string()).optional(),
  /** Those that others have taken over, and that this one is at no more. */
  left: z.array(z.string()).optional(),
});
type Place = z.infer<typeof PlaceSchema>;
type OtherPlace = Place & { readonly nodeId: string };
/** Whether that machine is at work in the chat, or hasn't given all of it to the others yet. */
const hasItsChat = ({ isHere, chat }: Place): boolean => (chat === undefined ? isHere : chat !== 'elsewhere');
const isAtChat = ({ isHere, chat }: Place): boolean => (chat === undefined ? isHere : chat === 'here');

/** What two machines that may both have the assistant tell each other. Both settle by it which of them keeps it, and come to the same. */
const StandSchema = z.object({
  nodeId: z.string().min(1),
  version: z.string().min(1),
  isHere: z.boolean(),
  /** False as long as it asks the others itself. */
  isSure: z.boolean(),
  canAnswer: z.boolean(),
  /** The settings with the main machine, as they stand there. */
  settings: AssistantChangeSchema.optional(),
  /** The machines that are linked with it. */
  sees: z.array(z.string()),
});
type Stand = z.infer<typeof StandSchema>;

/** What another machine has said last about a look it is at. */
interface AskedLook {
  readonly nodeId: string;
  readonly lookId: string;
  state: StateOfLook;
  askedAt: number;
  isAsking: boolean;
  /** Somebody wanted to know it since. */
  isRead: boolean;
}

/** A call that another machine does. */
export const PassedSchema = z.object({
  method: z.string().min(1),
  params: z.unknown(),
  /** Missing when it is made with all rights. */
  caller: LimitedCallerSchema.optional(),
  /** Another machine had it before and couldn't be reached any more, and may have done it all the same. */
  isAgain: z.boolean().optional(),
});
/** What came of it there. */
export const DoneSchema = z.object({
  /** It has gone on to another machine meanwhile. */
  isNotHere: z.boolean().optional(),
  /** What it has changed in the chat, the list and the settings. */
  changed: z.array(ChangeMarkSchema).optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
});
type Done = z.infer<typeof DoneSchema>;

export interface AssistantMachinesPort {
  /** The id of this machine, also outside of a group. */
  nodeId(): string;
  invoke(method: string, params: unknown): Promise<RpcOutcome>;
  /** Whether a call changes the chat of the assistant, or answers something it has asked in it. */
  isForChat(method: string, params: unknown): boolean;
  /** Settles once it is clear whether this machine is linked with others. */
  whenStarted(): Promise<void>;
  isEnding(): boolean;
  projects(): Promise<readonly KnownProject[]>;
  readonly ownChoices: Pick<OwnChoices, 'ofAssistant' | 'keepOfAssistant'>;
  readonly passed: PassedMessages;
  /** Says in the chat that a message which was taken for sent isn't. */
  tellNotSent(message: PassedMessage, why: string): void;
}

export const asDone = (outcome: RpcOutcome): Done => (
  outcome.ok ? { result: outcome.result } : { error: { code: outcome.code, message: outcome.message } });

export function resultOf({ result, error }: Done): unknown {
  if (!error) return result;
  if (error.code === STOPPED_CODE) throw new StoppedError(error.message);
  throw new RefusedError(error.code as RefusalCode, error.message);
}

/** These say how something is to be from now on, so that it is the same when they are done once more. */
const MAY_COME_TWICE: ReadonlySet<string> = new Set([
  ASSISTANT_CALLS.change, ASSISTANT_CALLS.setPicture, ASSISTANT_CALLS.markRead, ASSISTANT_CALLS.setItemState,
  'session.update', 'session.setOverrides', 'session.tightenCeiling', 'autonomy.set', 'permissions.setMode', 'exposure.clear',
  'queue.edit', 'queue.delete', 'turn.cancel',
]);

const lostDuring = (svc: ClusterService, nodeId: string): Error => (
  new Error(`The link to ${machineName(svc, nodeId)} was lost while this was done there. Look whether it was, and try again if not.`));

export class GroupAssistant implements AssistantMachines {
  private svc: ClusterService | undefined;
  private part: AssistantPart | undefined;
  /** `unclear`: nobody has said yet which machine has it. */
  private place: 'here' | 'elsewhere' | 'unclear' = 'unclear';
  private hadChat = false;
  /** Its chat is at work on this machine. It stays that for as long as something goes on in it here, also when the assistant has gone. */
  private hasChat = false;
  /** Until the others have all of the chat that was at work here. */
  private chatGoes: Promise<void> | undefined;
  /** Ends the wait for what goes on in the chat here. */
  private stopResting: (() => void) | undefined;
  /** What was told of all this last. */
  private noticed = '';
  /** What the others of the group read of this machine is not what it is, as that couldn't be stored. */
  private isUntold = false;
  /** Machines that were tried once more and couldn't be reached. */
  private readonly tried = new Set<string>();
  /** The lost machines whose part in the chat has ended here. */
  private readonly ended = new Set<string>();
  private readonly looks = new Map<string, AskedLook>();
  private isOff = false;
  /** GoodVibes was stopped here in the middle of what the assistant was at. */
  private isCutOff = false;
  /** Undefined until it was looked at once. */
  private canAnswer: boolean | undefined;
  private isChecking = false;
  private leaving: Promise<void> | undefined;
  /** The election has another machine take it, or GoodVibes ends here. */
  private goesForSure = false;
  /** Ends the wait for the files while the assistant is to go. */
  private goNow: (() => void) | undefined;
  private stopCopying: (() => void) | undefined;
  private readonly stops: (() => void)[] = [];
  private readonly movers = new Set<() => void>();
  private readonly comers = new Set<(machine: { readonly nodeId: string; readonly name: string }) => void>();
  /** Those who wait until it is clear where the assistant is. */
  private readonly lookers = new Set<() => void>();
  /** Those who wait until something of another machine is here too. */
  private readonly takers = new Set<() => void>();
  private hasSentKept = false;
  /** While the others are asked whether this machine still has the assistant. */
  private doubt: Promise<void> | undefined;
  /** How often this machine was asleep when they were asked last. */
  private sleeps = 0;
  private isTakingAgain = false;

  constructor(private readonly port: AssistantMachinesPort) {
    void port.whenStarted().then(() => { if (!this.svc && this.place === 'unclear') this.move('here'); });
  }

  private get own(): string {
    return this.port.nodeId();
  }

  // ---------------------------------------------------------------------------
  // What the assistant and the group say of themselves
  // ---------------------------------------------------------------------------

  setPart(part: AssistantPart | undefined): void {
    this.stopCopying?.();
    this.stopCopying = undefined;
    this.goNow?.();
    this.stopResting?.();
    this.stopResting = undefined;
    this.part = part;
    this.hadChat = part?.chat() !== undefined;
    this.startCopying();
    this.tell();
    void this.checkAbility();
    if (!this.hadChat || this.hasSentKept) return;
    this.hasSentKept = true;
    void this.sendKept();
  }

  connect(svc: ClusterService | null): void {
    for (const stop of this.stops.splice(0)) stop();
    this.stopCopying?.();
    this.stopCopying = undefined;
    const hadLink = this.svc !== undefined;
    this.svc = svc ?? undefined;
    this.doubt = undefined;
    this.goNow?.();
    if (!svc) {
      // The link was switched off, so the other machines are out of sight.
      if (hadLink && !this.port.isEnding()) this.move('here');
      return;
    }
    svc.shareAssistant({
      rules: {
        claimOf: (nodeId) => this.claimOf(svc, nodeId),
        isAble: () => this.part?.chat() !== undefined && !this.hasToLeave(svc),
        isReady: () => this.isReady(svc),
        isFree: () => this.isFree(svc),
        isAlone: () => svc.connectedPeerIds().length === 0,
      },
      start: async () => {
        await this.makeSure(svc);
        this.take(svc);
      },
      stop: () => this.leave(svc),
    });
    const { group, known, calls, copies } = svc;
    const noticeMembers = (): void => { void this.noticeMembers(svc); };
    svc.onMembers.add(noticeMembers);
    this.sleeps = svc.timesAsleep();
    const beat = setInterval(() => this.placeChat(), LOOKS_EVERY_MS);
    unrefTimer(beat);
    /** Each of the two may have taken the other one for off, and the assistant with it. */
    const met = (nodeId: string): void => {
      this.tried.delete(nodeId);
      this.ended.delete(nodeId);
      this.askWhoHasIt(svc);
      this.placeChat();
    };
    this.stops.push(
      () => { svc.onMembers.delete(noticeMembers); },
      () => clearInterval(beat),
      calls.handle(PASSED_CALL, (raw, _from, signal) => this.doPassed(PassedSchema.parse(raw), signal)),
      calls.handle(LOOK_CALL, (raw) => Promise.resolve(this.part?.stateOfLook(LookSchema.parse(raw).lookId) ?? 'gone')),
      calls.handle(STOP_CALL, async (raw) => await this.part?.stop(StopSchema.parse(raw).turnId) ?? false),
      calls.handle(STAND_CALL, async (raw) => {
        this.settleWith(svc, StandSchema.parse(raw));
        return this.ownStand(svc);
      }),
      calls.handle(GIVE_CALL, async (_raw, nodeId) => {
        this.part?.copy.place();
        await Promise.all([copies.untilHasThis(COPY, nodeId), copies.untilHasThis('group', nodeId)]);
      }),
      known.onMet((nodeId) => {
        met(nodeId);
        for (const listener of [...this.comers]) listener({ nodeId, name: machineName(svc, nodeId) });
      }),
      known.onBack(met),
      // Who has it may just have been said.
      group.onEnvelope(({ kind }) => {
        if (kind !== 'election') return;
        queueMicrotask(() => this.noticeHolder(svc));
        void this.checkAbility();
      }),
      svc.rows.onTaken(PLACE_KIND, () => {
        // Another machine that has it already goes on at once with what this one gives it.
        if (this.goNow && this.holder(svc) !== undefined) this.goNow();
        this.placeChat();
      }),
      known.onWays(() => this.placeChat()),
      svc.clocks.onChange(() => this.part?.noteClock()),
    );
    this.startCopying();
    if (!this.isInGroup(svc) && this.place === 'unclear') this.move('here');
    this.tell();
    this.tried.clear();
    // The links are opened right after this.
    queueMicrotask(() => { if (this.svc === svc) this.lookForOthers(svc); });
  }

  /** The chat, the list, the settings and the files go to the other machines, and come from them. */
  private startCopying(): void {
    const { svc, part } = this;
    if (!svc || !part) return;
    const stopFiles = svc.copies.add(FILES, part.files);
    const stopRest = svc.copies.add(COPY, {
      changesSince: (cursor, maxBytes) => part.copy.changesSince(cursor, maxBytes),
      onChange: (listener) => part.copy.onChange(listener),
      take: (changes) => {
        const before = this.hadChat || part.chat() !== undefined ? undefined : { place: this.place, hasChat: this.hasChat };
        if (before) {
          // Should another machine have set it up, it works there.
          this.hadChat = true;
          this.place = 'unclear';
          this.hasChat = false;
        }
        part.copy.take(changes);
        for (const taker of [...this.takers]) taker();
        if (before && part.chat() === undefined) {
          this.hadChat = false;
          this.place = before.place;
          this.hasChat = before.hasChat;
        }
        this.notice();
      },
    });
    this.stopCopying = () => {
      stopFiles();
      stopRest();
    };
  }

  private isInGroup(svc: ClusterService): boolean {
    return svc.group.isInGroup();
  }

  // ---------------------------------------------------------------------------
  // The election
  // ---------------------------------------------------------------------------

  /** The main machine that the user has chosen goes first, then those that can answer, and among equal ones the main machine. */
  private claimOf(svc: ClusterService, nodeId: string, canAnswer = this.canAnswerOn(svc, nodeId)): number {
    const isMain = nodeId === this.part?.mainMachine();
    return (isMain && this.part?.isMainChosen() ? 4 : 0) + (canAnswer ? 2 : 0) + (isMain ? 1 : 0);
  }

  private canAnswerOn(svc: ClusterService, nodeId: string): boolean {
    return (nodeId === this.own ? this.canAnswer : undefined) ?? this.placeOf(svc, nodeId)?.canAnswer ?? false;
  }

  /** Nothing says when the program of its chat is installed here or removed, so it is looked at with each round of the election. */
  private async checkAbility(): Promise<void> {
    const { part } = this;
    if (!part || this.isChecking) return;
    this.isChecking = true;
    try {
      const canAnswer = await part.canAnswer();
      if (this.part !== part || this.port.isEnding()) return;
      // This computer may also have been taken to another time zone.
      if (canAnswer === this.canAnswer && this.placeOf(this.svc, this.own)?.zone === computerTimeZone()) return;
      this.canAnswer = canAnswer;
      this.tell();
    } catch (err) {
      console.warn('[goodvibes-daemon] It could not be seen whether the assistant can answer on this machine:', err);
    } finally {
      this.isChecking = false;
    }
  }

  /** This machine has begun, or was asleep, and doesn't know yet of each other one whether it is there. */
  private isLooking(svc: ClusterService): boolean {
    return svc.isLookingForPeers() && svc.otherMemberIds().some((nodeId) => svc.mayPeerConnect(nodeId) && !this.tried.has(nodeId));
  }

  private isReady(svc: ClusterService): boolean {
    const hasAll = !this.isLooking(svc) && svc.copies.hasAll(COPY) && svc.copies.hasAll(FILES);
    const holders = this.beyond(svc).filter(({ isHere }) => isHere);
    this.tell(hasAll && holders.some(({ nodeId }) => this.claimOf(svc, nodeId) < this.claimOf(svc, this.own)));
    return hasAll && holders.length === 0;
  }

  /** Whether no other machine that would answer has it. The one that has it may have come in sight again since the election heard of it last. */
  private isFree(svc: ClusterService): boolean {
    if (this.place === 'here') return true;
    const answering = svc.answeringPeerIds();
    return !this.others(svc).some(({ nodeId, isHere }) => isHere && answering.includes(nodeId));
  }

  /** Right before the assistant is taken: the machine that had it really can't be reached. Fails when it can. */
  private async makeSure(svc: ClusterService): Promise<void> {
    if (this.place === 'here') return;
    // As long as this machine looks for the others, those tried were tried just now.
    const areJustTried = svc.isLookingForPeers();
    const lost = this.others(svc).filter((place) => (
      (place.isHere || hasItsChat(place)) && !svc.known.isAnswering(place.nodeId) && !(areJustTried && this.tried.has(place.nodeId))));
    await Promise.all(lost.map(({ nodeId }) => svc.reachPeer(nodeId)));
    if (!this.isReady(svc) || !this.isFree(svc)) throw new Error('The machine that has the assistant is in sight again');
    for (const { nodeId } of lost) if (!svc.known.isAnswering(nodeId)) this.tried.add(nodeId);
  }

  /** Whether that machine can't be reached any more, so that what it was at is lost. One whose link has just broken is given the time to come back. */
  private isGone(svc: ClusterService, { nodeId, isOff }: OtherPlace): boolean {
    if (isOff || !svc.otherMemberIds().includes(nodeId)) return true;
    return !svc.known.isAnswering(nodeId) && (this.tried.has(nodeId) || !svc.mayPeerConnect(nodeId));
  }

  /** What the other machines have said of themselves, also those that are off. */
  private others(svc: ClusterService): OtherPlace[] {
    return svc.rows.list(PLACE_KIND).flatMap(({ id, value }) => {
      const place = id === this.own ? undefined : PlaceSchema.safeParse(value).data;
      return place ? [{ ...place, nodeId: id }] : [];
    });
  }

  /** The machines that are linked with another one and not with this one, which doesn't hear their part of the election. */
  private beyond(svc: ClusterService): OtherPlace[] {
    return this.others(svc).filter(({ nodeId }) => ![undefined, nodeId].includes(svc.known.wayTo(nodeId)));
  }

  private hasToLeave(svc: ClusterService): boolean {
    const own = this.claimOf(svc, this.own);
    return this.beyond(svc).some(({ nodeId, isHere, isWaiting }) => {
      const claim = this.claimOf(svc, nodeId);
      if (claim !== own) return claim > own && (isHere || isWaiting);
      const version = svc.group.listMembers().find((member) => member.nodeId === nodeId)?.version ?? svc.group.version;
      return isHere && this.place === 'here'
        && svc.compareAssistantKeepers({ nodeId, version, claim }, { nodeId: this.own, version: svc.group.version, claim: own }) < 0;
    });
  }

  // ---------------------------------------------------------------------------
  // Whether this machine still has it
  // ---------------------------------------------------------------------------

  isSure(): boolean {
    this.noticeSleep();
    return this.doubt === undefined;
  }

  async untilSure(signal?: AbortSignal): Promise<void> {
    while (!this.isSure()) await this.nextLook(signal);
  }

  private noticeSleep(): void {
    const { svc } = this;
    const sleeps = svc?.timesAsleep();
    if (!svc || sleeps === undefined || sleeps === this.sleeps) return;
    this.sleeps = sleeps;
    // One that couldn't be reached may be there by now.
    this.tried.clear();
    if (this.mayLose(svc)) this.askWhoHasIt(svc);
    else this.lookForOthers(svc);
  }

  /** Finds out at once which of the others are there. Until that is clear, this machine doesn't take the assistant. */
  private lookForOthers(svc: ClusterService): void {
    for (const nodeId of svc.otherMemberIds()) {
      void this.standOf(svc, nodeId).then(() => {
        if (this.svc === svc) this.placeChat();
      });
    }
  }

  /** Whether another machine may have taken from this one what it has of the assistant. */
  private mayLose(svc: ClusterService): boolean {
    const { part } = this;
    if (part?.chat() === undefined || this.port.isEnding() || !this.isInGroup(svc) || svc.otherMemberIds().length === 0) return false;
    return this.place === 'here' || this.hasChat || part.isAtWork();
  }

  /** This machine may have lost the assistant without a word of it. Until that is clear, it begins nothing. */
  private askWhoHasIt(svc: ClusterService): void {
    if (!this.mayLose(svc)) return;
    // The one that was begun last counts.
    const doubt: Promise<void> = this.askOthers(svc).catch((err: unknown) => {
      console.warn('[goodvibes-daemon] The other machines could not be asked whether the assistant is still here:', err);
    }).then(() => {
      if (this.doubt !== doubt) return;
      this.doubt = undefined;
      this.placeChat();
    });
    this.doubt = doubt;
    this.notice();
  }

  /** Settles when each other machine that is there has said how it stands, and all that it has is here too. */
  private async askOthers(svc: ClusterService): Promise<void> {
    /** How many ways to a machine are being tried. */
    const open = new Map(svc.otherMemberIds().map((nodeId) => [nodeId, 1]));
    const near: string[] = [];
    const { promise: isClear, resolve } = Promise.withResolvers<void>();
    const hear = (nodeId: string, stand: Stand | undefined): void => {
      const left = (open.get(nodeId) ?? 0) - 1;
      if (stand || left <= 0) open.delete(nodeId);
      else open.set(nodeId, left);
      if (stand) {
        this.settleWith(svc, stand);
        // It has compared the two already.
        if (stand.isHere && this.place === 'here') this.lose();
      }
      // One that was there all the time knows which of the others are.
      if (stand?.isSure) {
        for (const [other, ways] of [...open]) {
          if (stand.sees.includes(other)) {
            open.set(other, ways + 1);
            void this.askStand(svc, other, nodeId).then((answer) => hear(other, answer));
          } else if (!svc.hasLinkTo(other)) open.delete(other);
        }
      }
      if (open.size === 0) resolve();
    };
    for (const nodeId of [...open.keys()]) {
      void this.standOf(svc, nodeId).then((stand) => {
        if (stand) near.push(nodeId);
        hear(nodeId, stand);
      });
    }
    await isClear;
    await Promise.all(near.map((nodeId) => this.catchUp(svc, nodeId)));
  }

  /** What that machine says, over a link that is there or one that is opened now; undefined when it can't be reached right now. */
  private async standOf(svc: ClusterService, nodeId: string): Promise<Stand | undefined> {
    const stand = svc.hasLinkTo(nodeId) ? await this.askStand(svc, nodeId, nodeId, LINK_ANSWERS_MS) : undefined;
    if (stand) return stand;
    if (await svc.meetPeer(nodeId)) return this.askStand(svc, nodeId);
    // Whatever it was at is lost, and this machine needn't wait for it.
    if (!svc.known.isAnswering(nodeId)) this.tried.add(nodeId);
    return undefined;
  }

  private async askStand(svc: ClusterService, nodeId: string, over = nodeId, withinMs = svc.answersWithinMs): Promise<Stand | undefined> {
    const silence = this.lossOf(svc, over, withinMs);
    // The machine in between doesn't say that the other one has fallen silent.
    const signal = over === nodeId ? silence.signal : AbortSignal.any([silence.signal, AbortSignal.timeout(svc.answersWithinMs)]);
    try {
      return StandSchema.parse(await svc.known.call(nodeId, STAND_CALL, this.ownStand(svc), signal, over));
    } catch {
      return undefined;
    } finally {
      silence.stop();
    }
  }

  private ownStand(svc: ClusterService): Stand {
    const settings = this.part?.settings();
    return {
      nodeId: this.own,
      version: svc.group.version,
      isHere: this.part?.chat() !== undefined && this.place === 'here',
      isSure: this.doubt === undefined,
      canAnswer: this.canAnswerOn(svc, this.own),
      ...(settings ? { settings } : {}),
      sees: svc.answeringPeerIds(),
    };
  }

  /** If both have it, one of the two has it no more from now on. That one comes to the same with what this machine says. */
  private settleWith(svc: ClusterService, { nodeId, version, isHere, canAnswer, settings }: Stand): void {
    const { part } = this;
    if (part?.chat() === undefined) return;
    if (settings) part.copy.take([settings]);
    if (!isHere || this.place !== 'here') return;
    const other = { nodeId, version, claim: this.claimOf(svc, nodeId, canAnswer) };
    if (svc.compareAssistantKeepers(other, { nodeId: this.own, version: svc.group.version, claim: this.claimOf(svc, this.own) }) < 0) this.lose();
  }

  /** The other machine has it already, so there is nothing to wait for. */
  private lose(): void {
    this.move('elsewhere');
    this.tell();
  }

  /** Settles when this machine has all that linked one has by now, or that one can't be reached any more. */
  private async catchUp(svc: ClusterService, nodeId: string): Promise<void> {
    const loss = this.lossOf(svc, nodeId);
    const { promise: isLost, resolve } = Promise.withResolvers<void>();
    loss.signal.addEventListener('abort', () => resolve(), { once: true });
    const hasAll = Promise.all([
      svc.known.call(nodeId, GIVE_CALL, {}, loss.signal).catch(() => {}),
      svc.copies.untilHeard(COPY, nodeId),
      svc.copies.untilHeard('group', nodeId),
    ]);
    try {
      await Promise.race([hasAll, isLost]);
    } finally {
      loss.stop();
    }
  }

  /**
   * The election has settled on this machine, and it has given the assistant up to one that has gone since, or that thought
   * the same of this one. Without this it would be nowhere.
   */
  private takeAgain(svc: ClusterService): void {
    if (this.place !== 'elsewhere' || this.leaving || this.isTakingAgain || this.doubt || this.part?.chat() === undefined) return;
    if (svc.assistantHolder() !== this.own || this.holder(svc) !== undefined) return;
    this.isTakingAgain = true;
    void this.makeSure(svc).then(() => {
      if (svc.assistantHolder() === this.own) this.take(svc);
    }).catch(() => {
      // It is looked at again with the next beat.
    }).finally(() => { this.isTakingAgain = false; });
  }

  private take(svc: ClusterService): void {
    this.move('here');
    this.tell();
    this.becomeMain(svc);
  }

  /** The machine the user has set it up on is the main one, until they choose another. */
  private becomeMain(svc: ClusterService): void {
    if (!this.part || this.part.mainMachine() !== undefined) return;
    void this.change({ mainMachine: svc.group.nodeId, isMainChosen: false }, 'The main machine of the assistant could not be stored');
  }

  private async change(settings: StartAssistant, problem: string): Promise<void> {
    const outcome = await this.port.invoke(ASSISTANT_CALLS.change, settings);
    if (!outcome.ok) console.warn(`[goodvibes-daemon] ${problem}: ${outcome.message}`);
  }

  /** The link was switched off, so there is nobody the assistant could go to from here. */
  private isOutOfSight(svc: ClusterService): boolean {
    return this.svc !== svc && !this.port.isEnding();
  }

  /**
   * Settles when the assistant is no longer here and the other machines have all of it. What goes on in its chat goes on here.
   * Unless it goes for sure, it stays when the group has this machine keep it after all.
   */
  private leave(svc: ClusterService, isForSure = true): Promise<void> {
    if (this.isOutOfSight(svc)) return Promise.resolve();
    this.goesForSure ||= isForSure;
    this.leaving ??= this.goAway(svc).finally(() => {
      this.leaving = undefined;
      this.goesForSure = false;
    });
    return this.leaving;
  }

  private async goAway(svc: ClusterService): Promise<void> {
    const { part } = this;
    if (part && this.place === 'here' && !this.port.isEnding() && this.holder(svc) === undefined) {
      // A large file takes a while. Until it is there, the assistant works here, unless another machine has it already.
      await new Promise<void>((resolve) => {
        this.goNow = resolve;
        void this.giveFiles(svc).then(resolve, resolve);
      });
      this.goNow = undefined;
    }
    if (this.isOutOfSight(svc) || !(this.goesForSure || this.port.isEnding() || this.isElsewhereNext(svc))) return;
    if (this.port.isEnding()) this.isCutOff = part?.isAtWork() === true;
    this.move('elsewhere');
    this.tell();
    if (this.port.isEnding()) await this.giveChat(svc);
    else await this.chatGoes;
    await this.untilAnsweringHave(svc, COPY);
    await this.untilAnsweringHave(svc, 'group');
  }

  /** Settles when the machines that would answer have this as it is now. */
  private untilAnsweringHave(svc: ClusterService, name: string): Promise<void> {
    return svc.copies.untilTaken(name, () => svc.answeringPeerIds());
  }

  /** Settles when the other machines have all files as they are now. */
  private async giveFiles(svc: ClusterService): Promise<void> {
    await this.part?.filesLookedThrough();
    await this.untilAnsweringHave(svc, FILES);
  }

  /** Before GoodVibes ends, once no reply runs any more: as much as there is time for. What is left comes with the next start. */
  async handOverFiles(): Promise<void> {
    const { svc } = this;
    if (svc && (this.place === 'here' || this.hasChat) && svc.otherMemberIds().length > 0) await this.giveFiles(svc);
  }

  /** Before GoodVibes ends, once no reply runs any more: another machine goes on at once. */
  async handOver(): Promise<void> {
    const { svc } = this;
    if (!svc || svc.otherMemberIds().length === 0) return;
    const hadIt = this.place === 'here';
    if (hadIt) {
      this.goesForSure = true;
      this.goNow?.();
      await this.leave(svc);
    } else {
      this.isCutOff = this.part?.isAtWork() === true;
      await this.giveChat(svc);
    }
    // Whoever takes it knows by then whether something was cut off here, and that nothing goes on any more.
    this.isOff = true;
    this.tell();
    await this.untilAnsweringHave(svc, 'group');
    if (!hadIt) return;
    svc.giveUpAssistant();
    await this.untilAnsweringHave(svc, 'group');
  }

  // ---------------------------------------------------------------------------
  // Its chat
  // ---------------------------------------------------------------------------

  /**
   * Settles which machine is at work in the chat: one where something goes on in it, and otherwise the one that has the
   * assistant. Two that were apart can both be, until one of them has come to its end. Called whenever that may have changed.
   */
  private readonly placeChat = regularJob('Settling which machine has the chat of the assistant', () => this.placeChatNow());

  private placeChatNow(): void {
    const { svc, part } = this;
    if (this.isUntold) this.tell();
    if (!svc || !this.isInGroup(svc)) {
      if (this.place === 'here') this.hasChat = true;
    } else if (!this.port.isEnding()) {
      this.leaveTaken(svc);
      const having = this.others(svc).filter(hasItsChat);
      const gone = having.filter((place) => this.isGone(svc, place));
      if (this.hasChat) {
        const taken = this.placeOf(svc, this.own)?.tookOver ?? [];
        // One that hasn't heard yet that this machine has gone on with its reply is only still at that.
        const isAtWorkThere = having.some((place) => (
          isAtChat(place) && !place.isHere && svc.known.isAnswering(place.nodeId) && taken.every((id) => place.left?.includes(id))));
        if (this.place === 'elsewhere' || (isAtWorkThere && part?.isChatAtWork() !== true)) void this.giveChat(svc);
      } else if (this.place === 'here' && !this.chatGoes && gone.length === having.length) {
        this.hasChat = true;
        // What they were at goes on here with this.
        for (const { nodeId } of gone) this.ended.add(nodeId);
        this.tell();
      }
      for (const { nodeId, origin } of gone) {
        if (!this.hasChat || this.ended.has(nodeId)) continue;
        this.ended.add(nodeId);
        try {
          if (origin !== undefined) part?.endWorkOf(origin);
        } catch (err) {
          this.ended.delete(nodeId);
          throw err;
        }
      }
      this.takeAgain(svc);
      if (this.place !== 'here' && !this.leaving && part?.chat() !== undefined && this.holder(svc) === undefined) svc.seekAssistant();
      this.askAgain(svc);
    }
    this.notice();
  }

  /** What other machines have gone on with while this one couldn't be reached ends here, so that only one of the two goes on. */
  private leaveTaken(svc: ClusterService): void {
    const { part } = this;
    if (part?.chat() === undefined) return;
    const { isWaiting, tookOver: ownBefore = [], left: leftBefore = [], done = [] } = this.placeOf(svc, this.own) ?? {};
    const own = new Set(ownBefore);
    const left = new Set(leftBefore);
    const others = this.others(svc);
    if (own.size === 0 && left.size === 0 && !others.some(({ tookOver }) => tookOver)) return;
    const leaving: { readonly on: string; readonly ids: ReadonlySet<string> }[] = [];
    for (const { nodeId, isHere, tookOver = [], left: leftThere = [], done: doneThere = [] } of others) {
      const ids = tookOver.filter((id) => {
        if (!own.has(id)) return !left.has(id);
        // Two have taken over the same. The one that has finished it already keeps it, else the one that keeps the assistant,
        // and says so. Only then the other one leaves it.
        if (leftThere.includes(id)) return !left.has(id) || nodeId < this.own;
        const isDone = done.includes(id);
        const keeps = isDone === doneThere.includes(id) ? !isHere && (this.place === 'here' || this.own < nodeId) : isDone;
        if (keeps) left.add(id);
        return false;
      });
      if (ids.length === 0) continue;
      leaving.push({ on: machineName(svc, nodeId), ids: new Set(ids) });
      for (const id of ids) {
        left.add(id);
        own.delete(id);
      }
    }
    const named = new Set(others.flatMap(({ tookOver = [] }) => tookOver));
    const members = svc.otherMemberIds();
    const hearers = others.filter(({ nodeId }) => members.includes(nodeId));
    const isKnownToAll = (id: string): boolean => hearers.length > 0 && hearers.every((other) => other.left?.includes(id));
    const now = { tookOver: [...own].filter((id) => !isKnownToAll(id)), left: [...left].filter((id) => named.has(id)) };
    if (now.tookOver.length !== ownBefore.length || now.left.join() !== leftBefore.join()) this.tell(isWaiting, now);
    for (const { ids, on } of leaving) part.leaveTaken(ids, on, (id) => own.has(id));
  }

  tookOver(ids: readonly string[]): void {
    const { svc } = this;
    if (!svc || ids.length === 0) return;
    const before = this.placeOf(svc, this.own);
    this.tell(before?.isWaiting, {
      tookOver: [...new Set([...before?.tookOver ?? [], ...ids])].slice(-MAX_TAKEN_OVER),
      knew: [...new Set([...before?.knew ?? [], ...this.part?.waitingFrom(ids) ?? []])],
    });
  }

  isHandedOffAgain({ on, replies, entry }: HandedOff): boolean {
    const { svc } = this;
    const own = this.placeOf(svc, this.own);
    if (!svc || !own) return false;
    const here = { ...own, nodeId: this.own };
    const others = this.others(svc);
    const isFromHere = own.origin === on;
    const from = isFromHere ? here : others.find(({ origin }) => origin === on);
    // Of two others this one may not have heard the newest yet.
    return (isFromHere ? others : [here]).some(({ nodeId, tookOver, left, knew }) => (
      (entry === undefined || !knew?.includes(entry)) && replies.some((id) => {
        if (!tookOver?.includes(id)) return false;
        // When both have gone on with it, the one that keeps it has said so.
        return !from?.tookOver?.includes(id) || (left?.includes(id) === true && (!from.left?.includes(id) || nodeId < from.nodeId));
      })));
  }

  finished(ids: Iterable<string>): void {
    const { isWaiting, tookOver = [], done: doneBefore = [] } = this.placeOf(this.svc, this.own) ?? {};
    if (tookOver.every((id) => doneBefore.includes(id))) return;
    const done = [...ids].filter((id) => tookOver.includes(id) && !doneBefore.includes(id));
    if (done.length > 0) this.tell(isWaiting, { done: [...doneBefore, ...done] });
  }

  isGoneOnWith(turnId: string): boolean {
    const { svc } = this;
    return svc !== undefined && [this.placeOf(svc, this.own), ...this.others(svc)].some((place) => place?.tookOver?.includes(turnId));
  }

  /** The chat goes to the others as soon as nothing goes on in it here any more. Settles once they have it, and at once when something still does. */
  private giveChat(svc: ClusterService): Promise<void> {
    if (!this.hasChat) return this.chatGoes ?? Promise.resolve();
    const { part } = this;
    if (part?.isChatAtWork() && !this.port.isEnding()) {
      this.stopResting ??= part.onRest(() => this.placeChat());
      return Promise.resolve();
    }
    this.stopResting?.();
    this.stopResting = undefined;
    // Once it has gone, only the machine that is at work in it says what goes on there.
    const hasLeft = part?.leave();
    this.hasChat = false;
    const goes = (async (): Promise<void> => {
      await hasLeft;
      await this.untilAnsweringHave(svc, COPY);
      // What the last reply has made.
      if (!this.port.isEnding()) await this.giveFiles(svc);
    })().catch((err: unknown) => console.warn('[goodvibes-daemon] The chat of the assistant could not be given to the other machines as a whole:', err)).then(() => {
      this.chatGoes = undefined;
      this.isUntold = true;
      this.placeChat();
    });
    this.chatGoes = goes;
    this.tell();
    this.notice();
    return goes;
  }

  /** Settles once the linked machines that follow the chat have it as it is right now; undefined when there is no group. */
  othersKnow(): Promise<void> | undefined {
    const { svc, part } = this;
    if (!svc || !part || !this.isInGroup(svc)) return undefined;
    // What they are to know is only true when this machine still has the assistant.
    if (!this.isSure()) return this.untilSure().then(() => this.othersKnow());
    part.copy.place();
    return svc.copies.untilFollowed(COPY);
  }

  /** What this machine says of itself to all of the group. `taken` is only given when it has changed. */
  private tell(isWaiting = false, taken: Pick<Place, 'tookOver' | 'left' | 'done' | 'knew'> = {}): void {
    const { svc } = this;
    this.isUntold = false;
    if (!svc || !this.isInGroup(svc)) return;
    const hasChat = this.part?.chat() !== undefined;
    // What it said when it still had one would keep the others from taking it.
    if (!hasChat && svc.rows.get(PLACE_KIND, this.own) === undefined) return;
    this.isUntold = true;
    const isHere = hasChat && this.place === 'here';
    const before = this.placeOf(svc, this.own);
    const { tookOver = [], left = [], done: ended = [], knew = [] } = { ...before, ...taken };
    const done = ended.filter((id) => tookOver.includes(id));
    const origin = this.part?.origin ?? before?.origin;
    svc.rows.put(PLACE_KIND, this.own, {
      isHere,
      chat: !hasChat ? 'elsewhere' : this.hasChat ? 'here' : this.chatGoes ? 'going' : 'elsewhere',
      isWaiting,
      canAnswer: this.canAnswer ?? before?.canAnswer ?? false,
      ...(this.isCutOff && !isHere ? { isCutOff: true } : {}),
      ...(this.isOff ? { isOff: true } : {}),
      ...(origin !== undefined ? { origin } : {}),
      zone: computerTimeZone(),
      ...(tookOver.length > 0 ? { tookOver } : {}),
      ...(tookOver.length > 0 && knew.length > 0 ? { knew } : {}),
      ...(done.length > 0 ? { done } : {}),
      ...(left.length > 0 ? { left } : {}),
    } satisfies Place);
    this.isUntold = false;
  }

  private placeOf(svc: ClusterService | undefined, nodeId: string): Place | undefined {
    return PlaceSchema.safeParse(svc?.rows.get(PLACE_KIND, nodeId)?.value).data;
  }

  private move(place: 'here' | 'elsewhere'): void {
    this.place = place;
    this.placeChat();
  }

  /** Tells those who follow it when something of all this is different now. */
  private notice(): void {
    this.look();
    const { svc } = this;
    const others = svc && this.isInGroup(svc) ? svc.otherMemberIds().toSorted() : [];
    const silent = others.filter((nodeId) => !svc!.known.isAnswering(nodeId));
    const lost = others.length > 0 ? this.others(svc!).filter((other) => this.isGone(svc!, other)).map(({ nodeId }) => nodeId) : [];
    const now = JSON.stringify([this.place === 'here', this.hasChat, this.isSaidHere(), this.isUpToDate(), this.isSure(), silent, lost, this.mainZone()]);
    if (now === this.noticed) return;
    this.noticed = now;
    try {
      this.tellMovers();
    } catch (err) {
      // They do it once more at the next look.
      this.noticed = '';
      throw err;
    }
  }

  private tellMovers(): void {
    for (const listener of [...this.movers]) listener();
  }

  /** This machine has it without having been elected, for example because it was set up here just now, and another one was. */
  private noticeHolder(svc: ClusterService): void {
    if (this.place === 'here' && this.isElsewhereNext(svc) && this.part?.chat() !== undefined) void this.leave(svc, false);
    this.placeChat();
  }

  /** Another machine is to have it, which may still wait until it is free. */
  private isElsewhereNext(svc: ClusterService): boolean {
    const holder = svc.assistantHolderOrNext();
    return holder === undefined ? this.hasToLeave(svc) : holder !== this.own;
  }

  /** Once this machine is no longer in the group, the group goes on with the assistant, and this one only has what it had until then. */
  private async noticeMembers(svc: ClusterService): Promise<void> {
    if (this.isInGroup(svc)) return;
    const isSharedWithOthers = svc.rows.list(PLACE_KIND).some(({ id }) => id !== this.own);
    this.place = 'here';
    if (isSharedWithOthers && this.part?.chat() !== undefined) await this.change({ isPaused: true }, 'The assistant could not be paused on this machine');
    this.move('here');
  }

  // ---------------------------------------------------------------------------
  // What the assistant asks
  // ---------------------------------------------------------------------------

  isHere(): boolean {
    return this.hasIt() && this.isSure();
  }

  /** Whether this machine has it as far as it knows. */
  private hasIt(): boolean {
    if (this.part?.chat() === undefined) return true;
    if (!this.hadChat) {
      this.hadChat = true;
      // The user has set it up on this machine right now, so it begins here.
      if (this.place === 'unclear') this.move('here');
      const { svc } = this;
      // After the call that has set it up. The others needn't wait for the election to pass on to this machine.
      if (svc && this.isInGroup(svc)) {
        queueMicrotask(() => {
          this.tell();
          this.becomeMain(svc);
        });
      }
    }
    return this.place === 'here';
  }

  isChatHere(): boolean {
    this.noticeSleep();
    const hasIt = this.hasIt();
    return this.part?.chat() === undefined ? hasIt : this.hasChat;
  }

  chatIsOn(): string | undefined {
    if (this.isChatHere()) return this.own;
    return this.svc && this.othersAtChat(this.svc)[0]?.nodeId;
  }

  isSaidHere(): boolean {
    if (!this.isChatHere()) return false;
    const { svc } = this;
    if (!svc || this.place === 'here') return true;
    const others = this.othersAtChat(svc);
    return !others.some(({ isHere, nodeId }) => isHere || nodeId < this.own);
  }

  isDoneHere(method: string, params: unknown): boolean {
    return this.doerOf(method, params) === this.own;
  }

  isUpToDate(): boolean {
    const isHere = this.isHere();
    const { svc } = this;
    if (!svc || !this.isInGroup(svc)) return isHere;
    return this.isSure() && svc.copies.hasAll(COPY) && (isHere || this.holder(svc) !== undefined);
  }

  /** The machines that can be reached and are at work in the chat, the one that has the assistant first. */
  private othersAtChat(svc: ClusterService): OtherPlace[] {
    return this.others(svc).filter((place) => isAtChat(place) && !place.isOff && svc.known.isAnswering(place.nodeId))
      .sort((a, b) => Number(b.isHere) - Number(a.isHere));
  }

  /** The machine that does this call; undefined as long as it isn't clear which one that is. */
  private doerOf(method: string, params: unknown): string | undefined {
    const isHere = this.isHere();
    const { svc, part } = this;
    if (!svc || part?.chat() === undefined) return isHere ? this.own : undefined;
    // What is at work here can be stopped by then too.
    if (!this.isSure()) return method === 'turn.cancel' && this.hasChat ? this.own : undefined;
    if (method !== ARRIVED_CALL && !this.port.isForChat(method, params)) return isHere ? this.own : this.holder(svc);
    const card = answeredCard(method, params);
    const origin = card === undefined ? undefined : part.askedOn(card);
    if (origin !== undefined) {
      if (origin === part.origin) return this.own;
      const asker = this.others(svc).find((place) => place.origin === origin);
      if (asker && !asker.isOff && svc.known.isAnswering(asker.nodeId)) return asker.nodeId;
    }
    return this.hasChat ? this.own : this.othersAtChat(svc)[0]?.nodeId;
  }

  // ---------------------------------------------------------------------------
  // The looks of other machines
  // ---------------------------------------------------------------------------

  stateOfLook(origin: string, lookId: string): StateOfLook {
    const { svc } = this;
    const at = svc && this.others(svc).find((place) => place.origin === origin);
    if (!svc || !at || this.isGone(svc, at)) return 'gone';
    const key = `${at.nodeId}\0${lookId}`;
    const asked = this.looks.get(key) ?? { nodeId: at.nodeId, lookId, state: 'works', askedAt: 0, isAsking: false, isRead: true };
    asked.isRead = true;
    if (!this.looks.has(key)) {
      this.looks.set(key, asked);
      this.ask(svc, asked);
    }
    return asked.state;
  }

  private ask(svc: ClusterService, asked: AskedLook): void {
    if (asked.isAsking || !svc.known.isAnswering(asked.nodeId)) return;
    asked.isAsking = true;
    void svc.known.call(asked.nodeId, LOOK_CALL, { lookId: asked.lookId } satisfies z.infer<typeof LookSchema>).then((answer) => {
      asked.state = StateOfLookSchema.parse(answer);
    }).catch(() => {
      // It isn't there any more, or is asked once more.
    }).finally(() => {
      asked.isAsking = false;
      asked.askedAt = performance.now();
      asked.isRead = false;
      this.tellMovers();
    });
  }

  private askAgain(svc: ClusterService): void {
    for (const [key, asked] of this.looks) {
      if (asked.isAsking || performance.now() - asked.askedAt < ASKS_AGAIN_MS) continue;
      if (asked.isRead) this.ask(svc, asked);
      else this.looks.delete(key);
    }
  }

  machineOf(origin: string): ReturnType<AssistantMachines['machineOf']> {
    const { svc } = this;
    if (svc && origin === this.part?.origin) return { name: machineName(svc, this.own), isLost: false };
    const at = svc && this.others(svc).find((place) => place.origin === origin);
    return svc && at && { name: machineName(svc, at.nodeId), isLost: this.isGone(svc, at) };
  }

  where(): ReturnType<AssistantMachines['where']> {
    const { svc } = this;
    if (!svc || svc.otherMemberIds().length === 0) return undefined;
    const nodeId = this.hasIt() ? this.own : this.holder(svc);
    if (nodeId === undefined) return undefined;
    return { nodeId, name: machineName(svc, nodeId), isThisOne: nodeId === this.own, isMain: nodeId === this.part?.mainMachine() };
  }

  /** The time zone of its main machine, by which it goes on any other one when the user hasn't named theirs. */
  mainZone(): string | undefined {
    const main = this.part?.mainMachine();
    return main === undefined || main === this.own ? undefined : this.placeOf(this.svc, main)?.zone;
  }

  chosenHere(): ReturnType<AssistantMachines['chosenHere']> {
    return this.port.ownChoices.ofAssistant();
  }

  keepChosen(wanted: StartAssistant): StartAssistant {
    return this.port.ownChoices.keepOfAssistant(wanted);
  }

  /**
   * The other machine that has it, when it can be reached. That one says so as soon as it is so, and the election only with
   * its next round. When two say it, that is the one that keeps it.
   */
  private holder(svc: ClusterService): string | undefined {
    const having = this.others(svc).filter(({ nodeId, isHere }) => isHere && svc.known.isAnswering(nodeId)).map(({ nodeId }) => nodeId);
    return having.find((nodeId) => nodeId === svc.assistantHolder()) ?? having[0];
  }

  onMove(listener: () => void): () => void {
    this.movers.add(listener);
    return () => { this.movers.delete(listener); };
  }

  cutOffFrom(): ReturnType<AssistantMachines['cutOffFrom']> {
    const { svc } = this;
    if (!svc || !(this.place === 'here' || this.hasChat)) return undefined;
    return this.others(svc).filter((place) => place.isCutOff || ((place.isHere || hasItsChat(place)) && !svc.known.isAnswering(place.nodeId)))
      .map(({ nodeId }) => ({ nodeId, name: machineName(svc, nodeId), lastOnAt: svc.known.lastOnAt(nodeId) }))
      .sort((a, b) => (b.lastOnAt ?? 0) - (a.lastOnAt ?? 0))[0];
  }

  mayBeAtItToo(since: number): ReturnType<AssistantMachines['mayBeAtItToo']> {
    const { svc } = this;
    if (!svc) return undefined;
    const lost = svc.rows.list(PLACE_KIND).find(({ id }) => id !== this.own && !svc.known.isAnswering(id) && (svc.known.lastOnAt(id) ?? 0) >= since);
    return this.cutOffFrom() ?? (lost && { nodeId: lost.id, name: machineName(svc, lost.id) });
  }

  async passOn(method: string, params: unknown, signal: AbortSignal | undefined): Promise<unknown> {
    const message = messageIn(method, params);
    if (!message) return this.haveDone(method, params, signal);
    if (method === ARRIVED_CALL) return this.haveDone(method, message.params, signal);
    // While the whole chat is still on its way here, nobody waits until this message is in it.
    const { promise: isTaken, resolve: take } = Promise.withResolvers<unknown>();
    let hasAnswer = false;
    const isDone = this.send(message, (result) => {
      hasAnswer = true;
      take(result);
    });
    isDone.catch((err: unknown) => { if (hasAnswer) this.tellNotSent(message, err); });
    return Promise.race([isDone, isTaken]);
  }

  /** Goes on also when the app it was written in is closed meanwhile. */
  private async send(message: PassedMessage, answered?: (result: unknown) => void): Promise<unknown> {
    const { passed } = this.port;
    passed.keep(message, limitedCaller());
    try {
      return await this.haveDone(message.method, message.params, undefined, answered);
    } finally {
      if (!this.port.isEnding()) passed.drop(message.id);
    }
  }

  /** What was written here before GoodVibes ended, and isn't known to be in the chat. */
  private async sendKept(): Promise<void> {
    await this.port.whenStarted();
    if (this.port.isEnding()) return;
    for (const { message, caller } of this.port.passed.all()) {
      void asCaller(caller, () => this.send(message)).catch((err: unknown) => this.tellNotSent(message, err));
    }
  }

  private tellNotSent(message: PassedMessage, err: unknown): void {
    if (!this.port.isEnding()) this.port.tellNotSent(message, err instanceof Error ? err.message : String(err));
  }

  /** `answered` is called as soon as it is done there, when it may take a while until that is here too. */
  private async haveDone(method: string, params: unknown, signal: AbortSignal | undefined, answered?: (result: unknown) => void): Promise<unknown> {
    const message = messageIn(method, params);
    const isRepeatable = message !== undefined || MAY_COME_TWICE.has(method);
    const caller = this.port.isForChat(method, params) ? limitedCaller() : undefined;
    /** The machine that had it and was lost before its answer came. */
    let lostOn: string | undefined;
    for (;;) {
      const nodeId = this.doerOf(method, params);
      const isAgain = message !== undefined && lostOn !== undefined && lostOn !== nodeId;
      // While GoodVibes ends here, nothing is done here any more. Without an answer the app asks again, and a message is kept here until then.
      if (this.port.isEnding() && (nodeId === this.own || nodeId === undefined)) return new Promise(() => {});
      if (nodeId === this.own) {
        if (isAgain) this.tookOver([message.id]);
        return resultOf(asDone(await this.port.invoke(method, params)));
      }
      const { svc } = this;
      const changed = this.nextLook(signal);
      if (!svc || nodeId === undefined) {
        await changed;
        continue;
      }
      changed.catch(() => {});
      let isElsewhere = false;
      const loss = this.lossOf(svc, nodeId);
      try {
        const until = signal ? AbortSignal.any([signal, loss.signal]) : loss.signal;
        const passed = { method, params, ...(caller ? { caller } : {}), ...(isAgain ? { isAgain } : {}) } satisfies z.infer<typeof PassedSchema>;
        const done = DoneSchema.parse(await svc.known.call(nodeId, PASSED_CALL, passed, until));
        if (!done.isNotHere) {
          if (done.error) return resultOf(done);
          const isComing = !svc.copies.isHeard(COPY, nodeId);
          if (isComing) answered?.(done.result);
          // Only a message is worth the wait for everything that comes before it.
          if ((isComing && !message) || await this.isHereToo(nodeId, done.changed ?? [], signal)) return resultOf(done);
          isElsewhere = true;
          lostOn = nodeId;
        }
      } catch (err) {
        const isLost = loss.signal.aborted ? !signal?.aborted : err instanceof RefusedError && err.code === 'LINK_LOST';
        if (!isLost) throw err;
        if (!isRepeatable) throw lostDuring(svc, nodeId);
        lostOn = nodeId;
      } finally {
        loss.stop();
      }
      if (!isElsewhere) await changed;
      else if (!isRepeatable) throw lostDuring(svc, nodeId);
    }
  }

  /**
   * Aborts as soon as that machine can't be reached any more: what it was given is done by the one that takes over from it,
   * and not only once its link has broken too. One that is only tried, as nothing was heard of it for a while, has `withinMs` to say something.
   */
  private lossOf(svc: ClusterService, nodeId: string, withinMs = 0): { readonly signal: AbortSignal; stop(): void } {
    const loss = new AbortController();
    const isTried = withinMs > 0;
    let mayBeSilent = isTried;
    const check = (): void => {
      if (!mayBeSilent && (!svc.known.isAnswering(nodeId) || (isTried && svc.isUnheard(nodeId)))) loss.abort();
    };
    const timer = mayBeSilent ? setTimeout(() => {
      mayBeSilent = false;
      check();
    }, withinMs) : undefined;
    this.lookers.add(check);
    return {
      signal: loss.signal,
      stop: () => {
        clearTimeout(timer);
        this.lookers.delete(check);
      },
    };
  }

  /** Settles when this machine has what that one has done, so that nothing is lost should it go off now. False when it has gone off before that. */
  private async isHereToo(nodeId: string, changed: readonly ChangeMark[], signal: AbortSignal | undefined): Promise<boolean> {
    for (;;) {
      const { svc, part } = this;
      if (!part || part.copy.has(changed)) return true;
      if (!svc || !svc.known.isAnswering(nodeId)) return false;
      // Before a machine says that it is out of all this, the others have what it has done, and this one gets it from them.
      const there = this.placeOf(svc, nodeId);
      if (there && !there.isHere && !hasItsChat(there)) return true;
      await this.nextLook(signal, this.takers);
    }
  }

  private async doPassed({ method, params, caller, isAgain }: z.infer<typeof PassedSchema>, signal: AbortSignal): Promise<Done> {
    if (!method.startsWith('assistant.') && !this.port.isForChat(method, params)) {
      if (answeredCard(method, params) !== undefined) return { error: { code: 'NOT_ASKED_NOW', message: notAskedNow().message } };
      throw new Error(`"${method}" has nothing to do with the assistant`);
    }
    // It may have lain in the connection while this machine was asleep, and the one that sent it has taken it back since.
    await this.untilSure(signal);
    if (signal.aborted) throw new StoppedError();
    const { part } = this;
    // Right after its start this machine doesn't know of any assistant yet.
    if (part?.chat() === undefined || !this.isDoneHere(method, params)) return { isNotHere: true };
    const again = isAgain ? messageIn(method, params) : undefined;
    if (again) this.tookOver([again.id]);
    const before = part.copy.place();
    const outcome = await asCaller(caller, () => this.port.invoke(method, params));
    // Without an answer it is passed on again, to the machine that has the assistant by then.
    if (this.port.isEnding() && !outcome.ok) return new Promise(() => {});
    return { ...asDone(outcome), ...(outcome.ok ? { changed: part.copy.changedAfter(before) } : {}) };
  }

  async stopOthers(turnId?: string): Promise<boolean> {
    const { svc } = this;
    if (!svc || this.part?.chat() === undefined) return false;
    const asked = this.others(svc).filter(({ nodeId, isOff }) => !isOff && svc.known.isAnswering(nodeId));
    const stopped = await Promise.all(asked.map(async ({ nodeId }) => {
      const loss = this.lossOf(svc, nodeId);
      try {
        return z.boolean().parse(await svc.known.call(nodeId, STOP_CALL, { turnId } satisfies z.infer<typeof StopSchema>, loss.signal));
      } catch {
        // What it was at ends anyway once another machine goes on with it.
        return false;
      } finally {
        loss.stop();
      }
    }));
    return stopped.some(Boolean);
  }

  async whenClear(signal: AbortSignal | undefined): Promise<string | undefined> {
    for (;;) {
      if (this.isHere()) return undefined;
      const holder = this.svc && this.holder(this.svc);
      if (holder !== undefined) return holder;
      await this.nextLook(signal);
    }
  }

  private nextLook(signal: AbortSignal | undefined, ...also: readonly Set<() => void>[]): Promise<void> {
    const waiting = [this.lookers, ...also];
    return new Promise((resolve, reject) => {
      const done = (): void => {
        for (const those of waiting) those.delete(done);
        signal?.removeEventListener('abort', stop);
        resolve();
      };
      const stop = (): void => {
        for (const those of waiting) those.delete(done);
        reject(new StoppedError());
      };
      if (signal?.aborted) {
        stop();
        return;
      }
      for (const those of waiting) those.add(done);
      signal?.addEventListener('abort', stop, { once: true });
    });
  }

  private look(): void {
    for (const looker of [...this.lookers]) looker();
  }

  projects(): Promise<readonly KnownProject[]> {
    return this.port.projects();
  }

  wake(nodeId: string, signal: AbortSignal | undefined): Promise<WakeAnswer> {
    if (nodeId === this.own) return Promise.resolve({ is: 'on' });
    if (!this.svc) return Promise.resolve({ is: 'unreachable', why: 'This computer is in no group with others, so it can\'t turn one on.' });
    return this.svc.known.wake(nodeId, signal);
  }

  async hearOthers(): Promise<void> {
    const { svc } = this;
    if (!svc || !this.isInGroup(svc)) return;
    await Promise.all(svc.answeringPeerIds().map((nodeId) => this.catchUp(svc, nodeId)));
    if (this.svc === svc) this.placeChat();
  }

  onMachineBack(listener: (machine: { readonly nodeId: string; readonly name: string }) => void): () => void {
    this.comers.add(listener);
    return () => { this.comers.delete(listener); };
  }
}
