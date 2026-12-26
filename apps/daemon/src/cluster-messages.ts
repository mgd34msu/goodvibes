/**
 * Several of the user's machines may have the same chat or mail account set up. They settle here which one answers a
 * message: the one that leads the group if it has the place too, else the one with the first id, for as long as it is
 * there. Whichever machine gets the message hands it to that one, and before a machine answers it asks the others
 * whether one of them has.
 */
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { firstChars, unrefTimer } from '@goodvibes/contracts';
import type { ArrivedMessage, MessageSharing, MessageTaker } from '@goodvibes/mod-channels';
import type { ClusterService } from '@goodvibes/mod-cluster';
import type { DaemonContext } from './daemon-context.ts';
import { machineName, MeshAsker, type MeshEnvelope } from './mesh-asker.ts';
import { MeshPaths } from './mesh-paths.ts';
import type { ChatMachines } from './shared-chats.ts';

/** An earlier version sends nothing of this kind. */
const KINDS = 'message.';
const ASK_KIND = 'message.ask';
const TEXT_KIND = 'message.text';
const TAKEN_KIND = 'message.taken';
const PLACES_KIND = 'message.places';
const PLACES_SETTING = 'cluster.messagePlaces';
/** A part of a text that is sure to fit into one envelope. */
const PART_CHARS = 2_500;
const MAX_SENDER_CHARS = 256;

const DigestSchema = z.string().regex(/^[0-9a-f]{32}$/);
/** Only digests of the places and accounts go to the other machines. */
const PlacesSchema = z.object({ places: z.array(DigestSchema).max(1_000), accounts: z.array(DigestSchema).max(1_000) });
/** `isEarlier`: that machine went back to a version that knows nothing of this. It tells its places anew once it is updated. */
const KnownPlacesSchema = z.record(z.string(), PlacesSchema.extend({ isEarlier: z.literal(true).optional() }));
type Places = z.infer<typeof PlacesSchema>;
type KnownPlaces = z.infer<typeof KnownPlacesSchema>[string];
/** How often is looked who leads the group, while that is not clear yet. */
const LEADER_LOOK_MS = 250;

const AboutSchema = z.object({ place: DigestSchema, id: z.string().min(1).max(1_024) });
const AskIdSchema = z.object({ askId: z.string().min(1).max(64) });
const AskSchema = z.discriminatedUnion('what', [
  AboutSchema.extend({
    what: z.literal('offer'),
    sender: z.string().max(MAX_SENDER_CHARS),
    content: z.string().max(PART_CHARS).optional(),
    textId: z.string().max(64).optional(),
    isGroup: z.boolean().optional(),
    isDirect: z.boolean().optional(),
    writtenAt: z.string().max(64).optional(),
    isClaimed: z.boolean().optional(),
  }),
  /** `isOnlyAsked`: to know whether somebody has the message, and not to answer it. */
  AboutSchema.extend({ what: z.literal('claim'), isOnlyAsked: z.boolean().optional() }),
  z.object({ what: z.literal('reply'), place: DigestSchema, textId: z.string().max(64), isOneOfSeveral: z.boolean() }),
  /** Nothing but whether it is there, and whether a purchase there waits for an answer. */
  z.object({ what: z.literal('state') }),
]);
const AnswerSchema = z.object({
  /** It is answered, there or by yet another machine. */
  has: z.boolean().optional(),
  /** That machine comes first, or is answering it. */
  isBusy: z.boolean().optional(),
  /** One of the machines that are linked has claimed the message at the chat service, so nobody else answers it. */
  isClaimed: z.boolean().optional(),
  /** A purchase there waits for the user's answer. */
  awaitsReply: z.boolean().optional(),
});
type Answer = z.infer<typeof AnswerSchema>;
type Ask = Readonly<Record<string, unknown>>;
const TextSchema = z.object({ textId: z.string().min(1).max(64), text: z.string().max(PART_CHARS) });

const TextIdSchema = z.object({ textId: z.string().min(1).max(64) });

/** What the machines tell each other beside the messages about the chats they share. */
export interface ChatSharer {
  start(): void;
  /** There is a way to that machine, and it has said which chats it has. */
  met(nodeId: string): void;
  /** The way to that machine is lost. */
  gone(nodeId: string): Promise<void>;
  /** Another machine has answered a message of this chat and can't be asked what it said. */
  missed(place: string): void;
  receive(nodeId: string, kind: string, about: unknown): void;
}

interface Claim {
  /** A machine that asked for the message meanwhile and comes first. */
  leftTo?: string | undefined;
  isWon: boolean;
  readonly isLast: boolean;
  done: Promise<boolean>;
}

export class SharedMessages implements MessageSharing {
  private readonly takers: (() => MessageTaker | null | undefined)[] = [];
  private svc: ClusterService | null = null;
  private paths: MeshPaths | null = null;
  private asker: MeshAsker | null = null;
  private others: ChatMachines | undefined;
  private isStarted = false;
  private startup: Promise<void> | undefined;
  /** What the other machines have set up, also from before a restart. */
  private known: Map<string, KnownPlaces> | undefined;
  /** What each linked machine was told last of the places here. */
  private readonly told = new Map<string, string>();
  /** Long texts that are on their way here, by the machine and the text. */
  private readonly texts = new Map<string, string>();
  private readonly settling = new Map<string, Promise<boolean>>();
  private readonly claims = new Map<string, Claim>();
  /** The messages of one place are answered one after the other. */
  private readonly turns = new Map<string, Promise<unknown>>();
  /** The messages this machine, or one that is linked, has claimed at the chat service. */
  private readonly claimed = new Set<string>();
  /** The messages another machine was told to go on with, by that machine. */
  private readonly left = new Map<string, string>();
  /** The machine that led the group when its link was lost. */
  private lostLeader: string | undefined;

  constructor(private readonly getDaemon: () => Pick<DaemonContext, 'sink' | 'whenToolsReady'> & { readonly sharedChats?: ChatSharer | undefined }) {}

  private get chats(): ChatSharer | undefined {
    return this.getDaemon().sharedChats;
  }

  /** The other machines, for what is said in the chats they share; undefined while there is no group. */
  machines(): ChatMachines | undefined {
    return this.others;
  }

  addTaker(taker: () => MessageTaker | null | undefined): void {
    this.takers.push(taker);
  }

  connect(svc: ClusterService): void {
    this.svc = svc;
    this.paths = new MeshPaths(svc, { found: (nodeId) => this.meet(nodeId), lost: (nodeId) => this.lostWay(nodeId) });
    this.asker = new MeshAsker(this.paths, ASK_KIND, 'message.answer');
    this.others = {
      nodeId: svc.group.nodeId,
      nameOf: (nodeId) => machineName(svc, nodeId),
      othersWith: (place) => this.othersWith(place, 'places'),
      placesOf: (nodeId) => (this.isMember(nodeId) ? this.knownPlaces().get(nodeId)?.places : undefined) ?? [],
      canReach: (nodeId) => this.canReach(nodeId),
      isFirst: (place) => {
        const order = this.order(svc, place, 'places');
        return order[0] === svc.group.nodeId && this.firstUnclear(svc, order) === undefined;
      },
      lookFor: (nodeId) => this.lookFor(nodeId),
      tellMachine: (nodeId, kind, about) => {
        this.send(nodeId, kind, { textId: this.sendText(nodeId, JSON.stringify(about)) });
      },
    };
    void this.started().then(() => {
      this.placesChanged();
      this.chats?.start();
    }).catch(() => {});
  }

  disconnect(): void {
    this.svc = null;
    this.others = undefined;
    this.paths?.dispose();
    this.paths = null;
    this.asker?.dispose();
    this.asker = null;
    this.told.clear();
    this.texts.clear();
  }

  /** The link to that machine is gone. */
  lost(nodeId: string): void {
    if (this.svc?.group.roles.holder('automation') === nodeId) this.lostLeader = nodeId;
    this.paths?.lostLink(nodeId);
  }

  private lostWay(nodeId: string): void {
    this.told.delete(nodeId);
    for (const key of this.texts.keys()) if (key.startsWith(`${nodeId}\0`)) this.texts.delete(key);
    this.asker?.lost(nodeId);
    void this.chats?.gone(nodeId);
  }

  isShared(place: string): boolean {
    if (this.isStarted && !this.svc) return false;
    return this.othersWith(digestOf(place), 'places').length > 0;
  }

  isSharedWithEarlier(place: string): boolean {
    return this.othersWith(digestOf(place), 'places').some((nodeId) => this.isEarlier(nodeId));
  }

  fetchesHere(account: string): boolean {
    const { svc } = this;
    if (!svc) return true;
    if (this.earlierLeader(svc, digestOf(account), 'accounts')) return false;
    const order = this.order(svc, digestOf(account), 'accounts');
    // The messages wait at the service that has them until it is clear which machine fetches them.
    return !this.firstUnclear(svc, order) && (order[0] ?? svc.group.nodeId) === svc.group.nodeId;
  }

  placeAmongUnreached(account: string): number | undefined {
    const { svc } = this;
    const unreached = svc ? this.unreached(digestOf(account), 'accounts') : [];
    return svc && unreached.length > 0 ? unreached.filter((nodeId) => nodeId < svc.group.nodeId).length : undefined;
  }

  placesChanged(): void {
    if (!this.isStarted || !this.svc) return;
    for (const { nodeId } of this.svc.group.listMembers()) if (this.canReach(nodeId) && this.tell(nodeId)) this.chats?.met(nodeId);
  }

  settle(message: ArrivedMessage): Promise<boolean> {
    const key = `${message.place}\0${message.id}`;
    const running = this.settling.get(key);
    if (running) return running;
    const settled = this.route(message).finally(() => this.settling.delete(key));
    this.settling.set(key, settled);
    return settled;
  }

  async isKnown({ place, id }: Pick<ArrivedMessage, 'place' | 'id'>): Promise<boolean> {
    if (!this.isShared(place)) return false;
    await this.started();
    const digest = digestOf(place);
    for (;;) {
      const { svc } = this;
      if (!svc) return false;
      const others = this.order(svc, digest, 'places').filter((nodeId) => nodeId !== svc.group.nodeId);
      const unclear = svc.isLookingForPeers() ? this.firstUnclear(svc, others) : undefined;
      if (unclear !== undefined) {
        await this.lookFor(unclear);
        continue;
      }
      const linked = others.filter((nodeId) => this.canReach(nodeId));
      const answers = await Promise.all(linked.map((nodeId) => this.ask(nodeId, () => ({ what: 'claim', place: digest, id, isOnlyAsked: true }))));
      return answers.some((answer) => answer?.has === true || answer?.isBusy === true);
    }
  }

  /** Whether a purchase on another machine waits for an answer from the same chats. */
  async isReplyAwaitedElsewhere(): Promise<boolean> {
    const { asker } = this;
    if (!asker) return false;
    const accounts = this.digestsHere('accounts');
    const nodeIds = [...this.knownPlaces()].filter(([nodeId, known]) =>
      !known.isEarlier && known.accounts.some((account) => accounts.includes(account)) && this.canReach(nodeId)).map(([nodeId]) => nodeId);
    const answers = await Promise.all(nodeIds.map((nodeId) => asker.ask(nodeId, { what: 'state' })));
    return answers.some((answer) => AnswerSchema.safeParse(answer).data?.awaitsReply === true);
  }

  receive(arrived: MeshEnvelope): void {
    const { paths } = this;
    this.asker?.heardOf((nodeId) => nodeId === arrived.senderId || paths?.wayTo(nodeId) === arrived.senderId);
    this.meet(arrived.senderId);
    const env = paths ? paths.receive(arrived) : arrived;
    if (!env) return;
    // One that was only too busy to answer.
    if (env.kind.startsWith(KINDS)) this.noteEarlier(env.senderId, false);
    this.asker?.receive(env);
    if (env.kind === PLACES_KIND) {
      const places = PlacesSchema.safeParse(env.payload).data;
      if (!places) return;
      this.keepPlaces(env.senderId, places);
      void this.started().then(() => this.chats?.met(env.senderId));
    } else if (env.kind === TEXT_KIND) {
      const part = TextSchema.safeParse(env.payload).data;
      const key = `${env.senderId}\0${part?.textId}`;
      if (part) this.texts.set(key, `${this.texts.get(key) ?? ''}${part.text}`);
    } else if (env.kind === TAKEN_KIND) {
      const about = AboutSchema.safeParse(env.payload).data;
      const here = about && this.takerOf(about.place);
      if (about) this.left.delete(claimKey(about.place, about.id));
      if (here) here.taker.noteTaken({ place: here.place, id: about.id });
    } else if (env.kind === ASK_KIND) {
      const askId = AskIdSchema.safeParse(env.payload).data?.askId;
      const ask = AskSchema.safeParse(env.payload).data;
      const { asker } = this;
      if (!askId) return;
      asker?.hear(env.senderId, askId);
      void (ask ? this.answerTo(env.senderId, ask) : Promise.resolve({ has: false })).catch((): Answer => ({ has: false }))
        .then((answer) => asker?.answer(env.senderId, askId, answer));
    } else {
      const textId = TextIdSchema.safeParse(env.payload).data?.textId;
      const text = textId === undefined ? undefined : this.textOf(env.senderId, textId);
      if (text !== undefined) this.chats?.receive(env.senderId, env.kind, JSON.parse(text));
    }
  }

  /** There is a way to that machine now. */
  private meet(nodeId: string): void {
    if (!this.isStarted || this.told.has(nodeId)) return;
    this.tell(nodeId);
    // It may have gone back to a version that knows nothing of this.
    if (this.told.has(nodeId) && this.knownPlaces().has(nodeId) && !this.isEarlier(nodeId)) void this.ask(nodeId, () => ({ what: 'state' }));
  }

  /** Hands a message to the machines that have its place, one after the other, until one has it. */
  private async route(message: ArrivedMessage): Promise<boolean> {
    await this.started();
    const digest = digestOf(message.place);
    const tried = new Set<string>();
    for (;;) {
      const { svc } = this;
      const taker = this.takerOf(digest)?.taker;
      if (!svc) return taker !== undefined && await this.takeHere(message, taker, true);
      if (taker?.isTaken(message)) return true;
      const order = this.order(svc, digest, 'places').filter((nodeId) => !tried.has(nodeId));
      const unclear = this.firstUnclear(svc, order);
      if (unclear !== undefined) {
        await this.lookFor(unclear);
        continue;
      }
      const next = order[0];
      if (next === undefined) return taker?.accepts(message) === true && await this.claim(message, digest, true);
      tried.add(next);
      if (next === svc.group.nodeId ? await this.claim(message, digest) : await this.offer(next, message, digest)) {
        taker?.noteTaken(message);
        return true;
      }
    }
  }

  /**
   * Answers a message here if no other machine has it or comes first; false when it can't be answered here. With
   * `isLast`, none of them can, and the chat is told once.
   */
  private claim(message: ArrivedMessage, digest: string, isLast = false): Promise<boolean> {
    const key = claimKey(digest, message.id);
    const running = this.claims.get(key);
    if (running && (running.isLast || !isLast)) return running.done;
    const claim: Omit<Claim, 'done'> = { isWon: false, isLast };
    const done = (this.turns.get(digest) ?? Promise.resolve()).then(() => this.takeOver(message, digest, claim));
    const turn = done.catch(() => {}).then(() => {
      if (this.claims.get(key)?.done === done) this.claims.delete(key);
      if (this.turns.get(digest) === turn) this.turns.delete(digest);
    });
    this.turns.set(digest, turn);
    this.claims.set(key, Object.assign(claim, { done }));
    return done;
  }

  private async takeOver(message: ArrivedMessage, digest: string, claim: Omit<Claim, 'done'>): Promise<boolean> {
    for (;;) {
      const { svc } = this;
      const taker = this.takerOf(digest)?.taker;
      if (!taker?.accepts(message)) return false;
      if (taker.isTaken(message)) return true;
      if (!svc) return this.takeHere(message, taker, true);
      const earlier = this.earlierLeader(svc, digest, 'places');
      if (earlier?.isUnclear) {
        await this.lookForLeader(earlier.nodeId);
        continue;
      }
      if (earlier) {
        this.leaveTo(earlier.nodeId, claimKey(digest, message.id));
        taker.noteTaken(message);
        this.chats?.missed(digest);
        return true;
      }
      const others = this.order(svc, digest, 'places').filter((nodeId) => nodeId !== svc.group.nodeId);
      const unclear = svc.isLookingForPeers() ? this.firstUnclear(svc, others) : undefined;
      if (unclear !== undefined) {
        await this.lookFor(unclear);
        continue;
      }
      const leftTo = this.left.get(claimKey(digest, message.id));
      if (leftTo !== undefined && !this.canReach(leftTo)) {
        // It has the message, and what it has begun it brings to an end, also after a restart.
        taker.noteTaken(message);
        this.chats?.missed(digest);
        return true;
      }
      claim.leftTo = undefined;
      const linked = others.filter((nodeId) => this.canReach(nodeId));
      const answers = await Promise.all(linked.map(async (nodeId) =>
        ({ nodeId, ...await this.ask(nodeId, () => ({ what: 'claim', place: digest, id: message.id })) })));
      if (answers.some(({ isClaimed }) => isClaimed)) this.noteClaimed(digest, message.id);
      if (answers.some(({ has }) => has)) {
        taker.noteTaken(message);
        return true;
      }
      const first = answers.find(({ isBusy }) => isBusy)?.nodeId ?? claim.leftTo;
      if (first !== undefined) {
        if (!await this.offer(first, message, digest)) continue;
        taker.noteTaken(message);
        return true;
      }
      claim.isWon = true;
      const isTaken = await this.isAnsweredElsewhere(svc, message, digest, taker)
        || await this.takeHere(message, taker, claim.isLast, answers.filter(({ awaitsReply }) => awaitsReply).map(({ nodeId }) => nodeId));
      if (isTaken) for (const nodeId of linked) this.send(nodeId, TAKEN_KIND, { place: digest, id: message.id });
      return isTaken;
    }
  }

  /** Another machine that has the chat may be there although it can't be reached. The chat service knows whether that one answers. */
  private async isAnsweredElsewhere(svc: ClusterService, message: ArrivedMessage, digest: string, taker: MessageTaker): Promise<boolean> {
    if (!taker.claimAtService || this.claimed.has(claimKey(digest, message.id)) || this.unreached(digest, 'places').length === 0) return false;
    const { nodeId } = svc.group;
    // When the service can't be asked, it is answered here: twice is better than not at all.
    const isMine = await taker.claimAtService(message, { nodeId, name: machineName(svc, nodeId) }).catch(() => true);
    if (isMine) {
      this.noteClaimed(digest, message.id);
    } else {
      taker.noteTaken(message);
      this.chats?.missed(digest);
    }
    return !isMine;
  }

  private noteClaimed(digest: string, id: string): void {
    if (this.claimed.size >= 1_000) this.claimed.clear();
    this.claimed.add(claimKey(digest, id));
  }

  /**
   * Answers it. A message the user wrote to the bot alone may be the answer to a question about a purchase, here or on
   * one of `waiting`.
   */
  private async takeHere(message: ArrivedMessage, taker: MessageTaker, isLast: boolean, waiting: readonly string[] = []): Promise<boolean> {
    if (message.isDirect && !taker.isTaken(message)) {
      const isHere = taker.isReplyAwaited?.() === true;
      const isOneOfSeveral = waiting.length + Number(isHere) > 1;
      const place = digestOf(message.place);
      let isReply = isHere && await taker.offerReply?.(message.content, isOneOfSeveral) === true;
      for (const nodeId of isReply ? [] : waiting) {
        const answer = await this.ask(nodeId, () => ({ what: 'reply', place, isOneOfSeveral, textId: this.sendText(nodeId, message.content) }));
        isReply ||= answer?.has === true;
      }
      if (isReply) {
        taker.noteTaken(message);
        return true;
      }
    }
    return taker.take(message, isLast);
  }

  /** Hands the message to another machine; false when that one can't answer it or isn't there. */
  private async offer(nodeId: string, message: ArrivedMessage, place: string): Promise<boolean> {
    const { id, content, isGroup, isDirect, writtenAt } = message;
    const about = {
      what: 'offer', place, id, sender: firstChars(message.sender, MAX_SENDER_CHARS),
      ...(isGroup ? { isGroup } : {}), ...(isDirect ? { isDirect } : {}), ...(writtenAt ? { writtenAt } : {}),
      ...(this.claimed.has(claimKey(place, id)) ? { isClaimed: true } : {}),
    };
    const answer = await this.ask(nodeId, () =>
      ({ ...about, ...(content.length > PART_CHARS ? { textId: this.sendText(nodeId, content) } : { content }) }));
    if (answer?.isClaimed) this.noteClaimed(place, id);
    return answer?.has === true;
  }

  private sendText(nodeId: string, text: string): string {
    const textId = randomUUID();
    for (let at = 0; at < text.length; at += PART_CHARS) this.send(nodeId, TEXT_KIND, { textId, text: text.slice(at, at + PART_CHARS) });
    return textId;
  }

  private textOf(nodeId: string, textId: string | undefined): string | undefined {
    const key = `${nodeId}\0${textId}`;
    const text = this.texts.get(key);
    this.texts.delete(key);
    return text;
  }

  private async answerTo(nodeId: string, ask: z.infer<typeof AskSchema>): Promise<Answer> {
    // What was answered before a restart is only known once everything has started.
    await this.started();
    const awaitsReply = this.takers.some((get) => get()?.isReplyAwaited?.() === true) ? { awaitsReply: true } : {};
    if (ask.what === 'state') return awaitsReply;
    const here = this.takerOf(ask.place);
    if (ask.what === 'reply') {
      const text = this.textOf(nodeId, ask.textId);
      return { has: text !== undefined && await here?.taker.offerReply?.(text, ask.isOneOfSeveral) === true };
    }
    if (!here) return { has: false };
    const { taker, place } = here;
    const { id } = ask;
    const key = claimKey(ask.place, id);
    // It was left to that very machine.
    if (taker.isTaken({ place, id }) && (this.left.get(key) !== nodeId || (ask.what === 'claim' && ask.isOnlyAsked))) return { has: true };
    const claim = this.claims.get(key);
    const isClaimed = (): Answer => (this.claimed.has(key) ? { isClaimed: true } : {});
    if (ask.what === 'offer') {
      const { sender, isGroup, isDirect, writtenAt } = ask;
      if (ask.isClaimed) this.noteClaimed(ask.place, id);
      this.left.delete(key);
      const content = ask.content ?? this.textOf(nodeId, ask.textId);
      // Asked for the second time, its text is no longer there, but it is still being answered.
      const has = await (claim ? claim.done : content !== undefined && this.claim({ place, id, sender, content, isGroup, isDirect, writtenAt }, ask.place));
      return { has, ...isClaimed() };
    }
    if (ask.isOnlyAsked) return claim ? { isBusy: true } : {};
    // Another one answers it, and only this machine may be linked with that one.
    const { svc } = this;
    const earlier = svc && this.earlierLeader(svc, ask.place, 'places');
    if (earlier && !earlier.isUnclear) return { has: true };
    // Both want it at the same time: the one with the first id goes on.
    if (claim && (claim.isWon || (this.svc?.group.nodeId ?? '') < nodeId)) return { isBusy: true };
    if (claim) claim.leftTo = nodeId;
    this.leaveTo(nodeId, key);
    return { ...awaitsReply, ...isClaimed() };
  }

  private leaveTo(nodeId: string, key: string): void {
    if (this.left.size >= 1_000) this.left.clear();
    this.left.set(key, nodeId);
  }

  /**
   * What that machine answers; undefined when it is gone. One whose link is lost in the middle may have begun, so it
   * is asked again if it is back at once, or if there is another way to it.
   */
  private async ask(nodeId: string, about: () => Ask): Promise<Answer | undefined> {
    for (;;) {
      const { paths, asker } = this;
      if (!paths || !asker) return undefined;
      const way = paths.wayTo(nodeId);
      const asked = await asker.askPatiently(nodeId, about());
      if (asked.isUnknown) {
        this.noteEarlier(nodeId, true);
        return undefined;
      }
      const answer = AnswerSchema.safeParse(asked.answer).data;
      if (answer) return answer;
      const isLost = paths.mayReach(nodeId);
      if (isLost) await this.lookFor(nodeId);
      if (!paths.canReach(nodeId) || (!isLost && paths.wayTo(nodeId) === way)) return undefined;
    }
  }

  private async lookFor(nodeId: string): Promise<void> {
    await this.paths?.lookFor(nodeId, (at) => void this.asker?.ask(at, { what: 'state' }));
  }

  private isEarlier(nodeId: string): boolean {
    return this.knownPlaces().get(nodeId)?.isEarlier === true;
  }

  /**
   * With an earlier version a machine answers its chats without asking anybody, but only as long as it leads the group:
   * that one, or one of which it is not clear yet.
   */
  private earlierLeader(svc: ClusterService, digest: string, kind: keyof Places): { readonly nodeId: string; readonly isUnclear: boolean } | undefined {
    const leader = svc.group.roles.holder('automation');
    for (const nodeId of this.othersWith(digest, kind)) {
      if (!this.isEarlier(nodeId)) continue;
      const isLinked = this.canReach(nodeId);
      const isUnclear = isLinked ? leader === null && svc.isLookingForPeers() : this.paths?.mayReach(nodeId) === true;
      if (isUnclear || (isLinked && leader === nodeId)) return { nodeId, isUnclear };
    }
    return undefined;
  }

  private async lookForLeader(nodeId: string): Promise<void> {
    if (!this.canReach(nodeId)) await this.lookFor(nodeId);
    else await new Promise<void>((resolve) => { unrefTimer(setTimeout(resolve, LEADER_LOOK_MS)); });
  }

  private takerOf(digest: string): { readonly taker: MessageTaker; readonly place: string } | undefined {
    for (const get of this.takers) {
      const taker = get();
      const place = taker?.places().find((p) => digestOf(p) === digest);
      if (taker && place !== undefined) return { taker, place };
    }
    return undefined;
  }

  private digestsHere(kind: keyof Places): string[] {
    return this.takers.flatMap((get) => (kind === 'places' ? get()?.places() : get()?.accounts?.()) ?? []).map(digestOf);
  }

  /** The machines that have this place or account and are there, or may be; the one that answers comes first. */
  private order(svc: ClusterService, digest: string, kind: keyof Places): string[] {
    const { group } = svc;
    const nodeIds = this.digestsHere(kind).includes(digest) ? [group.nodeId] : [];
    for (const [nodeId, known] of this.knownPlaces()) {
      if (!known.isEarlier && known[kind].includes(digest) && this.isMember(nodeId) && (this.canReach(nodeId) || this.paths?.mayReach(nodeId))) nodeIds.push(nodeId);
    }
    if (nodeIds.length < 2) return nodeIds;
    // Two that only reach each other over a third one may each take itself for the leader.
    if (this.paths?.areAllLinked(nodeIds) === false) return nodeIds.sort();
    const leader = this.lostLeader !== undefined && this.paths?.mayReach(this.lostLeader) ? this.lostLeader : group.roles.holder('automation');
    return nodeIds.sort((a, b) => Number(b === leader) - Number(a === leader) || (a < b ? -1 : 1));
  }

  /**
   * A machine that may be there without a link, and has to be waited for: the first one. This machine doesn't know who
   * answers when it has just begun or was asleep, and waits for all of them then.
   */
  private firstUnclear(svc: ClusterService, order: readonly string[]): string | undefined {
    const candidates = svc.isLookingForPeers() ? order : order.slice(0, 1);
    return candidates.find((nodeId) => nodeId !== svc.group.nodeId && !this.canReach(nodeId));
  }

  /** The machines that have this place or account and can't be asked: they are off, or there without a way to this one. */
  private unreached(digest: string, kind: keyof Places): string[] {
    return this.othersWith(digest, kind).filter((nodeId) => !this.canReach(nodeId));
  }

  private othersWith(digest: string, kind: keyof Places): string[] {
    return [...this.knownPlaces()].filter(([nodeId, known]) => known[kind].includes(digest) && this.isMember(nodeId)).map(([nodeId]) => nodeId);
  }

  private canReach(nodeId: string): boolean {
    return this.paths?.canReach(nodeId) === true;
  }

  private isMember(nodeId: string): boolean {
    return !this.svc || this.svc.group.listMembers().some((m) => m.nodeId === nodeId && !m.revoked);
  }

  /** False when that machine knows the places here already, or can't be told. */
  private tell(nodeId: string): boolean {
    const about = { places: this.digestsHere('places'), accounts: this.digestsHere('accounts') };
    const text = JSON.stringify(about);
    if (this.told.get(nodeId) === text) return false;
    this.told.set(nodeId, text);
    if (this.send(nodeId, PLACES_KIND, about)) return true;
    this.told.delete(nodeId);
    return false;
  }

  private send(nodeId: string, kind: string, payload: Ask): boolean {
    try {
      this.paths?.sendEnvelope(kind, payload, nodeId);
      return true;
    } catch {
      // It is told when it is linked again, and asks before it answers anything.
      return false;
    }
  }

  private knownPlaces(): Map<string, KnownPlaces> {
    this.known ??= new Map(Object.entries(KnownPlacesSchema.safeParse(this.getDaemon().sink.getSetting<unknown>(PLACES_SETTING, {})).data ?? {}));
    return this.known;
  }

  private keepPlaces(nodeId: string, places: KnownPlaces): void {
    const known = this.knownPlaces();
    if (JSON.stringify(known.get(nodeId)) === JSON.stringify(places)) return;
    known.set(nodeId, places);
    for (const id of known.keys()) if (!this.isMember(id)) known.delete(id);
    this.getDaemon().sink.setSetting(PLACES_SETTING, Object.fromEntries(known));
  }

  private noteEarlier(nodeId: string, isEarlier: boolean): void {
    const known = this.knownPlaces().get(nodeId);
    if (!known || (known.isEarlier === true) === isEarlier) return;
    const { places, accounts } = known;
    this.keepPlaces(nodeId, { places, accounts, ...(isEarlier ? { isEarlier } : {}) });
  }

  /** Until all modules have started, the places here are not all known. */
  private started(): Promise<void> {
    this.startup ??= this.getDaemon().whenToolsReady([]).then(() => { this.isStarted = true; });
    return this.startup;
  }
}

const claimKey = (digest: string, id: string): string => `${digest}\0${id}`;

const digests = new Map<string, string>();

export function digestOf(place: string): string {
  let digest = digests.get(place);
  if (digest === undefined) {
    digest = createHash('sha256').update('goodvibes-message-place-v1\0').update(place).digest('hex').slice(0, 32);
    if (digests.size >= 1_000) digests.clear();
    digests.set(place, digest);
  }
  return digest;
}
