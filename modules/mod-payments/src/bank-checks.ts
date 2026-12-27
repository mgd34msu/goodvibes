/**
 * The orders that were sent and that the bank of the buyer checks, and what the user has written since it asked. It is
 * kept in memory only: the page of the bank goes with the browser as well.
 */
import { hasCardNumber } from './card-data.ts';
import { stripInvisibleFormatChars } from './money.ts';
import type { BankPlace, SentOrder } from './order-answer.ts';

export interface BankCheck {
  readonly order: SentOrder;
  /** Missing when the shop itself or the payment service says that the bank asks. */
  readonly place?: BankPlace | undefined;
}

interface Written {
  readonly text: string;
  readonly at: number;
  /** What was typed at the bank out of this message. */
  readonly typed: Set<string>;
}

interface WatchedOrder {
  readonly sessionId: string;
  check?: BankCheck | undefined;
  /** While the bank doesn't ask. */
  lookedAt?: { readonly sent: SentOrder; readonly at: number } | undefined;
  written: Written[];
}

const KEPT_MESSAGES = 20;
const KEPT_TYPED = 20;
/** A code as banks send them, also in groups, that is all there is or that is called one. */
const CODE_RE = /(?<!\d)\d(?:[\s-]?\d){3,9}(?!\d)/;
const ONLY_CODE_RE = /^\W*\d(?:[\s-]?\d){3,9}\W*$/;
const CALLED_CODE_RE = /(?<!\p{L})(?:code|codes|kode|código|codice|pin|m?tan|otp|bank|banco|banque|banca)(?!\p{L})/iu;

/** A code written in two groups is one number: a bank takes it without the gap, and a group of it is no CVV. */
export const joinCode = (text: string): string =>
  text.replace(/(?<!\d|\d[\s-])(?:\d{3}[\s-]\d{3}|\d{4}[\s-]\d{4})(?![\s-]?\d)/g, (code) => code.replace(/\D/g, ''));

export const isCodeForBank = (text: string): boolean => ONLY_CODE_RE.test(text) || (CODE_RE.test(text) && CALLED_CODE_RE.test(text));

/** The number of a month by its name, whole and short, in the languages banks are read in. */
const MONTHS: ReadonlyMap<string, string> = new Map(['en', 'de', 'fr', 'es', 'it', 'nl', 'pt'].flatMap((language) =>
  (['long', 'short'] as const).flatMap((month) => {
    const names = new Intl.DateTimeFormat(language, { month, timeZone: 'UTC' });
    return Array.from({ length: 12 }, (_, i) => [names.format(Date.UTC(2000, i, 1)).toLowerCase().replace('.', ''), String(i + 1)] as const);
  })));

/** The ways to write a date with digits only, of the three numbers it has. */
function waysToWrite(numbers: readonly string[]): string[] {
  const [a, b, c] = numbers.map((each) => each.padStart(2, '0'));
  if (a === undefined || b === undefined || c === undefined) return [];
  return [[a, b, c], [b, a, c], [c, b, a], [c, a, b]].flatMap((order) => [order.join(''), order.map((each) => (each.length === 4 ? each.slice(2) : each)).join('')]);
}

/**
 * Whether the user wrote what is to be typed. A code can stand there in groups, and a date in another order than the one the
 * bank takes it in.
 */
export function standsIn(message: string, typed: string): boolean {
  const said = stripInvisibleFormatChars(message);
  const wanted = stripInvisibleFormatChars(typed).trim();
  const isInWord = (char: string | undefined): boolean => char !== undefined && /[\p{L}\p{N}]/u.test(char);
  if (!wanted) return false;
  for (let at = said.indexOf(wanted); at >= 0; at = said.indexOf(wanted, at + 1)) {
    if (!isInWord(said[at - 1]) && !isInWord(said[at + wanted.length])) return true;
  }
  if (!/^\d[\d\s./-]*$/.test(wanted)) return false;
  const digits = wanted.replace(/\D+/g, '');
  if (new RegExp(`(?<!\\d)${[...digits].join('[\\s-]?')}(?!\\d)`).test(said)) return true;
  const dated = wanted.split(/\D+/).filter(Boolean);
  const written = dated.length === 3 ? dated.map((each) => each.padStart(2, '0')).join('') : digits;
  if (written.length !== 6 && written.length !== 8) return false;
  const numbers = (said.toLowerCase().match(/\d+|\p{L}+/gu) ?? []).flatMap((each) => (/^\d/.test(each) ? each : MONTHS.get(each) ?? []));
  return numbers.some((_, i) => waysToWrite(numbers.slice(i, i + 3)).includes(written));
}

export class BankChecks {
  private readonly orders = new Map<string, WatchedOrder>();
  private typed: readonly string[] = [];

  /** `chatOf` gives the session the user writes in, for one that works on behalf of another. */
  constructor(private readonly chatOf: (sessionId: string) => string) {}

  /** The order goes out. What the user writes from now on may be about the bank. */
  watch(windowId: string, sessionId: string): void {
    this.orders.set(windowId, { sessionId, written: [] });
  }

  /** The bank asks, since that time. */
  open(windowId: string, check: BankCheck, since: number): void {
    const order = this.orders.get(windowId);
    if (!order) return;
    order.check = check;
    order.lookedAt = undefined;
    order.written = order.written.filter(({ at }) => at >= since);
  }

  /** What became of the order is open, and up to now the bank does not ask, or not any more. It can still begin to. */
  lookLater(windowId: string, sent: SentOrder): void {
    const order = this.orders.get(windowId);
    if (!order) return;
    order.check = undefined;
    order.lookedAt = { sent, at: Date.now() };
  }

  /** An order that left its outcome open, and when it was looked at last. */
  openOrder(windowId: string): { readonly sent: SentOrder; readonly at: number } | undefined {
    return this.orders.get(windowId)?.lookedAt;
  }

  /** It goes on asking, possibly in another place. */
  goOn(windowId: string, place: BankPlace | undefined): void {
    const order = this.orders.get(windowId);
    if (order?.check) order.check = { ...order.check, place };
  }

  get(windowId: string): BankCheck | undefined {
    return this.orders.get(windowId)?.check;
  }

  /** Whether there was something to end. */
  end(windowId: string): boolean {
    return this.orders.delete(windowId);
  }

  clear(): void {
    this.orders.clear();
  }

  openIds(): readonly string[] {
    return [...this.orders].flatMap(([windowId, { check }]) => (check ? [windowId] : []));
  }

  /** The user wrote this in a chat. */
  wrote(sessionId: string, text: string): void {
    for (const order of this.orders.values()) {
      if (order.sessionId !== sessionId && this.chatOf(order.sessionId) !== sessionId) continue;
      order.written = [...order.written, { text, at: Date.now(), typed: new Set<string>() }].slice(-KEPT_MESSAGES);
    }
  }

  /**
   * The user wrote this where they talk to another chat, or to none yet. When it is a code for a bank, gives the chat it
   * belongs in, or `several` when more than one bank waits for one.
   */
  chatForCode(text: string, writtenIn: string | undefined): { readonly chat: string } | 'several' | undefined {
    if (!isCodeForBank(text) || hasCardNumber(text)) return undefined;
    const chats = [...new Set([...this.orders.values()].flatMap(({ check, sessionId }) => (check ? [this.chatOf(sessionId)] : [])))];
    const [chat] = chats;
    if (chat === undefined || (writtenIn !== undefined && chats.includes(writtenIn))) return undefined;
    return chats.length === 1 ? { chat } : 'several';
  }

  /** Whether the user wrote this since the bank asked, and `typed` when all they wrote with it was typed already. */
  isWritten(windowId: string, text: string): boolean | 'typed' {
    const said = (this.orders.get(windowId)?.written ?? []).filter((message) => standsIn(message.text, text));
    if (said.length === 0) return false;
    return said.every(({ typed }) => typed.has(text)) ? 'typed' : true;
  }

  /** `asGiven` is how the agent wrote it. */
  noteTyped(windowId: string, text: string, asGiven = text): void {
    for (const message of this.orders.get(windowId)?.written ?? []) {
      if (standsIn(message.text, text)) message.typed.add(text);
    }
    this.typed = [...new Set([...this.typed, text, asGiven])].slice(-KEPT_TYPED);
  }

  /** What was typed at a bank, for the logs to hide it. */
  typedTexts(): readonly string[] {
    return this.typed;
  }
}
