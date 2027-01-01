/**
 * Several of the user's machines may have the same chat or mail account set up. They settle here which one answers a
 * message: the one that leads the group if it has the place too, else the one with the first id, for as long as it is
 * there. Whichever machine gets the message hands it to that one, and before a machine answers it asks the others
 * whether one of them has.
 */
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { firstChars, unrefTimer } from '@goodvibes/contracts';
import type { ArrivedMessage, MessageSharing, MessageTaker, SaidAround } from '@goodvibes/mod-channels';
import type { ClusterService } from '@goodvibes/mod-cluster';
import type { DaemonContext } from './daemon-context.ts';
import type { ChatsHandover } from './daemon-shutdown.ts';
import { machineName, MeshAsker, type MeshEnvelope } from './mesh-request-client.ts';
import { MeshPaths } from './mesh-paths.ts';
import type { PurchaseChats, PurchaseMachines } from './purchase-chats.ts';
import type { ChatMachines } from './chat-replication.ts';

/** An earlier version sends nothing of this kind. */
const KINDS = 'message.';
const ASK_KIND = 'message.ask';
const TEXT_KIND = 'message.text';
const TAKEN_KIND = 'message.taken';
const PLACES_KIND = 'message.places';
const PURCHASES_KIND = 'message.purchases';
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
/** How often is looked what a machine with an earlier version says of itself, while that is not clear yet. */
const LEADER_LOOK_MS = 250;
/** How often a chat is looked at for an answer of such a machine. */
const ANSWER_LOOK_MS = 2_000;
/** Such a machine has answered by then, if it has the message at all. */
const ANSWERED_MS = 20_000;
/** It asks Telegram every five seconds. What waited there for half of that before its lead ended, it has rather got than not. */
const SURELY_FETCHED_MS = 2_500;
/** In a chat that never comes to rest it isn't waited for longer. */
const LONGEST_MS = 60_000;
/** What was written has arrived here by then. */
const ARRIVED_MS = 2_500;
/** A message that has just come can't have an answer yet from a machine that isn't there. */
const JUST_CAME_MS = 5_000;
/** So many messages are looked for in the chat once such a machine has ended. */
const MAX_LEFT = 200;

const AboutSchema = z.object({ place: DigestSchema, id: z.string().min(1).max(1_024) });
const AskIdSchema = z.object({ askId: z.string().min(1).max(64) });
const AskSchema = z.discriminatedUnion('what', [
  AboutSchema.extend({
    what: z.literal('offer'),
    sender: z.string().max(MAX_SENDER_CHARS),
    content: z.string().max(PART_CHARS).optional(),
    textId: z.string().max(64).optional(),
    /** Where its files are, sent like a long text. */
    filesId: z.string().max(64).optional(),
    isGroup: z.boolean().optional(),
    isDirect: z.boolean().optional(),
    writtenAt: z.string().max(64).optional(),
    /** `cameAt` as so many milliseconds ago, because the clocks of two machines differ. */
    cameAgo: z.object({ from: z.number(), to: z.number(), since: z.number().optional(), fetched: z.enum(['yes', 'maybe']).optional() }).optional(),
    isSeen: z.boolean().optional(),
    isClaimed: z.boolean().optional(),
  }),
  /** `isOnlyAsked`: to know whether somebody has the message, and not to answer it. */
  AboutSchema.extend({ what: z.literal('claim'), isOnlyAsked: z.boolean().optional() }),
  /** The user has written this in a chat that a purchase there waits in. `channel` is what the chat is called here. */
  AboutSchema.extend({
    what: z.literal('reply'),
    textId: z.string().max(64),
    sender: z.string().max(MAX_SENDER_CHARS),
    channel: z.string().max(MAX_SENDER_CHARS),
    others: z.object({ isToDecide: z.boolean(), isAtBank: z.boolean(), isTold: z.boolean() }).optional(),
  }),
  /** Has a text about a purchase written into a chat that only that machine has. */
  AboutSchema.extend({ what: z.literal('tell'), textId: z.string().max(64) }),
  /** Nothing but whether it is there. */
  z.object({ what: z.literal('state') }),
]);
export type PurchaseAsk = Extract<z.infer<typeof AskSchema>, { readonly what: 'reply' | 'tell' }>;
const AnswerSchema = z.object({
  /** It is answered, there or by yet another machine. */
  has: z.boolean().optional(),
  /** That machine comes first, or is answering it. */
  isBusy: z.boolean().optional(),
  /** It came to that machine before its update, and it isn't known there whether it was answered. */
  isOnlyNoted: z.boolean().optional(),
  /** One of the machines that are linked has claimed the message at the chat service, so nobody else answers it. */
  isClaimed: z.boolean().optional(),
  /** That machine had just begun when it was asked first, and the text went past it. */
  lacksText: z.boolean().optional(),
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
  /** That machine has an earlier version, and maybe had this one before. */
  isBackAsBefore(nodeId: string): Promise<void>;
  /** Another machine has answered a message of this chat and can't be asked what it said. */
  missed(place: string): void;
  receive(nodeId: string, kind: string, about: unknown): void;
}

interface Claim {
  /** A machine that asked for the message meanwhile and comes first. */
  leftTo?: string | undefined;
  isWon: boolean;
  readonly isLast: boolean;
  readonly cameAt: Times | undefined;
  done: Promise<boolean>;
}

/** A message that is left to a machine with an earlier version, which tells nobody whether it has answered it. */
interface LeftToEarlier {
  readonly nodeId: string;
  readonly message: ArrivedMessage;
  readonly digest: string;
}

/** What the chat shows of the answers of a machine with an earlier version. */
interface AnswersThere {
  /** The chat gives out what was said in it. */
  readonly isShown: boolean;
  /** One of them belongs to the message in question. */
  readonly isAnswered: boolean;
  /** Messages it has to answer are without an answer, and have been since this one came. */
  readonly isBehind: boolean;
  readonly lastReply: string | undefined;
}

type Times = NonNullable<ArrivedMessage['cameAt']>;

/** Turns the times into how long ago they were, and back. */
function timesAgo({ from, to, since, ...rest }: Times): Times {
  const now = Date.now();
  return { ...rest, from: now - from, to: now - to, ...(since === undefined ? {} : { since: now - since }) };
}

/** Whoever brought the message brings it again after the next start. */
export const ENDS = 'GoodVibes is ending';

export class SharedMessages implements MessageSharing {
  private readonly takers: (() => MessageTaker | null | undefined)[] = [];
  private svc: ClusterService | null = null;
  private paths: MeshPaths | null = null;
  private asker: MeshAsker | null = null;
  private others: (ChatMachines & PurchaseMachines) | undefined;
  private purchases: PurchaseChats | undefined;
  private isStarted = false;
  private startup: Promise<void> | undefined;
  /** What the other machines have set up, also from before a restart. */
  private known: Map<string, KnownPlaces> | undefined;
  /** The machines that had an earlier version and have not said anew which chats they have. */
  private readonly updated = new Set<string>();
  /** What each linked machine was told last of the places here. */
  private readonly told = new Map<string, string>();
  /** Long texts that are on their way here, by the machine and the text. */
  private readonly texts = new Map<string, string>();
  private readonly settling = new Map<string, { readonly cameAt: Times | undefined; readonly done: Promise<boolean> }>();
  private readonly claims = new Map<string, Claim>();
  /** The messages of one place are answered one after the other. */
  private readonly turns = new Map<string, Promise<unknown>>();
  /** The messages this machine, or one that is linked, has claimed at the chat service. */
  private readonly claimed = new Set<string>();
  /** The messages another machine was told to go on with, by that machine. */
  private readonly left = new Map<string, string>();
  /** The messages a machine with an earlier version is to answer. When that one ends, this one looks whether it has. */
  private readonly leftToEarlier = new Map<string, LeftToEarlier>();
  /** The last answer of such a machine in each chat, and when it was seen first. */
  private readonly lastReplies = new Map<string, { readonly id: string | undefined; readonly at: number }>();
  /** This machine ends, and such a one takes over. */
  private isHandingOver = false;
  private isHandedOver = false;
  /** The machine that led the group when its link was lost. */
  private lostLeader: string | undefined;

  constructor(private readonly getDaemon: () => Pick<DaemonContext, 'sink' | 'whenToolsReady'> & {
    readonly sharedChats?: ChatSharer | undefined;
    readonly live?: Pick<DaemonContext['live'], 'daemonStopped'>;
  }) {}

  private get isEnding(): boolean {
    return this.getDaemon().live?.daemonStopped === true;
  }

  private get chats(): ChatSharer | undefined {
    return this.getDaemon().sharedChats;
  }

  /** The other machines, for what is said in the chats they share and about purchases; undefined while there is no group. */
  machines(): (ChatMachines & PurchaseMachines) | undefined {
    return this.others;
  }

  /** What is written in a chat may be the answer to a question about a purchase. */
  answersPurchases(purchases: PurchaseChats): void {
    this.purchases = purchases;
  }

  addTaker(taker: () => MessageTaker | null | undefined): void {
    this.takers.push(taker);
  }

  connect(svc: ClusterService): void {
    this.svc = svc;
    svc.earlier.beforeLeading = (nodeId) => this.beforeLeading(svc, nodeId);
    this.paths = new MeshPaths(svc, {
      found: (nodeId) => this.meet(nodeId),
      lost: (nodeId) => this.lostWay(nodeId),
      isEarlier: (nodeId) => this.meetEarlier(nodeId),
    });
    this.asker = new MeshAsker(this.paths, ASK_KIND, 'message.answer');
    this.others = {
      nodeId: svc.group.nodeId,
      nameOf: (nodeId) => machineName(svc, nodeId),
      othersWith: (place) => this.othersWith(place, 'places'),
      placesOf: (nodeId) => (this.isMember(nodeId) ? this.knownPlaces().get(nodeId)?.places : undefined) ?? [],
      canReach: (nodeId) => this.canReach(nodeId),
      hasEarlierVersion: (nodeId) => this.isEarlier(nodeId),
      isFirst: (place) => {
        const order = this.order(svc, place, 'places');
        return order[0] === svc.group.nodeId && this.firstUnclear(svc, order) === undefined;
      },
      answer: async ({ place, ...message }) => {
        const here = this.takerOf(place);
        if (here) await this.settle({ ...message, place: here.place });
      },
      lookFor: (nodeId) => this.lookFor(nodeId),
      tellMachine: (nodeId, kind, about) => {
        this.send(nodeId, kind, { textId: this.sendText(nodeId, JSON.stringify(about)) });
      },
      nodeIds: () => svc.group.listMembers().filter(({ nodeId, revoked }) => !revoked && nodeId !== svc.group.nodeId).map(({ nodeId }) => nodeId),
      tellPurchases: (nodeId, about) => this.send(nodeId, PURCHASES_KIND, about),
      askAbout: async (nodeId, about, text) => {
        for (;;) {
          const answer = await this.ask(nodeId, () => ({ ...about, textId: this.sendText(nodeId, text) }));
          if (!answer?.lacksText) return answer?.has;
        }
      },
    };
    void this.started().then(() => {
      this.placesChanged();
      this.chats?.start();
    }).catch(() => {});
  }

  /**
   * Settles when this machine may take the lead from that one. Who answers what came while that one took it, only its
   * answers show. What comes while it loses the lead again would be as unclear, and nobody could tell which of the two
   * messages an answer belongs to. So the first ones are settled before that.
   */
  private async beforeLeading(svc: ClusterService, nodeId: string): Promise<void> {
    await this.started();
    // Each of them is settled by then. A chat service that can't be reached isn't waited for longer.
    const until = Date.now() + LONGEST_MS + ANSWERED_MS;
    const isOver = (): boolean => this.svc !== svc || svc.earlier.leads.isLeading(nodeId) !== true || Date.now() > until;
    do {
      for (let quietSince = Date.now(); !isOver() && Date.now() - quietSince < ARRIVED_MS;) {
        await pause(LEADER_LOOK_MS);
        if (this.isBeginningOpen(svc, nodeId)) quietSince = Date.now();
      }
      await Promise.all(this.takers.map((get) => get()?.whenClear?.()));
    } while (!isOver() && this.isBeginningOpen(svc, nodeId));
  }

  /** Whether something that came while that machine took the lead isn't settled here yet, or may still arrive. */
  private isBeginningOpen(svc: ClusterService, nodeId: string): boolean {
    const takers = this.takers.map((get) => get());
    const times = [
      ...[...this.settling.values(), ...this.claims.values()].map(({ cameAt }) => cameAt),
      ...takers.flatMap((taker) => taker?.cameBefore?.() ?? []),
    ];
    return takers.some((taker) => taker?.isCatchingUp?.()) || times.some((cameAt) => cameAt && svc.earlier.leads.leadAt(nodeId, cameAt).near === 'beginning');
  }

  /** Before GoodVibes ends: a machine with an earlier version takes over, while this one still answers. Undefined when there is none. */
  handOver(): ChatsHandover | undefined {
    const { svc } = this;
    if (!svc?.group.roles.holds('automation') || this.digestsHere('places').length === 0) return undefined;
    const linked = svc.getMeshStatus().connectedPeers;
    const earlier = linked.filter((nodeId) => svc.earlier.isEarlier(nodeId));
    if (earlier.length === 0) return undefined;
    this.isHandingOver = true;
    const handOver = async (): Promise<void> => {
      for (const get of this.takers) get()?.handsOver?.();
      await svc.earlier.handOver(linked);
      // What came while nobody knew who leads is settled first: that machine can't be asked about it.
      await Promise.allSettled(this.takers.map((get) => get()?.whenHandedOver?.()));
      await Promise.allSettled([...this.settling.values()].map(({ done }) => done));
      // It wasn't waited for any longer, and the next start looks at what is open.
      if (this.isEnding) return;
      // From here on nobody looks any more whether that machine has answered what it is to answer.
      this.isHandedOver = true;
      for (const { message, digest } of this.leftToEarlier.values()) this.takerOf(digest)?.taker.noteTaken(message, true);
    };
    return { to: earlier.map((nodeId) => machineName(svc, nodeId)).join(' or '), done: handOver() };
  }

  disconnect(): void {
    if (this.svc) this.svc.earlier.beforeLeading = undefined;
    this.svc = null;
    this.others = undefined;
    this.paths?.dispose();
    this.paths = null;
    this.asker?.dispose();
    this.asker = null;
    this.told.clear();
    this.purchases?.lost();
    this.texts.clear();
    this.leftToEarlier.clear();
    this.lastReplies.clear();
  }

  /** The link to that machine is gone. */
  lost(nodeId: string): void {
    if (this.svc?.group.roles.holder('automation') === nodeId) this.lostLeader = nodeId;
    this.paths?.lostLink(nodeId);
  }

  private lostWay(nodeId: string): void {
    this.told.delete(nodeId);
    this.purchases?.lost(nodeId);
    for (const key of this.texts.keys()) if (key.startsWith(`${nodeId}\0`)) this.texts.delete(key);
    this.asker?.lost(nodeId);
    void this.chats?.gone(nodeId);
    for (const [key, { nodeId: at, message, digest }] of this.leftToEarlier) {
      if (at === nodeId) void this.claim(message, digest).then((isTaken) => { if (isTaken) this.noteAnswered(key, message, digest); }).catch(() => {});
    }
  }

  isShared(place: string): boolean {
    const { svc } = this;
    // At its end GoodVibes leaves the group before the channels stop listening.
    if (!svc && !this.isEnding) {
      void this.started().catch(() => {});
      return !this.isStarted;
    }
    return this.othersWith(digestOf(place), 'places').length > 0 || this.countEarlier() > 0 || (svc !== null && this.firstUnknown(svc) !== undefined);
  }

  isAwaited(place: string): boolean {
    return this.purchases?.isAwaited(place) === true;
  }

  countEarlier(): number {
    return this.earlierMachines().length;
  }

  earlierLedUntil(): number {
    return Math.max(0, ...this.earlierMachines().map((nodeId) => this.svc?.earlier.leads.ledUntil(nodeId) ?? 0));
  }

  whenReady(): Promise<void> {
    return this.started();
  }

  fetchesHere(account: string): boolean {
    // What waits is left there for the next start, or for another machine.
    if (this.isEnding) return false;
    const { svc } = this;
    if (!svc) {
      void this.started().catch(() => {});
      return this.isStarted;
    }
    const { leads } = svc.earlier;
    for (const nodeId of this.earlierMachines()) {
      if (this.canReach(nodeId) ? leads.isLeading(nodeId) !== false || leads.mayBeTaken(Date.now()) : this.paths?.mayReach(nodeId)) return false;
    }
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
    this.purchasesChanged();
  }

  /** A purchase here waits for an answer, or doesn't any more, or its question went to other chats than before. */
  purchasesChanged(): void {
    if (this.isStarted && this.svc && !this.isEnding) this.purchases?.tell();
  }

  settle(message: ArrivedMessage): Promise<boolean> {
    const key = `${message.place}\0${message.id}`;
    const running = this.settling.get(key);
    if (running) return running.done;
    const done = this.route(message).finally(() => this.settling.delete(key));
    this.settling.set(key, { cameAt: message.cameAt, done });
    return done;
  }

  async isKnown({ place, id }: Pick<ArrivedMessage, 'place' | 'id'>): Promise<boolean> {
    if (!this.isShared(place)) return false;
    await this.started();
    const digest = digestOf(place);
    for (;;) {
      const { svc } = this;
      if (!svc) return false;
      const others = this.order(svc, digest, 'places').filter((nodeId) => nodeId !== svc.group.nodeId);
      const unclear = this.firstUnknown(svc) ?? (svc.isLookingForPeers() ? this.firstUnclear(svc, others) : undefined);
      if (unclear !== undefined) {
        await this.lookFor(unclear);
        continue;
      }
      const linked = others.filter((nodeId) => this.canReach(nodeId));
      const answers = await Promise.all(linked.map((nodeId) => this.ask(nodeId, () => ({ what: 'claim', place: digest, id, isOnlyAsked: true }))));
      return answers.some((answer) => answer?.has === true || answer?.isBusy === true);
    }
  }

  receive(arrived: MeshEnvelope): void {
    const { paths } = this;
    this.asker?.heardOf((nodeId) => nodeId === arrived.senderId || paths?.wayTo(nodeId) === arrived.senderId);
    this.meet(arrived.senderId);
    const isEarlier = this.svc?.earlier.isEarlier(arrived.senderId);
    if (isEarlier) this.meetEarlier(arrived.senderId);
    else if (isEarlier === false) this.noteEarlier(arrived.senderId, false);
    // Whether it leads.
    if (isEarlier && arrived.kind === 'election') paths?.tellLinks();
    const env = paths ? paths.receive(arrived) : arrived;
    if (!env) return;
    if (env.kind.startsWith(KINDS)) this.noteEarlier(env.senderId, false);
    this.asker?.receive(env);
    if (env.kind === PLACES_KIND) {
      const places = PlacesSchema.safeParse(env.payload).data;
      if (!places) return;
      this.updated.delete(env.senderId);
      this.keepPlaces(env.senderId, places);
      void this.started().then(() => this.chats?.met(env.senderId));
    } else if (env.kind === PURCHASES_KIND) {
      this.purchases?.heard(env.senderId, env.payload);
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
      if (!askId) return;
      void this.asker?.answerWith(env.senderId, askId, async () => (ask ? await this.answerTo(env.senderId, ask).catch(() => ({ has: false })) : { has: false }));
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
    this.purchasesChanged();
  }

  /** Hands a message to the machines that have its place, one after the other, until one has it. */
  private async route(message: ArrivedMessage): Promise<boolean> {
    await this.started();
    const digest = digestOf(message.place);
    const key = claimKey(digest, message.id);
    const tried = new Set<string>();
    for (;;) {
      const { svc } = this;
      const taker = this.takerOf(digest)?.taker;
      if (taker?.isTaken(message) || this.leftToEarlier.has(key)) return true;
      if (!svc) return taker?.accepts(message) === true && await this.takeAlone(message, taker);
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
        this.noteAnswered(key, message, digest);
        return true;
      }
    }
  }

  private noteAnswered(key: string, message: ArrivedMessage, digest: string): void {
    // One that is left to a machine with an earlier version may still be to be answered here.
    if (!this.leftToEarlier.has(key)) this.takerOf(digest)?.taker.noteTaken(message);
  }

  /**
   * Answers a message here if no other machine has it or comes first; false when it can't be answered here. With
   * `isLast`, none of them can, and the chat is told once.
   */
  private claim(message: ArrivedMessage, digest: string, isLast = false): Promise<boolean> {
    const key = claimKey(digest, message.id);
    const running = this.claims.get(key);
    if (running && (running.isLast || !isLast)) return running.done;
    const claim: Omit<Claim, 'done'> = { isWon: false, isLast, cameAt: message.cameAt };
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
      if (!svc) return this.takeAlone(message, taker);
      const unknown = this.firstUnknown(svc);
      if (unknown !== undefined) {
        await this.lookFor(unknown);
        continue;
      }
      const isEarliers = await this.isForEarlier(svc, message, digest, taker);
      if (this.svc !== svc) continue;
      if (isEarliers) {
        this.chats?.missed(digest);
        return true;
      }
      await this.takeBefore(message, digest);
      if (this.svc !== svc) continue;
      const others = this.order(svc, digest, 'places').filter((nodeId) => nodeId !== svc.group.nodeId);
      const unclear = this.firstUnknown(svc) ?? (svc.isLookingForPeers() ? this.firstUnclear(svc, others) : undefined);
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
      if (this.svc !== svc) continue;
      if (answers.some(({ isClaimed }) => isClaimed)) this.noteClaimed(digest, message.id);
      if (answers.some(({ has }) => has)) {
        taker.noteTaken(message);
        return true;
      }
      const notedBy = answers.find(({ isOnlyNoted }) => isOnlyNoted)?.nodeId;
      if (notedBy !== undefined && await this.wasAnsweredBeforeUpdate(svc, notedBy, message, digest, taker)) {
        this.noteAnsweredThere(claimKey(digest, message.id), message, taker);
        this.chats?.missed(digest);
        return true;
      }
      if (this.svc !== svc) continue;
      const first = answers.find(({ isBusy }) => isBusy)?.nodeId ?? claim.leftTo;
      if (first !== undefined) {
        if (!await this.offer(first, message, digest)) continue;
        taker.noteTaken(message);
        return true;
      }
      claim.isWon = true;
      const isTaken = await this.isAnsweredElsewhere(svc, message, digest, taker) || await this.takeHere(message, taker, claim.isLast);
      if (isTaken) for (const nodeId of linked) this.send(nodeId, TAKEN_KIND, { place: digest, id: message.id });
      return isTaken;
    }
  }

  /** What came before this message and was left to a machine that is gone now goes first, as it was written. */
  private async takeBefore({ cameAt }: ArrivedMessage, digest: string): Promise<void> {
    for (const [key, left] of [...this.leftToEarlier]) {
      const claim = left.digest === digest && (left.message.cameAt?.from ?? 0) < (cameAt?.from ?? Date.now()) ? this.claims.get(key) : undefined;
      if (claim) await this.takeOver(left.message, digest, claim);
    }
  }

  /** Whether that machine has answered it with the version it had before. When the chat can't show that, it most likely has. */
  private async wasAnsweredBeforeUpdate(svc: ClusterService, nodeId: string, message: ArrivedMessage, digest: string, taker: MessageTaker): Promise<boolean> {
    const isItsOwn = message.cameAt !== undefined && svc.earlier.leads.leadAt(nodeId, message.cameAt).led === 'yes';
    const until = Date.now() + LONGEST_MS;
    for (;;) {
      const found = await this.answersThere(svc, nodeId, message, digest, taker, isItsOwn).catch(() => undefined);
      if (this.svc !== svc) return false;
      if (found || Date.now() >= until) return !found?.isShown || found.isAnswered;
      if (this.isEnding || this.isHandingOver) throw new Error(ENDS);
      await pause(ANSWER_LOOK_MS);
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

  /** Answers it when there is no group. One that GoodVibes has left to end may have a machine that answers it. */
  private async takeAlone(message: ArrivedMessage, taker: MessageTaker): Promise<boolean> {
    if (this.isEnding) throw new Error(ENDS);
    return this.takeHere(message, taker, true);
  }

  /** Answers it. A message the user wrote to the bot alone may be the answer to a question about a purchase, here or elsewhere. */
  private async takeHere({ read, ...arrived }: ArrivedMessage, taker: MessageTaker, isLast: boolean): Promise<boolean> {
    const said = read ? await read() : arrived;
    if (said === undefined) {
      taker.noteTaken(arrived);
      return true;
    }
    const message = { ...arrived, content: said.content, files: said.files };
    if (message.isDirect && !message.files && !taker.isTaken(message) && await this.purchases?.isAnswer(message)) {
      taker.noteTaken(message);
      return true;
    }
    return taker.take(message, isLast);
  }

  /** Hands the message to another machine; false when that one can't answer it or isn't there. */
  private async offer(nodeId: string, message: ArrivedMessage, place: string): Promise<boolean> {
    const { id, content, files, read, isGroup, isDirect, writtenAt, cameAt, isSeen } = message;
    const about = {
      what: 'offer', place, id, sender: firstChars(message.sender, MAX_SENDER_CHARS),
      ...(isGroup ? { isGroup } : {}), ...(isDirect ? { isDirect } : {}), ...(writtenAt ? { writtenAt } : {}),
      ...(cameAt ? { cameAgo: timesAgo(cameAt) } : {}), ...(isSeen ? { isSeen } : {}),
      ...(this.claimed.has(claimKey(place, id)) ? { isClaimed: true } : {}),
    };
    // Without its text the other one takes it only when it is at work on it already.
    const answer = await this.ask(nodeId, () => ({
      ...about,
      ...(read ? {} : content.length > PART_CHARS ? { textId: this.sendText(nodeId, content) } : { content }),
      ...(files && !read ? { filesId: this.sendText(nodeId, JSON.stringify(files)) } : {}),
    }));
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
    if (ask.what === 'state') return {};
    if (ask.what === 'reply' || ask.what === 'tell') {
      const { purchases } = this;
      if (!purchases) return { has: false };
      const has = await purchases.answerTo(nodeId, ask, this.textOf(nodeId, ask.textId));
      return has === undefined ? { lacksText: true } : { has };
    }
    const here = this.takerOf(ask.place);
    if (!here) return { has: false };
    const { taker, place } = here;
    const { id } = ask;
    const key = claimKey(ask.place, id);
    // Once that machine is gone, or asks for it itself after its update, it isn't clear any more that it answers it.
    const leftTo = this.leftToEarlier.get(key)?.nodeId;
    if (leftTo !== undefined && leftTo !== nodeId && !this.claims.has(key)) return { has: true };
    if (ask.what === 'claim' && ask.isOnlyAsked) {
      if (taker.isTaken({ place, id })) return { has: true };
      return this.claims.has(key) ? { isBusy: true } : {};
    }
    if (taker.isOnlyNoted?.({ place, id })) return { isOnlyNoted: true };
    // Nobody has answered it here, so whoever asks may.
    const isLeftOut = taker.isLeftOut?.({ place, id }) === true;
    if (isLeftOut && ask.what === 'offer') return { has: false };
    // It was left to that very machine.
    if (!isLeftOut && taker.isTaken({ place, id }) && this.left.get(key) !== nodeId) return { has: true };
    const claim = this.claims.get(key);
    const isClaimed = (): Answer => (this.claimed.has(key) ? { isClaimed: true } : {});
    if (ask.what === 'offer') {
      const { sender, isGroup, isDirect, writtenAt, cameAgo, isSeen } = ask;
      const cameAt = cameAgo && timesAgo(cameAgo);
      if (ask.isClaimed) this.noteClaimed(ask.place, id);
      this.left.delete(key);
      const content = ask.content ?? this.textOf(nodeId, ask.textId);
      const about = ask.filesId === undefined ? undefined : this.textOf(nodeId, ask.filesId);
      const isWhole = content !== undefined && (ask.filesId === undefined || about !== undefined);
      // Asked for the second time, its text is no longer there, but it is still being answered.
      const has = await (claim ? claim.done : isWhole && this.claim({
        place, id, sender, content, files: about === undefined ? undefined : taker.readFiles?.(about), isGroup, isDirect, writtenAt, cameAt, isSeen,
      }, ask.place));
      return { has, ...isClaimed() };
    }
    // Both want it at the same time: the one with the first id goes on.
    if (claim && (claim.isWon || (this.svc?.group.nodeId ?? '') < nodeId)) return { isBusy: true };
    if (claim) claim.leftTo = nodeId;
    this.leaveTo(nodeId, key);
    return isClaimed();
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
      if (paths.mayReach(nodeId)) await this.lookFor(nodeId);
      const way = paths.wayTo(nodeId);
      // What is sent without a way is lost, and nothing says so.
      if (way === undefined) return undefined;
      const answer = AnswerSchema.safeParse(await asker.askPatiently(nodeId, about(), { knowsIt: () => !this.isEarlier(nodeId) })).data;
      if (answer) return answer;
      if (!paths.mayReach(nodeId) && paths.wayTo(nodeId) === way) return undefined;
    }
  }

  private async lookFor(nodeId: string): Promise<void> {
    await this.paths?.lookFor(nodeId, (at) => void this.asker?.ask(at, { what: 'state' }));
    if (!this.isUnknown(nodeId) || !this.canReach(nodeId)) return;
    // It says which chats it has before it answers anything. One with an earlier version shows what it is by itself.
    await this.asker?.askPatiently(nodeId, { what: 'state' }, { knowsIt: () => !this.isEarlier(nodeId) });
    if (this.isUnknown(nodeId) && this.canReach(nodeId)) await pause(LEADER_LOOK_MS);
  }

  /** The first machine of the group that hasn't said yet which chats it has, as long as it is there or may be. */
  private firstUnknown(svc: ClusterService): string | undefined {
    return svc.group.listMembers().find(({ nodeId, revoked }) =>
      !revoked && nodeId !== svc.group.nodeId && this.isUnknown(nodeId) && (this.canReach(nodeId) || this.paths?.mayReach(nodeId) === true))?.nodeId;
  }

  private isUnknown(nodeId: string): boolean {
    return this.updated.has(nodeId) || !this.knownPlaces().has(nodeId);
  }

  private isEarlier(nodeId: string): boolean {
    return this.knownPlaces().get(nodeId)?.isEarlier === true;
  }

  private earlierMachines(): string[] {
    return [...this.knownPlaces().keys()].filter((nodeId) => this.isEarlier(nodeId) && this.isMember(nodeId));
  }

  /**
   * With an earlier version a machine answers its chats without asking anybody, but only what comes while it leads the
   * group. So a message is left to it when it did, by its own words, and still runs. Else the chat has to show whether it
   * has answered.
   */
  private async isForEarlier(svc: ClusterService, message: ArrivedMessage, digest: string, taker: MessageTaker): Promise<boolean> {
    const { cameAt } = message;
    const key = claimKey(digest, message.id);
    for (const nodeId of cameAt ? this.earlierMachines() : []) {
      // Once it is updated, it can be asked.
      while (cameAt && this.svc === svc && this.isEarlier(nodeId)) {
        const { leads } = svc.earlier;
        const ledThen = leads.leadAt(nodeId, cameAt).led;
        const led = cameAt.fetched === 'maybe' && ledThen !== 'soon' ? 'unknown' : ledThen;
        if (led === 'no' && !message.isSeen) break;
        const goesOn = led === 'soon' ? led : led === 'no' ? 'no' : leads.hasGoneOn(nodeId, cameAt.to);
        if (goesOn === 'soon') {
          await pause(LEADER_LOOK_MS);
          continue;
        }
        if (!this.canReach(nodeId) && this.paths?.mayReach(nodeId)) {
          await this.lookFor(nodeId);
          continue;
        }
        const hasPlace = cameAt.fetched !== undefined || this.knownPlaces().get(nodeId)?.places.includes(digest) === true;
        // It was started anew about when the message came. It may have got it before, and then it never answers it.
        const isFromBefore = goesOn === 'yes' && leads.hasGoneOn(nodeId, cameAt.since ?? cameAt.from) === 'no';
        const isItsOwn = led === 'yes' && !isFromBefore;
        if (isItsOwn && goesOn === 'yes' && hasPlace) {
          this.leaveToEarlier(key, { nodeId, message, digest });
          return true;
        }
        const age = Date.now() - cameAt.to;
        if (led === 'away' && age < JUST_CAME_MS) break;
        const found = await this.answersThere(svc, nodeId, message, digest, taker, isItsOwn).catch(() => undefined);
        if (found?.isAnswered) {
          this.noteAnsweredThere(key, message, taker);
          if (!hasPlace) this.notePlace(nodeId, digest);
          return true;
        }
        if (this.isEnding) throw new Error(ENDS);
        if (led === 'away' || goesOn === 'no' || !this.canReach(nodeId)) break;
        if (found && this.lastReplies.get(digest)?.id !== found.lastReply) this.lastReplies.set(digest, { id: found.lastReply, at: Date.now() });
        if (age >= ANSWERED_MS) {
          // As long as it is behind with its own, their answers and one to this message look the same.
          const quietFor = Date.now() - (this.lastReplies.get(digest)?.at ?? 0);
          if (!found?.isBehind || quietFor >= ANSWERED_MS || age >= LONGEST_MS) break;
          if (this.isHandingOver) throw new Error(ENDS);
        }
        await pause(ANSWER_LOOK_MS);
      }
    }
    this.leftToEarlier.delete(key);
    return false;
  }

  /**
   * Whether that machine has answered the message, by what stands in the chat. It answers one after the other. So with
   * `isItsOwn`, when it had to answer this message, each answer belongs to the first message without one. Else this
   * message only has one when there is one more than for all the others.
   */
  private async answersThere(svc: ClusterService, nodeId: string, message: ArrivedMessage, digest: string, taker: MessageTaker, isItsOwn: boolean): Promise<AnswersThere> {
    const said = await taker.saidAround?.(message) ?? [];
    const found = { isShown: said.length > 0, lastReply: said.findLast(({ isReply }) => isReply)?.id };
    const { leads } = svc.earlier;
    const goesOn = (time: number): boolean => leads.hasGoneOn(nodeId, time) === 'yes';
    const isAtBeginning = message.cameAt !== undefined && leads.leadAt(nodeId, message.cameAt).near === 'beginning';
    const ledUntil = leads.ledUntil(nodeId) ?? Infinity;
    const isAnotherOfIts = (came: SaidAround, isAfter: boolean): boolean | 'soon' | 'maybe' => {
      const key = claimKey(digest, came.id);
      const about = { place: message.place, id: came.id };
      if (this.leftToEarlier.has(key) || taker.isByEarlier?.(about)) return true;
      if (taker.isTaken(about)) return false;
      const { led, near } = leads.leadAt(nodeId, came.isWaiting ? { from: came.from, to: Math.max(came.to, Date.now()) } : came.fetched ?? came);
      // One that may just take the lead has not answered what waits yet.
      if (led === 'soon') return came.isWaiting ? isAfter && 'maybe' : led;
      if (led !== 'unknown') return led === 'yes';
      // It answered the last ones of those that came while its lead began, and the first ones of those while it ended.
      if (isAfter === (near === 'beginning')) return true;
      // Had it led in time for this message, it would have answered what came after that and long enough before the end too.
      return isAfter && ((isAtBeginning && came.from < ledUntil - SURELY_FETCHED_MS) || 'maybe');
    };
    const hasGoneOn = goesOn(message.cameAt?.to ?? 0);
    const isGone = !said.some(({ id }) => id === message.id);
    let isPast = false;
    /** It has answered all of its own once since the message came. */
    let wasDone = false;
    const open: string[] = [];
    for (const each of said) {
      const { id, isReply, from } = each;
      if (isGone && !isPast && from > (message.cameAt?.to ?? 0)) {
        isPast = true;
        if (isItsOwn) open.push(message.id);
      }
      if (isReply) {
        if (leads.hadThisVersion(nodeId, from)) continue;
        const answered = open.shift();
        if (isPast && (answered === undefined || answered === message.id)) return { ...found, isAnswered: true, isBehind: false };
        wasDone ||= isPast && open.length === 0;
      } else if (id === message.id) {
        isPast = true;
        if (isItsOwn) open.push(id);
      } else {
        const isIts = isAnotherOfIts(each, isPast);
        if (isIts === 'soon') return { ...found, isAnswered: false, isBehind: true };
        // It has gone on to later ones without answering this one, so one more answer from here on is rather to that one.
        if (isIts === 'maybe' && wasDone && !isItsOwn) break;
        // What it had not answered when it ended, it never will.
        if (isIts === true && isPast && !hasGoneOn && goesOn(from)) break;
        if (isIts === true) open.push(id);
      }
    }
    return { ...found, isAnswered: false, isBehind: open.length > 0 && !wasDone };
  }

  private leaveToEarlier(key: string, left: LeftToEarlier): void {
    this.leftToEarlier.set(key, left);
    if (this.isHandedOver) this.takerOf(left.digest)?.taker.noteTaken(left.message, true);
    const [first] = this.leftToEarlier;
    if (first && this.leftToEarlier.size > MAX_LEFT) this.noteAnsweredThere(first[0], first[1].message, this.takerOf(first[1].digest)?.taker);
  }

  private noteAnsweredThere(key: string, message: ArrivedMessage, taker: MessageTaker | undefined): void {
    this.leftToEarlier.delete(key);
    taker?.noteTaken(message, true);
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
    const unknown = this.firstUnknown(svc);
    if (unknown !== undefined) return unknown;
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
    if ((known?.isEarlier === true) === isEarlier) return;
    if (isEarlier) this.updated.delete(nodeId);
    else this.updated.add(nodeId);
    const { places, accounts } = known ?? { places: [], accounts: [] };
    this.keepPlaces(nodeId, { places, accounts, ...(isEarlier ? { isEarlier } : {}) });
  }

  private meetEarlier(nodeId: string): void {
    this.noteEarlier(nodeId, true);
    // It knows no such questions.
    this.asker?.lost(nodeId);
    void this.chats?.isBackAsBefore(nodeId);
  }

  /** A machine with an earlier version doesn't say which chats it has, but shows it by what it answers. */
  private notePlace(nodeId: string, digest: string): void {
    const known = this.knownPlaces().get(nodeId);
    if (known && !known.places.includes(digest)) this.keepPlaces(nodeId, { ...known, places: [...known.places, digest] });
  }

  /** Until all modules have started, the places here are not all known. */
  private started(): Promise<void> {
    this.startup ??= this.getDaemon().whenToolsReady([]).then(() => { this.isStarted = true; });
    return this.startup;
  }
}

const claimKey = (digest: string, id: string): string => `${digest}\0${id}`;

const pause = (ms: number): Promise<void> => new Promise((resolve) => { unrefTimer(setTimeout(resolve, ms)); });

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
