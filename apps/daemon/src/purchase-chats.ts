/**
 * A purchase that waits for the user is asked about in their own Telegram chats, and answered there. A machine without
 * such a chat asks in those of the machines it is linked with. Whichever machine gets the answer hands it to the one
 * whose purchase waits, and only that one decides. An answer counts only in a chat the purchase was asked about in.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { EventSink } from '@goodvibes/kernel';
import type { ArrivedMessage } from '@goodvibes/mod-channels';
import type { OtherPurchases, WaitingPurchases } from '@goodvibes/mod-payments';
import { LINKED, type ChannelReplies, type LinkedChats } from './channel-replies.ts';
import { digestOf, ENDS, type PurchaseAsk } from './cluster-messages.ts';
import type { DaemonChannelBridge } from './daemon-channel-bridge.ts';
import type { DaemonLiveServices } from './daemon-context.ts';
import type { ChatMachines } from './chat-replication.ts';

/** What the linked machines said last, also from before a restart. */
const KNOWN_SETTING = 'cluster.purchaseChats';
/** The chats of linked machines that each purchase here was asked about in. */
const ASKED_SETTING = 'payments.askedInLinkedChats';
const MAX_ASKED = 20;
/** The asks of other machines whose answers are kept, because the same one can come again. */
const MAX_ANSWERS = 200;

const DigestSchema = z.string().regex(/^[0-9a-f]{32}$/);
const ChatsSchema = z.array(DigestSchema).max(1_000);
const WaitSchema = z.object({ place: DigestSchema, isAtBank: z.boolean() });
/**
 * `left`: for how many milliseconds it still waits, because the clocks of two machines differ. Without it, as long as its
 * bank asks.
 */
const SaidSchema = z.object({ chats: ChatsSchema, waits: z.array(WaitSchema.extend({ left: z.number().optional() })).max(1_000) });
const KnownSchema = z.record(z.string(), z.object({ chats: ChatsSchema, waits: z.array(WaitSchema.extend({ until: z.number().optional() })) }));
const AskedSchema = z.record(z.string(), ChatsSchema);

type Known = z.infer<typeof KnownSchema>[string];
/** A purchase and a chat that its answer can come from. */
type Wait = Known['waits'][number];

/** What waits on a machine for a word from a chat; on this one without a `nodeId`. */
interface WaitingThere extends WaitingPurchases {
  readonly nodeId: string | undefined;
}

const waitingThere = (nodeId: string | undefined, purchases: readonly Pick<Wait, 'isAtBank'>[]): WaitingThere =>
  ({ nodeId, isToDecide: purchases.some(({ isAtBank }) => !isAtBank), isAtBank: purchases.some(({ isAtBank }) => isAtBank) });

const allOf = (waiting: readonly WaitingThere[]): WaitingPurchases =>
  ({ isToDecide: waiting.some(({ isToDecide }) => isToDecide), isAtBank: waiting.some(({ isAtBank }) => isAtBank) });

type Reply = Extract<PurchaseAsk, { readonly what: 'reply' }>;
type Tell = Extract<PurchaseAsk, { readonly what: 'tell' }>;

/** The other machines of the user, for the questions about purchases. */
export interface PurchaseMachines extends Pick<ChatMachines, 'nameOf' | 'canReach'> {
  nodeIds(): readonly string[];
  /** False when it can't be told now. */
  tellPurchases(nodeId: string, about: z.infer<typeof SaidSchema>): boolean;
  /** Undefined when that machine can't be reached. */
  askAbout(nodeId: string, about: Omit<Reply, 'textId'> | Omit<Tell, 'textId'>, text: string): Promise<boolean | undefined>;
}

export class PurchaseChats implements LinkedChats {
  private known: Map<string, Known> | undefined;
  /** What each linked machine was told last. */
  private readonly told = new Map<string, string>();
  private readonly answers = new Map<string, Promise<boolean>>();

  constructor(private readonly port: {
    readonly sink: EventSink;
    readonly live: Pick<DaemonLiveServices, 'daemonStopped' | 'activePaymentsHandle' | 'channelManager'>;
    /** Undefined while no group is there. */
    readonly machines: () => PurchaseMachines | undefined;
    readonly replies: Pick<ChannelReplies, 'tell' | 'sendTexts'>;
    readonly bringIn: DaemonChannelBridge['handleChannelInbound'];
  }) {}

  /** The chats of the linked machines, as channels to write to: only `askedIn` when it is one of them. */
  linkedChats(askedIn: string | undefined): readonly string[] {
    const nodeIds = this.port.machines()?.nodeIds() ?? [];
    const found = new Set(nodeIds.flatMap((nodeId) => this.knownOf(nodeId)?.chats ?? []));
    const channels = [...found].map((place) => `${LINKED}${place}`);
    return askedIn !== undefined && channels.includes(askedIn) ? [askedIn] : channels;
  }

  /** The purchase is asked about in these channels. From now on an answer counts there. */
  noteAsked(windowId: string, channelIds: readonly string[]): void {
    const places = channelIds.flatMap((channelId) => (channelId.startsWith(LINKED) ? [channelId.slice(LINKED.length)] : []));
    if (places.length === 0) return;
    const { [windowId]: before = [], ...others } = this.asked();
    this.port.sink.setSetting(ASKED_SETTING, Object.fromEntries([
      ...Object.entries(others), [windowId, [...new Set([...before, ...places])]] as const,
    ].slice(-MAX_ASKED)));
    this.tell();
  }

  /** The chats of linked machines the purchase was asked about in, as channels to write to. */
  askedIn(windowId: string): readonly string[] {
    return (this.asked()[windowId] ?? []).map((place) => `${LINKED}${place}`);
  }

  /** Whether a purchase on another machine waits for "confirm" from one of these chats too, or with `isAtBank` for what its bank asks. */
  isOneOfSeveral(channelIds: readonly string[], isAtBank: boolean): boolean {
    const listening = this.port.live.channelManager?.listening() ?? [];
    const places = channelIds.flatMap((channelId) => {
      if (channelId.startsWith(LINKED)) return [channelId.slice(LINKED.length)];
      return listening.filter(({ id }) => id === channelId).map(({ place }) => digestOf(place));
    });
    return places.some((place) => this.waitingElsewhere(place).some((there) => (isAtBank ? there.isAtBank : there.isToDecide)));
  }

  /** Whether a purchase on another machine waits for an answer from this chat. */
  isAwaited(place: string): boolean {
    return this.waitingElsewhere(digestOf(place)).length > 0;
  }

  /**
   * Takes what the user wrote to the bot alone as the answer about a purchase, here or on another machine. False when it
   * is none, so that it is a message like any other.
   */
  async isAnswer({ place, id, sender, content }: Pick<ArrivedMessage, 'place' | 'id' | 'sender' | 'content'>): Promise<boolean> {
    if (!content.trim()) return false;
    const digest = digestOf(place);
    const machines = this.port.machines();
    const here = this.openHere();
    const waiting: readonly WaitingThere[] = [
      ...(here.length > 0 ? [waitingThere(undefined, here)] : []),
      // At its end GoodVibes leaves the group before the channels stop listening.
      ...(machines || this.port.live.daemonStopped ? this.waitingElsewhere(digest) : []),
    ];
    if (waiting.length === 0) return false;
    const { NO_CARD_DATA_HERE, readReplyTo } = await import('@goodvibes/mod-payments');
    const channel = this.chatsHere().get(digest);
    const unreached: WaitingThere[] = [];
    let isTold = false;
    for (const there of waiting) {
      const { nodeId } = there;
      const rest = waiting.filter((other) => other !== there);
      const others = rest.length === 0 ? undefined : { ...allOf(rest), isTold };
      const isTaken = nodeId === undefined ? await this.offer(content, others)
        : await machines?.askAbout(nodeId, { what: 'reply', place: digest, id, sender, channel: channel ?? '', others }, content);
      if (isTaken) return true;
      if (isTaken === undefined) unreached.push(there);
      else isTold ||= rest.length > 0 && readReplyTo(there, content) === 'answer';
    }
    if (unreached.length === 0) return false;
    // Whoever brought the message brings it again after the next start.
    if (this.port.live.daemonStopped) throw new Error(ENDS);
    const kind = readReplyTo(allOf(unreached), content);
    if (kind === 'other' || (kind === 'answer' && isTold) || channel === undefined) return false;
    const names = unreached.filter((there) => readReplyTo(there, content) === kind).map(({ nodeId }) => machines?.nameOf(nodeId ?? '') ?? '').join(' and ');
    this.port.replies.tell(channel, kind === 'cardData' ? NO_CARD_DATA_HERE
      : `Your answer did not reach ${names}, where the purchase is waiting. Answer in the app there, or write it here again when ${names} can be reached.`);
    return true;
  }

  /**
   * What another machine asks: to take an answer from one of its chats, or to write into a chat here. The same one only
   * once, and undefined for one that came without its text.
   */
  answerTo(nodeId: string, ask: PurchaseAsk, text: string | undefined): Promise<boolean> | undefined {
    const key = `${ask.place}\0${ask.id}`;
    const before = this.answers.get(key);
    if (before) return before;
    if (text === undefined) return undefined;
    const answer = ask.what === 'tell' ? Promise.resolve(this.write(ask.place, text)) : this.take(nodeId, ask, text).catch((err: unknown) => {
      if (!this.port.live.daemonStopped) throw err;
      // Without an answer that machine asks again once this one is back.
      return new Promise<boolean>(() => {});
    });
    const [oldest] = this.answers.keys();
    if (oldest !== undefined && this.answers.size >= MAX_ANSWERS) this.answers.delete(oldest);
    this.answers.set(key, answer);
    return answer;
  }

  /** Has a linked machine write a text into a chat that only the linked ones have. A question goes out only while its purchase waits. */
  async send(channelId: string, text: string, purchaseId: string | undefined): Promise<'done' | 'stays'> {
    if (purchaseId !== undefined && !this.openHere().some(({ id }) => id === purchaseId)) return 'done';
    const machines = this.port.machines();
    if (!machines) return 'stays';
    const place = channelId.slice(LINKED.length);
    const id = randomUUID();
    let mayBeSent = false;
    for (const nodeId of machines.nodeIds()) {
      if (!this.knownOf(nodeId)?.chats.includes(place)) continue;
      const isWritten = machines.canReach(nodeId) ? await machines.askAbout(nodeId, { what: 'tell', place, id }, text) : undefined;
      if (isWritten) return 'done';
      mayBeSent ||= isWritten === undefined;
    }
    return mayBeSent ? 'stays' : 'done';
  }

  /** Tells the linked machines which chats can be asked in here, and which chats an answer is waited for from. */
  tell(): void {
    const machines = this.port.machines();
    const nodeIds = machines?.nodeIds().filter((nodeId) => machines.canReach(nodeId)) ?? [];
    if (!machines || nodeIds.length === 0) return;
    const chats = [...this.chatsHere().keys()];
    const waits = this.waitsHere();
    const text = JSON.stringify([chats, waits]);
    for (const nodeId of nodeIds) {
      if (this.told.get(nodeId) === text) continue;
      const now = Date.now();
      const said = waits.map(({ until, ...wait }) => ({ ...wait, left: until && until - now }));
      if (machines.tellPurchases(nodeId, { chats, waits: said })) this.told.set(nodeId, text);
      else this.told.delete(nodeId);
    }
  }

  /** The way to that machine is lost, or the ways to all of them: they are told anew. */
  lost(nodeId?: string): void {
    if (nodeId === undefined) this.told.clear();
    else this.told.delete(nodeId);
  }

  /** What another machine tells of its chats and purchases. */
  heard(nodeId: string, about: unknown): void {
    const { sink, machines, replies } = this.port;
    const said = SaidSchema.safeParse(about).data;
    if (!said || sink.isClosed()) return;
    const now = Date.now();
    const members = machines()?.nodeIds() ?? [];
    const known = new Map([...this.allKnown()].filter(([other]) => members.includes(other)));
    known.set(nodeId, { chats: said.chats, waits: said.waits.map(({ left, ...wait }) => ({ ...wait, until: left === undefined ? undefined : now + left })) });
    this.known = known;
    sink.setSetting(KNOWN_SETTING, Object.fromEntries(known));
    // What could not be written there until now.
    for (const place of said.chats) replies.sendTexts(`${LINKED}${place}`);
  }

  private async take(nodeId: string, { place, sender, channel, others }: Reply, text: string): Promise<boolean> {
    if (!this.waitsHere().some((wait) => wait.place === place)) return false;
    if (await this.offer(text, others)) return true;
    // A code for the bank belongs in the chat of the purchase. Everything else is for the agent the user writes to there.
    if (this.port.live.activePaymentsHandle?.chatForCode(text, undefined) === undefined) return false;
    const isOneOfSeveral = others?.isAtBank === true;
    const own = this.chatsHere().get(place);
    if (own !== undefined) return this.port.bringIn({ channelId: own, sender, content: text }, { onlyForBank: { isOneOfSeveral } });
    const shownAs = [channel, this.port.machines()?.nameOf(nodeId)].filter(Boolean).join(' on ');
    return this.port.bringIn({ channelId: `${LINKED}${place}`, sender, content: text }, { onlyForBank: { isOneOfSeveral, shownAs } });
  }

  private write(place: string, text: string): boolean {
    const channelId = this.chatsHere().get(place);
    if (channelId === undefined) return false;
    this.port.replies.tell(channelId, text);
    return true;
  }

  private async offer(replyText: string, others: OtherPurchases | undefined): Promise<boolean> {
    const payments = this.port.live.activePaymentsHandle;
    if (!payments) return false;
    await payments.askedAgain;
    try {
      return (await payments.windows.offerOwnerReply({ replyText, transport: 'paired-channel', others })).handled;
    } catch {
      if (this.port.live.daemonStopped) throw new Error(ENDS);
      // The purchase refused it: a card number or security code is taken over no channel and doesn't become a message either.
      return true;
    }
  }

  /** The purchases here that wait for a word of the user. */
  private openHere(): readonly { readonly id: string; readonly until: number | undefined; readonly isAtBank: boolean }[] {
    const windows = this.port.live.activePaymentsHandle?.windows;
    const open = windows?.listWaitingForReply() ?? [];
    if (!windows || open.length === 0) return [];
    const toDecide = new Set(windows.listWaitingForDecision().map(({ id }) => id));
    return open.map(({ id, expiresAt }) => (toDecide.has(id) ? { id, until: expiresAt, isAtBank: false } : { id, until: undefined, isAtBank: true }));
  }

  /** In a chat of its own this machine takes an answer about any of its purchases, and in those of linked machines about the ones asked there. */
  private waitsHere(): readonly Wait[] {
    const open = this.openHere();
    if (open.length === 0) return [];
    const own = [...this.chatsHere().keys()];
    const asked = this.asked();
    return open.flatMap(({ id, until, isAtBank }) => [...new Set([...own, ...asked[id] ?? []])].map((place) => ({ place, isAtBank, until })));
  }

  private waitingElsewhere(place: string): readonly WaitingThere[] {
    const members = this.port.machines()?.nodeIds();
    const now = Date.now();
    return [...this.allKnown()].flatMap(([nodeId, known]) => {
      const waits = members?.includes(nodeId) === false ? [] : known.waits.filter(({ place: its, until }) => its === place && (until === undefined || until > now));
      return waits.length > 0 ? [waitingThere(nodeId, waits)] : [];
    });
  }

  /** The user's own Telegram chats that this machine listens to, with the first channel of each. */
  private chatsHere(): ReadonlyMap<string, string> {
    const own = (this.port.live.channelManager?.listening() ?? []).filter(({ place }) => /^telegram:[^:]+:[1-9]\d*$/.test(place));
    return new Map(own.map(({ id, place }) => [digestOf(place), id] as const).reverse());
  }

  private asked(): Readonly<Record<string, readonly string[]>> {
    return AskedSchema.safeParse(this.port.sink.getSetting<unknown>(ASKED_SETTING, {})).data ?? {};
  }

  private knownOf(nodeId: string): Known | undefined {
    return this.allKnown().get(nodeId);
  }

  private allKnown(): ReadonlyMap<string, Known> {
    this.known ??= new Map(Object.entries(KnownSchema.safeParse(this.port.sink.getSetting<unknown>(KNOWN_SETTING, {})).data ?? {}));
    return this.known;
  }
}
