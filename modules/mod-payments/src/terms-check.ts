/** Whether a checkout page shows the total that was approved, and nothing that costs more. */
import {
  extractCurrencyDiscountMinorValues,
  extractMonetaryMinorValues,
  formatMinorUnits,
  hasForeignCurrencyAmount,
  hasUnparseableMonetaryToken,
  MAX_PARSEABLE_MINOR_UNITS,
  overlapsOneOf,
  readableAmounts,
  stripInvisibleFormatChars,
  withKeptScans,
  type MinorUnits,
} from './money.ts';
import { CHARGE, DISCOUNT, GOODS, isFree, nameOf, NOT_PAYABLE, PAYABLE_TOTAL, withoutLimits, withoutNotes, type LineName } from './checkout-line-types.ts';
import { DISCOUNT_PATTERN, inPlainLetters, TOTAL_LABEL_PATTERN, WITH_TAX_PATTERN } from './checkout-vocabulary.ts';

export interface ShownTerms {
  readonly title: string;
  /** All the text of the page. */
  readonly text: string;
  readonly totalMinor: MinorUnits;
  readonly currency: string;
  /** The domain of the shop, for the answer. */
  readonly shop: string;
}

export interface TermsReading {
  readonly ok: boolean;
  readonly reason: string;
  /** What it names as the total to pay, when that isn't the approved one. */
  readonly otherTotal?: string | undefined;
  /** It shows no total and no amount that is higher than the approved one, so another place can show that. */
  readonly hasNoTotal?: boolean | undefined;
}

// Explicitly labeled payable grand/order totals count only in the checkout BODY (never letting
// `<title>` or product names like "Total Gym Cable $12.99" satisfy an approved total).
const NON_PAYABLE_LINE_RE = new RegExp(NOT_PAYABLE, 'u');
const NON_PAYABLE_SPAN_RE = new RegExp(NOT_PAYABLE, 'gu');
const PRE_DISCOUNT_LINE_RE = new RegExp(`\\b(?:original|list|retail)\\s+price\\b|${GOODS}`, 'u');
const CHARGE_COMPONENT_LINE_RE = new RegExp(CHARGE, 'u');
const DISCOUNT_LINE_LABEL_RE = new RegExp(DISCOUNT, 'u');
const STANDALONE_BREAKDOWN_LINE_RE = new RegExp(`${CHARGE}|\\b(?:discount|promo(?:tion)?|coupon|savings?|sub[\\s-]?total)\\b|${DISCOUNT_PATTERN}`, 'u');
const STRONG_PAYABLE_TOTAL_RE = new RegExp(PAYABLE_TOTAL, 'gu');
// Match standalone "total" ONLY as a label/amount cue (followed by `:`, `=`, dash, EOL, parenthetical, currency, or digit),
// never inside arbitrary product names like "Total Gym Cable $12.99". The group holds the bracket of a parenthetical.
const STANDALONE_TOTAL_RE = new RegExp(
  `(?:\\btotal\\b|${TOTAL_LABEL_PATTERN})${WITH_TAX_PATTERN}`
    + '(?=\\s*(?:[:=—–-]|$|\\p{Sc}|[a-z]{1,3}\\$|\\d|(\\()|(?:[a-z]{3}|s?fr\\.|rs\\.?|rp\\.?|rm|kr\\.?|zl\\.?|kc\\.?|ft\\.?)(?=\\s*\\d)))',
  'gu',
);
const AFTER_PARENTHETICAL_RE = /\s*(?:[:=—–-]|$|\p{Sc}|[a-z]{1,3}\$|\d)/uy;

/** Every "total" that is a label. Where one parenthetical ends is looked up once for all words before it, so a long line takes no longer than it has to. */
function* standaloneTotals(line: string): Generator<RegExpExecArray, void> {
  let close = 0;
  let isLabel = false;
  for (const total of line.matchAll(STANDALONE_TOTAL_RE)) {
    if (total[1] !== undefined) {
      const open = line.indexOf('(', total.index);
      if (close < open) {
        close = line.indexOf(')', open);
        if (close < 0) close = Infinity;
        AFTER_PARENTHETICAL_RE.lastIndex = close + 1;
        isLabel = close !== Infinity && AFTER_PARENTHETICAL_RE.test(line);
      }
      if (!isLabel) continue;
    }
    yield total;
  }
}

/** Where in a line in plain letters the label of the total to pay begins, or null. */
function findPayableTotalAnchor(line: string): number | null {
  // Most lines name no total at all, so the sums that aren't one are only looked for beside a name.
  let nonPayable: Array<{ readonly start: number; readonly end: number }> | undefined;
  const firstOf = (labels: Iterable<RegExpExecArray>): number => {
    let isNonPayable: ReturnType<typeof overlapsOneOf> | undefined;
    for (const { 0: label, index } of labels) {
      nonPayable ??= [...line.matchAll(NON_PAYABLE_SPAN_RE)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
      isNonPayable ??= overlapsOneOf(nonPayable);
      if (!isNonPayable(index, index + label.length)) return index;
    }
    return Infinity;
  };
  const anchor = Math.min(firstOf(line.matchAll(STRONG_PAYABLE_TOTAL_RE)), firstOf(standaloneTotals(line)));
  return anchor === Infinity ? null : anchor;
}

interface PageLine {
  readonly text: string;
  /** The same in plain letters, for the words in it. */
  readonly plain: string;
  readonly anchor: number | null;
}

/** An amount stands beside the name of a total or in one of the next two lines. */
const LINES_AFTER_NAME = 2;

/** The lines of a text that aren't empty. */
function readLines(text: string): PageLine[] {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const isNearAmount = lines.map(() => false);
  for (const [at, line] of lines.entries()) {
    if (/[\d\p{Sc}]/u.test(line)) isNearAmount.fill(true, Math.max(0, at - LINES_AFTER_NAME), at + 1);
  }
  return lines.map((line, at) => {
    const plain = inPlainLetters(line);
    return { text: line, plain, anchor: isNearAmount[at] ? findPayableTotalAnchor(plain) : null };
  });
}

/** Nothing but an amount, with at most the letters of a currency. */
const BARE_AMOUNT_RE = /^[^\p{L}\d]*(?:\p{L}{1,3}[^\p{L}\d]*)?\d[\d.,' \u00A0\u202F]*(?:[^\p{L}\d]*\p{L}{1,3})?[^\p{L}\d]*$/u;

/** The text that has the amount of what a line names: the line itself, or an amount that stands alone soon after it. */
function amountTextOf(lines: readonly PageLine[], at: number): string | undefined {
  const { text } = lines[at]!;
  if (/\d/.test(text)) return text;
  return lines.slice(at + 1, at + 1 + LINES_AFTER_NAME).find((next) => /\d/.test(next.text) && BARE_AMOUNT_RE.test(next.text))?.text;
}

/** A name of its own: more than the letters of a currency. */
const HAS_NAME_RE = /\p{L}{4}|[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\p{sc=Thai}]/u;
/** No more than three words, as in a cell or a heading of its own. */
const isLabel = (text: string): boolean => text.split(/\s+/, 4).length < 4;

export function readApprovedTerms(terms: ShownTerms): TermsReading {
  return withKeptScans(() => readTerms(terms));
}

function readTerms({ title, text, totalMinor: expectedMinor, currency, shop }: ShownTerms): TermsReading {
  const expectedFormatted = formatMinorUnits(expectedMinor, currency);
  const cleanTitle = readableAmounts(stripInvisibleFormatChars(title).normalize('NFC'), currency);
  const cleanBody = readableAmounts(stripInvisibleFormatChars(text).normalize('NFC'), currency);
  const combined = `${cleanTitle}\n${cleanBody}`;
  const titleLines = readLines(cleanTitle);
  const bodyLines = readLines(cleanBody);

  let otherTotal: string | undefined;
  const refuse = (reason: string): TermsReading => ({ ok: false, reason, otherTotal });
  const higherThanApproved = (minor: MinorUnits): TermsReading => refuse(
    `Checkout total mismatch: page displays ${formatMinorUnits(minor, currency)}, expected approved total ${expectedFormatted}.`,
  );
  const approved: TermsReading = { ok: true, reason: `Checkout page displays approved total ${expectedFormatted} on ${shop}` };

  // Compute actual parsed currency-marked discount/credit amounts on the checkout body
  // (never triggered by bare checkout UI text like "Credit Card", "Have a promo code?", or dates).
  let totalDiscountMinor = 0;
  const addDiscounts = (amounts: readonly MinorUnits[]): void => {
    for (const amount of amounts) totalDiscountMinor = Math.min(MAX_PARSEABLE_MINOR_UNITS, totalDiscountMinor + amount);
  };
  addDiscounts(extractCurrencyDiscountMinorValues(cleanBody, currency));
  for (const [at, { plain, anchor }] of bodyLines.entries()) {
    if (anchor !== null) continue;
    const amountText = amountTextOf(bodyLines, at);
    if (amountText === undefined || !DISCOUNT_LINE_LABEL_RE.test(plain)) continue;
    if (CHARGE_COMPONENT_LINE_RE.test(withoutNotes(plain)) || PRE_DISCOUNT_LINE_RE.test(plain)) continue;
    const amounts = extractMonetaryMinorValues(amountText, currency);
    // With a currency and a minus it was added above.
    addDiscounts(amounts.length > 0 || extractCurrencyDiscountMinorValues(amountText, currency).length > 0
      ? amounts
      : extractMonetaryMinorValues(amountText.replace(/[-−–](?=\s*\d)/g, ' '), currency));
  }

  // Strip benign parenthetical label qualifiers like "(2 items)" or "(incl. 8% tax)" when
  // checking whether a total line still needs next-line lookahead (never stripping parentheticals
  // that carry a currency symbol, foreign currency, valid monetary value, or unparseable monetary token).
  const stripBenignLabelQualifiers = (label: string): string =>
    label.replace(/[(（][^()（）]*[)）]/g, (paren) => {
      if (
        /\p{Sc}/u.test(paren)
        || hasForeignCurrencyAmount(paren, currency)
        || hasUnparseableMonetaryToken(paren, currency)
        || extractMonetaryMinorValues(paren, currency).length > 0
      ) {
        return paren;
      }
      return ' ';
    });

  let hasLabeledTotal = false;
  let isApprovedShown = false;
  let sawForeignCurrencyOnTotalLine = false;
  let sawUnparseableTotalLine = false;
  let higherTotal: MinorUnits | undefined;
  let lowerTotal: MinorUnits | undefined;
  for (const [i, { text, plain, anchor }] of bodyLines.entries()) {
    if (anchor === null) continue;
    const prefix = plain.slice(0, anchor);
    const hasPrefixBreakdown = anchor > 0 && (NON_PAYABLE_LINE_RE.test(prefix) || STANDALONE_BREAKDOWN_LINE_RE.test(prefix));
    const line = withoutLimits(text, plain, 'total');
    // "Free shipping when your order total is over $59.00" states no total.
    if (line !== text && !/\d/.test(line)) continue;

    let candidate = hasPrefixBreakdown ? line.slice(anchor) : line;
    for (const next of bodyLines.slice(i + 1, i + 1 + LINES_AFTER_NAME)) {
      if (/\d/.test(stripBenignLabelQualifiers(candidate))) break;
      const nextHasNonPayable = NON_PAYABLE_LINE_RE.test(next.plain) || STANDALONE_BREAKDOWN_LINE_RE.test(withoutNotes(next.plain));
      if (nextHasNonPayable && next.anchor === null) {
        sawUnparseableTotalLine = true;
        break;
      }
      candidate = `${candidate} ${nextHasNonPayable && next.anchor !== null ? next.text.slice(next.anchor) : next.text}`;
    }

    if (hasForeignCurrencyAmount(candidate, currency)) sawForeignCurrencyOnTotalLine = true;
    if (hasUnparseableMonetaryToken(candidate, currency)) sawUnparseableTotalLine = true;
    const amounts = extractMonetaryMinorValues(candidate, currency);
    if (amounts.length > 0) {
      hasLabeledTotal = true;
      higherTotal ??= amounts.find((amount) => amount > expectedMinor);
      if (amounts.includes(expectedMinor)) isApprovedShown = true;
      else lowerTotal ??= amounts[0]!;
    } else if (/\d/.test(stripBenignLabelQualifiers(candidate)) || /\p{Sc}/u.test(candidate)) {
      sawUnparseableTotalLine = true;
    }
  }

  // A lower one beside the approved one is the sum of a part, or of the first payment.
  const mismatch = higherTotal ?? (isApprovedShown ? undefined : lowerTotal);
  if (sawForeignCurrencyOnTotalLine) otherTotal = 'a total in another currency';
  else if (mismatch !== undefined) otherTotal = formatMinorUnits(mismatch, currency);
  if (sawForeignCurrencyOnTotalLine) {
    return refuse(`Checkout total currency mismatch: total line displays a different currency than approved ${currency} (${expectedFormatted})`);
  }
  if (mismatch !== undefined) return higherThanApproved(mismatch);
  if (sawUnparseableTotalLine) {
    return refuse(`Checkout total line contained an unparseable or ambiguous monetary amount for ${currency} (expected ${expectedFormatted})`);
  }

  const inOtherCurrency = (part: string): TermsReading | undefined => hasForeignCurrencyAmount(part, currency)
    ? refuse(`Checkout currency mismatch: page displays a different currency than approved ${currency} (${expectedFormatted})`)
    : undefined;
  const unparseable = (part: string, allowCurrencyMarkedDiscounts: boolean): TermsReading | undefined =>
    hasUnparseableMonetaryToken(part, currency, { currencyMarkedOnly: true, allowCurrencyMarkedDiscounts })
      ? refuse(`Checkout page contained an unparseable or ambiguous monetary amount for ${currency} (expected ${expectedFormatted})`)
      : undefined;

  if (!hasLabeledTotal) {
    const problem = inOtherCurrency(combined) ?? unparseable(combined, false);
    if (problem) return problem;
    // Fallback when page has no explicit payable total label: require a boundary-checked whole
    // monetary token in the body (never title-only or substring) and refuse if any higher amount appears.
    const highest = extractMonetaryMinorValues(combined, currency).reduce((most, amount) => Math.max(most, amount), 0);
    if (!extractMonetaryMinorValues(cleanBody, currency).includes(expectedMinor)) {
      const isHigher = highest > expectedMinor + totalDiscountMinor;
      return {
        ...refuse(`Approved total ${expectedFormatted} is not visibly shown as a whole amount on the checkout page before submission${isHigher ? `, and the page shows ${formatMinorUnits(highest, currency)}` : ''}`),
        hasNoTotal: !isHigher,
      };
    }
    return highest > expectedMinor
      ? refuse(`Checkout page shows a higher amount (${formatMinorUnits(highest, currency)}) than approved total ${expectedFormatted} without an explicit matching total label`)
      : approved;
  }

  // The line named as the total shows the approved one. Of the rest of the page only a charge, the sum of the goods or
  // another total counts against it: higher, in another currency, or not to be read. Prices of other products, prices from
  // before, and what one has to spend for free shipping are none of its costs.
  const problemOf = (part: string, name: LineName, names: string, isInTitle: boolean): TermsReading | undefined => {
    // Up to the approved total, or for the goods up to what the discounts on the page take off again.
    const allowed = name === 'goods' && !isInTitle ? expectedMinor + totalDiscountMinor : expectedMinor;
    // The minus before a charge may be a dash, unless the line names a discount on it.
    const isMinusClear = name !== 'charge' || DISCOUNT_LINE_LABEL_RE.test(names);
    const higher = extractMonetaryMinorValues(part, currency).find((amount) => amount > allowed);
    return inOtherCurrency(part) ?? unparseable(part, isMinusClear) ?? (higher === undefined ? undefined : higherThanApproved(higher));
  };
  const hasAmount = (part: string): boolean => /\d/.test(part)
    && (extractMonetaryMinorValues(part, currency).length > 0 || extractCurrencyDiscountMinorValues(part, currency).length > 0
      || hasForeignCurrencyAmount(part, currency) || unparseable(part, true) !== undefined);
  // A line is asked for its name for itself and for those below it.
  const kept = new Map<string, LineName | undefined>();
  const keptNameOf = (plain: string): LineName | undefined => {
    if (!kept.has(plain)) kept.set(plain, nameOf(plain));
    return kept.get(plain);
  };
  for (const [lines, isInTitle] of [[titleLines, true], [bodyLines, false]] as const) {
    for (const [at, { text: line, plain: name, anchor }] of lines.entries()) {
      // The total itself is checked above, so only what stands before it is left.
      const end = isInTitle ? line.length : anchor ?? line.length;
      const text = line.slice(0, end);
      if (!/\d/.test(text) || !problemOf(text, 'charge', '', isInTitle)) continue;

      const plain = name.slice(0, end);
      const own = keptNameOf(plain);
      const problem = own && problemOf(withoutLimits(text, plain, own), own, plain, isInTitle);
      if (problem) return problem;
      // An amount alone, or several, are those of the name before them, and what stands below a heading belongs to that.
      const isAlone = !HAS_NAME_RE.test(text);
      let isNamedBetween = !isAlone;
      for (const before of lines.slice(Math.max(0, at - (isAlone ? LINES_AFTER_NAME : 1)), at).reverse()) {
        const heading = keptNameOf(before.plain);
        const hasName = heading !== undefined || HAS_NAME_RE.test(before.text);
        if (isFree(before.plain) || (hasAmount(before.text) && (hasName || !isAlone))) break;
        const problemBelow = heading && (!isNamedBetween || isLabel(before.text)) && problemOf(text, heading, before.plain, isInTitle);
        if (problemBelow) return problemBelow;
        isNamedBetween ||= hasName;
      }
    }
  }
  return approved;
}
