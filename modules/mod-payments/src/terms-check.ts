/** Whether a checkout page shows the total that was approved, and nothing that costs more. */
import {
  extractCurrencyDiscountMinorValues,
  extractMonetaryMinorValues,
  formatMinorUnits,
  hasForeignCurrencyAmount,
  hasUnparseableMonetaryToken,
  MAX_PARSEABLE_MINOR_UNITS,
  overlapsOneOf,
  stripInvisibleFormatChars,
  withKeptScans,
  type MinorUnits,
} from './money.ts';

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
const NON_PAYABLE_PATTERN =
  '\\b(?:sub[\\s-]?total|item\\s+total|cart\\s+total|bag\\s+total|product\\s+total|merchandise\\s+total|goods\\s+total|shipping\\s+total|tax\\s+total)\\b|\\btotal\\s+(?:savings?|discounts?|items?|weight|quantity|qty|tax|shipping|before)\\b';
const NON_PAYABLE_LINE_RE = new RegExp(NON_PAYABLE_PATTERN, 'i');
const NON_PAYABLE_SPAN_RE = new RegExp(NON_PAYABLE_PATTERN, 'gi');
const PRE_DISCOUNT_LINE_RE =
  /\b(?:sub[\s-]?total|item\s+total|cart\s+total|bag\s+total|product\s+total|merchandise\s+total|goods\s+total|original\s+price|list\s+price|retail\s+price)\b|\btotal\s+before\b/i;
const FORMER_PRICE_LINE_RE =
  /^\s*(?:was|originally|orig\.?|reg\.?|regular(?:ly)?|list(?:\s+price)?|msrp|compare\s+at)\b/i;
const CHARGE_COMPONENT_LINE_RE =
  /\b(?:tax(?:es)?|estimated\s+tax|sales\s+tax|vat|gst|shipping|delivery|handling|fee|fees|surcharge|tip|gratuity)\b/i;
const CHARGE_DISALLOWED_DISCOUNT_LINE_RE =
  /\b(?:charge|tax(?:es)?|estimated\s+tax|sales\s+tax|vat|gst|shipping|delivery|handling|fee|fees|surcharge|tip|gratuity)\b/i;
const DISCOUNT_LINE_LABEL_RE =
  /\b(?:discount|promo(?:tion)?\s+(?:discount|code\s+applied|savings?|credit)|coupon(?:\s+(?:discount|savings?|applied))?|total\s+savings?|savings?|rebate|voucher|(?:store|account)\s+credit|gift\s*card\s+(?:applied|credit|redeemed|discount))\b/i;
const STANDALONE_BREAKDOWN_LINE_RE =
  /\b(?:tax(?:es)?|estimated\s+tax|sales\s+tax|vat|gst|shipping|delivery|handling|fee|fees|surcharge|discount|promo(?:tion)?|coupon|savings?|tip|gratuity|sub[\s-]?total)\b/i;
const STRONG_PAYABLE_TOTAL_RE =
  /\b(?:order\s+total|grand\s+total|total\s+due|amount\s+due|total\s+to\s+pay|final\s+total|final\s+price|balance\s+due|due\s+today|billed\s+today|charged\s+today|amount\s+to\s+charge|you\s+pay|pay\s+now|pay\s+today|final\s+charge|total\s+charge|estimated\s+total|total\s+payable|total\s+price|total\s+cost|total\s+amount)\b|\bpay\b(?=\s*(?:now\s*)?(?:\p{Sc}|[A-Za-z]{1,3}\$|[A-Za-z]{3}\s*\d|\d))/giu;
// Match standalone "total" ONLY as a label/amount cue (followed by `:`, `=`, dash, EOL, parenthetical, currency, or digit),
// never inside arbitrary product names like "Total Gym Cable $12.99". The group holds the bracket of a parenthetical.
const STANDALONE_TOTAL_RE =
  /\btotal\b(?=\s*(?:[:=—–-]|$|\p{Sc}|[A-Za-z]{1,3}\$|\d|(\()|(?:[A-Za-z]{3}|S?Fr\.|Rs\.?|Rp\.?|RM|kr\.?|zł\.?|Kč\.?|Ft\.?)(?=\s*\d)))/giu;
const AFTER_PARENTHETICAL_RE = /\s*(?:[:=—–-]|$|\p{Sc}|[A-Za-z]{1,3}\$|\d)/uy;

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

/** Where in a line the label of the total to pay begins, or null. */
function findPayableTotalAnchor(line: string): number | null {
  if (!/total|due|pay|price|today|charge/i.test(line)) return null;
  const nonPayable = [...line.matchAll(NON_PAYABLE_SPAN_RE)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
  const firstOf = (labels: Iterable<RegExpExecArray>): number => {
    const isNonPayable = overlapsOneOf(nonPayable);
    for (const { 0: label, index } of labels) {
      if (!isNonPayable(index, index + label.length)) return index;
    }
    return Infinity;
  };
  const anchor = Math.min(firstOf(line.matchAll(STRONG_PAYABLE_TOTAL_RE)), firstOf(standaloneTotals(line)));
  return anchor === Infinity ? null : anchor;
}

interface PageLine {
  readonly text: string;
  readonly anchor: number | null;
}

/** The lines of a text that aren't empty. */
function readLines(text: string): PageLine[] {
  return text.split(/\r?\n/).flatMap((raw) => {
    const line = raw.trim();
    return line ? [{ text: line, anchor: findPayableTotalAnchor(line) }] : [];
  });
}

export function readApprovedTerms(terms: ShownTerms): TermsReading {
  return withKeptScans(() => readTerms(terms));
}

function readTerms({ title, text, totalMinor: expectedMinor, currency, shop }: ShownTerms): TermsReading {
  const expectedFormatted = formatMinorUnits(expectedMinor, currency);
  const cleanTitle = stripInvisibleFormatChars(title);
  const cleanBody = stripInvisibleFormatChars(text);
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
  for (const { text: line, anchor } of bodyLines) {
    if (anchor !== null) continue;
    if (!DISCOUNT_LINE_LABEL_RE.test(line)) continue;
    if (CHARGE_COMPONENT_LINE_RE.test(line) || PRE_DISCOUNT_LINE_RE.test(line)) continue;
    addDiscounts(extractMonetaryMinorValues(line, currency));
  }

  // Strip benign parenthetical label qualifiers like "(2 items)" or "(incl. 8% tax)" when
  // checking whether a total line still needs next-line lookahead (never stripping parentheticals
  // that carry a currency symbol, foreign currency, valid monetary value, or unparseable monetary token).
  const stripBenignLabelQualifiers = (label: string): string =>
    label.replace(/\([^()]*\)/g, (paren) => {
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
  let sawForeignCurrencyOnTotalLine = false;
  let sawUnparseableTotalLine = false;
  let labeledTotalMismatch: MinorUnits | undefined;
  for (const [i, { text: line, anchor }] of bodyLines.entries()) {
    if (anchor === null) continue;
    const prefix = line.slice(0, anchor);
    const hasPrefixBreakdown = anchor > 0 && (NON_PAYABLE_LINE_RE.test(prefix) || STANDALONE_BREAKDOWN_LINE_RE.test(prefix));

    let candidate = hasPrefixBreakdown ? line.slice(anchor) : line;
    for (const next of bodyLines.slice(i + 1, i + 3)) {
      if (/\d/.test(stripBenignLabelQualifiers(candidate))) break;
      const nextHasNonPayable = NON_PAYABLE_LINE_RE.test(next.text) || STANDALONE_BREAKDOWN_LINE_RE.test(next.text);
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
      const higher = amounts.find((amount) => amount > expectedMinor);
      if (higher !== undefined) labeledTotalMismatch ??= higher;
      else if (!amounts.includes(expectedMinor)) labeledTotalMismatch ??= amounts[0]!;
    } else if (/\d/.test(stripBenignLabelQualifiers(candidate)) || /\p{Sc}/u.test(candidate)) {
      sawUnparseableTotalLine = true;
    }
  }

  if (sawForeignCurrencyOnTotalLine) otherTotal = 'a total in another currency';
  else if (labeledTotalMismatch !== undefined) otherTotal = formatMinorUnits(labeledTotalMismatch, currency);
  if (sawForeignCurrencyOnTotalLine) {
    return refuse(`Checkout total currency mismatch: total line displays a different currency than approved ${currency} (${expectedFormatted})`);
  }

  // H-4: ALWAYS run page-wide foreign-currency and unparseable currency-marked checks across the
  // ENTIRE page (including title and breakdown lines) — never short-circuit on a matching total line.
  // Well-formed same-currency discount/credit amounts (-$5.00, $-5.00, ($5.00), -USD 5.00, -€5,00)
  // are accepted ONLY on non-charge, non-total body lines of pages with an explicit labeled payable total
  // (or the pre-anchor prefix of a combined breakdown+total line); foreign, malformed, unlabeled-page,
  // or charge-labeled negative amounts still fail closed.
  if (hasForeignCurrencyAmount(combined, currency)) {
    return refuse(`Checkout currency mismatch: page displays a different currency than approved ${currency} (${expectedFormatted})`);
  }
  const hasUnparseable = (part: string, allowCurrencyMarkedDiscounts = false): boolean =>
    hasUnparseableMonetaryToken(part, currency, { currencyMarkedOnly: true, allowCurrencyMarkedDiscounts });
  const pageHasUnparseable = hasLabeledTotal
    ? hasUnparseable(cleanTitle) || bodyLines.some(({ text: line, anchor }) => {
      const before = anchor ? line.slice(0, anchor) : '';
      if (before) return hasUnparseable(before, !CHARGE_DISALLOWED_DISCOUNT_LINE_RE.test(before)) || hasUnparseable(line.slice(before.length));
      return hasUnparseable(line, anchor === null && !CHARGE_DISALLOWED_DISCOUNT_LINE_RE.test(line));
    })
    : hasUnparseable(combined);
  if (pageHasUnparseable) {
    return refuse(`Checkout page contained an unparseable or ambiguous monetary amount for ${currency} (expected ${expectedFormatted})`);
  }

  if (labeledTotalMismatch !== undefined) return higherThanApproved(labeledTotalMismatch);
  if (sawUnparseableTotalLine) {
    return refuse(`Checkout total line contained an unparseable or ambiguous monetary amount for ${currency} (expected ${expectedFormatted})`);
  }

  if (!hasLabeledTotal) {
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

  // H-4: Unconditionally inspect EVERY line across the entire page (title + body) for higher charges.
  // Only allow pre-discount subtotal/item lines up to `expectedMinor + totalDiscountMinor` when an
  // actual parsed currency-marked discount/credit is present on the page; NEVER exempt shipping,
  // delivery, handling, fees, surcharges, tax, tip, or payable totals, and ALWAYS inspect the
  // pre-anchor segment on single-line summaries (e.g. "Subtotal: $500.00 | Order Total: $20.00").
  const highestAllowed = (part: string, isPreDiscount: boolean, isTitle: boolean): MinorUnits =>
    !isTitle && isPreDiscount && !CHARGE_COMPONENT_LINE_RE.test(part) ? expectedMinor + totalDiscountMinor : expectedMinor;
  const higherIn = (part: string, allowed: MinorUnits): MinorUnits | undefined =>
    extractMonetaryMinorValues(part, currency).find((amount) => amount > allowed);
  for (const [lines, isTitle] of [[titleLines, true], [bodyLines, false]] as const) {
    for (const { text: line, anchor } of lines) {
      let higher: MinorUnits | undefined;
      if (anchor) {
        const before = line.slice(0, anchor);
        higher = higherIn(line.slice(anchor), expectedMinor) ?? higherIn(before, highestAllowed(before, PRE_DISCOUNT_LINE_RE.test(before), isTitle));
      } else if (anchor === 0) {
        higher = higherIn(line, expectedMinor);
      } else {
        if (!isTitle && FORMER_PRICE_LINE_RE.test(line) && !CHARGE_COMPONENT_LINE_RE.test(line)) continue;
        higher = higherIn(line, highestAllowed(line, PRE_DISCOUNT_LINE_RE.test(line) || !NON_PAYABLE_LINE_RE.test(line), isTitle));
      }
      if (higher !== undefined) return higherThanApproved(higher);
    }
  }
  return approved;
}
