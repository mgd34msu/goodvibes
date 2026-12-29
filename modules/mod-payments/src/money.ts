/**
 * Exact integer minor-unit currency arithmetic.
 * Eliminates floating-point drift on checkout totals, taxes, discounts, and spend caps.
 */

export type MinorUnits = number;

export const MAX_PARSEABLE_MINOR_UNITS = 1_000_000_000_000;

const INVISIBLE_FORMAT_RE = /[\p{Cf}\u00AD]/gu;

/** Strip invisible Unicode format characters (ZWSP, ZWNJ, ZWJ, WJ, BOM, soft hyphen, bidi controls). */
export function stripInvisibleFormatChars(text: string): string {
  return text.replace(INVISIBLE_FORMAT_RE, '');
}

const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'MGA',
  'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
]);

const THREE_DECIMAL_CURRENCIES = new Set([
  'BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND',
]);

export const ISO_4217_CURRENCY_RE = /^[A-Za-z]{3}$/;

/**
 * Validate and normalize an ISO-4217 3-letter currency code.
 * Never echoes the raw input in thrown errors so untrusted/sensitive text cannot leak.
 */
export function normalizeCurrencyCode(raw: string | undefined, defaultCode = 'USD'): string {
  if (raw === undefined) return defaultCode;
  const trimmed = stripInvisibleFormatChars(raw).trim().toUpperCase();
  if (!trimmed) return defaultCode;
  if (!ISO_4217_CURRENCY_RE.test(trimmed)) {
    throw new Error('Invalid currency code: expected a 3-letter ISO-4217 code (e.g. USD, EUR, JPY).');
  }
  return trimmed;
}

export function currencyMinorDigits(currency: string): number {
  const code = currency.trim().toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(code)) return 0;
  if (THREE_DECIMAL_CURRENCIES.has(code)) return 3;
  return 2;
}

export function currencyScale(currency: string): number {
  return 10 ** currencyMinorDigits(currency);
}

/** The zeros of the other digits that shops write: Arabic, Persian, Hindi, Bengali and the wide ones of Japanese and Chinese. */
const OTHER_ZEROS = [0x660, 0x6f0, 0x966, 0x9e6, 0xff10] as const;
const OTHER_DIGIT_RE = /[\u0660-\u0669\u06F0-\u06F9\u0966-\u096F\u09E6-\u09EF\uFF10-\uFF19]/g;
const ASCII_SEPARATORS: Readonly<Record<string, string>> = { '\u066B': '.', '\uFF0E': '.', '\u066C': ',', '\uFF0C': ',' };
/** What the words of East Asia for their money stand for, the first where the shop's currency is another one. */
const MONEY_WORDS: Readonly<Record<string, readonly [string, ...string[]]>> = {
  '円': ['JPY'],
  '원': ['KRW'],
  '元': ['CNY', 'TWD', 'HKD'],
  '圆': ['CNY'],
  '圓': ['TWD', 'HKD', 'CNY'],
};
const MONEY_WORD_RE = /(?<=\d) ?([円원元圆圓])/g;
/** `1'234'567.50`, as in Switzerland. */
const APOSTROPHE_GROUPS_RE = /(?<![\d.,'\u2019])[1-9]\d{0,2}(?:['\u2019]\d{3}){1,4}(?![\d'\u2019])/g;
/** `1,23,45,678.50`, as in India. */
const INDIAN_GROUPS_RE = /(?<![\d.,])[1-9]\d?(?:,\d{2}){1,5},\d{3}(?![\d,])/g;
/** `19,-` and `19.—`, for an amount without cents. */
const NO_CENTS_RE = /(?<=\d)[.,][-−–—]{1,2}(?![\d\p{L}])/gu;
const OTHERWISE_WRITTEN_RE = /[\u0660-\u0669\u06F0-\u06F9\u0966-\u096F\u09E6-\u09EF\uFF10-\uFF19]|\d['\u2019]\d{3}|,\d{2},\d|\d[.,][-−–—]|\d ?[円원元圆圓]/;

/** Amounts the way some countries write them, as the rest of this file reads them. */
export function readableAmounts(text: string, currency: string): string {
  if (!OTHERWISE_WRITTEN_RE.test(text)) return text;
  return text
    .replace(OTHER_DIGIT_RE, (digit) => {
      const code = digit.charCodeAt(0);
      return String(code - OTHER_ZEROS.findLast((zero) => zero <= code)!);
    })
    .replace(/(?<=\d)[\u066B\u066C\uFF0E\uFF0C](?=\d)/g, (separator) => ASCII_SEPARATORS[separator]!)
    .replace(APOSTROPHE_GROUPS_RE, (number, at: number, whole: string) =>
      number.replace(/['\u2019]/g, /^,\d/.test(whole.slice(at + number.length)) ? '.' : ','))
    .replace(INDIAN_GROUPS_RE, (number) => number.replaceAll(',', ''))
    .replace(NO_CENTS_RE, '')
    .replace(MONEY_WORD_RE, (_, word: string) => {
      const codes = MONEY_WORDS[word]!;
      return ` ${codes.includes(currency) ? currency : codes[0]} `;
    });
}

/**
 * Parse a decimal amount (string like "$19.99", "1,234.50", "€19,99", or finite number) into exact integer minor units.
 * Returns `null` on invalid, negative, NaN, foreign currency marker conflict, malformed comma grouping,
 * or sub-minor-unit overflow inputs.
 */
export function parseMinorUnits(raw: string | number, currency = 'USD'): MinorUnits | null {
  const trimmedCode = stripInvisibleFormatChars(currency).trim().toUpperCase();
  const code = trimmedCode || 'USD';
  if (!ISO_4217_CURRENCY_RE.test(code)) return null;
  const digits = currencyMinorDigits(code);
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null;
    const exact = raw * 10 ** digits;
    const scaled = Math.round(exact);
    if (!Number.isSafeInteger(scaled) || scaled > MAX_PARSEABLE_MINOR_UNITS || Math.abs(exact - scaled) > 1e-6) return null;
    return scaled;
  }
  let s = readableAmounts(stripInvisibleFormatChars(raw), code).trim();
  if (!s || s.startsWith('-') || s.startsWith('−')) return null;

  // 1. Validate & strip prefixed dollar markers (US$, US $, CA$, CA $, AU$, NZ$, HK$, SG$, MX$, NT$, C$, A$, S$, R$, etc.)
  const dollarPrefMatch = LEAD_DOLLAR_PREFIX_RE.exec(s);
  if (dollarPrefMatch) {
    const marker = dollarPrefMatch[1]!.replace(INLINE_WS_GLOBAL_RE, '').toUpperCase();
    if (DOLLAR_PREFIX_CODES[marker] !== code) return null;
    s = s.slice(dollarPrefMatch[0].length).trim();
  }

  // 1b. Validate & strip leading non-ISO / non-\p{Sc} local currency designators (Fr., SFr., kr, zł, RM, Rs., Kč, Ft, etc.)
  const leadLocalMatch = LEAD_LOCAL_MARKER_RE.exec(s);
  if (leadLocalMatch) {
    const allowed = lookupLocalCurrencyMarker(leadLocalMatch[1]!);
    if (allowed) {
      if (!allowed.includes(code)) return null;
      s = s.slice(leadLocalMatch[0].length).trim();
    }
  }

  // 2. Validate & strip leading 3-letter ISO currency code (e.g. "USD 19.99", "EUR19.99")
  const leadIsoMatch = /^([A-Za-z]{3})(?![A-Za-z])\s*/.exec(s);
  if (leadIsoMatch) {
    const prefCode = leadIsoMatch[1]!.toUpperCase();
    if (prefCode !== code) return null;
    s = s.slice(leadIsoMatch[0].length).trim();
  }

  // 3. Validate & strip leading currency symbol (€, £, ¥, ₹, ₩, $, etc.)
  const leadSymMatch = /^(\p{Sc})\s*/u.exec(s);
  if (leadSymMatch) {
    const sym = leadSymMatch[1]!;
    const allowed = CURRENCY_SYMBOL_CODES[sym];
    if (!allowed || !allowed.includes(code)) return null;
    s = s.slice(leadSymMatch[0].length).trim();
  }

  // 4a. Validate & strip trailing non-ISO / non-\p{Sc} local currency designators BEFORE the 3-letter ISO regex
  // so 3-letter ASCII local markers (`NIS`, `SFr`, `lei`, `ksh`, `tsh`, `ush`, `dhs`) are never shadowed.
  const trailLocalMatch = TRAIL_LOCAL_MARKER_RE.exec(s);
  if (trailLocalMatch) {
    const allowed = lookupLocalCurrencyMarker(trailLocalMatch[1]!);
    if (allowed) {
      if (!allowed.includes(code)) return null;
      s = s.slice(0, s.length - trailLocalMatch[0].length).trim();
    }
  }

  // 4b. Validate & strip trailing 3-letter ISO currency code (e.g. "19.99 USD", "19.99EUR")
  const trailIsoMatch = /(?:\s|(?<=[\d\p{Sc}]))([A-Za-z]{3})$/u.exec(s);
  if (trailIsoMatch) {
    const suffCode = trailIsoMatch[1]!.toUpperCase();
    if (suffCode !== code) return null;
    s = s.slice(0, s.length - trailIsoMatch[0].length).trim();
  }

  // 5. Validate & strip trailing prefixed dollar markers (e.g. "19.99 US$", "19.99 US $", "19.99 SG$", "500.00 NT$")
  const trailDollarPrefMatch = TRAIL_DOLLAR_PREFIX_RE.exec(s);
  if (trailDollarPrefMatch) {
    const marker = trailDollarPrefMatch[1]!.replace(INLINE_WS_GLOBAL_RE, '').toUpperCase();
    if (DOLLAR_PREFIX_CODES[marker] !== code) return null;
    s = s.slice(0, s.length - trailDollarPrefMatch[0].length).trim();
  }

  // 6. Validate & strip trailing currency symbol (e.g. "19,99 €")
  const trailSymMatch = /(\p{Sc})$/u.exec(s);
  if (trailSymMatch) {
    const sym = trailSymMatch[1]!;
    const allowed = CURRENCY_SYMBOL_CODES[sym];
    if (!allowed || !allowed.includes(code)) return null;
    s = s.slice(0, s.length - trailSymMatch[0].length).trim();
  }

  // Reject any remaining currency symbol, sign, or non-numeric ornament
  if (!s || s.startsWith('-') || s.startsWith('−') || /\p{Sc}/u.test(s)) return null;

  // 7. Strict Unicode space-group and comma/dot grouping grammar (never blindly strips separators)
  const hasSpaceGroup = GROUP_WS_RE.test(s);
  const hasComma = s.includes(',');
  const hasDot = s.includes('.');
  let wholeStr: string;
  let fracRaw = '';

  if (hasSpaceGroup) {
    const spaceMatch = SPACE_GROUP_PARSE_RE.exec(s);
    if (!spaceMatch) return null;
    if (spaceMatch[2] === ',' && (digits === 0 || spaceMatch[3]!.length > digits)) {
      return null;
    }
    wholeStr = spaceMatch[1]!.replace(GROUP_WS_GLOBAL_RE, '');
    fracRaw = spaceMatch[3] ?? '';
  } else if (hasComma && hasDot) {
    // Both separators present: require strict thousands grouping before the decimal mark
    const usMatch = /^([1-9]\d{0,2}(?:,\d{3})+)\.(\d+)$/.exec(s);
    const euMatch = /^([1-9]\d{0,2}(?:\.\d{3})+),(\d+)$/.exec(s);
    if (usMatch) {
      wholeStr = usMatch[1]!.replace(/,/g, '');
      fracRaw = usMatch[2]!;
    } else if (euMatch) {
      wholeStr = euMatch[1]!.replace(/\./g, '');
      fracRaw = euMatch[2]!;
    } else {
      return null;
    }
  } else if (hasComma) {
    // Comma only (no dot): either strict thousands grouping (`1,234` / `1,234,567`) or
    // unambiguous European decimal comma (`19,99`, `1,5`) when `digits > 0` and frac length <= digits.
    const thousandsMatch = /^([1-9]\d{0,2}(?:,\d{3})+)$/.exec(s);
    if (thousandsMatch) {
      // In 3-decimal currencies (KWD/BHD/OMR), a single `1,234` comma split is ambiguous -> refuse
      if (digits === 3 && /^[1-9]\d{0,2},\d{3}$/.test(s)) return null;
      wholeStr = thousandsMatch[1]!.replace(/,/g, '');
    } else {
      const euDecimalMatch = /^(\d+),(\d+)$/.exec(s);
      if (!euDecimalMatch || digits === 0 || euDecimalMatch[2]!.length > digits) {
        return null;
      }
      wholeStr = euDecimalMatch[1]!;
      fracRaw = euDecimalMatch[2]!;
    }
  } else if (hasDot) {
    // Dot only (no comma):
    // - Multi-dot EU thousands (`1.234.567`) for any currency
    // - Dot-grouped thousands (`1.000`, `1.234`, `500.000`) when `digits !== 3` (as `hasComma` does)
    // - Standard decimal (`19.99`, `1.000 KWD`, `12.345 KWD`) otherwise
    const multiDotThousands = /^([1-9]\d{0,2}(?:\.\d{3}){2,})$/.exec(s);
    const dotThousands = digits !== 3 ? /^([1-9]\d{0,2}(?:\.\d{3})+)$/.exec(s) : null;
    if (multiDotThousands) {
      wholeStr = multiDotThousands[1]!.replace(/\./g, '');
    } else if (dotThousands) {
      wholeStr = dotThousands[1]!.replace(/\./g, '');
    } else {
      const singleDot = /^(\d+)\.(\d+)$/.exec(s);
      if (!singleDot) return null;
      wholeStr = singleDot[1]!;
      fracRaw = singleDot[2]!;
    }
  } else {
    if (!/^\d+$/.test(s)) return null;
    wholeStr = s;
  }

  const whole = Number.parseInt(wholeStr, 10);
  if (!Number.isSafeInteger(whole)) return null;
  if (fracRaw.length > digits) {
    return null;
  }
  const fracPadded = fracRaw.slice(0, digits).padEnd(digits, '0');
  const frac = digits === 0 ? 0 : Number.parseInt(fracPadded, 10);
  const total = whole * 10 ** digits + frac;
  return Number.isSafeInteger(total) && total <= MAX_PARSEABLE_MINOR_UNITS ? total : null;
}

/** A reduction's text with its one sign or its parentheses taken off, or null. */
function unsignedAmountText(raw: string): string | null {
  let text = stripInvisibleFormatChars(raw).trim();
  if (text.startsWith('(') && text.endsWith(')')) {
    text = text.slice(1, -1).trim();
  } else {
    // One minus/en-dash sign, before the number: "-5.00", "−$5.00", "–$5.00", "$-5.00", "USD -5.00".
    const signs = text.match(/[-−–]/g)?.length ?? 0;
    const digitIdx = text.search(/\d/);
    if (signs === 1 && digitIdx >= 0 && text.search(/[-−–]/) < digitIdx) {
      text = text.replace(/[-−–]/, '').trim();
    }
  }
  return /[-−–()]/.test(text) ? null : text;
}

/**
 * Parse a discount string (may carry a leading `-`/`−`/`–`, inner sign `$-5.00` / `USD -5.00`,
 * or parentheses `($5.00)`), returning a non-negative integer MinorUnits.
 */
export function parseDiscountMinorUnits(raw: string | number, currency = 'USD'): MinorUnits | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    return parseMinorUnits(Math.abs(raw), currency);
  }
  const unwrapped = unsignedAmountText(readableAmounts(stripInvisibleFormatChars(raw), currency.trim().toUpperCase()));
  return unwrapped === null ? null : parseMinorUnits(unwrapped, currency);
}

export function parseQuantity(raw: string | number): number | null {
  const cleaned = typeof raw === 'string' ? stripInvisibleFormatChars(raw).trim() : raw;
  if (typeof cleaned === 'string' && !/^\d+$/.test(cleaned)) return null;
  const n = typeof cleaned === 'number' ? cleaned : Number.parseInt(cleaned, 10);
  if (!Number.isInteger(n) || n <= 0 || n > 10_000) return null;
  return n;
}

export function formatMinorUnits(minor: MinorUnits, currency = 'USD'): string {
  const code = normalizeCurrencyCode(currency);
  const digits = currencyMinorDigits(code);
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(Math.round(minor));
  const scale = 10 ** digits;
  const whole = Math.floor(abs / scale);
  const frac = digits === 0 ? '' : `.${String(abs % scale).padStart(digits, '0')}`;
  const symbol = code === 'USD' ? '$' : code === 'EUR' ? '€' : code === 'GBP' ? '£' : `${code} `;
  return `${sign}${symbol}${whole}${frac}`;
}

export function usdToMinorUnits(amountUsd: number): MinorUnits {
  const parsed = parseMinorUnits(amountUsd, 'USD');
  if (parsed === null) throw new Error(`Invalid USD amount: ${String(amountUsd)}`);
  return parsed;
}

export function minorUnitsToMajor(minor: MinorUnits, currency = 'USD'): number {
  const scale = currencyScale(currency);
  return Math.round(minor) / scale;
}

export function minorUnitsToUsd(minor: MinorUnits): number {
  return minorUnitsToMajor(minor, 'USD');
}

/**
 * Convert an exact minor-unit amount in `currency` into a conservative USD spend-cap amount.
 * - For `USD`, returns exact `minorUnitsToMajor(minor, 'USD')`.
 * - For any non-USD currency, REQUIRES an explicit positive finite `fxRateToUsd` (1 major unit of `currency` in USD);
 *   fails closed (`null`) if no FX rate is supplied so foreign amounts can NEVER be compared raw against USD caps.
 * - Rounds UP to the nearest cent so fractional FX conversion can never bypass a spend cap.
 */
export function convertMinorUnitsToUsd(
  minor: MinorUnits,
  currency: string,
  fxRateToUsd?: number | undefined,
): number | null {
  const code = stripInvisibleFormatChars(currency).trim().toUpperCase() || 'USD';
  if (!ISO_4217_CURRENCY_RE.test(code)) return null;
  if (!Number.isSafeInteger(minor) || minor < 0) return null;
  if (code === 'USD') {
    return minorUnitsToMajor(minor, 'USD');
  }
  if (typeof fxRateToUsd !== 'number' || !Number.isFinite(fxRateToUsd) || fxRateToUsd <= 0) {
    return null;
  }
  const major = minorUnitsToMajor(minor, code);
  const rawUsd = major * fxRateToUsd;
  if (!Number.isFinite(rawUsd)) return null;
  // Round up to nearest cent (with tiny epsilon to avoid floating point artifacts like 19.99 * 100 = 1999.0000000000002)
  return Math.ceil(rawUsd * 100 - 1e-9) / 100;
}

const ISO_CURRENCY_CODES = new Set([
  'AED', 'AFN', 'ALL', 'AMD', 'ANG', 'AOA', 'ARS', 'AUD', 'AWG', 'AZN',
  'BAM', 'BBD', 'BDT', 'BGN', 'BHD', 'BIF', 'BMD', 'BND', 'BOB', 'BRL',
  'BSD', 'BTN', 'BWP', 'BYN', 'BZD', 'CAD', 'CDF', 'CHF', 'CLP', 'CNY',
  'COP', 'CRC', 'CUP', 'CVE', 'CZK', 'DJF', 'DKK', 'DOP', 'DZD', 'EGP',
  'ERN', 'ETB', 'EUR', 'FJD', 'FKP', 'GBP', 'GEL', 'GHS', 'GIP', 'GMD',
  'GNF', 'GTQ', 'GYD', 'HKD', 'HNL', 'HRK', 'HTG', 'HUF', 'IDR', 'ILS',
  'INR', 'IQD', 'IRR', 'ISK', 'JMD', 'JOD', 'JPY', 'KES', 'KGS', 'KHR',
  'KMF', 'KPW', 'KRW', 'KWD', 'KYD', 'KZT', 'LAK', 'LBP', 'LKR', 'LRD',
  'LSL', 'LYD', 'MAD', 'MDL', 'MGA', 'MKD', 'MMK', 'MNT', 'MOP', 'MRU',
  'MUR', 'MVR', 'MWK', 'MXN', 'MYR', 'MZN', 'NAD', 'NGN', 'NIO', 'NOK',
  'NPR', 'NZD', 'OMR', 'PAB', 'PEN', 'PGK', 'PHP', 'PKR', 'PLN', 'PYG',
  'QAR', 'RON', 'RSD', 'RUB', 'RWF', 'SAR', 'SBD', 'SCR', 'SDG', 'SEK',
  'SGD', 'SHP', 'SLE', 'SLL', 'SOS', 'SRD', 'SSP', 'STN', 'SVC', 'SYP',
  'SZL', 'THB', 'TJS', 'TMT', 'TND', 'TOP', 'TRY', 'TTD', 'TWD', 'TZS',
  'UAH', 'UGX', 'USD', 'UYU', 'UZS', 'VED', 'VES', 'VND', 'VUV', 'WST',
  'XAF', 'XCD', 'XCG', 'XDR', 'XOF', 'XPF', 'YER', 'ZAR', 'ZMW', 'ZWG',
  'ZWL',
]);

// ISO-4217 codes that are also everyday English words/abbreviations; require ALL-UPPERCASE
// (e.g. "TRY 20.00", "20.00 ALL") so normal copy ("Deliver all 2 items", "Try 30 days free",
// "2 cup", "Pen 3 pack", "Aloe Gel 100 ml") never triggers false currency mismatches.
const ISO_ENGLISH_WORD_CODES = new Set([
  'ALL', 'BAM', 'BOB', 'BTN', 'COP', 'CUP', 'GEL', 'MAD', 'MOP', 'PEN', 'RON', 'RUB', 'SOS', 'SVC', 'TOP', 'TRY',
]);

function matchIsoCode(raw: string | undefined, expectedCode: string): string | undefined {
  if (!raw) return undefined;
  const upper = raw.toUpperCase();
  if (!ISO_CURRENCY_CODES.has(upper) && upper !== expectedCode) return undefined;
  if (ISO_ENGLISH_WORD_CODES.has(upper) && raw !== upper) return undefined;
  return upper;
}

const DOLLAR_PREFIX_CODES: Readonly<Record<string, string>> = {
  'US$': 'USD',
  'CA$': 'CAD',
  'C$': 'CAD',
  'AU$': 'AUD',
  'A$': 'AUD',
  'NZ$': 'NZD',
  'HK$': 'HKD',
  'S$': 'SGD',
  'SG$': 'SGD',
  'MX$': 'MXN',
  'R$': 'BRL',
  'NT$': 'TWD',
  'TW$': 'TWD',
  'CL$': 'CLP',
  'AR$': 'ARS',
  'CO$': 'COP',
  'FJ$': 'FJD',
  'BB$': 'BBD',
  'JM$': 'JMD',
  'TT$': 'TTD',
  'EC$': 'XCD',
  'N$': 'NAD',
  'Z$': 'ZWL',
};

const LOCAL_CURRENCY_CASE_INSENSITIVE_CODES: Readonly<Record<string, readonly string[]>> = {
  'sfr.': ['CHF'],
  'sfr': ['CHF'],
  'fr.': ['CHF'],
  'kr.': ['SEK', 'NOK', 'DKK', 'ISK', 'CZK'],
  'kr': ['SEK', 'NOK', 'DKK', 'ISK', 'CZK'],
  'zł.': ['PLN'],
  'zł': ['PLN'],
  'kč.': ['CZK'],
  'kč': ['CZK'],
  'rs.': ['INR', 'PKR', 'LKR', 'NPR', 'MUR', 'SCR'],
  'rp.': ['IDR'],
  's/.': ['PEN'],
  'лв.': ['BGN'],
  'лв': ['BGN'],
  'руб.': ['RUB'],
  'руб': ['RUB'],
  'грн.': ['UAH'],
  'грн': ['UAH'],
  'din.': ['RSD', 'DZD', 'TND', 'JOD', 'KWD', 'BHD', 'IQD', 'LYD'],
  'lei': ['RON', 'MDL'],
  'ksh': ['KES'],
  'tsh': ['TZS'],
  'ush': ['UGX'],
  'dhs': ['AED', 'MAD'],
};

// Capitalized-only local currency designators to prevent collisions with English lowercase units (e.g. "6 ft cable", "rm 4")
const LOCAL_CURRENCY_CASE_SENSITIVE_CODES: Readonly<Record<string, readonly string[]>> = {
  'RM': ['MYR'],
  'Rs': ['INR', 'PKR', 'LKR', 'NPR', 'MUR', 'SCR'],
  'Rp': ['IDR'],
  'Ft.': ['HUF'],
  'Ft': ['HUF'],
  'TL': ['TRY'],
  'NIS': ['ILS'],
  'DH': ['AED', 'MAD'],
  'S/': ['PEN'],
};

function lookupLocalCurrencyMarker(raw: string): readonly string[] | undefined {
  return LOCAL_CURRENCY_CASE_SENSITIVE_CODES[raw] ?? LOCAL_CURRENCY_CASE_INSENSITIVE_CODES[raw.toLowerCase()];
}

/** The longest first. */
const LOCAL_CURRENCY_MARKERS = [
  ...new Set([
    ...Object.keys(LOCAL_CURRENCY_CASE_INSENSITIVE_CODES),
    ...Object.keys(LOCAL_CURRENCY_CASE_SENSITIVE_CODES),
  ]),
].sort((a, b) => b.length - a.length);
const LOCAL_CURRENCY_MARKER_PATTERN = LOCAL_CURRENCY_MARKERS
  .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|');

const UNICODE_GROUP_WS = '[\\u00A0\\u1680\\u2000-\\u200A\\u202F\\u205F\\u3000]';
const GROUP_WS = '[ \\u00A0\\u1680\\u2000-\\u200A\\u202F\\u205F\\u3000]';
const INLINE_WS = '[ \\t\\u00A0\\u1680\\u2000-\\u200A\\u202F\\u205F\\u3000]';
const INLINE_WS_GLOBAL_RE = new RegExp(INLINE_WS, 'g');
const INLINE_WS_CHAR_RE = new RegExp(`^${INLINE_WS}$`);
const LEAD_CURRENCY_SEP = `${INLINE_WS}*(?:[:/~≈—]${INLINE_WS}*)?(?:[+＋]${INLINE_WS}*)?`;
const LEAD_REM_PUNCT = `${INLINE_WS}*(?:[:/~≈—]${INLINE_WS}*)?(?:[-−–+＋]${INLINE_WS}*)?`;
const TRAIL_CURRENCY_SEP = `${INLINE_WS}*(?:\\/${INLINE_WS}*)?`;

const LEAD_LOCAL_MARKER_RE = new RegExp(`^(${LOCAL_CURRENCY_MARKER_PATTERN})(?![\\p{L}])\\s*`, 'iu');
const TRAIL_LOCAL_MARKER_RE = new RegExp(`(?:\\s|(?<=[\\d]))(${LOCAL_CURRENCY_MARKER_PATTERN})$`, 'iu');
const ADJACENT_BEFORE_LOCAL_MARKER_RE = new RegExp(`(?:^|(?<![\\p{L}]))(${LOCAL_CURRENCY_MARKER_PATTERN})(${LEAD_CURRENCY_SEP})$`, 'iu');
const ADJACENT_AFTER_LOCAL_MARKER_RE = new RegExp(`^(${TRAIL_CURRENCY_SEP})(${LOCAL_CURRENCY_MARKER_PATTERN})(?=$|[^\\p{L}])`, 'iu');
const ADJACENT_PAREN_LOCAL_MARKER_RE = new RegExp(`^(${INLINE_WS}*(?:\\(${INLINE_WS}*(${LOCAL_CURRENCY_MARKER_PATTERN})${INLINE_WS}*\\)|\\[${INLINE_WS}*(${LOCAL_CURRENCY_MARKER_PATTERN})${INLINE_WS}*\\]))`, 'iu');
const NUMBER_BODY_PATTERN = '(?:'
  + '[1-9]\\d{0,2}(?:,\\d{3})+\\.\\d+'
  + '|[1-9]\\d{0,2}(?:\\.\\d{3})+,\\d+'
  + `|[1-9]\\d{0,2}(?:${GROUP_WS}\\d{3})+[.,]\\d+`
  + '|\\d+\\.\\d+'
  + '|\\d+,\\d+'
  + `|[1-9]\\d{0,2}(?:${GROUP_WS}\\d{3})+`
  + '|[1-9]\\d{0,2}(?:,\\d{3})+'
  + '|[1-9]\\d{0,2}(?:\\.\\d{3}){2,}'
  + '|\\d+'
  + ')';
const LOCAL_CURRENCY_DIRECT_RE = new RegExp(
  `(?<![\\p{L}])(${LOCAL_CURRENCY_MARKER_PATTERN})${LEAD_CURRENCY_SEP}(${NUMBER_BODY_PATTERN})(?![\\d]|[.,][\\d.,]|${INLINE_WS}*%)`
  + `|(?<![\\d.,\\p{L}\\p{Sc}])(${NUMBER_BODY_PATTERN})${TRAIL_CURRENCY_SEP}(${LOCAL_CURRENCY_MARKER_PATTERN})(?=$|[^\\p{L}])`,
  'iuy',
);
const REMAINDER_LEAD_LOCAL_RE = new RegExp(`(?<![\\p{L}])(${LOCAL_CURRENCY_MARKER_PATTERN})${LEAD_REM_PUNCT}[.,]?\\d`, 'giu');
const REMAINDER_TRAIL_LOCAL_RE = new RegExp(
  `\\d(?:(?:[eE][+-]?\\d+|[kKmMbB](?![A-Za-z])|[xX][0-9a-fA-F]+))?(?:${TRAIL_CURRENCY_SEP}(${LOCAL_CURRENCY_MARKER_PATTERN})(?=$|[^\\p{L}])|${INLINE_WS}*(?:\\(${INLINE_WS}*(${LOCAL_CURRENCY_MARKER_PATTERN})${INLINE_WS}*\\)|\\[${INLINE_WS}*(${LOCAL_CURRENCY_MARKER_PATTERN})${INLINE_WS}*\\]))`,
  'giu',
);

const DOLLAR_PREFIX_PATTERN = Object.keys(DOLLAR_PREFIX_CODES)
  .sort((a, b) => b.length - a.length)
  .map((k) => {
    const letters = k.slice(0, -1);
    return letters.length >= 2 ? `${letters}${INLINE_WS}*\\$` : `${letters}\\$`;
  })
  .join('|');
const LEAD_DOLLAR_PREFIX_RE = new RegExp(`^(${DOLLAR_PREFIX_PATTERN})\\s*`, 'i');
const TRAIL_DOLLAR_PREFIX_RE = new RegExp(`(?:\\s|(?<=[\\d]))(${DOLLAR_PREFIX_PATTERN})$`, 'i');

const DOLLAR_SIGN_CURRENCIES: readonly string[] = [
  'USD', 'CAD', 'AUD', 'NZD', 'SGD', 'HKD', 'MXN', 'ARS', 'CLP', 'COP',
  'TWD', 'FJD', 'BBD', 'JMD', 'TTD', 'XCD', 'NAD', 'ZWL', 'BND', 'BMD',
  'KYD', 'UYU', 'DOP', 'BZD', 'BSD', 'GYD', 'LRD', 'SRD', 'SBD',
];

const CURRENCY_SYMBOL_CODES: Readonly<Record<string, readonly string[]>> = {
  '$': DOLLAR_SIGN_CURRENCIES,
  '＄': DOLLAR_SIGN_CURRENCIES,
  '﹩': DOLLAR_SIGN_CURRENCIES,
  '€': ['EUR'],
  '£': ['GBP'],
  '￡': ['GBP'],
  '¥': ['JPY', 'CNY'],
  '￥': ['JPY', 'CNY'],
  '₹': ['INR'],
  '₩': ['KRW'],
  '￦': ['KRW'],
  '฿': ['THB'],
  '₫': ['VND'],
  '₪': ['ILS'],
  '₱': ['PHP'],
  '₽': ['RUB'],
  '₺': ['TRY'],
  '₴': ['UAH'],
  '₦': ['NGN'],
  '₡': ['CRC'],
  '₲': ['PYG'],
  '₵': ['GHS'],
  '₸': ['KZT'],
  '₼': ['AZN'],
  '₾': ['GEL'],
  '₭': ['LAK'],
  '₮': ['MNT'],
  '៛': ['KHR'],
  '֏': ['AMD'],
  '৳': ['BDT'],
  '₨': ['INR', 'LKR', 'NPR', 'PKR', 'MUR', 'SCR'],
  '﷼': ['SAR', 'IRR', 'OMR', 'QAR', 'YER'],
};

const GROUP_WS_RE = new RegExp(GROUP_WS);
const GROUP_WS_GLOBAL_RE = new RegExp(GROUP_WS, 'g');
const SPACE_GROUP_PARSE_RE = new RegExp(`^([1-9]\\d{0,2}(?:${GROUP_WS}\\d{3})+)(?:([.,])(\\d+))?$`);
const SPACE_GROUP_SPLIT_RE = new RegExp(`^([1-9]\\d{0,2}(?:${GROUP_WS}\\d{3})+)(?:[.,](\\d+))?$`);
const LEADING_GROUP_WS_DIGIT_RE = new RegExp(`^${GROUP_WS}\\d`);
const PERCENT_TOKEN_RE = new RegExp(`(?<![\\p{Sc}\\d.,])\\d+(?:[.,]\\d+)?${INLINE_WS}*%`, 'gu');
const GLUED_NUM_SUFFIX = '(?:[eE][+-]?\\d+|[kKmMbB](?![A-Za-z])|[xX][0-9a-fA-F]+)';
const REMAINDER_LEAD_SYM_RE = new RegExp(`\\p{Sc}${LEAD_REM_PUNCT}[.,]?\\d`, 'u');
const REMAINDER_TRAIL_SYM_RE = new RegExp(
  `\\d(?:${GLUED_NUM_SUFFIX})?(?:${TRAIL_CURRENCY_SEP}(?:${DOLLAR_PREFIX_PATTERN}|[A-Za-z]{1,3}\\$|\\p{Sc})|${INLINE_WS}*(?:\\(${INLINE_WS}*(?:${DOLLAR_PREFIX_PATTERN}|[A-Za-z]{1,3}\\$|\\p{Sc})${INLINE_WS}*\\)|\\[${INLINE_WS}*(?:${DOLLAR_PREFIX_PATTERN}|[A-Za-z]{1,3}\\$|\\p{Sc})${INLINE_WS}*\\]))`,
  'iu',
);
const ISO_CODE_PATTERN = [...ISO_CURRENCY_CODES].join('|');
const LEAD_ISO_DIGIT_RE = new RegExp(`(?<![A-Za-z])(${ISO_CODE_PATTERN})${LEAD_REM_PUNCT}[.,]?\\d`, 'gi');
const TRAIL_DIGIT_ISO_RE = new RegExp(
  `\\d(?:${GLUED_NUM_SUFFIX})?(?:${TRAIL_CURRENCY_SEP}(${ISO_CODE_PATTERN})(?![A-Za-z])|${INLINE_WS}*(?:\\(${INLINE_WS}*(${ISO_CODE_PATTERN})${INLINE_WS}*\\)|\\[${INLINE_WS}*(${ISO_CODE_PATTERN})${INLINE_WS}*\\]))`,
  'gi',
);

const NOT_NON_PERCENT_DIGIT = `(?!\\d+(?:[.,]\\d+)*${INLINE_WS}*%)\\d`;

const MONETARY_TOKEN_RE = new RegExp(
  `(?<!(?:^|[^\\w])[-−–]|(?<![A-Za-z])(?:${ISO_CODE_PATTERN})[-−–]|(?:^|[^\\w])(?=[-−–](?:${ISO_CODE_PATTERN}))[-−–][A-Za-z]{3}${INLINE_WS}+)`
  + '(?:'
    + '(?=[A-Za-z])(?<![A-Za-z])(?:'
      + `(${DOLLAR_PREFIX_PATTERN})${LEAD_CURRENCY_SEP}`
      + `|([A-Za-z]{1,3})\\$${LEAD_CURRENCY_SEP}`
      + `|([A-Za-z]{3})(?:(${INLINE_WS}*(?:[:/~≈—]${INLINE_WS}*)?)(\\p{Sc}))?(${LEAD_CURRENCY_SEP})`
    + ')'
    + `|(?:(?<![A-Za-z])(\\$)|((?!\\$)\\p{Sc}))${LEAD_CURRENCY_SEP}`
    + `|(?<![\\d.,A-Za-z\\p{Sc}]|\\d(?:['\\u2019_]|[eE][+-])|(?<!\\d[.,]\\d*)\\d${GROUP_WS}|\\p{Sc}${LEAD_REM_PUNCT}|(?<![A-Za-z])(?:${ISO_CODE_PATTERN})${INLINE_WS}*[-−–+＋:/~≈—]${INLINE_WS}*|(?:^|[^\\w])[-−–][A-Za-z]{3}${INLINE_WS}+)`
  + ')'
  + '('
    + '(?:'
      + '[1-9]\\d{0,2}(?:,\\d{3})+\\.\\d+'
      + '|[1-9]\\d{0,2}(?:\\.\\d{3})+,\\d+'
      + `|[1-9]\\d{0,2}(?:${GROUP_WS}\\d{3})+[.,]\\d+`
      + '|\\d+\\.\\d+'
      + '|\\d+,\\d+'
    + `)(?![\\d]|[.,][\\d.,]|${INLINE_WS}*%|${UNICODE_GROUP_WS}\\d|['\\u2019_]\\d)`
    + '|(?:'
      + `[1-9]\\d{0,2}(?:${GROUP_WS}\\d{3})+`
      + '|[1-9]\\d{0,2}(?:,\\d{3})+'
      + '|[1-9]\\d{0,2}(?:\\.\\d{3}){2,}'
      + '|\\d+'
    + `)(?![\\d]|[.,][\\d.,]|${INLINE_WS}*%|${GROUP_WS}\\d|['\\u2019_]\\d)`
  + ')'
  + '(?:'
    + `(${TRAIL_CURRENCY_SEP})(?:`
      + `(${DOLLAR_PREFIX_PATTERN})(?!${INLINE_WS}*${NOT_NON_PERCENT_DIGIT})`
      + `|([A-Za-z]{1,3}\\$)(?!${INLINE_WS}*${NOT_NON_PERCENT_DIGIT})`
      + `|(\\p{Sc})(?!${INLINE_WS}*${NOT_NON_PERCENT_DIGIT})`
      + `|([A-Za-z]{3})\\b(?!${INLINE_WS}*(?:\\p{Sc}${INLINE_WS}*)?${NOT_NON_PERCENT_DIGIT})`
    + ')'
    + '|(?![A-Za-z])'
  + ')'
  + `(?:${INLINE_WS}*([(\\[])(${INLINE_WS}*)(?:(${DOLLAR_PREFIX_PATTERN})|([A-Za-z]{1,3}\\$)|(\\p{Sc})|([A-Za-z]{3}))${INLINE_WS}*([)\\]]))?`,
  'iuy',
);

interface ScannedMonetaryToken {
  readonly start: number;
  readonly end: number;
  readonly numRaw: string;
  readonly wholeStr: string;
  readonly fracStr: string;
  readonly hasCurrencyMarker: boolean;
  readonly isForeign: boolean;
  readonly isAccountingNegative: boolean;
}

function isEnclosedInAccountingParens(text: string, start: number, end: number): boolean {
  let left = start - 1;
  while (left >= 0 && INLINE_WS_CHAR_RE.test(text[left]!)) {
    left -= 1;
  }
  if (left < 0 || text[left] !== '(') return false;
  let right = end;
  while (right < text.length && INLINE_WS_CHAR_RE.test(text[right]!)) {
    right += 1;
  }
  return right < text.length && text[right] === ')';
}

function splitScannedNumber(
  numRaw: string,
  digits: number,
): { readonly wholeStr: string; readonly fracStr: string } | null {
  if (GROUP_WS_RE.test(numRaw)) {
    const spaceMatch = SPACE_GROUP_SPLIT_RE.exec(numRaw);
    if (!spaceMatch) return null;
    return {
      wholeStr: spaceMatch[1]!.replace(GROUP_WS_GLOBAL_RE, ''),
      fracStr: spaceMatch[2] ?? '',
    };
  }
  const hasComma = numRaw.includes(',');
  const hasDot = numRaw.includes('.');
  if (hasComma && hasDot) {
    const usMatch = /^([1-9]\d{0,2}(?:,\d{3})+)\.(\d+)$/.exec(numRaw);
    if (usMatch) return { wholeStr: usMatch[1]!.replace(/,/g, ''), fracStr: usMatch[2]! };
    const euMatch = /^([1-9]\d{0,2}(?:\.\d{3})+),(\d+)$/.exec(numRaw);
    if (euMatch) return { wholeStr: euMatch[1]!.replace(/\./g, ''), fracStr: euMatch[2]! };
    return null;
  }
  if (hasComma) {
    const thousandsMatch = /^([1-9]\d{0,2}(?:,\d{3})+)$/.exec(numRaw);
    if (thousandsMatch) return { wholeStr: thousandsMatch[1]!.replace(/,/g, ''), fracStr: '' };
    const euDecimalMatch = /^(\d+),(\d+)$/.exec(numRaw);
    if (euDecimalMatch) return { wholeStr: euDecimalMatch[1]!, fracStr: euDecimalMatch[2]! };
    return null;
  }
  if (hasDot) {
    const multiDotThousands = /^([1-9]\d{0,2}(?:\.\d{3}){2,})$/.exec(numRaw);
    if (multiDotThousands) return { wholeStr: multiDotThousands[1]!.replace(/\./g, ''), fracStr: '' };
    if (digits !== 3) {
      const dotThousands = /^([1-9]\d{0,2}(?:\.\d{3})+)$/.exec(numRaw);
      if (dotThousands) return { wholeStr: dotThousands[1]!.replace(/\./g, ''), fracStr: '' };
    }
    const singleDot = /^(\d+)\.(\d+)$/.exec(numRaw);
    if (singleDot) return { wholeStr: singleDot[1]!, fracStr: singleDot[2]! };
    return null;
  }
  if (!/^\d+$/.test(numRaw)) return null;
  return { wholeStr: numRaw, fracStr: '' };
}

function isMatchingUnlistedDollarAffix(affixCode: string, expectedCode: string): boolean {
  if (affixCode.length !== 3 || affixCode !== expectedCode) return false;
  return DOLLAR_SIGN_CURRENCIES.includes(expectedCode) || !ISO_CURRENCY_CODES.has(expectedCode);
}

function normalizeDollarPrefix(raw: string | undefined): string | undefined {
  return raw ? raw.replace(INLINE_WS_GLOBAL_RE, '').toUpperCase() : undefined;
}

/** The lines of a text that may hold an amount. None goes over the end of a line, and a line without a digit has none. */
function linesWithDigits(text: string, currency: string): string[] {
  return readableAmounts(stripInvisibleFormatChars(text), currency).split('\n').filter((line) => /\d/.test(line)).map((line) => line.trim());
}

const foldLetters = (letters: string): string => letters.toUpperCase().toLowerCase();
/** The letters of everything that stands for a currency, three at most. */
const MARKER_LETTERS = new Set([...ISO_CURRENCY_CODES, ...LOCAL_CURRENCY_MARKERS].map((marker) => foldLetters(marker.replace(/[./]+$/, ''))));
// What is between them is looked at first and then taken as a whole: given back sign by sign, a long gap takes seconds.
const LETTERS_BEFORE_NUMBER_RE = /(\p{L}{1,3})(?=([^\p{L}\d]*))\2\d/gu;
/** A number may end with the letter of a thousand, a million or a billion. */
const LETTERS_AFTER_NUMBER_RE = /\d(?:[kmb](?!\p{L}))?(?=([^\p{L}\d]*))\1(\p{L}{1,4})/giu;

/**
 * False when no currency can stand by any number of this line. Most lines are done with that, which is much faster than
 * reading them.
 */
function mayHaveMarker(line: string, expectedCode: string): boolean {
  if (/\p{Sc}|\dx[\da-f]/iu.test(line) || !ISO_CURRENCY_CODES.has(expectedCode)) return true;
  // Alone, "s" is only the sol, which is written with a slash.
  const isMarker = (letters: string, isSol: boolean): boolean => (letters === 's' ? isSol : MARKER_LETTERS.has(letters));
  for (const [, raw, between] of line.matchAll(LETTERS_BEFORE_NUMBER_RE)) {
    const letters = foldLetters(raw!);
    for (let at = 0; at < letters.length; at += 1) {
      if (isMarker(letters.slice(at), between!.startsWith('/'))) return true;
    }
  }
  for (const [, , raw] of line.matchAll(LETTERS_AFTER_NUMBER_RE)) {
    const all = foldLetters(raw!);
    for (const letters of /^[kmb]./u.test(all) ? [all, all.slice(1)] : [all]) {
      for (let end = 1; end <= letters.length; end += 1) {
        if (isMarker(letters.slice(0, end), letters.length === 1)) return true;
      }
    }
  }
  return false;
}

const LOCAL_MARKER_RE = new RegExp(
  LOCAL_CURRENCY_MARKERS.map((marker) => {
    const letters = marker.replace(/[./]/g, '\\$&');
    return `${/^[a-z]/i.test(marker) ? '(?:^|[^\\p{L}])' : ''}${letters}${/[a-z]$/i.test(marker) ? '(?!\\p{L})' : ''}`;
  }).join('|'),
  'iu',
);

/**
 * What a sticky expression for amounts finds, from left to right. It is slow, so it is only tried where an amount can
 * begin: at a number, at a currency sign before it, and at the last three letters before that.
 */
function* amountsIn(text: string, amount: RegExp): Generator<RegExpExecArray, void> {
  let end = 0;
  let before = 0;
  for (const { 0: digits, index } of text.matchAll(/\d+/g)) {
    let gap = index;
    while (gap > before && !/\p{L}/u.test(text[gap - 1]!)) gap -= 1;
    for (let start = Math.max(before, gap - 3); start <= index; start += 1) {
      // A sign can also be the first half of a pair of code units.
      if (start < end || !(start < gap ? /\p{L}/u : start < index ? /[\p{Sc}\uD800-\uDBFF]/u : /\d/).test(text[start]!)) continue;
      // None begins in the middle of a word.
      if (start < gap && start > 0 && /[A-Za-z]/.test(text[start - 1]!)) continue;
      amount.lastIndex = start;
      const found = amount.exec(text);
      if (!found) continue;
      end = amount.lastIndex;
      yield found;
    }
    before = index + digits.length;
  }
}

const TRAILING_PARENTHETICAL_RE = new RegExp(`${INLINE_WS}*[(\\[]${INLINE_WS}*(?:${DOLLAR_PREFIX_PATTERN}|[A-Za-z]{1,3}\\$|\\p{Sc}|[A-Za-z]{3})${INLINE_WS}*[)\\]]$`, 'iu');
const BETWEEN_MARKER_AND_AMOUNT_RE = new RegExp(`${INLINE_WS}|[:/~≈—+＋]`);

/** What stands before an amount, as far back as a local currency marker of it can go. */
function justBefore(text: string, amountStart: number): string {
  let start = amountStart;
  while (start > 0 && BETWEEN_MARKER_AND_AMOUNT_RE.test(text[start - 1]!)) start -= 1;
  return text.slice(Math.max(0, start - LOCAL_CURRENCY_MARKERS[0]!.length - 2), amountStart);
}

/** Whether a place shares characters with one of these. Both the spans and the places it is asked about go from left to right. */
export function overlapsOneOf(
  spans: ReadonlyArray<{ readonly start: number; readonly end: number }>,
): (start: number, end: number) => boolean {
  let at = 0;
  return (start, end) => {
    while (at < spans.length && spans[at]!.end <= start) at += 1;
    return at < spans.length && spans[at]!.start < end;
  };
}

/** What was found in the lines of the page that is being checked, by currency and line. The check asks several times about each. */
let kept: Map<string, Map<string, readonly ScannedMonetaryToken[]>> | undefined;

/** Reads each line only once while this runs. */
export function withKeptScans<T>(run: () => T): T {
  kept = new Map();
  try {
    return run();
  } finally {
    kept = undefined;
  }
}

function scanMonetaryTokens(cleanText: string, expectedCode: string): readonly ScannedMonetaryToken[] {
  if (!kept) return readMonetaryTokens(cleanText, expectedCode);
  const lines = kept.get(expectedCode) ?? new Map<string, readonly ScannedMonetaryToken[]>();
  kept.set(expectedCode, lines);
  const found = lines.get(cleanText) ?? readMonetaryTokens(cleanText, expectedCode);
  lines.set(cleanText, found);
  return found;
}

function readMonetaryTokens(cleanText: string, expectedCode: string): readonly ScannedMonetaryToken[] {
  const digits = currencyMinorDigits(expectedCode);
  const mayBeLocal = LOCAL_MARKER_RE.test(cleanText);
  const tokens: ScannedMonetaryToken[] = [];
  for (const m of amountsIn(cleanText, MONETARY_TOKEN_RE)) {
    const prefDollar = normalizeDollarPrefix(m[1]);
    const unlistedPrefDollar = m[2]?.toUpperCase();
    const rawPrefCodeOrig = m[3];
    const rawPrefCode = rawPrefCodeOrig?.toUpperCase();
    const isoSymSpace = m[4] ?? '';
    const prefSymAfterIso = m[5];
    const prefSpace = m[6] ?? '';
    const prefCode = matchIsoCode(rawPrefCodeOrig, expectedCode);
    let unlistedGluedDollar = Boolean(
      unlistedPrefDollar && !isMatchingUnlistedDollarAffix(unlistedPrefDollar, expectedCode),
    );
    // Refuse unrecognized 3-letter identifiers glued directly onto digits (e.g. "ver10.00"),
    // while flagging unrecognized 1–3 letter prefixes glued onto `$` (e.g. "B$99.99", "FJD$50.00") as foreign.
    if (rawPrefCode && !prefCode) {
      if (!prefSymAfterIso && prefSpace.length === 0) continue;
      if (prefSymAfterIso === '$' && isoSymSpace.length === 0) {
        unlistedGluedDollar = true;
      }
    }
    const prefSym = prefSymAfterIso ?? m[7] ?? m[8];
    const numRaw = m[9] ?? '';
    const split = splitScannedNumber(numRaw, digits);
    if (!split) continue;
    const suffSpace = m[10] ?? '';
    const suffDollar = normalizeDollarPrefix(m[11]);
    const unlistedSuffDollar = m[12]?.toUpperCase();
    const suffSym = m[13];
    const rawSuffCodeOrig = m[14];
    const rawSuffCode = rawSuffCodeOrig?.toUpperCase();
    const suffCode = matchIsoCode(rawSuffCodeOrig, expectedCode);
    // Refuse unrecognized 3-letter suffixes glued directly onto digits (e.g. "$10.00foo", "$10xFF")
    if (rawSuffCode && !suffCode && suffSpace.length === 0) continue;
    const openBracket = m[15];
    const closeBracket = m[21];
    const bracketsMatch =
      (openBracket === '(' && closeBracket === ')')
      || (openBracket === '[' && closeBracket === ']');
    const parenDollar = bracketsMatch ? normalizeDollarPrefix(m[17]) : undefined;
    const unlistedParenDollar = bracketsMatch ? m[18]?.toUpperCase() : undefined;
    const parenSym = bracketsMatch ? m[19] : undefined;
    const rawParenCodeOrig = m[20];
    const rawParenCode = rawParenCodeOrig?.toUpperCase();
    const parenCode = bracketsMatch ? matchIsoCode(rawParenCodeOrig, expectedCode) : undefined;

    let isForeign = false;
    if (unlistedGluedDollar) isForeign = true;
    if (unlistedSuffDollar && !isMatchingUnlistedDollarAffix(unlistedSuffDollar.slice(0, -1), expectedCode)) {
      isForeign = true;
    }
    if (unlistedParenDollar && !isMatchingUnlistedDollarAffix(unlistedParenDollar.slice(0, -1), expectedCode)) {
      isForeign = true;
    }
    if (prefDollar && DOLLAR_PREFIX_CODES[prefDollar] !== expectedCode) isForeign = true;
    if (suffDollar && DOLLAR_PREFIX_CODES[suffDollar] !== expectedCode) isForeign = true;
    if (parenDollar && DOLLAR_PREFIX_CODES[parenDollar] !== expectedCode) isForeign = true;
    if (prefCode && prefCode !== expectedCode) isForeign = true;
    if (suffCode && suffCode !== expectedCode) isForeign = true;
    if (parenCode && parenCode !== expectedCode) isForeign = true;
    if (prefSym) {
      const allowed = CURRENCY_SYMBOL_CODES[prefSym];
      const explicitUnlistedDollarMatch = prefSym === '$'
        && prefCode === expectedCode
        && isoSymSpace.length === 0
        && !ISO_CURRENCY_CODES.has(expectedCode);
      if (!explicitUnlistedDollarMatch && (!allowed || !allowed.includes(expectedCode))) isForeign = true;
    }
    if (suffSym) {
      const allowed = CURRENCY_SYMBOL_CODES[suffSym];
      if (!allowed || !allowed.includes(expectedCode)) isForeign = true;
    }
    if (parenSym) {
      const allowed = CURRENCY_SYMBOL_CODES[parenSym];
      if (!allowed || !allowed.includes(expectedCode)) isForeign = true;
    }

    const start = m.index ?? 0;
    const end = start + m[0].length;
    const hasTrailingMarker = Boolean(
      suffDollar || unlistedSuffDollar || suffSym || suffCode || parenDollar || unlistedParenDollar || parenSym || parenCode,
    );
    const hasConsumedTrailingText = Boolean(hasTrailingMarker || rawSuffCode || rawParenCode || openBracket);
    if (split.fracStr.length === 0 && !hasConsumedTrailingText && LEADING_GROUP_WS_DIGIT_RE.test(cleanText.slice(end))) {
      continue;
    }
    const hasCurrencyMarker = Boolean(
      prefDollar || unlistedPrefDollar || unlistedGluedDollar || prefCode || prefSym || hasTrailingMarker,
    );
    // Narrow [effectiveStart, effectiveEnd) past unmatched 3-letter words (e.g. "Pay" in "(Pay $20.00)"
    // or "off" in "($5.00 off)") so non-negative parenthetical clauses are not misclassified as accounting negatives.
    let effectiveStart = start;
    if (rawPrefCode && !prefCode && !unlistedGluedDollar) {
      effectiveStart = prefSymAfterIso
        ? start + m[3]!.length + isoSymSpace.length
        : start + m[3]!.length + prefSpace.length;
    }
    let effectiveEnd = end;
    const hasMatchedParenCurrency = Boolean(parenDollar || unlistedParenDollar || parenSym || parenCode);
    if (openBracket && !hasMatchedParenCurrency) {
      const parenMatch = TRAILING_PARENTHETICAL_RE.exec(m[0]);
      if (parenMatch) effectiveEnd -= parenMatch[0].length;
    }
    if (!hasMatchedParenCurrency && rawSuffCode && !suffCode) {
      effectiveEnd -= suffSpace.length + m[14]!.length;
    }
    const hasMatchingLocalBefore = mayBeLocal ? ADJACENT_BEFORE_LOCAL_MARKER_RE.exec(justBefore(cleanText, effectiveStart)) : null;
    const localBeforeCodes = hasMatchingLocalBefore ? lookupLocalCurrencyMarker(hasMatchingLocalBefore[1]!) : undefined;
    const hasMatchingLocalAfter = mayBeLocal ? ADJACENT_AFTER_LOCAL_MARKER_RE.exec(cleanText.slice(effectiveEnd)) : null;
    const localAfterCodes = hasMatchingLocalAfter ? lookupLocalCurrencyMarker(hasMatchingLocalAfter[2]!) : undefined;
    const hasMatchingLocalParen = mayBeLocal ? ADJACENT_PAREN_LOCAL_MARKER_RE.exec(cleanText.slice(effectiveEnd)) : null;
    const localParenMarker = hasMatchingLocalParen ? (hasMatchingLocalParen[2] ?? hasMatchingLocalParen[3]) : undefined;
    const localParenCodes = localParenMarker ? lookupLocalCurrencyMarker(localParenMarker) : undefined;

    let tokenStart = start;
    let tokenEnd = end;
    let effectiveHasCurrencyMarker = hasCurrencyMarker;
    if (localBeforeCodes && hasMatchingLocalBefore) {
      effectiveHasCurrencyMarker = true;
      effectiveStart -= hasMatchingLocalBefore[0].length;
      tokenStart = Math.min(tokenStart, effectiveStart);
      if (!localBeforeCodes.includes(expectedCode)) isForeign = true;
    }
    if (localAfterCodes && hasMatchingLocalAfter) {
      effectiveHasCurrencyMarker = true;
      effectiveEnd += hasMatchingLocalAfter[0].length;
      tokenEnd = Math.max(tokenEnd, effectiveEnd);
      if (!localAfterCodes.includes(expectedCode)) isForeign = true;
    }
    if (localParenCodes && hasMatchingLocalParen) {
      effectiveHasCurrencyMarker = true;
      effectiveEnd += hasMatchingLocalParen[0].length;
      tokenEnd = Math.max(tokenEnd, effectiveEnd);
      if (!localParenCodes.includes(expectedCode)) isForeign = true;
    }

    const isAccountingNegative =
      !(rawSuffCode && !suffCode)
      && isEnclosedInAccountingParens(cleanText, effectiveStart, effectiveEnd);
    tokens.push({
      start: tokenStart,
      end: tokenEnd,
      numRaw,
      wholeStr: split.wholeStr,
      fracStr: split.fracStr,
      hasCurrencyMarker: effectiveHasCurrencyMarker,
      isForeign,
      isAccountingNegative,
    });
  }

  if (!mayBeLocal) return tokens;
  // M-7: Direct scan for glued or punctuation-adjacent local currency tokens skipped by MONETARY_TOKEN_RE
  // (e.g. "Fr.12.99", "SFr.12.99", "RM12.99", "Rs.500", "S/.45.00", "12.99kr", "49,99zł", "299Kč", "4990Ft").
  const localTokens: ScannedMonetaryToken[] = [];
  const isFound = overlapsOneOf(tokens);
  for (const lm of amountsIn(cleanText, LOCAL_CURRENCY_DIRECT_RE)) {
    const marker = lm[1] ?? lm[4];
    const numRaw = lm[2] ?? lm[3];
    if (!marker || !numRaw) continue;
    const allowed = lookupLocalCurrencyMarker(marker);
    if (!allowed) continue;
    const mStart = lm.index ?? 0;
    const mEnd = mStart + lm[0].length;
    if (isFound(mStart, mEnd)) continue;
    // Skip negative signed local amounts (e.g. "-Fr. 10.00" or "Fr. -10.00")
    const preChar = mStart > 0 ? cleanText[mStart - 1] : '';
    if (preChar === '-' || preChar === '−' || preChar === '–') continue;
    const split = splitScannedNumber(numRaw, digits);
    if (!split) continue;
    localTokens.push({
      start: mStart,
      end: mEnd,
      numRaw,
      wholeStr: split.wholeStr,
      fracStr: split.fracStr,
      hasCurrencyMarker: true,
      isForeign: !allowed.includes(expectedCode),
      isAccountingNegative: isEnclosedInAccountingParens(cleanText, mStart, mEnd),
    });
  }
  return [...tokens, ...localTokens].sort((a, b) => a.start - b.start);
}

const NEG_LEAD_MARKER = `(?:(?<![A-Za-z])(?:${DOLLAR_PREFIX_PATTERN}|[A-Za-z]{1,3}\\$|${ISO_CODE_PATTERN})|\\p{Sc}|(?<![\\p{L}])(?:${LOCAL_CURRENCY_MARKER_PATTERN}))`;
const NEG_TRAIL_MARKER = `(?:(?:${DOLLAR_PREFIX_PATTERN}|[A-Za-z]{1,3}\\$|${ISO_CODE_PATTERN})(?![A-Za-z])|\\p{Sc}|(?:${LOCAL_CURRENCY_MARKER_PATTERN})(?=$|[^\\p{L}]))`;
const SIGNED_NEGATIVE_CURRENCY_RE = new RegExp(
  `(?<![\\dA-Za-z])[-−–]${INLINE_WS}*${NEG_LEAD_MARKER}${INLINE_WS}*${NUMBER_BODY_PATTERN}(?:${INLINE_WS}*${NEG_TRAIL_MARKER})?`
  + `|${NEG_LEAD_MARKER}${INLINE_WS}*[-−–]${INLINE_WS}*${NUMBER_BODY_PATTERN}(?:${INLINE_WS}*${NEG_TRAIL_MARKER})?`
  + `|(?<![\\dA-Za-z])[-−–]${INLINE_WS}*${NUMBER_BODY_PATTERN}${INLINE_WS}*${NEG_TRAIL_MARKER}`,
  'giu',
);
const NEG_TRAILING_BAD_CHAR_RE = new RegExp(
  `^(?:[\\d]|[.,][\\d.,]|${INLINE_WS}*%|${UNICODE_GROUP_WS}\\d|['\\u2019_]\\d|[eE][+-]?\\d|[kKmMbB](?![A-Za-z])|[xX][0-9a-fA-F]+)`,
  'u',
);

interface ScannedSignedNegativeToken {
  readonly start: number;
  readonly end: number;
  readonly minor: MinorUnits | null;
  readonly isForeign: boolean;
  readonly isMalformed: boolean;
}

function scanSignedNegativeCurrencyTokens(
  cleanText: string,
  expectedCode: string,
  existingSpans: ReadonlyArray<{ readonly start: number; readonly end: number }>,
): ScannedSignedNegativeToken[] {
  if (!/[-−–]/.test(cleanText)) return [];
  const digits = currencyMinorDigits(expectedCode);
  const out: ScannedSignedNegativeToken[] = [];
  const isFound = overlapsOneOf(existingSpans);
  for (const m of cleanText.matchAll(SIGNED_NEGATIVE_CURRENCY_RE)) {
    const rawSpan = m[0];
    const start = m.index ?? 0;
    const end = start + rawSpan.length;
    if (isFound(start, end)) continue;
    // Reject double-negative accounting parenthesized forms like "(-$5.00)"
    if (isEnclosedInAccountingParens(cleanText, start, end)) {
      out.push({ start, end, minor: null, isForeign: false, isMalformed: true });
      continue;
    }
    if (NEG_TRAILING_BAD_CHAR_RE.test(cleanText.slice(end))) {
      out.push({ start, end, minor: null, isForeign: false, isMalformed: true });
      continue;
    }
    const unsigned = unsignedAmountText(rawSpan);
    if (!unsigned) {
      out.push({ start, end, minor: null, isForeign: false, isMalformed: true });
      continue;
    }
    const innerTokens = scanMonetaryTokens(unsigned, expectedCode);
    if (innerTokens.length !== 1) {
      out.push({ start, end, minor: null, isForeign: false, isMalformed: true });
      continue;
    }
    const tok = innerTokens[0]!;
    // Ignore non-currency English-word matches (e.g. "Try - 30", "Pen - 3", "- 6 ft") where
    // scanMonetaryTokens rejected the putative marker as non-currency.
    if (!tok.hasCurrencyMarker && !/\p{Sc}/u.test(unsigned)) {
      continue;
    }
    if (tok.start !== 0 || tok.end !== unsigned.length || !tok.hasCurrencyMarker) {
      out.push({ start, end, minor: null, isForeign: tok.isForeign, isMalformed: !tok.isForeign });
      continue;
    }
    if (tok.isForeign) {
      out.push({ start, end, minor: null, isForeign: true, isMalformed: false });
      continue;
    }
    if ((digits === 0 && tok.fracStr.length > 0) || (digits > 0 && tok.fracStr.length > 0 && tok.fracStr.length !== digits)) {
      out.push({ start, end, minor: null, isForeign: false, isMalformed: true });
      continue;
    }
    const parsed = parseMinorUnits(unsigned, expectedCode);
    if (parsed === null) {
      out.push({ start, end, minor: null, isForeign: false, isMalformed: true });
      continue;
    }
    out.push({ start, end, minor: parsed, isForeign: false, isMalformed: false });
  }
  return out;
}

/**
 * Return true if `text` contains a currency-marked monetary token whose currency marker
 * explicitly conflicts with `expectedCurrency` (e.g. `£10.00`, `10.00 €`, `10.00 gbp`, or `eur 10.00` when expecting `USD`).
 */
export function hasForeignCurrencyAmount(text: string, expectedCurrency = 'USD'): boolean {
  const code = expectedCurrency.trim().toUpperCase() || 'USD';
  return linesWithDigits(text, code).some((line) => {
    if (!mayHaveMarker(line, code)) return false;
    const tokens = scanMonetaryTokens(line, code);
    return tokens.some((tok) => tok.isForeign)
      || scanSignedNegativeCurrencyTokens(line, code, tokens).some((tok) => tok.isForeign);
  });
}

/**
 * Extract valid, same-currency discount/credit amounts (`-$5.00`, `$-5.00`, `($5.00)`, `-USD 5.00`,
 * `USD -5.00`, `-€5,00`, etc.) as positive integer minor units. Never matches foreign or malformed amounts.
 */
export function extractCurrencyDiscountMinorValues(text: string, expectedCurrency = 'USD'): MinorUnits[] {
  const code = expectedCurrency.trim().toUpperCase() || 'USD';
  const digits = currencyMinorDigits(code);
  const out: MinorUnits[] = [];
  for (const line of linesWithDigits(text, code)) {
    if (!mayHaveMarker(line, code)) continue;
    const tokens = scanMonetaryTokens(line, code);
    for (const tok of tokens) {
      if (!tok.isAccountingNegative || tok.isForeign || !tok.hasCurrencyMarker) continue;
      if (digits === 0 && tok.fracStr.length > 0) continue;
      if (digits > 0 && tok.fracStr.length > 0 && tok.fracStr.length !== digits) continue;
      const parsed = parseMinorUnits(tok.numRaw, code);
      if (parsed !== null && parsed > 0) out.push(parsed);
    }
    for (const neg of scanSignedNegativeCurrencyTokens(line, code, tokens)) {
      if (!neg.isForeign && !neg.isMalformed && neg.minor !== null && neg.minor > 0) {
        out.push(neg.minor);
      }
    }
  }
  return out;
}

/**
 * Return true if `text` contains any currency-marked or decimal/grouped numeric span
 * that fails strict monetary parsing for `expectedCurrency` (e.g. `$999.9999`, `$12,34.00`,
 * `$1 000.000`, or `1,234 KWD`), even when another valid amount also appears on the same line.
 * Benign bare integer counts (`total items: 2`), percentages (`8.25%`), and validly parsed
 * monetary amounts (`$20.00`, `$1,234.50`, `€1.234,50`, `1 234,50 €`, `€1.000`) return `false`.
 * When `options.allowCurrencyMarkedDiscounts` is true, well-formed same-currency discount/credit
 * amounts (`-$5.00`, `$-5.00`, `($5.00)`, `-USD 5.00`, `-€5,00`) are accepted while foreign or
 * malformed negative amounts are still flagged as unparseable.
 */
export function hasUnparseableMonetaryToken(
  text: string,
  expectedCurrency = 'USD',
  options?: {
    readonly currencyMarkedOnly?: boolean | undefined;
    readonly allowCurrencyMarkedDiscounts?: boolean | undefined;
  },
): boolean {
  const code = expectedCurrency.trim().toUpperCase() || 'USD';
  return linesWithDigits(text, code).some((line) => hasUnparseableAmountIn(
    line,
    code,
    options?.currencyMarkedOnly === true,
    options?.allowCurrencyMarkedDiscounts === true,
  ));
}

function hasUnparseableAmountIn(cleanText: string, code: string, currencyMarkedOnly: boolean, allowDiscounts: boolean): boolean {
  if (currencyMarkedOnly && !mayHaveMarker(cleanText, code)) return false;
  const digits = currencyMinorDigits(code);
  const validSpans: Array<{ readonly start: number; readonly end: number }> = [];
  const scannedTokens = scanMonetaryTokens(cleanText, code);

  for (const tok of scannedTokens) {
    if (tok.isForeign) continue;
    if (tok.isAccountingNegative) {
      if (!allowDiscounts || !tok.hasCurrencyMarker) continue;
      if (digits === 0 && tok.fracStr.length > 0) return true;
      if (digits > 0 && tok.fracStr.length > 0 && tok.fracStr.length !== digits) return true;
      const parsedNeg = parseMinorUnits(tok.numRaw, code);
      if (parsedNeg === null) return true;
      validSpans.push({ start: tok.start, end: tok.end });
      continue;
    }
    // Bare integers without a currency marker (e.g. "total items: 2", "(2 items)") are not monetary tokens
    if (!tok.hasCurrencyMarker && tok.fracStr.length === 0) continue;
    if (currencyMarkedOnly && !tok.hasCurrencyMarker) continue;
    if (digits === 0 && tok.fracStr.length > 0) return true;
    if (digits > 0 && tok.fracStr.length > 0 && tok.fracStr.length !== digits) return true;

    const parsed = parseMinorUnits(tok.numRaw, code);
    if (parsed === null) return true;
    validSpans.push({ start: tok.start, end: tok.end });
  }

  if (allowDiscounts) {
    for (const neg of scanSignedNegativeCurrencyTokens(cleanText, code, scannedTokens)) {
      if (neg.isForeign || neg.isMalformed || neg.minor === null) return true;
      validSpans.push({ start: neg.start, end: neg.end });
    }
    validSpans.sort((a, b) => a.start - b.start);
  }

  let remainder = '';
  let cursor = 0;
  for (const span of validSpans) {
    if (span.start > cursor) {
      remainder += cleanText.slice(cursor, span.start);
    }
    remainder += ' '.repeat(Math.max(0, span.end - Math.max(cursor, span.start)));
    cursor = Math.max(cursor, span.end);
  }
  if (cursor < cleanText.length) {
    remainder += cleanText.slice(cursor);
  }

  // Exclude standalone non-currency percentages (e.g. "8.25% VAT") from unparseable decimal checks
  remainder = remainder.replace(PERCENT_TOKEN_RE, ' ');

  if (
    REMAINDER_LEAD_SYM_RE.test(remainder)
    || REMAINDER_TRAIL_SYM_RE.test(remainder)
  ) {
    return true;
  }
  for (const rm of remainder.matchAll(LEAD_ISO_DIGIT_RE)) {
    if (matchIsoCode(rm[1], code)) return true;
  }
  for (const rm of remainder.matchAll(TRAIL_DIGIT_ISO_RE)) {
    const iso = rm[1] ?? rm[2] ?? rm[3];
    if (matchIsoCode(iso, code)) return true;
  }
  for (const rm of remainder.matchAll(REMAINDER_LEAD_LOCAL_RE)) {
    if (rm[1] && lookupLocalCurrencyMarker(rm[1])) return true;
  }
  for (const rm of remainder.matchAll(REMAINDER_TRAIL_LOCAL_RE)) {
    const marker = rm[1] ?? rm[2] ?? rm[3];
    if (marker && lookupLocalCurrencyMarker(marker)) return true;
  }
  if (!ISO_CURRENCY_CODES.has(code) && /^[A-Z]+$/.test(code)) {
    const customLeadIsoRe = new RegExp(`(?<![A-Za-z])${code}${LEAD_REM_PUNCT}[.,]?\\d`, 'i');
    const customTrailIsoRe = new RegExp(
      `\\d(?:${GLUED_NUM_SUFFIX})?(?:${TRAIL_CURRENCY_SEP}${code}(?![A-Za-z])|${INLINE_WS}*(?:\\(${INLINE_WS}*${code}${INLINE_WS}*\\)|\\[${INLINE_WS}*${code}${INLINE_WS}*\\]))`,
      'i',
    );
    if (customLeadIsoRe.test(remainder) || customTrailIsoRe.test(remainder)) {
      return true;
    }
  }
  if (
    !currencyMarkedOnly
    && (
      /\d[.,]\d/.test(remainder)
      || /\d['\u2019_]\d/.test(remainder)
      || /\d(?:[eE][+-]?\d|[kKmMbB](?![A-Za-z])|[xX][0-9a-fA-F]+)/.test(remainder)
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Extract whole, boundary-checked monetary amounts in `currency` from free text.
 * - Never matches a substring inside a larger number (e.g. "12.99" inside "$1,212.99").
 * - Rejects tokens carrying an incompatible currency symbol or ISO code (e.g. `£10.00`, `10.00 €`, `10.00 gbp`, or `eur 10.00` for `USD`).
 * - Refuses bare integer counts without currency markers (e.g. `"Total: 10 items"` or `"Order Total: 2 items — $50.00"`).
 */
export function extractMonetaryMinorValues(text: string, currency = 'USD'): MinorUnits[] {
  const code = currency.trim().toUpperCase() || 'USD';
  const digits = currencyMinorDigits(code);
  const out: MinorUnits[] = [];
  // Without a currency marker only a number with a decimal part is an amount.
  const lines = linesWithDigits(text, code).filter((line) => /\d[.,]\d/.test(line) || mayHaveMarker(line, code));
  for (const tok of lines.flatMap((line) => scanMonetaryTokens(line, code))) {
    if (tok.isForeign || tok.isAccountingNegative) continue;
    // Require matching decimal precision when currency uses decimals, or integer when zero-decimal
    if (digits === 0 && tok.fracStr.length > 0) continue;
    if (digits > 0 && tok.fracStr.length > 0 && tok.fracStr.length !== digits) continue;
    // Refuse bare integers without a currency marker (prevents item counts like "2 items" or "Total: 10 items")
    if (!tok.hasCurrencyMarker && tok.fracStr.length === 0) continue;

    const parsed = parseMinorUnits(tok.numRaw, code);
    if (parsed !== null) out.push(parsed);
  }
  return out;
}
