/**
 * Exact integer minor-unit currency arithmetic lifted from v3 `platform/payments/money.ts`.
 * Eliminates floating-point drift on checkout totals, taxes, discounts, and spend caps.
 */

export type MinorUnits = number;

const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'MGA',
  'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
]);

const THREE_DECIMAL_CURRENCIES = new Set([
  'BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND',
]);

export function currencyMinorDigits(currency: string): number {
  const code = currency.trim().toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(code)) return 0;
  if (THREE_DECIMAL_CURRENCIES.has(code)) return 3;
  return 2;
}

export function currencyScale(currency: string): number {
  return 10 ** currencyMinorDigits(currency);
}

/**
 * Parse a decimal amount (string like "$19.99", "1,234.50", or finite number) into exact integer minor units.
 * Returns `null` on invalid, negative, NaN, or sub-minor-unit overflow inputs.
 */
export function parseMinorUnits(raw: string | number, currency = 'USD'): MinorUnits | null {
  const digits = currencyMinorDigits(currency);
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null;
    const scaled = Math.round(raw * 10 ** digits);
    if (!Number.isSafeInteger(scaled)) return null;
    return scaled;
  }
  const cleaned = raw
    .trim()
    .replace(/^[A-Z]{3}\s*/i, '')
    .replace(/^[$€£¥₹₩฿₫₪₱]/, '')
    .replace(/,/g, '')
    .trim();
  if (!cleaned || cleaned.startsWith('-')) return null;
  const m = /^(\d+)(?:\.(\d+))?$/.exec(cleaned);
  if (!m) return null;
  const whole = Number.parseInt(m[1]!, 10);
  const fracRaw = m[2] ?? '';
  if (fracRaw.length > digits) {
    // Reject extra non-zero sub-minor digits to prevent silent rounding discrepancies
    const extra = fracRaw.slice(digits);
    if (/[1-9]/.test(extra)) return null;
  }
  const fracPadded = fracRaw.slice(0, digits).padEnd(digits, '0');
  const frac = digits === 0 ? 0 : Number.parseInt(fracPadded, 10);
  const total = whole * 10 ** digits + frac;
  return Number.isSafeInteger(total) ? total : null;
}

/**
 * Parse a discount string (may carry a leading `-` or parentheses `($5.00)`), returning a non-negative integer MinorUnits.
 */
export function parseDiscountMinorUnits(raw: string | number, currency = 'USD'): MinorUnits | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    return parseMinorUnits(Math.abs(raw), currency);
  }
  const trimmed = raw.trim();
  const unwrapped = trimmed.startsWith('(') && trimmed.endsWith(')')
    ? trimmed.slice(1, -1).trim()
    : trimmed.replace(/^[-−]\s*/, '');
  return parseMinorUnits(unwrapped, currency);
}

export function parseQuantity(raw: string | number): number | null {
  if (typeof raw === 'string' && !/^\d+$/.test(raw.trim())) return null;
  const n = typeof raw === 'number' ? raw : Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(n) || n <= 0 || n > 10_000) return null;
  return n;
}

export function formatMinorUnits(minor: MinorUnits, currency = 'USD'): string {
  const code = currency.trim().toUpperCase() || 'USD';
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
