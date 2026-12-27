/** Several of the user's machines may have the same chat set up. Only one of them answers what is written there. */
import type { Said } from './arrived-files.ts';

export interface ArrivedMessage extends Said {
  /** The chat it is written in; the same on every machine that has it set up. */
  readonly place: string;
  /** The id the chat service gave the message. */
  readonly id: string;
  readonly sender: string;
  /** Gets what a message says that this machine has only seen in the chat; undefined when there is nothing in it. */
  readonly read?: (() => Promise<Said | undefined>) | undefined;
  /** Written in a Telegram group. */
  readonly isGroup?: boolean | undefined;
  /** The user wrote it to the bot alone, so it can be the answer to a question about a purchase. */
  readonly isDirect?: boolean | undefined;
  /** When it was written, as the chat service puts it, where the message can only be found again by that. */
  readonly writtenAt?: string | undefined;
  /**
   * Between which times it came to every machine that listens to the chat; missing when the chat service gave it to this
   * one alone. `fetched`: between these a machine with an earlier version has fetched it itself, or maybe has; one that
   * was started anew meanwhile, from `since` on.
   */
  readonly cameAt?: {
    readonly from: number;
    readonly to: number;
    readonly fetched?: 'yes' | 'maybe' | undefined;
    readonly since?: number | undefined;
  } | undefined;
  /** Another run of GoodVibes has written in the chat since. */
  readonly isSeen?: boolean | undefined;
  /** The session here that the listener was started for. The other machines don't get to know it. */
  readonly sessionId?: string | undefined;
}

export interface AnsweringMachine {
  readonly name: string;
  readonly nodeId: string;
}

/** What stands in a chat: a message of the user, or a reply of GoodVibes on a machine that can't be asked. */
export interface SaidAround {
  readonly id: string;
  readonly isReply: boolean;
  /** Between these times, by the clock of the chat service. */
  readonly from: number;
  readonly to: number;
  /** When a machine with an earlier version has fetched it, see `cameAt`. */
  readonly fetched?: { readonly from: number; readonly to: number; readonly since: number } | undefined;
  /** It waits at the service, so such a machine may have fetched it at any time until now. */
  readonly isWaiting?: boolean | undefined;
}

/** Answers, on this machine, what arrives in the places it has set up. */
export interface MessageTaker {
  /** The places this machine takes messages from. */
  places(): readonly string[];
  /** The accounts it fetches messages from, where only one machine may do that at a time. */
  accounts?(): readonly string[];
  /** Whether it can be answered here at all. */
  accepts(message: ArrivedMessage): boolean;
  /**
   * Settles at the chat service that this machine answers, for when another one that has the chat can't be asked. False
   * when that one answers.
   */
  claimAtService?(message: ArrivedMessage, me: AnsweringMachine): Promise<boolean>;
  /** What the chat service has kept from shortly before that message on, in its order. */
  saidAround?(message: ArrivedMessage): Promise<readonly SaidAround[]>;
  /** Settles when it is clear which messages at its accounts a machine with an earlier version has fetched. */
  whenClear?(): Promise<void>;
  /** Whether what was written while nothing listened here may still arrive. */
  isCatchingUp?(): boolean;
  /** When those messages came that have arrived here, and are settled as soon as the ones before them are. */
  cameBefore?(): readonly NonNullable<ArrivedMessage['cameAt']>[];
  /** Such a machine takes over in a moment. */
  handsOver?(): void;
  /** After it took over: settles when everything is taken here that it has fetched and left before that. */
  whenHandedOver?(): Promise<void>;
  /**
   * Answers it here; false when that is not possible, so that another machine can. With `isLast`, no other machine
   * could: the chat is told why, and the message is settled.
   */
  take(message: ArrivedMessage, isLast?: boolean): Promise<boolean>;
  /** Reads what another machine sends about the files of a message, as JSON. */
  readFiles?(json: string): Said['files'];
  /** Whether it has been answered before, here or on another machine. */
  isTaken(message: Pick<ArrivedMessage, 'place' | 'id'>): boolean;
  /** `isByEarlier`: a machine with an earlier version answers it. */
  noteTaken(message: Pick<ArrivedMessage, 'place' | 'id'>, isByEarlier?: boolean): void;
  isByEarlier?(message: Pick<ArrivedMessage, 'place' | 'id'>): boolean;
  /** Whether it was left out here, because another run of GoodVibes has seen it. Then another machine may still answer it. */
  isLeftOut?(message: Pick<ArrivedMessage, 'place' | 'id'>): boolean;
  /** Whether it was taken here by the version before the update, which may have ended before it was answered. */
  isOnlyNoted?(message: Pick<ArrivedMessage, 'place' | 'id'>): boolean;
  /** Whether a purchase here waits for the user's answer. */
  isReplyAwaited?(): boolean;
  /**
   * Takes a text as the answer to a question about a purchase; false when it is none. When purchases on other machines
   * wait too, nobody knows which one is meant: then it is none, and nothing is bought here until there is a clear one.
   */
  offerReply?(content: string, isOneOfSeveral: boolean): Promise<boolean>;
}

export interface MessageSharing {
  /** Settles when GoodVibes has started so far that this machine may fetch messages. */
  whenReady?(): Promise<void>;
  /** Whether another machine takes messages from this place too. */
  isShared(place: string): boolean;
  /** How many of the user's machines have an earlier version, which can't be asked what it has answered. */
  countEarlier(): number;
  /** Until when such a machine may have led, and so have answered what it fetched. */
  earlierLedUntil(): number;
  /** Settles which machine answers the message. True once it is answered, here or there. */
  settle(message: ArrivedMessage): Promise<boolean>;
  /** Whether one of the linked machines has taken this message, or has written it itself. */
  isKnown(message: Pick<ArrivedMessage, 'place' | 'id'>): Promise<boolean>;
  /** Whether this machine is the one to fetch the messages of this account. */
  fetchesHere(account: string): boolean;
  /**
   * Which place this machine has, from 0 on, among itself and those that fetch from the account too and can't be asked;
   * undefined when all of them can.
   */
  placeAmongUnreached(account: string): number | undefined;
  /** This machine takes messages from other places than before. */
  placesChanged(): void;
}

/** The place of a channel, or undefined when nothing arrives from it by itself. A Telegram chat is one with one bot. */
export function placeOf(kind: string, target: string, telegramBotId: string | undefined): string | undefined {
  const isUrl = /^https?:\/\//i.test(target);
  switch (kind) {
    case 'telegram': return isUrl || !telegramBotId ? undefined : `telegram:${telegramBotId}:${target.split(':')[0]!.trim()}`;
    case 'slack':
    case 'discord': return isUrl ? undefined : `${kind}:${target.trim()}`;
    case 'whatsapp':
    case 'ntfy': return `${kind}:${target.trim()}`;
    default: return undefined;
  }
}
