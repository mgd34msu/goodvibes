import { formatMinorUnits, normalizeCurrencyCode, parseDiscountMinorUnits, parseMinorUnits, parseQuantity, type MinorUnits } from './money.ts';

export interface RawCheckoutLineItem {
  readonly name: string;
  readonly quantity: string | number;
  readonly unitPrice?: string | number | undefined;
  readonly lineTotal?: string | number | undefined;
}

export interface RawCheckoutSummary {
  readonly merchantName: string;
  readonly merchantDomain: string;
  readonly currency?: string | undefined;
  readonly items: readonly RawCheckoutLineItem[];
  readonly discounts?: readonly (string | number)[] | undefined;
  readonly shipping?: string | number | undefined;
  readonly tax?: string | number | undefined;
  readonly fees?: string | number | undefined;
  readonly statedTotal: string | number;
  readonly shippingTierLabel?: string | undefined;
  readonly termsText?: string | undefined;
}

export interface VerifiedCheckoutLineItem {
  readonly name: string;
  readonly quantity: number;
  readonly unitPriceMinor: MinorUnits;
  readonly lineTotalMinor: MinorUnits;
}

export interface ExtractedCheckoutReceipt {
  readonly ok: boolean;
  readonly currency: string;
  readonly merchantName: string;
  readonly merchantDomain: string;
  readonly items: readonly VerifiedCheckoutLineItem[];
  readonly itemsSubtotalMinor: MinorUnits;
  readonly discountsMinor: MinorUnits;
  readonly shippingMinor: MinorUnits;
  readonly taxMinor: MinorUnits;
  readonly feesMinor: MinorUnits;
  readonly computedTotalMinor: MinorUnits;
  readonly statedTotalMinor: MinorUnits;
  readonly discrepancyMinor: MinorUnits;
  readonly formattedTotal: string;
  readonly issues: readonly string[];
}

/**
 * Zero-tolerance checkout receipt extractor lifted from v3 `platform/payments/checkout-extraction.ts`.
 * Verifies exact minor-unit conservation:
 *   sum(items) - discounts + shipping + tax + fees === statedTotal
 * Any mismatch (even 1 cent) marks `ok: false` with an explicit discrepancy report so the agent
 * must re-read or ask the owner rather than silently approving an inconsistent checkout total.
 */
export function extractAndVerifyCheckout(raw: RawCheckoutSummary): ExtractedCheckoutReceipt {
  const currency = normalizeCurrencyCode(raw.currency);
  const issues: string[] = [];
  const items: VerifiedCheckoutLineItem[] = [];
  let itemsSubtotalMinor = 0;

  if (raw.items.length === 0) {
    issues.push('Checkout contains zero line items');
  }

  for (let i = 0; i < raw.items.length; i++) {
    const item = raw.items[i]!;
    const qty = parseQuantity(item.quantity);
    if (qty === null) {
      issues.push(`Line ${i + 1} ("${item.name}") has invalid quantity`);
      continue;
    }
    const unit = item.unitPrice !== undefined ? parseMinorUnits(item.unitPrice, currency) : null;
    const line = item.lineTotal !== undefined ? parseMinorUnits(item.lineTotal, currency) : null;

    if (item.unitPrice !== undefined && unit === null) {
      issues.push(`Line ${i + 1} ("${item.name}") has unparseable unitPrice "${String(item.unitPrice)}"`);
    }
    if (item.lineTotal !== undefined && line === null) {
      issues.push(`Line ${i + 1} ("${item.name}") has unparseable lineTotal "${String(item.lineTotal)}"`);
    }

    if (unit === null && line === null) {
      if (item.unitPrice === undefined && item.lineTotal === undefined) {
        issues.push(`Line ${i + 1} ("${item.name}") is missing parseable price`);
      }
      continue;
    }
    let resolvedUnit: MinorUnits;
    let resolvedLine: MinorUnits;
    if (unit !== null && line !== null) {
      const product = unit * qty;
      if (!Number.isSafeInteger(product) || product !== line) {
        issues.push(
          `Line ${i + 1} ("${item.name}") arithmetic mismatch: ${qty} × ${formatMinorUnits(unit, currency)} != ${formatMinorUnits(line, currency)}`,
        );
      }
      resolvedUnit = unit;
      resolvedLine = line;
    } else if (unit !== null) {
      const product = unit * qty;
      if (!Number.isSafeInteger(product)) {
        issues.push(`Line ${i + 1} ("${item.name}") overflows safe integer minor-unit range`);
        continue;
      }
      resolvedUnit = unit;
      resolvedLine = product;
    } else {
      resolvedLine = line!;
      resolvedUnit = Math.round(resolvedLine / qty);
    }

    if (!Number.isSafeInteger(itemsSubtotalMinor + resolvedLine)) {
      issues.push('Checkout subtotal overflows safe integer minor-unit range');
      continue;
    }
    items.push({
      name: item.name.trim(),
      quantity: qty,
      unitPriceMinor: resolvedUnit,
      lineTotalMinor: resolvedLine,
    });
    itemsSubtotalMinor += resolvedLine;
  }

  let discountsMinor = 0;
  for (const d of raw.discounts ?? []) {
    const parsed = parseDiscountMinorUnits(d, currency);
    if (parsed === null) {
      issues.push(`Unparseable discount value "${String(d)}"`);
    } else if (!Number.isSafeInteger(discountsMinor + parsed)) {
      issues.push('Checkout discounts overflow safe integer minor-unit range');
    } else {
      discountsMinor += parsed;
    }
  }

  const shippingMinor = raw.shipping !== undefined ? parseMinorUnits(raw.shipping, currency) : 0;
  if (shippingMinor === null) issues.push(`Unparseable shipping amount "${String(raw.shipping)}"`);

  const taxMinor = raw.tax !== undefined ? parseMinorUnits(raw.tax, currency) : 0;
  if (taxMinor === null) issues.push(`Unparseable tax amount "${String(raw.tax)}"`);

  const feesMinor = raw.fees !== undefined ? parseMinorUnits(raw.fees, currency) : 0;
  if (feesMinor === null) issues.push(`Unparseable fees amount "${String(raw.fees)}"`);

  const statedTotalMinor = parseMinorUnits(raw.statedTotal, currency);
  if (statedTotalMinor === null) issues.push(`Unparseable stated total "${String(raw.statedTotal)}"`);

  const safeShipping = shippingMinor ?? 0;
  const safeTax = taxMinor ?? 0;
  const safeFees = feesMinor ?? 0;
  const safeStated = statedTotalMinor ?? 0;

  const afterDiscounts = itemsSubtotalMinor - discountsMinor;
  const withShipping = afterDiscounts + safeShipping;
  const withTax = withShipping + safeTax;
  const computedTotalMinor = withTax + safeFees;
  const computedSafe =
    Number.isSafeInteger(afterDiscounts)
    && Number.isSafeInteger(withShipping)
    && Number.isSafeInteger(withTax)
    && Number.isSafeInteger(computedTotalMinor);
  if (!computedSafe) {
    issues.push('Computed checkout total overflows safe integer minor-unit range');
  }

  const discrepancyMinor = safeStated - computedTotalMinor;
  if (computedSafe && !Number.isSafeInteger(discrepancyMinor)) {
    issues.push('Checkout discrepancy overflows safe integer minor-unit range');
  }

  if (statedTotalMinor !== null && computedSafe && Number.isSafeInteger(discrepancyMinor) && discrepancyMinor !== 0) {
    issues.push(
      `Checkout math mismatch: computed ${formatMinorUnits(computedTotalMinor, currency)} vs stated ${formatMinorUnits(safeStated, currency)} (diff ${formatMinorUnits(discrepancyMinor, currency)})`,
    );
  }
  if (computedSafe && computedTotalMinor < 0) {
    issues.push('Computed checkout total is negative');
  }

  return {
    ok: issues.length === 0,
    currency,
    merchantName: raw.merchantName.trim(),
    merchantDomain: raw.merchantDomain.trim().toLowerCase(),
    items,
    itemsSubtotalMinor,
    discountsMinor,
    shippingMinor: safeShipping,
    taxMinor: safeTax,
    feesMinor: safeFees,
    computedTotalMinor,
    statedTotalMinor: safeStated,
    discrepancyMinor,
    formattedTotal: formatMinorUnits(safeStated, currency),
    issues,
  };
}
