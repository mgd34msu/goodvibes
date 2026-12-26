/**
 * Several of the user's machines may have the same chat or mail account set up. They settle here which one answers a
 * message: the one that leads the group if it has the place too, else the one with the first id, for as long as it is
 * there. Whichever machine gets the message hands it to that one, and before a machine answers it asks the others
 * whether one of them has.
 */
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ArrivedMessage, MessageSharing, MessageTaker } from '@goodvibes/mod-channels';
import type { ClusterService } from '@goodvibes/mod-cluster';
import type { DaemonContext } from './daemon-context.ts';
import { machineName, MeshAsker, type MeshEnvelope } from './mesh-asker.ts';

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
const KnownPlacesSchema = z.record(z.string(), PlacesSchema);
type Places = z.infer<typeof PlacesSchema>;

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
  AboutSchema.extend({ what: z.literal('claim') }),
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
  private asker: MeshAsker | null = null;
  private isStarted = false;
  private startup: Promise<void> | undefined;
  /** What the other machines have set up, also from before a restart. */
  private known: Map<string, Places> | undefined;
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
  /** The machine that led the group when its link was lost. */
  private lostLeader: string | undefined;

  constructor(private readonly getDaemon: () => Pick<DaemonContext, 'sink' | 'whenToolsReady'>) {}

  addTaker(taker: () => MessageTaker | null | undefined): void {
    this.takers.push(taker);
  }

  connect(svc: ClusterService): void {
    this.svc = svc;
    this.asker = new MeshAsker(svc, ASK_KIND, 'message.answer');
    void this.started().then(() => this.placesChanged()).catch(() => {});
  }

  disconnect(): void {
    this.svc = null;
    this.asker?.dispose();
    this.asker = null;
    this.told.clear();
    this.texts.clear();
  }

  lost(nodeId: string): void {
    this.told.delete(nodeId);
    for (const key of this.texts.keys()) if (key.startsWith(`${nodeId}\0`)) this.texts.delete(key);
    if (this.svc?.group.roles.holder('automation') === nodeId) this.lostLeader = nodeId;
    this.asker?.lost(nodeId);
  }

  isShared(place: string): boolean {
    if (this.isStarted && !this.svc) return false;
    const digest = digestOf(place);
    for (const [nodeId, known] of this.knownPlaces()) if (known.places.includes(digest) && this.isMember(nodeId)) return true;
    return false;
  }

  fetchesHere(account: string): boolean {
    const { svc } = this;
    if (!svc) return true;
    const order = this.order(svc, digestOf(account), 'accounts');
    // The messages wait at the service that has them until it is clear which machine fetches them.
    return !this.firstUnclear(svc, order) && (order[0] ?? svc.group.nodeId) === svc.group.nodeId;
  }

  placeAmongUnreached(account: string): number | undefined {
    const { svc } = this;
    const unreached = svc ? this.unreached(svc, digestOf(account), 'accounts') : [];
    return svc && unreached.length > 0 ? unreached.filter((nodeId) => nodeId < svc.group.nodeId).length : undefined;
  }

  placesChanged(): void {
    if (!this.isStarted || !this.svc) return;
    for (const { nodeId } of this.svc.group.listMembers()) if (this.isLinked(this.svc, nodeId)) this.tell(nodeId);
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
        await this.lookFor(svc, unclear);
        continue;
      }
      const linked = others.filter((nodeId) => this.isLinked(svc, nodeId));
      const answers = await Promise.all(linked.map((nodeId) => this.ask(nodeId, () => ({ what: 'claim', place: digest, id }))));
      return answers.some((answer) => answer?.has === true || answer?.isBusy === true);
    }
  }

  /** Whether a purchase on another machine waits for an answer from the same chats. */
  async isReplyAwaitedElsewhere(): Promise<boolean> {
    const { svc, asker } = this;
    if (!svc || !asker) return false;
    const accounts = this.digestsHere('accounts');
    const nodeIds = [...this.knownPlaces()].filter(([nodeId, known]) =>
      known.accounts.some((account) => accounts.includes(account)) && this.isLinked(svc, nodeId)).map(([nodeId]) => nodeId);
    const answers = await Promise.all(nodeIds.map((nodeId) => asker.ask(nodeId, { what: 'state' })));
    return answers.some((answer) => AnswerSchema.safeParse(answer).data?.awaitsReply === true);
  }

  receive(env: MeshEnvelope): void {
    if (this.isStarted && !this.told.has(env.senderId)) {
      this.tell(env.senderId);
      // It may have gone back to a version that knows nothing of this.
      if (this.knownPlaces().has(env.senderId)) void this.ask(env.senderId, () => ({ what: 'state' }));
    }
    this.asker?.receive(env);
    if (env.kind === PLACES_KIND) {
      const places = PlacesSchema.safeParse(env.payload).data;
      if (places) this.keepPlaces(env.senderId, places);
    } else if (env.kind === TEXT_KIND) {
      const part = TextSchema.safeParse(env.payload).data;
      const key = `${env.senderId}\0${part?.textId}`;
      if (part) this.texts.set(key, `${this.texts.get(key) ?? ''}${part.text}`);
    } else if (env.kind === TAKEN_KIND) {
      const about = AboutSchema.safeParse(env.payload).data;
      const here = about && this.takerOf(about.place);
      if (here) here.taker.noteTaken({ place: here.place, id: about.id });
    } else if (env.kind === ASK_KIND) {
      const askId = AskIdSchema.safeParse(env.payload).data?.askId;
      const ask = AskSchema.safeParse(env.payload).data;
      const { asker } = this;
      if (!askId) return;
      asker?.hear(env.senderId, askId);
      void (ask ? this.answerTo(env.senderId, ask) : Promise.resolve({ has: false })).catch((): Answer => ({ has: false }))
        .then((answer) => asker?.answer(env.senderId, askId, answer));
    }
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
        await this.lookFor(svc, unclear);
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
    const key = `${digest}\0${message.id}`;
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
      const others = this.order(svc, digest, 'places').filter((nodeId) => nodeId !== svc.group.nodeId);
      const unclear = svc.isLookingForPeers() ? this.firstUnclear(svc, others) : undefined;
      if (unclear !== undefined) {
        await this.lookFor(svc, unclear);
        continue;
      }
      claim.leftTo = undefined;
      const linked = others.filter((nodeId) => this.isLinked(svc, nodeId));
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
    if (!taker.claimAtService || this.claimed.has(`${digest}\0${message.id}`) || this.unreached(svc, digest, 'places').length === 0) return false;
    const { nodeId } = svc.group;
    // When the service can't be asked, it is answered here: twice is better than not at all.
    const isMine = await taker.claimAtService(message, { nodeId, name: machineName(svc, nodeId) }).catch(() => true);
    if (isMine) this.noteClaimed(digest, message.id);
    else taker.noteTaken(message);
    return !isMine;
  }

  private noteClaimed(digest: string, id: string): void {
    if (this.claimed.size >= 1_000) this.claimed.clear();
    this.claimed.add(`${digest}\0${id}`);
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
      what: 'offer', place, id, sender: message.sender.slice(0, MAX_SENDER_CHARS),
      ...(isGroup ? { isGroup } : {}), ...(isDirect ? { isDirect } : {}), ...(writtenAt ? { writtenAt } : {}),
      ...(this.claimed.has(`${place}\0${id}`) ? { isClaimed: true } : {}),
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
    if (taker.isTaken({ place, id })) return { has: true };
    const claim = this.claims.get(`${ask.place}\0${id}`);
    const isClaimed = (): Answer => (this.claimed.has(`${ask.place}\0${id}`) ? { isClaimed: true } : {});
    if (ask.what === 'offer') {
      const { sender, isGroup, isDirect, writtenAt } = ask;
      if (ask.isClaimed) this.noteClaimed(ask.place, id);
      const content = ask.content ?? this.textOf(nodeId, ask.textId);
      // Asked for the second time, its text is no longer there, but it is still being answered.
      const has = await (claim ? claim.done : content !== undefined && this.claim({ place, id, sender, content, isGroup, isDirect, writtenAt }, ask.place));
      return { has, ...isClaimed() };
    }
    // Both want it at the same time: the one with the first id goes on.
    if (claim && (claim.isWon || (this.svc?.group.nodeId ?? '') < nodeId)) return { isBusy: true };
    if (claim) claim.leftTo = nodeId;
    return { ...awaitsReply, ...isClaimed() };
  }

  /**
   * What that machine answers; undefined when it is gone. One whose link is lost in the middle may have begun, so it
   * is asked again if it is back at once.
   */
  private async ask(nodeId: string, about: () => Ask): Promise<Answer | undefined> {
    for (;;) {
      const { svc, asker } = this;
      if (!svc || !asker) return undefined;
      const asked = await asker.askPatiently(nodeId, about());
      if (asked.isUnknown) {
        // GoodVibes there went back to a version that answers its chats without asking. It tells its places anew once it is updated.
        this.forgetPlaces(nodeId);
        return undefined;
      }
      const answer = AnswerSchema.safeParse(asked.answer).data;
      if (answer || !svc.mayPeerConnect(nodeId)) return answer;
      await this.lookFor(svc, nodeId);
      if (!this.isLinked(svc, nodeId)) return undefined;
    }
  }

  private lookFor(svc: ClusterService, nodeId: string): Promise<void> {
    // After a sleep the link may still be there, and an answer shows it.
    if (svc.isPeerReachableOnMesh(nodeId)) void this.asker?.ask(nodeId, { what: 'state' });
    return svc.lookForPeer(nodeId);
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
      if (known[kind].includes(digest) && this.isMember(nodeId) && (this.isLinked(svc, nodeId) || svc.mayPeerConnect(nodeId))) nodeIds.push(nodeId);
    }
    if (nodeIds.length < 2) return nodeIds;
    const leader = this.lostLeader !== undefined && svc.mayPeerConnect(this.lostLeader) ? this.lostLeader : group.roles.holder('automation');
    return nodeIds.sort((a, b) => Number(b === leader) - Number(a === leader) || (a < b ? -1 : 1));
  }

  /**
   * A machine that may be there without a link, and has to be waited for: the first one. This machine doesn't know who
   * answers when it has just begun or was asleep, and waits for all of them then.
   */
  private firstUnclear(svc: ClusterService, order: readonly string[]): string | undefined {
    const candidates = svc.isLookingForPeers() ? order : order.slice(0, 1);
    return candidates.find((nodeId) => nodeId !== svc.group.nodeId && !this.isLinked(svc, nodeId));
  }

  /** The machines that have this place or account and can't be asked: they are off, or there without a way to this one. */
  private unreached(svc: ClusterService, digest: string, kind: keyof Places): string[] {
    return [...this.knownPlaces()].filter(([nodeId, known]) => known[kind].includes(digest) && this.isMember(nodeId) && !this.isLinked(svc, nodeId))
      .map(([nodeId]) => nodeId);
  }

  private isLinked(svc: ClusterService, nodeId: string): boolean {
    return nodeId !== svc.group.nodeId && svc.isPeerReachableOnMesh(nodeId) && !svc.mayPeerConnect(nodeId);
  }

  private isMember(nodeId: string): boolean {
    return !this.svc || this.svc.group.listMembers().some((m) => m.nodeId === nodeId && !m.revoked);
  }

  private tell(nodeId: string): void {
    const about = { places: this.digestsHere('places'), accounts: this.digestsHere('accounts') };
    const text = JSON.stringify(about);
    if (this.told.get(nodeId) === text) return;
    if (this.send(nodeId, PLACES_KIND, about)) this.told.set(nodeId, text);
  }

  private send(nodeId: string, kind: string, payload: Ask): boolean {
    try {
      this.svc?.group.sendEnvelope(kind, payload, nodeId);
      return true;
    } catch {
      // It is told when it is linked again, and asks before it answers anything.
      return false;
    }
  }

  private knownPlaces(): Map<string, Places> {
    this.known ??= new Map(Object.entries(KnownPlacesSchema.safeParse(this.getDaemon().sink.getSetting<unknown>(PLACES_SETTING, {})).data ?? {}));
    return this.known;
  }

  private keepPlaces(nodeId: string, places: Places): void {
    const known = this.knownPlaces();
    if (JSON.stringify(known.get(nodeId)) === JSON.stringify(places)) return;
    known.set(nodeId, places);
    for (const id of known.keys()) if (!this.isMember(id)) known.delete(id);
    this.getDaemon().sink.setSetting(PLACES_SETTING, Object.fromEntries(known));
  }

  private forgetPlaces(nodeId: string): void {
    const known = this.knownPlaces();
    if (known.delete(nodeId)) this.getDaemon().sink.setSetting(PLACES_SETTING, Object.fromEntries(known));
  }

  /** Until all modules have started, the places here are not all known. */
  private started(): Promise<void> {
    this.startup ??= this.getDaemon().whenToolsReady([]).then(() => { this.isStarted = true; });
    return this.startup;
  }
}

const digests = new Map<string, string>();

function digestOf(place: string): string {
  let digest = digests.get(place);
  if (digest === undefined) {
    digest = createHash('sha256').update('goodvibes-message-place-v1\0').update(place).digest('hex').slice(0, 32);
    if (digests.size >= 1_000) digests.clear();
    digests.set(place, digest);
  }
  return digest;
}
