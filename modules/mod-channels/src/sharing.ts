/** Several of the user's machines may have the same chat set up. Only one of them answers what is written there. */

export interface ArrivedMessage {
  /** The chat it is written in; the same on every machine that has it set up. */
  readonly place: string;
  /** The id the chat service gave the message. */
  readonly id: string;
  readonly sender: string;
  readonly content: string;
  /** Written in a Telegram group. */
  readonly isGroup?: boolean | undefined;
  /** The user wrote it to the bot alone, so it can be the answer to a question about a purchase. */
  readonly isDirect?: boolean | undefined;
  /** When it was written, as the chat service puts it, where the message can only be found again by that. */
  readonly writtenAt?: string | undefined;
  /** The session here that the listener was started for. The other machines don't get to know it. */
  readonly sessionId?: string | undefined;
}

export interface AnsweringMachine {
  readonly name: string;
  readonly nodeId: string;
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
  /**
   * Answers it here; false when that is not possible, so that another machine can. With `isLast`, no other machine
   * could: the chat is told why, and the message is settled.
   */
  take(message: ArrivedMessage, isLast?: boolean): Promise<boolean>;
  /** Whether it has been answered before, here or on another machine. */
  isTaken(message: Pick<ArrivedMessage, 'place' | 'id'>): boolean;
  noteTaken(message: Pick<ArrivedMessage, 'place' | 'id'>): void;
  /** Whether a purchase here waits for the user's answer. */
  isReplyAwaited?(): boolean;
  /**
   * Takes a text as the answer to a question about a purchase; false when it is none. When purchases on other machines
   * wait too, nobody knows which one is meant: then it is none, and nothing is bought here until there is a clear one.
   */
  offerReply?(content: string, isOneOfSeveral: boolean): Promise<boolean>;
}

export interface MessageSharing {
  /** Whether another machine takes messages from this place too. */
  isShared(place: string): boolean;
  /** Whether one of those machines has an earlier version, which can't be asked what it has answered. */
  isSharedWithEarlier(place: string): boolean;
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
