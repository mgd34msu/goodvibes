import type { JudgmentPort } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import { confirmationBattery } from './batteries.ts';
import type { CardMaterialStore } from './card-material.ts';
import type { CardFieldGuard } from './card-redaction.ts';
import {
  fillCard,
  parseHttpsUrlWithoutUserinfo,
  registrableDomain,
  type ApprovedCheckoutDecision,
  type CardFieldSelectors,
  type CheckoutBrowserEngine,
  type FillCardResult,
} from './fill-card.ts';
import {
  extractCurrencyDiscountMinorValues,
  extractMonetaryMinorValues,
  formatMinorUnits,
  hasForeignCurrencyAmount,
  hasUnparseableMonetaryToken,
  MAX_PARSEABLE_MINOR_UNITS,
  stripInvisibleFormatChars,
} from './money.ts';
import { unrefTimer } from '@goodvibes/contracts';

export interface SubmitOrderResult {
  readonly status: 'confirmed' | 'failed' | 'verification_required' | 'unclear' | 'refused';
  readonly evaluatedBy: 'deterministic' | 'system-one';
  readonly url?: string | undefined;
  readonly title?: string | undefined;
  readonly reason: string;
}

/**
 * Browser checkout automation driver lifted from v3 `platform/payments/browser-checkout-driver.ts`.
 * Couples to `mod-browser` ONLY through the structural `CheckoutBrowserEngine` port and enforces:
 * - Dual guard identity + armed check (`engine.cardFieldGuard() === redactor && redactor.hasLiveMaterial(sid, pid)`).
 * - Visible approved-terms verification (`pageShowsApprovedTerms`) before final submission.
 * - Post-submit outcome classification via `confirmationBattery` (with deterministic fallback).
 * - Guaranteed ephemeral CVV cleanup in `CardMaterialStore` after submit attempts while keeping
 *   `CardMaterialRedactor` armed on the open checkout tab until the tab closes or the session ends.
 */
export class BrowserCheckoutDriver {
  constructor(
    private readonly engine: CheckoutBrowserEngine,
    private readonly redactor: CardFieldGuard,
    private readonly cardStore: CardMaterialStore,
    private readonly judgmentPort?: () => JudgmentPort | undefined,
    private readonly getExtraSecrets?: () => readonly string[],
  ) {}

  async fillPaymentForm(params: {
    readonly decision: ApprovedCheckoutDecision;
    readonly sessionId: string;
    readonly pageId: string;
    readonly selectors: CardFieldSelectors;
    readonly assertStillAuthorized?: (() => string | null) | undefined;
  }): Promise<FillCardResult> {
    return fillCard({
      engine: this.engine,
      redactor: this.redactor,
      cardStore: this.cardStore,
      decision: params.decision,
      sessionId: params.sessionId,
      pageId: params.pageId,
      selectors: params.selectors,
      ...(params.assertStillAuthorized ? { assertStillAuthorized: params.assertStillAuthorized } : {}),
    });
  }

  /**
   * Verify that the current checkout page displays the approved merchant domain and approved total.
   */
  async pageShowsApprovedTerms(params: {
    readonly pageId: string;
    readonly decision: ApprovedCheckoutDecision;
  }): Promise<{
    readonly ok: boolean;
    readonly reason: string;
    readonly textExcerpt?: string | undefined;
    readonly origin?: string | undefined;
  }> {
    if (this.engine.assertPageOwnedBySession) {
      try {
        this.engine.assertPageOwnedBySession(params.pageId, params.decision.sessionId);
      } catch (err) {
        return {
          ok: false,
          reason: err instanceof Error
            ? err.message
            : `Refused checkout verification: browser page "${params.pageId}" is not owned by session "${params.decision.sessionId}".`,
        };
      }
    }
    const url = this.engine.getLivePageUrl
      ? await this.engine.getLivePageUrl(params.pageId)
      : this.engine.getPageUrl(params.pageId);
    if (!url) return { ok: false, reason: `Unknown page "${params.pageId}"` };
    if (!parseHttpsUrlWithoutUserinfo(url)) {
      return {
        ok: false,
        reason: 'Refused checkout verification: checkout/credential page must use https: without URL userinfo.',
      };
    }
    const currentReg = registrableDomain(url);
    const approvedReg = registrableDomain(params.decision.approvedDomain);
    if (!currentReg || !approvedReg || currentReg !== approvedReg) {
      return {
        ok: false,
        reason: `Page domain "${currentReg || 'unknown'}" drifted from approved merchant "${approvedReg || 'unknown'}"`,
      };
    }
    if (!this.engine.observeCheckoutSnapshot && !this.engine.snapshotControls) {
      return {
        ok: false,
        reason: 'Refused: cannot verify approved checkout total because browser engine does not expose observeCheckoutSnapshot or snapshotControls (fail-closed).',
      };
    }
    const snap = this.engine.observeCheckoutSnapshot
      ? await this.engine.observeCheckoutSnapshot(params.pageId, params.decision.sessionId)
      : await this.engine.snapshotControls!(params.pageId);
    const parsedSnapUrl = parseHttpsUrlWithoutUserinfo(snap.url);
    if (!parsedSnapUrl) {
      return {
        ok: false,
        reason: 'Refused checkout verification: checkout/credential page must use https: without URL userinfo.',
      };
    }
    const verifiedOrigin = parsedSnapUrl.origin;
    const snapReg = registrableDomain(snap.url);
    if (!snapReg || snapReg !== approvedReg) {
      return {
        ok: false,
        reason: `Page snapshot domain "${snapReg || 'unknown'}" drifted from approved checkout domain "${approvedReg}".`,
      };
    }
    const expectedMinor = params.decision.approvedTotalMinor;
    const expectedFormatted = formatMinorUnits(expectedMinor, params.decision.currency);
    const cleanTitle = stripInvisibleFormatChars(snap.title);
    const cleanBody = stripInvisibleFormatChars(snap.textExcerpt);
    const combined = `${cleanTitle}\n${cleanBody}`;

    // Extract explicitly labeled payable grand/order totals from the checkout BODY (never letting
    // `<title>` or product names like "Total Gym Cable $12.99" satisfy an approved total).
    const nonPayableLineRe =
      /\b(?:sub[\s-]?total|item\s+total|cart\s+total|bag\s+total|product\s+total|merchandise\s+total|goods\s+total|shipping\s+total|tax\s+total)\b|\btotal\s+(?:savings?|discounts?|items?|weight|quantity|qty|tax|shipping|before)\b/i;
    const preDiscountLineRe =
      /\b(?:sub[\s-]?total|item\s+total|cart\s+total|bag\s+total|product\s+total|merchandise\s+total|goods\s+total|original\s+price|list\s+price|retail\s+price)\b|\btotal\s+before\b/i;
    const formerPriceLineRe =
      /^\s*(?:was|originally|orig\.?|reg\.?|regular(?:ly)?|list(?:\s+price)?|msrp|compare\s+at)\b/i;
    const chargeComponentLineRe =
      /\b(?:tax(?:es)?|estimated\s+tax|sales\s+tax|vat|gst|shipping|delivery|handling|fee|fees|surcharge|tip|gratuity)\b/i;
    const chargeDisallowedDiscountLineRe =
      /\b(?:charge|tax(?:es)?|estimated\s+tax|sales\s+tax|vat|gst|shipping|delivery|handling|fee|fees|surcharge|tip|gratuity)\b/i;
    const discountLineLabelRe =
      /\b(?:discount|promo(?:tion)?\s+(?:discount|code\s+applied|savings?|credit)|coupon(?:\s+(?:discount|savings?|applied))?|total\s+savings?|savings?|rebate|voucher|(?:store|account)\s+credit|gift\s*card\s+(?:applied|credit|redeemed|discount))\b/i;
    const standaloneBreakdownLineRe =
      /\b(?:tax(?:es)?|estimated\s+tax|sales\s+tax|vat|gst|shipping|delivery|handling|fee|fees|surcharge|discount|promo(?:tion)?|coupon|savings?|tip|gratuity|sub[\s-]?total)\b/i;
    const nonPayableSpanRe =
      /\b(?:sub[\s-]?total|item\s+total|cart\s+total|bag\s+total|product\s+total|merchandise\s+total|goods\s+total|shipping\s+total|tax\s+total)\b|\btotal\s+(?:savings?|discounts?|items?|weight|quantity|qty|tax|shipping|before)\b/gi;
    const strongPayableTotalRe =
      /\b(?:order\s+total|grand\s+total|total\s+due|amount\s+due|total\s+to\s+pay|final\s+total|final\s+price|balance\s+due|due\s+today|billed\s+today|charged\s+today|amount\s+to\s+charge|you\s+pay|pay\s+now|pay\s+today|final\s+charge|total\s+charge|estimated\s+total|total\s+payable|total\s+price|total\s+cost|total\s+amount)\b|\bpay\b(?=\s*(?:now\s*)?(?:\p{Sc}|[A-Za-z]{1,3}\$|[A-Za-z]{3}\s*\d|\d))/giu;
    // Match standalone "total" ONLY as a label/amount cue (followed by `:`, `=`, dash, EOL, parenthetical, currency, or digit),
    // never inside arbitrary product names like "Total Gym Cable $12.99".
    const standaloneTotalRe =
      /\btotal\b(?=\s*(?:[:=—–-]|$|\p{Sc}|[A-Za-z]{1,3}\$|\d|\([^)]*\)\s*(?:[:=—–-]|$|\p{Sc}|[A-Za-z]{1,3}\$|\d)|(?:[A-Za-z]{3}|S?Fr\.|Rs\.?|Rp\.?|RM|kr\.?|zł\.?|Kč\.?|Ft\.?)(?=\s*\d)))/giu;

    const findPayableTotalAnchor = (line: string): number | null => {
      const nonPayableSpans: Array<readonly [number, number]> = [];
      for (const m of line.matchAll(nonPayableSpanRe)) {
        const start = m.index ?? 0;
        nonPayableSpans.push([start, start + m[0].length]);
      }
      const overlapsNonPayable = (start: number, end: number): boolean =>
        nonPayableSpans.some(([npStart, npEnd]) => start < npEnd && npStart < end);

      let bestAnchor: number | null = null;
      for (const m of line.matchAll(strongPayableTotalRe)) {
        const start = m.index ?? 0;
        if (!overlapsNonPayable(start, start + m[0].length)) {
          bestAnchor = bestAnchor === null ? start : Math.min(bestAnchor, start);
          break;
        }
      }
      for (const m of line.matchAll(standaloneTotalRe)) {
        const start = m.index ?? 0;
        if (!overlapsNonPayable(start, start + m[0].length)) {
          bestAnchor = bestAnchor === null ? start : Math.min(bestAnchor, start);
          break;
        }
      }
      return bestAnchor;
    };

    const titleLines = cleanTitle.split(/\r?\n/);
    const bodyLines = cleanBody.split(/\r?\n/);
    // Compute actual parsed currency-marked discount/credit amounts on the checkout body
    // (never triggered by bare checkout UI text like "Credit Card", "Have a promo code?", or dates).
    let totalDiscountMinor = 0;
    for (const d of extractCurrencyDiscountMinorValues(cleanBody, params.decision.currency)) {
      totalDiscountMinor = Math.min(MAX_PARSEABLE_MINOR_UNITS, totalDiscountMinor + d);
    }
    for (const rawLine of bodyLines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (findPayableTotalAnchor(trimmed) !== null) continue;
      if (chargeComponentLineRe.test(trimmed) || preDiscountLineRe.test(trimmed)) continue;
      if (!discountLineLabelRe.test(trimmed)) continue;
      for (const d of extractMonetaryMinorValues(trimmed, params.decision.currency)) {
        totalDiscountMinor = Math.min(MAX_PARSEABLE_MINOR_UNITS, totalDiscountMinor + d);
      }
    }
    const labeledTotals: number[] = [];
    let sawForeignCurrencyOnTotalLine = false;
    let sawUnparseableTotalLine = false;
    let labeledTotalMismatch: number | undefined;

    // Strip benign parenthetical label qualifiers like "(2 items)" or "(incl. 8% tax)" when
    // checking whether a total line still needs next-line lookahead (never stripping parentheticals
    // that carry a currency symbol, foreign currency, valid monetary value, or unparseable monetary token).
    const stripBenignLabelQualifiers = (text: string): string =>
      text.replace(/\([^()]*\)/g, (paren) => {
        if (
          /\p{Sc}/u.test(paren)
          || hasForeignCurrencyAmount(paren, params.decision.currency)
          || hasUnparseableMonetaryToken(paren, params.decision.currency)
          || extractMonetaryMinorValues(paren, params.decision.currency).length > 0
        ) {
          return paren;
        }
        return ' ';
      });

    for (let i = 0; i < bodyLines.length; i += 1) {
      const line = bodyLines[i]!.trim();
      if (!line) continue;
      const payableAnchor = findPayableTotalAnchor(line);
      if (payableAnchor === null) continue;
      const prefix = payableAnchor > 0 ? line.slice(0, payableAnchor) : '';
      const hasPrefixBreakdown =
        payableAnchor > 0 && (nonPayableLineRe.test(prefix) || standaloneBreakdownLineRe.test(prefix));

      const candidateLine = hasPrefixBreakdown ? line.slice(payableAnchor) : line;
      let candidate = candidateLine;
      if (!/\d/.test(stripBenignLabelQualifiers(candidate))) {
        let added = 0;
        for (
          let j = i + 1;
          j < bodyLines.length && added < 2 && !/\d/.test(stripBenignLabelQualifiers(candidate));
          j += 1
        ) {
          const next = bodyLines[j]!.trim();
          if (!next) continue;
          const nextHasNonPayable = nonPayableLineRe.test(next) || standaloneBreakdownLineRe.test(next);
          const nextPayableAnchor = nextHasNonPayable ? findPayableTotalAnchor(next) : null;
          if (nextHasNonPayable && nextPayableAnchor === null) {
            sawUnparseableTotalLine = true;
            break;
          }
          const nextCandidate = nextHasNonPayable && nextPayableAnchor !== null
            ? next.slice(nextPayableAnchor)
            : next;
          candidate = `${candidate} ${nextCandidate}`;
          added += 1;
        }
      }

      if (hasForeignCurrencyAmount(candidate, params.decision.currency)) {
        sawForeignCurrencyOnTotalLine = true;
      }
      if (hasUnparseableMonetaryToken(candidate, params.decision.currency)) {
        sawUnparseableTotalLine = true;
      }
      const vals = extractMonetaryMinorValues(candidate, params.decision.currency);
      if (vals.length > 0) {
        const higher = vals.find((v) => v > expectedMinor);
        if (higher !== undefined) {
          labeledTotalMismatch ??= higher;
        } else if (!vals.includes(expectedMinor)) {
          labeledTotalMismatch ??= vals[0]!;
        }
        labeledTotals.push(...vals);
      } else if (/\d/.test(stripBenignLabelQualifiers(candidate)) || /\p{Sc}/u.test(candidate)) {
        sawUnparseableTotalLine = true;
      }
    }

    if (sawForeignCurrencyOnTotalLine) {
      return {
        ok: false,
        reason: `Checkout total currency mismatch: total line displays a different currency than approved ${params.decision.currency} (${expectedFormatted})`,
        textExcerpt: snap.textExcerpt,
      };
    }

    // H-4: ALWAYS run page-wide foreign-currency and unparseable currency-marked checks across the
    // ENTIRE page (including title and breakdown lines) — never short-circuit on a matching total line.
    // Well-formed same-currency discount/credit amounts (-$5.00, $-5.00, ($5.00), -USD 5.00, -€5,00)
    // are accepted ONLY on non-charge, non-total body lines of pages with an explicit labeled payable total
    // (or the pre-anchor prefix of a combined breakdown+total line); foreign, malformed, unlabeled-page,
    // or charge-labeled negative amounts still fail closed.
    if (hasForeignCurrencyAmount(combined, params.decision.currency)) {
      return {
        ok: false,
        reason: `Checkout currency mismatch: page displays a different currency than approved ${params.decision.currency} (${expectedFormatted})`,
        textExcerpt: snap.textExcerpt,
      };
    }
    const pageHasUnparseableCurrencyToken = (): boolean => {
      if (labeledTotals.length === 0) {
        return hasUnparseableMonetaryToken(combined, params.decision.currency, { currencyMarkedOnly: true });
      }
      if (hasUnparseableMonetaryToken(cleanTitle, params.decision.currency, { currencyMarkedOnly: true })) {
        return true;
      }
      for (const rawLine of bodyLines) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        const anchor = findPayableTotalAnchor(trimmed);
        if (anchor !== null && anchor > 0) {
          const pre = trimmed.slice(0, anchor);
          const post = trimmed.slice(anchor);
          const allowPreDiscount = !chargeDisallowedDiscountLineRe.test(pre);
          if (
            hasUnparseableMonetaryToken(pre, params.decision.currency, {
              currencyMarkedOnly: true,
              allowCurrencyMarkedDiscounts: allowPreDiscount,
            })
            || hasUnparseableMonetaryToken(post, params.decision.currency, { currencyMarkedOnly: true })
          ) {
            return true;
          }
          continue;
        }
        const allowLineDiscount = anchor === null && !chargeDisallowedDiscountLineRe.test(trimmed);
        if (
          hasUnparseableMonetaryToken(trimmed, params.decision.currency, {
            currencyMarkedOnly: true,
            allowCurrencyMarkedDiscounts: allowLineDiscount,
          })
        ) {
          return true;
        }
      }
      return false;
    };
    if (pageHasUnparseableCurrencyToken()) {
      return {
        ok: false,
        reason: `Checkout page contained an unparseable or ambiguous monetary amount for ${params.decision.currency} (expected ${expectedFormatted})`,
        textExcerpt: snap.textExcerpt,
      };
    }

    if (labeledTotals.length > 0) {
      if (labeledTotalMismatch !== undefined) {
        return {
          ok: false,
          reason: `Checkout total mismatch: page displays ${formatMinorUnits(labeledTotalMismatch, params.decision.currency)}, expected approved total ${expectedFormatted}`,
          textExcerpt: snap.textExcerpt,
        };
      }
      if (sawUnparseableTotalLine) {
        return {
          ok: false,
          reason: `Checkout total line contained an unparseable or ambiguous monetary amount for ${params.decision.currency} (expected ${expectedFormatted})`,
          textExcerpt: snap.textExcerpt,
        };
      }
      // H-4: Unconditionally inspect EVERY line across the entire page (title + body) for higher charges.
      // Only allow pre-discount subtotal/item lines up to `expectedMinor + totalDiscountMinor` when an
      // actual parsed currency-marked discount/credit is present on the page; NEVER exempt shipping,
      // delivery, handling, fees, surcharges, tax, tip, or payable totals, and ALWAYS inspect the
      // pre-anchor segment on single-line summaries (e.g. "Subtotal: $500.00 | Order Total: $20.00").
      const taggedLines: Array<{ readonly text: string; readonly isTitle: boolean }> = [
        ...titleLines.map((text) => ({ text, isTitle: true })),
        ...bodyLines.map((text) => ({ text, isTitle: false })),
      ];
      for (const { text: rawLine, isTitle } of taggedLines) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        const anchor = findPayableTotalAnchor(trimmed);
        if (anchor !== null && anchor > 0) {
          const postSegment = trimmed.slice(anchor);
          const postHigher = extractMonetaryMinorValues(postSegment, params.decision.currency)
            .find((v) => v > expectedMinor);
          if (postHigher !== undefined) {
            return {
              ok: false,
              reason: `Checkout total mismatch: page displays ${formatMinorUnits(postHigher, params.decision.currency)}, expected approved total ${expectedFormatted}`,
              textExcerpt: snap.textExcerpt,
            };
          }
          const preSegment = trimmed.slice(0, anchor);
          const preIsChargeComponent = chargeComponentLineRe.test(preSegment);
          const preMaxAllowed =
            !isTitle && totalDiscountMinor > 0 && !preIsChargeComponent && preDiscountLineRe.test(preSegment)
              ? expectedMinor + totalDiscountMinor
              : expectedMinor;
          const preHigher = extractMonetaryMinorValues(preSegment, params.decision.currency)
            .find((v) => v > preMaxAllowed);
          if (preHigher !== undefined) {
            return {
              ok: false,
              reason: `Checkout total mismatch: page displays ${formatMinorUnits(preHigher, params.decision.currency)}, expected approved total ${expectedFormatted}`,
              textExcerpt: snap.textExcerpt,
            };
          }
          continue;
        }
        const isChargeComponent = chargeComponentLineRe.test(trimmed);
        if (!isTitle && anchor === null && !isChargeComponent && formerPriceLineRe.test(trimmed)) {
          continue;
        }
        const allowPreDiscountBudget =
          !isTitle
          && anchor === null
          && totalDiscountMinor > 0
          && !isChargeComponent
          && (preDiscountLineRe.test(trimmed) || !nonPayableLineRe.test(trimmed));
        const maxAllowed = allowPreDiscountBudget ? expectedMinor + totalDiscountMinor : expectedMinor;
        const pageVals = extractMonetaryMinorValues(trimmed, params.decision.currency);
        const higher = pageVals.find((v) => v > maxAllowed);
        if (higher !== undefined) {
          return {
            ok: false,
            reason: `Checkout total mismatch: page displays ${formatMinorUnits(higher, params.decision.currency)}, expected approved total ${expectedFormatted}`,
            textExcerpt: snap.textExcerpt,
          };
        }
      }
      return {
        ok: true,
        reason: `Checkout page displays approved total ${expectedFormatted} on ${approvedReg}`,
        textExcerpt: snap.textExcerpt,
        origin: verifiedOrigin,
      };
    }

    if (sawUnparseableTotalLine) {
      return {
        ok: false,
        reason: `Checkout total line contained an unparseable or ambiguous monetary amount for ${params.decision.currency} (expected ${expectedFormatted})`,
        textExcerpt: snap.textExcerpt,
      };
    }

    // Fallback when page has no explicit payable total label: require a boundary-checked whole
    // monetary token in the body (never title-only or substring) and refuse if any higher amount appears.
    const bodyAmounts = extractMonetaryMinorValues(cleanBody, params.decision.currency);
    if (!bodyAmounts.includes(expectedMinor)) {
      return {
        ok: false,
        reason: `Approved total ${expectedFormatted} is not visibly shown as a whole amount on the checkout page before submission`,
        textExcerpt: snap.textExcerpt,
      };
    }
    const allAmounts = extractMonetaryMinorValues(combined, params.decision.currency);
    const maxDisplayed = Math.max(...allAmounts);
    if (maxDisplayed > expectedMinor) {
      return {
        ok: false,
        reason: `Checkout page shows a higher amount (${formatMinorUnits(maxDisplayed, params.decision.currency)}) than approved total ${expectedFormatted} without an explicit matching total label`,
        textExcerpt: snap.textExcerpt,
      };
    }
    return {
      ok: true,
      reason: `Checkout page displays approved total ${expectedFormatted} on ${approvedReg}`,
      textExcerpt: snap.textExcerpt,
      origin: verifiedOrigin,
    };
  }

  /**
   * Click the final Place Order / Submit control after enforcing dual guard checks and approved-terms verification.
   */
  async submitOrder(params: {
    readonly decision: ApprovedCheckoutDecision;
    readonly sessionId: string;
    readonly pageId: string;
    readonly submitRef: string;
    readonly requireLiveCardFilled?: boolean | undefined;
    readonly requireWindowCardBinding?: boolean | undefined;
    readonly assertStillAuthorized?: (() => string | null) | undefined;
  }): Promise<SubmitOrderResult> {
    const { decision, sessionId, pageId, submitRef } = params;

    if (!decision.active || decision.sessionId !== sessionId || decision.expiresAt <= Date.now()) {
      return { status: 'refused', evaluatedBy: 'deterministic', reason: 'Checkout approval decision is missing, inactive, or expired.' };
    }
    if (this.engine.assertPageOwnedBySession) {
      try {
        this.engine.assertPageOwnedBySession(pageId, sessionId);
      } catch (err) {
        return {
          status: 'refused',
          evaluatedBy: 'deterministic',
          reason: err instanceof Error
            ? err.message
            : `Refused checkout submit: browser page "${pageId}" is not owned by session "${sessionId}".`,
        };
      }
    }
    if (this.engine.cardFieldGuard() !== this.redactor) {
      return { status: 'refused', evaluatedBy: 'deterministic', reason: 'Browser CardFieldGuard identity mismatch.' };
    }
    // H-5: ALWAYS enforce live card-to-window/profile binding whenever live material IS armed on
    // this page, even if `requireLiveCardFilled: false`, so a filled Card A (or unbound live tab)
    // can never be charged under Window B / Profile B.
    const binding = this.redactor.getFilledCardBinding?.(sessionId, pageId);
    if (binding && (binding.windowId !== decision.decisionId || binding.profileId !== decision.profileId)) {
      return {
        status: 'refused',
        evaluatedBy: 'deterministic',
        reason: 'Card material armed on this checkout page belongs to a different purchase window or payment profile; run payments.checkout.fillCard for this window first.',
      };
    }
    if (
      params.requireWindowCardBinding
      && this.redactor.hasLiveMaterial(sessionId, pageId)
      && (!binding || binding.windowId !== decision.decisionId || binding.profileId !== decision.profileId)
    ) {
      return {
        status: 'refused',
        evaluatedBy: 'deterministic',
        reason: 'Card material armed on this checkout page is not bound to this purchase window and payment profile; run payments.checkout.fillCard for this window first.',
      };
    }
    if (params.requireLiveCardFilled ?? true) {
      if (!this.redactor.hasLiveMaterial(sessionId, pageId)) {
        return { status: 'refused', evaluatedBy: 'deterministic', reason: 'Card material was not armed on this checkout page prior to submission.' };
      }
      if (
        params.requireWindowCardBinding
        && this.redactor.hasLiveCardForDecision
        && !this.redactor.hasLiveCardForDecision(sessionId, pageId, decision.decisionId, decision.profileId)
      ) {
        return {
          status: 'refused',
          evaluatedBy: 'deterministic',
          reason: 'Card material was not filled for this purchase window and payment profile on this checkout page; run payments.checkout.fillCard for this window first.',
        };
      }
    }

    const termsCheck = await this.pageShowsApprovedTerms({ pageId, decision });
    if (!termsCheck.ok) {
      return { status: 'refused', evaluatedBy: 'deterministic', reason: termsCheck.reason };
    }
    if (decision.expiresAt <= Date.now()) {
      return { status: 'refused', evaluatedBy: 'deterministic', reason: 'Checkout approval decision expired before submission.' };
    }
    const authRefusal = params.assertStillAuthorized?.();
    if (authRefusal) {
      return { status: 'refused', evaluatedBy: 'deterministic', reason: authRefusal };
    }
    const expectedOrigin = termsCheck.origin;
    if (!expectedOrigin) {
      return { status: 'refused', evaluatedBy: 'deterministic', reason: 'Refused checkout submit: unable to pin verified checkout origin.' };
    }

    if (!this.engine.submitApprovedCheckoutRef && !this.engine.actRef) {
      return { status: 'refused', evaluatedBy: 'deterministic', reason: 'Browser engine does not support interactive submit actions.' };
    }

    const scrub = (raw: string): string => this.redactor.redact(redactLocalText(raw, this.getExtraSecrets?.()), sessionId, pageId);

    try {
      let act: {
        readonly ok: boolean;
        readonly url?: string | undefined;
        readonly title?: string | undefined;
        readonly detail?: string | undefined;
      };
      try {
        act = this.engine.submitApprovedCheckoutRef
          ? await this.engine.submitApprovedCheckoutRef(pageId, submitRef, decision.sessionId, { expectedOrigin })
          : await this.engine.actRef!(pageId, { ref: submitRef, action: 'click', confirmed: true });
      } catch (err) {
        if (err instanceof Error && /^Refused checkout submit:/i.test(err.message)) {
          return {
            status: 'refused',
            evaluatedBy: 'deterministic',
            reason: scrub(err.message),
          };
        }
        throw err;
      }
      if (!act.ok) {
        const safeUrl = act.url ? scrub(act.url) : undefined;
        const safeTitle = act.title ? scrub(act.title) : undefined;
        return {
          status: 'failed',
          evaluatedBy: 'deterministic',
          ...(safeUrl ? { url: safeUrl } : {}),
          ...(safeTitle ? { title: safeTitle } : {}),
          reason: act.detail ? scrub(act.detail) : 'Submit click action failed',
        };
      }
      const postSnap = this.engine.observeCheckoutSnapshot
        ? await this.engine.observeCheckoutSnapshot(pageId, decision.sessionId)
        : (this.engine.snapshotControls ? await this.engine.snapshotControls(pageId) : null);
      const scrubbedTitle = scrub(postSnap?.title ?? act.title ?? '');
      const scrubbedText = scrub(postSnap?.textExcerpt ?? act.detail ?? '');
      const rawResultUrl = postSnap?.url ?? act.url ?? this.engine.getPageUrl(pageId);
      const resultUrl = rawResultUrl ? scrub(rawResultUrl) : undefined;

      const port = this.judgmentPort?.();
      if (port) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new DOMException('Order confirmation classification timed out', 'TimeoutError')), 15_000);
        unrefTimer(timer);
        try {
          const run = await confirmationBattery.run(
            port,
            { title: scrubbedTitle, text: scrubbedText.slice(0, 2_000) },
            { site: 'mod-payments.confirmation', signal: controller.signal },
          );
          if (run.readings.outcome.outcome === 'act') {
            const choice = run.readings.outcome.choice;
            run.recordAction(`order:${choice}`);
            return {
              status: choice,
              evaluatedBy: 'system-one',
              url: resultUrl,
              title: scrubbedTitle,
              reason: `Post-submit page classified as "${choice}".`,
            };
          }
        } catch { /* fall through to deterministic classification */ } finally {
          clearTimeout(timer);
        }
      }

      const cleanTitleLower = stripInvisibleFormatChars(scrubbedTitle).toLowerCase();
      const combined = stripInvisibleFormatChars(`${scrubbedTitle}\n${scrubbedText}`).toLowerCase();
      // Strip passive reCAPTCHA/hCaptcha/3DS legal footers ("Protected by reCAPTCHA...", "uses 3D Secure")
      // and conditional support boilerplate ("if your card is declined, contact support") before evaluating
      // active failure or 3DS/OTP verification cues so a draft `Order #...` on a failure/challenge page
      // can never be misclassified as `'confirmed'`.
      const combinedWithoutPassiveDisclosures = combined.replace(
        /\b(?:protected|secured)\s+by\s+(?:re|h)?captcha\b|\b(?:re|h)?captcha[\s.,:;·—–-]*(?:privacy|terms|and\s+the\s+google)\b|\buses\s+(?:(?:re|h)?captcha|3-?d\s*secure)\b/gi,
        ' ',
      );
      const combinedWithoutHelpDisclosures = combinedWithoutPassiveDisclosures.replace(
        /\b(?:if|in\s+case)\s+(?:your\s+)?(?:card|payment|order|transaction)?\s*(?:is|was|gets|were)?\s*(?:declined|rejected|failed|fails|unsuccessful)[^.!?\n]*/gi,
        ' ',
      );
      const hasNegatedConfirmation = /\b(?:not|never|unable\s+to\s+be)\s+(?:confirmed|placed|completed)\b/.test(combined);
      const hasFailureOrVerifyTitle = /\b(?:payment\s+failed|declined|card\s+rejected|verify\s+purchase|3-?d\s*secure|security\s+verification)\b/.test(cleanTitleLower);
      const hasActiveVerificationChallenge = /3-?d\s*secure|verify\s+(?:your\s+)?(?:purchase|identity|payment|card)|enter\s+(?:the\s+)?(?:\d-digit|verification|security|one-time)\s*code|one-time\s+(?:code|passcode|password)|\botp\b|captcha/.test(
        combinedWithoutPassiveDisclosures,
      );
      const hasActivePaymentFailure = /\b(?:declined|payment\s+failed|could\s+not\s+be\s+processed|card\s+rejected|insufficient\s+funds)\b/.test(
        combinedWithoutHelpDisclosures,
      );
      const hasStrongConfirmation =
        !hasNegatedConfirmation
        && !hasFailureOrVerifyTitle
        && !hasActiveVerificationChallenge
        && !hasActivePaymentFailure
        && /thank\s+you\s+for\s+your\s+order|order\s+confirmed|your\s+order\s+(?:is|has\s+been)\s+(?:confirmed|placed|received)|receipt\s+emailed|purchase\s+complete/.test(combined);
      if (hasStrongConfirmation) {
        return { status: 'confirmed', evaluatedBy: 'deterministic', url: resultUrl, title: scrubbedTitle, reason: 'Order confirmation detected on merchant page.' };
      }
      if (hasActiveVerificationChallenge) {
        return { status: 'verification_required', evaluatedBy: 'deterministic', url: resultUrl, title: scrubbedTitle, reason: 'Bank/3DS or verification challenge detected.' };
      }
      if (hasActivePaymentFailure) {
        return { status: 'failed', evaluatedBy: 'deterministic', url: resultUrl, title: scrubbedTitle, reason: 'Merchant reported payment failure or decline.' };
      }
      const hasOrderRefConfirmation =
        !hasNegatedConfirmation
        && !hasFailureOrVerifyTitle
        && /order\s*(?:#|number)\s*[:#]?\s*[a-z0-9-]{2,}/.test(combined);
      if (hasOrderRefConfirmation) {
        return { status: 'confirmed', evaluatedBy: 'deterministic', url: resultUrl, title: scrubbedTitle, reason: 'Order confirmation detected on merchant page.' };
      }
      return { status: 'unclear', evaluatedBy: 'deterministic', url: resultUrl, title: scrubbedTitle, reason: 'Post-submit outcome could not be confirmed automatically.' };
    } finally {
      // Clear ephemeral CVV immediately after submission attempt
      this.cardStore.clearEphemeralSecurityCode(sessionId, decision.profileId);
    }
  }
}
