/** What a line of a checkout page names: a charge, the goods, a total, or something that is none of the order's costs. */
import {
  CHARGE_PATTERN,
  DISCOUNT_PATTERN,
  FREE_PATTERN,
  FROM_PATTERN,
  LIMIT_AFTER_PATTERN,
  LIMIT_BEFORE_PATTERN,
  NONE_PATTERN,
  OF_PATTERN,
  PART_OF_TOTAL_PATTERN,
  PROTECTION_PATTERN,
  PURCHASE_PATTERN,
  SUM_OF_GOODS_PATTERN,
  TAKEN_PATTERN,
  TOTAL_LABEL_PATTERN,
  TOTAL_TO_PAY_PATTERN,
  UP_TO_PATTERN,
  WITHOUT_CHARGE_PATTERN,
} from './checkout-vocabulary.ts';

// All of these are looked for in what `inPlainLetters` gives.

export const CHARGE = `(?:\\b(?:tax(?:es)?|vat|gst|shipping|delivery|handling|fees?|surcharge|tip|gratuity)\\b|${CHARGE_PATTERN})`;
/** Sums of the goods, from which a discount can still go off. */
export const GOODS = `\\b(?:sub[\\s-]?total|(?:item|cart|bag|product|merchandise|goods)\\s+total)\\b|\\btotal\\s+before\\b|${SUM_OF_GOODS_PATTERN}`;
/** Sums that aren't the total to pay. */
export const NOT_PAYABLE = `\\b(?:shipping|tax)\\s+total\\b|\\btotal\\s+(?:savings?|discounts?|items?|weight|quantity|qty|tax|shipping)\\b|${GOODS}|${PART_OF_TOTAL_PATTERN}`;
export const PAYABLE_TOTAL =
  '\\b(?:order\\s+total|grand\\s+total|total\\s+due|amount\\s+due|total\\s+to\\s+pay|final\\s+total|final\\s+price|balance\\s+due|due\\s+today|billed\\s+today|charged\\s+today|amount\\s+to\\s+charge|you\\s+pay|pay\\s+now|pay\\s+today|final\\s+charge|total\\s+charge|estimated\\s+total|total\\s+payable|total\\s+price|total\\s+cost|total\\s+amount)\\b'
  + `|\\bpay\\b(?=\\s*(?:now\\s*)?(?:\\p{Sc}|[a-z]{1,3}\\$|[a-z]{3}\\s*\\d|\\d))|${TOTAL_TO_PAY_PATTERN}`;
export const DISCOUNT =
  `\\b(?:discount|promo(?:tion)?\\s+(?:discount|code\\s+applied|savings?|credit)|coupon(?:\\s+(?:discount|savings?|applied))?|total\\s+savings?|savings?|rebate|voucher|(?:store|account)\\s+credit|gift\\s*card\\s+(?:applied|credit|redeemed|discount))\\b|${DISCOUNT_PATTERN}`;

/** An amount in the notation of the shop. */
const AMOUNT = '(?:(?:\\p{Sc}|[a-z]{1,3}\\$|[a-z]{2,3}\\.?)\\s?)?\\d(?:[\\d.,\'\\u2019]|\\s(?=\\d{3}(?!\\d)))*(?:\\s?(?:\\p{Sc}|[a-z]{2,3}\\.?(?!\\p{L})))?';
const NO_AMOUNT_NEXT = '(?!\\.?\\s*:?\\s*(?:\\p{Sc}|[a-z]{3}\\s?)?\\d)';
/** One word in a sentence, such as `express` or `2-day`. */
const WORD = '(?:(?:\\d{1,2}-?)?\\p{L}[\\p{L}\'\\u2019-]*\\s+)';

/** What is said about a price beside it: that a tax or the shipping is in it or not. With an amount after it, it is a charge. */
const NOTE_ABOUT_CHARGES_RE = new RegExp(
  '(?<!\\p{L})(?:(?:in[ck]l|einschl|ex[ck]l|ekskl|zzgl|zuzugl)\\p{L}*\\.?|ohne|hors|sans|without|before|plus|sin|sem|senza|bez|brez|fara|cu|z|s|uden|uten|utan)'
    + `\\s+(?:\\d+(?:[.,]\\d+)?\\s?%\\s+)?(?:\\p{L}+\\.?\\s+)??${CHARGE}(?:[\\s,&/+]+(?:\\p{L}{1,5}\\.?\\s+)?${CHARGE}){0,3}${NO_AMOUNT_NEXT}`
    + `|${CHARGE}\\s+(?:in[ck]l|ex[ck]l|dah|compris)\\p{L}*|税込み?|税抜き?|税別|含税|未税|부가세\\s?포함`,
  'gu',
);
export const withoutNotes = (plain: string): string => plain.replace(NOTE_ABOUT_CHARGES_RE, ' ');

/** "Free express shipping", "no taxes or fees", "Shipping & handling (3 to 5 days): free": a charge that isn't taken. */
const CHARGES = `${CHARGE}(?:\\s*(?:[,/&+]\\s*)?(?:\\p{L}{1,3}\\s+)?${CHARGE}){0,3}`;
const NO_CHARGE_RE = new RegExp(
  `${WITHOUT_CHARGE_PATTERN}|${CHARGES}\\s+(?:(?:&|and)\\s+\\p{L}+\\s+)?(?:policy|policies|terms)\\b`
    + `|(?:${FREE_PATTERN}|${NONE_PATTERN})\\s*${CHARGES}`
    + `|(?:${FREE_PATTERN}|${NONE_PATTERN})\\s+${WORD}{1,3}${CHARGES}${NO_AMOUNT_NEXT}`
    + `|${CHARGES}\\s*(?:\\([^()]{0,40}\\)\\s*)?(?:[:=–—-]\\s*)?${WORD}{0,2}${FREE_PATTERN}`,
  'gu',
);
/** Without one of these words nothing of that is said, which is quicker to see. */
const MAY_BE_NO_CHARGE_RE = new RegExp(`${FREE_PATTERN}|${NONE_PATTERN}|${WITHOUT_CHARGE_PATTERN}|\\b(?:policy|policies|terms)\\b`, 'u');
const withoutNoCharges = (plain: string): string => MAY_BE_NO_CHARGE_RE.test(plain) ? plain.replace(NO_CHARGE_RE, ' ') : plain;

const ONLY_FREE_RE = new RegExp(`^[^\\p{L}\\d]*${FREE_PATTERN}[^\\p{L}\\d]*$`, 'u');
/** Nothing but "Free", where another line has an amount. */
export const isFree = (plain: string): boolean => ONLY_FREE_RE.test(plain);

/** That the user pays again later: "then $39.99 per month", "$14.99/month after your free trial". */
const PAYS_AGAIN = '\\bthen\\b[^;!?]{0,60}?(?:\\b(?:per|an?|every|each)\\s+|/\\s*)(?:mo|month|yr|year|week)\\b|\\bafter\\s+(?:\\p{L}+\\s+){0,3}trial\\b';
const NAMES_CHARGE_RE = new RegExp(`${CHARGE}|${TAKEN_PATTERN}|${PAYS_AGAIN}`, 'u');
const NAMES_GOODS_RE = new RegExp(GOODS, 'u');
/** Any word for a total, also where it is no label, as in "Your total comes to $500.00". */
const NAMES_TOTAL_RE = new RegExp(`\\btotals?\\b|\\bdue\\b|\\b(?:order|payment|purchase|checkout|invoice)\\s+(?:amount|value|sum)\\b|${PAYABLE_TOTAL}|${TOTAL_LABEL_PATTERN}`, 'u');
const NAMES_DISCOUNT_RE = new RegExp(DISCOUNT, 'u');

export type LineName = 'charge' | 'goods' | 'total';

/** Which cost of the order a line names, or nothing for a product, an offer, a saving and everything else. */
export function nameOf(plain: string): LineName | undefined {
  if (NAMES_CHARGE_RE.test(plain) && NAMES_CHARGE_RE.test(withoutNoCharges(withoutNotes(plain)))) return 'charge';
  if (NAMES_GOODS_RE.test(plain)) return 'goods';
  return NAMES_TOTAL_RE.test(plain) && !NAMES_DISCOUNT_RE.test(plain) ? 'total' : undefined;
}

const PROMISE_RE = new RegExp(`${FREE_PATTERN}|${WITHOUT_CHARGE_PATTERN}|${DISCOUNT}|\\b(?:off|save|unlock|qualify)\\b`, 'u');
const PURCHASE_RE = new RegExp(PURCHASE_PATTERN, 'u');
const PROTECTION_RE = new RegExp(PROTECTION_PATTERN, 'u');
const LIMIT_RE = new RegExp(`(?<=(?:${LIMIT_BEFORE_PATTERN}|\\bspend)\\s{0,3})${AMOUNT}|${AMOUNT}(?=\\s*${LIMIT_AFTER_PATTERN})`, 'gu');
const LIMIT_OF_PROTECTION_RE = new RegExp(`(?<=${UP_TO_PATTERN}\\s{0,3})${AMOUNT}|${AMOUNT}(?=\\s*(?:まで|를?\\s?까지|e\\s+kadar))`, 'gu');
/** "Free from $59", "on orders from $59", "from $59 free". Not "shipping from $65, free returns". */
const FROM_LIMIT_RE = new RegExp(
  `(?<=(?:${FREE_PATTERN}|${WITHOUT_CHARGE_PATTERN}|${PURCHASE_PATTERN})\\s+${WORD}{0,4}${FROM_PATTERN}\\s{0,3})${AMOUNT}`
    + `|(?<=${FROM_PATTERN}\\s{0,3})${AMOUNT}(?=\\s*(?:${WORD}?${PURCHASE_PATTERN}|${WORD}{0,2}${FREE_PATTERN}\\s*(?:$|[^\\p{L}\\s])))`,
  'gu',
);

const SAYS_FREE_RE = new RegExp(`${FREE_PATTERN}|${WITHOUT_CHARGE_PATTERN}`, 'u');
/** "Free on orders of $59", where the line says that something is free. */
const OF_LIMIT_RE = new RegExp(`(?<=(?:${FREE_PATTERN}\\s+${WORD}{0,6}|${PURCHASE_PATTERN}\\s+${WORD}{0,2})${OF_PATTERN}\\s{0,3})${AMOUNT}`, 'gu');

/**
 * A line without the amounts that nobody pays: how much one has to spend for something, and up to how much something is
 * protected. Everything else stays at its place.
 */
export function withoutLimits(text: string, plain: string, name: LineName): string {
  const isPromise = PROMISE_RE.test(plain);
  const limits = [
    ...(isPromise || (name === 'charge' && PURCHASE_RE.test(plain)) ? [LIMIT_RE, FROM_LIMIT_RE] : []),
    ...(SAYS_FREE_RE.test(plain) ? [OF_LIMIT_RE] : []),
    ...(PROTECTION_RE.test(plain) ? [LIMIT_OF_PROTECTION_RE] : []),
  ];
  let left = text;
  for (const limit of limits) {
    for (const { 0: { length }, index } of plain.matchAll(limit)) left = left.slice(0, index) + ' '.repeat(length) + left.slice(index + length);
  }
  return left;
}
