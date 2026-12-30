/**
 * Which of the user's machines the assistant works on. The machines of a group elect one, and its main machine has it
 * whenever that one is on. One that has the program or the provider of its chat goes before one that hasn't, unless the
 * user has chosen the other. It goes from one to the other between two replies, once the other one has everything. Two
 * that can't see each other may both have it. When they meet again, one of them keeps it, and what both did becomes one.
 */
import { randomUUID } from 'node:crypto';
import {
  ASSISTANT_CALLS,
  RefusedError,
  STOPPED_CODE,
  StoppedError,
  computerTimeZone,
  type AssistantMachines,
  type AssistantPart,
  type KnownProject,
  type RefusalCode,
  type RpcOutcome,
  type StartAssistant,
  type WakeAnswer,
} from '@goodvibes/contracts';
import type { ClusterService } from '@goodvibes/mod-cluster';
import { z } from 'zod';
import { ARRIVED_CALL } from './assistant-channels.ts';
import { asCaller, limitedCaller, LimitedCallerSchema } from './limited-caller.ts';
import { machineName } from './mesh-asker.ts';
import type { OwnChoices } from './own-choices.ts';

/** What is copied, and the call that is passed on, under these names. */
const COPY = 'assistant';
const FILES = 'assistant.files';
const PASSED_CALL = 'assistant';
const PLACE_KIND = 'machine.assistant';

/** What each machine tells the others, for those that hear of it only over a third one, or when it is off. */
const PlaceSchema = z.object({
  isHere: z.boolean(),
  /** It goes before the one that still has the assistant, and has all it needs. */
  isWaiting: z.boolean(),
  /** It has the outside program of the assistant's chat, or the provider of its model. */
  canAnswer: z.boolean().optional(),
  /** GoodVibes was stopped there in the middle of what the assistant was at. */
  isCutOff: z.boolean().optional(),
  /** The time zone of that computer. */
  zone: z.string().optional(),
});
type Place = z.infer<typeof PlaceSchema>;
/** A call that another machine does. */
export const PassedSchema = z.object({
  method: z.string().min(1),
  params: z.unknown(),
  /** Missing when it is made with all rights. */
  caller: LimitedCallerSchema.optional(),
});
/** What came of it there. */
export const DoneSchema = z.object({
  /** It has gone on to another machine meanwhile. */
  isNotHere: z.boolean().optional(),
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
}

export const asDone = (outcome: RpcOutcome): Done => (
  outcome.ok ? { result: outcome.result } : { error: { code: outcome.code, message: outcome.message } });

export function resultOf({ result, error }: Done): unknown {
  if (!error) return result;
  if (error.code === STOPPED_CODE) throw new StoppedError(error.message);
  throw new RefusedError(error.code as RefusalCode, error.message);
}

/** A message gets its id where the user writes it, so that it is in the chat once although its answer was lost on the way. */
const withId = (method: string, params: unknown): unknown => (
  method === 'turn.send' && params && typeof params === 'object' ? { messageId: randomUUID(), ...params } : params);

export class GroupAssistant implements AssistantMachines {
  private svc: ClusterService | undefined;
  private part: AssistantPart | undefined;
  /** `unclear`: nobody has said yet which machine has it. */
  private place: 'here' | 'elsewhere' | 'unclear' = 'unclear';
  private hadChat = false;
  private wasHere = false;
  /** GoodVibes was stopped here in the middle of what the assistant was at. */
  private isCutOff = false;
  /** Undefined until it was looked at once. */
  private canAnswer: boolean | undefined;
  private isChecking = false;
  private leaving: Promise<void> | undefined;
  /** The election has another machine take it, or GoodVibes ends here. */
  private goesForSure = false;
  /** Ends the wait for the reply that is being written while the assistant is to go. */
  private goNow: (() => void) | undefined;
  private stopCopying: (() => void) | undefined;
  private readonly stops: (() => void)[] = [];
  private readonly movers = new Set<(isHere: boolean) => void>();
  private readonly comers = new Set<(machine: { readonly nodeId: string; readonly name: string }) => void>();
  /** Those who wait until it is clear where the assistant is. */
  private readonly lookers = new Set<() => void>();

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
    this.part = part;
    this.hadChat = part?.chat() !== undefined;
    this.startCopying();
    this.tell();
    void this.checkAbility();
  }

  connect(svc: ClusterService | null): void {
    for (const stop of this.stops.splice(0)) stop();
    this.stopCopying?.();
    this.stopCopying = undefined;
    const hadLink = this.svc !== undefined;
    this.svc = svc ?? undefined;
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
      },
      start: async () => {
        await this.makeSure(svc);
        this.take(svc);
      },
      stop: () => this.leave(svc),
    });
    const { group, known, calls } = svc;
    const noticeMembers = (): void => { void this.noticeMembers(svc); };
    svc.onMembers.add(noticeMembers);
    this.stops.push(
      () => { svc.onMembers.delete(noticeMembers); },
      calls.handle(PASSED_CALL, (raw) => this.doPassed(PassedSchema.parse(raw))),
      known.onMet((nodeId) => {
        this.look();
        for (const listener of [...this.comers]) listener({ nodeId, name: machineName(svc, nodeId) });
      }),
      // Who has it may just have been said.
      group.onEnvelope(({ kind }) => {
        if (kind !== 'election') return;
        queueMicrotask(() => this.noticeHolder(svc));
        void this.checkAbility();
      }),
      svc.rows.onTaken(PLACE_KIND, () => this.look()),
    );
    this.startCopying();
    if (!this.isInGroup(svc) && this.place === 'unclear') this.move('here');
    this.tell();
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
        const before = this.hadChat || part.chat() !== undefined ? undefined : this.place;
        if (before !== undefined) {
          // Should another machine have set it up, it works there.
          this.hadChat = true;
          this.place = 'unclear';
        }
        part.copy.take(changes);
        if (before === undefined) return;
        if (part.chat() !== undefined) {
          this.wasHere = false;
        } else {
          this.hadChat = false;
          this.place = before;
        }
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
  private claimOf(svc: ClusterService, nodeId: string): number {
    const isMain = nodeId === this.part?.mainMachine();
    const canAnswer = (nodeId === this.own ? this.canAnswer : undefined) ?? this.placeOf(svc, nodeId)?.canAnswer;
    return (isMain && this.part?.isMainChosen() ? 4 : 0) + (canAnswer ? 2 : 0) + (isMain ? 1 : 0);
  }

  /** Nothing says when the program of its chat is installed here or removed, so it is looked at with each round of the election. */
  private async checkAbility(): Promise<void> {
    const { part } = this;
    if (!part || this.isChecking) return;
    this.isChecking = true;
    try {
      const canAnswer = await part.canAnswer();
      if (this.part !== part || this.port.isEnding() || canAnswer === this.canAnswer) return;
      this.canAnswer = canAnswer;
      this.tell();
    } catch (err) {
      console.warn('[goodvibes-daemon] It could not be seen whether the assistant can answer on this machine:', err);
    } finally {
      this.isChecking = false;
    }
  }

  private isReady(svc: ClusterService): boolean {
    const hasAll = !svc.isLookingForPeers() && svc.copies.hasAll(COPY) && svc.copies.hasAll(FILES);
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
    const lost = this.others(svc).filter(({ nodeId, isHere }) => isHere && !svc.known.isOn(nodeId));
    await Promise.all(lost.map(({ nodeId }) => svc.reachPeer(nodeId)));
    if (!this.isReady(svc) || !this.isFree(svc)) throw new Error('The machine that has the assistant is in sight again');
  }

  /** What the other machines have said of themselves, also those that are off. */
  private others(svc: ClusterService): (Place & { readonly nodeId: string })[] {
    return svc.rows.list(PLACE_KIND).flatMap(({ id, value }) => {
      const place = id === this.own ? undefined : PlaceSchema.safeParse(value).data;
      return place ? [{ ...place, nodeId: id }] : [];
    });
  }

  /** The machines that are linked with another one and not with this one, which doesn't hear their part of the election. */
  private beyond(svc: ClusterService): (Place & { readonly nodeId: string })[] {
    return this.others(svc).filter(({ nodeId }) => ![undefined, nodeId].includes(svc.known.wayTo(nodeId)));
  }

  private hasToLeave(svc: ClusterService): boolean {
    const own = this.claimOf(svc, this.own);
    return this.beyond(svc).some(({ nodeId, isHere, isWaiting }) => {
      const claim = this.claimOf(svc, nodeId);
      return claim === own ? isHere && this.place === 'here' && nodeId < this.own : claim > own && (isHere || isWaiting);
    });
  }

  private take(svc: ClusterService): void {
    this.move('here');
    this.tell();
    this.becomeMain(svc);
  }

  /** The machine the user has set it up on is the main one, until they choose another. */
  private becomeMain(svc: ClusterService): void {
    if (!this.part || this.part.mainMachine() !== undefined) return;
    void this.change({ mainMachine: svc.group.nodeId, isMainChosen: false },'The main machine of the assistant could not be stored');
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
   * Settles when the reply has ended and the other machines have all of it. Unless it goes for sure, it stays when the group
   * has this machine keep it after all by then.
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
    let isInHurry = false;
    if (part && !this.port.isEnding()) {
      // A large file takes a while. Until it is there, the assistant works here.
      await new Promise<void>((resolve) => {
        this.goNow = () => {
          isInHurry = true;
          resolve();
        };
        void this.giveFiles(svc).then(resolve);
      });
      this.goNow = undefined;
    }
    await new Promise<void>((resolve) => {
      let stopHearing = (): void => {};
      const go = (): void => {
        stopHearing();
        this.goNow = undefined;
        if (this.isOutOfSight(svc) || !(this.goesForSure || this.port.isEnding() || this.isElsewhereNext(svc))) {
          resolve();
          return;
        }
        // Once it has gone, only the machine it is on says what it does.
        if (this.place === 'here') {
          this.isCutOff = part?.isAtWork() === true;
          part?.leave();
        }
        this.move('elsewhere');
        resolve();
      };
      if (!part?.isAtWork() || isInHurry || this.port.isEnding()) {
        go();
        return;
      }
      this.goNow = go;
      stopHearing = part.onRest(go);
    });
    if (this.place === 'here') return;
    await svc.copies.untilTaken(COPY);
    // What the last reply has made.
    if (!this.port.isEnding()) await this.giveFiles(svc);
    this.tell();
  }

  /** Settles when the other machines have all files as they are now. */
  private async giveFiles(svc: ClusterService): Promise<void> {
    await this.part?.filesLookedThrough();
    await svc.copies.untilTaken(FILES);
  }

  /** Before GoodVibes ends, once no reply runs any more: as much as there is time for. What is left comes with the next start. */
  async handOverFiles(): Promise<void> {
    const { svc } = this;
    if (svc && this.place === 'here' && svc.otherMemberIds().length > 0) await this.giveFiles(svc);
  }

  /** Before GoodVibes ends, once no reply runs any more: another machine goes on at once. */
  async handOver(): Promise<void> {
    const { svc } = this;
    if (!svc || this.place !== 'here' || svc.otherMemberIds().length === 0) return;
    this.goesForSure = true;
    this.goNow?.();
    await this.leave(svc);
    // Whoever takes it knows by then whether something was cut off here.
    await svc.copies.untilTaken('group');
    svc.giveUpAssistant();
    await svc.copies.untilTaken('group');
  }

  /** What this machine says of itself to all of the group. */
  private tell(isWaiting = false): void {
    const { svc } = this;
    if (!svc || !this.isInGroup(svc)) return;
    const hasChat = this.part?.chat() !== undefined;
    // What it said when it still had one would keep the others from taking it.
    if (!hasChat && svc.rows.get(PLACE_KIND, this.own) === undefined) return;
    const isHere = hasChat && this.place === 'here';
    svc.rows.put(PLACE_KIND, this.own, {
      isHere,
      isWaiting,
      canAnswer: this.canAnswer ?? this.placeOf(svc, this.own)?.canAnswer ?? false,
      ...(this.isCutOff && !isHere ? { isCutOff: true } : {}),
      zone: computerTimeZone(),
    } satisfies Place);
  }

  private placeOf(svc: ClusterService | undefined, nodeId: string): Place | undefined {
    return PlaceSchema.safeParse(svc?.rows.get(PLACE_KIND, nodeId)?.value).data;
  }

  private move(place: 'here' | 'elsewhere'): void {
    this.place = place;
    this.look();
    const isHere = place === 'here';
    if (isHere === this.wasHere) return;
    this.wasHere = isHere;
    for (const listener of [...this.movers]) listener(isHere);
  }

  /** This machine has it without having been elected, for example because it was set up here just now, and another one was. */
  private noticeHolder(svc: ClusterService): void {
    if (this.place === 'here' && this.isElsewhereNext(svc) && this.part?.chat() !== undefined) void this.leave(svc, false);
    this.look();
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

  where(): ReturnType<AssistantMachines['where']> {
    const { svc } = this;
    if (!svc || svc.otherMemberIds().length === 0) return undefined;
    const nodeId = this.isHere() ? this.own : this.holder(svc);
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
    const having = this.others(svc).filter(({ nodeId, isHere }) => isHere && svc.known.isOn(nodeId)).map(({ nodeId }) => nodeId);
    return having.find((nodeId) => nodeId === svc.assistantHolder()) ?? having[0];
  }

  onMove(listener: (isHere: boolean) => void): () => void {
    this.movers.add(listener);
    return () => { this.movers.delete(listener); };
  }

  cutOffFrom(): ReturnType<AssistantMachines['cutOffFrom']> {
    const { svc } = this;
    if (!svc || this.place !== 'here') return undefined;
    const lost = svc.rows.list(PLACE_KIND).flatMap(({ id: nodeId, value }) => {
      const place = PlaceSchema.safeParse(value).data;
      if (nodeId === this.own || !place || !(place.isCutOff || (place.isHere && !svc.known.isOn(nodeId)))) return [];
      return [{ nodeId, name: machineName(svc, nodeId), lastOnAt: svc.known.lastOnAt(nodeId) }];
    });
    return lost.sort((a, b) => (b.lastOnAt ?? 0) - (a.lastOnAt ?? 0))[0];
  }

  mayBeAtItToo(since: number): ReturnType<AssistantMachines['mayBeAtItToo']> {
    const { svc } = this;
    if (!svc) return undefined;
    const lost = svc.rows.list(PLACE_KIND).find(({ id }) => id !== this.own && !svc.known.isOn(id) && (svc.known.lastOnAt(id) ?? 0) >= since);
    return this.cutOffFrom() ?? (lost && { nodeId: lost.id, name: machineName(svc, lost.id) });
  }

  async passOn(method: string, given: unknown, signal: AbortSignal | undefined): Promise<unknown> {
    const params = withId(method, given);
    const caller = this.port.isForChat(method, params) ? limitedCaller() : undefined;
    for (;;) {
      const nodeId = await this.whenClear(signal);
      if (nodeId === undefined) return resultOf(asDone(await this.port.invoke(method, params)));
      const { svc } = this;
      if (!svc) continue;
      const changed = this.nextLook(signal);
      changed.catch(() => {});
      try {
        const done = DoneSchema.parse(await svc.known.call(nodeId, PASSED_CALL, { method, params, ...(caller ? { caller } : {}) }, signal));
        if (!done.isNotHere) return resultOf(done);
      } catch (err) {
        if (!(err instanceof RefusedError) || err.code !== 'LINK_LOST') throw err;
        // Whether it was done there is not known. A message is found again by its id.
        if (method !== 'turn.send' && method !== ARRIVED_CALL) {
          throw new Error(`The link to ${machineName(svc, nodeId)} was lost while this was done there. Look whether it was, and try again if not.`);
        }
      }
      await changed;
    }
  }

  private async doPassed({ method, params, caller }: z.infer<typeof PassedSchema>): Promise<Done> {
    if (!method.startsWith('assistant.') && !this.port.isForChat(method, params)) throw new Error(`"${method}" has nothing to do with the assistant`);
    // Right after its start this machine doesn't know of any assistant yet.
    if (this.part?.chat() === undefined || !this.isHere()) return { isNotHere: true };
    return asDone(await asCaller(caller, () => this.port.invoke(method, params)));
  }

  async whenClear(signal: AbortSignal | undefined): Promise<string | undefined> {
    for (;;) {
      if (this.isHere()) return undefined;
      const holder = this.svc && this.holder(this.svc);
      if (holder !== undefined) return holder;
      await this.nextLook(signal);
    }
  }

  private nextLook(signal: AbortSignal | undefined): Promise<void> {
    return new Promise((resolve, reject) => {
      const done = (): void => {
        this.lookers.delete(done);
        signal?.removeEventListener('abort', stop);
        resolve();
      };
      const stop = (): void => {
        this.lookers.delete(done);
        reject(new StoppedError());
      };
      if (signal?.aborted) {
        stop();
        return;
      }
      this.lookers.add(done);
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

  onMachineBack(listener: (machine: { readonly nodeId: string; readonly name: string }) => void): () => void {
    this.comers.add(listener);
    return () => { this.comers.delete(listener); };
  }
}
