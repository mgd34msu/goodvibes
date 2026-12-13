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
  extractMonetaryMinorValues,
  formatMinorUnits,
  hasForeignCurrencyAmount,
  hasUnparseableMonetaryToken,
} from './money.ts';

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
 * - Guaranteed ephemeral CVV cleanup & redactor disarm on completion or refusal.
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
  }): Promise<FillCardResult> {
    return fillCard({
      engine: this.engine,
      redactor: this.redactor,
      cardStore: this.cardStore,
      decision: params.decision,
      sessionId: params.sessionId,
      pageId: params.pageId,
      selectors: params.selectors,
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
    const combined = `${snap.title}\n${snap.textExcerpt}`;

    // Extract explicitly labeled payable grand/order totals (full lines; never truncating at `;`,
    // excluding pure non-payable subtotal/savings lines while still scanning lines that contain
    // both a non-payable cue and a payable total label from the earliest non-overlapping payable
    // total label onward).
    const nonPayableLineRe =
      /\b(?:sub[\s-]?total|item\s+total|cart\s+total|bag\s+total|product\s+total|merchandise\s+total|goods\s+total|shipping\s+total|tax\s+total)\b|\btotal\s+(?:savings?|discounts?|items?|weight|quantity|qty|tax|shipping|before)\b/i;
    const standaloneBreakdownLineRe =
      /\b(?:tax(?:es)?|estimated\s+tax|sales\s+tax|vat|gst|shipping|delivery|handling|fee|fees|surcharge|discount|promo(?:tion)?|coupon|savings?|tip|gratuity|sub[\s-]?total)\b/i;
    const nonPayableSpanRe =
      /\b(?:sub[\s-]?total|item\s+total|cart\s+total|bag\s+total|product\s+total|merchandise\s+total|goods\s+total|shipping\s+total|tax\s+total)\b|\btotal\s+(?:savings?|discounts?|items?|weight|quantity|qty|tax|shipping|before)\b/gi;
    const strongPayableTotalRe =
      /\b(?:order\s+total|grand\s+total|total\s+due|amount\s+due|total\s+to\s+pay|final\s+total|balance\s+due|you\s+pay|pay\s+now|final\s+charge|total\s+charge|estimated\s+total)\b/gi;
    const standaloneTotalRe = /\btotal\b/gi;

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

    const lines = combined.split(/\r?\n/);
    const labeledTotals: number[] = [];
    let sawForeignCurrencyOnTotalLine = false;
    let sawUnparseableTotalLine = false;
    let sawHeaderOnlyTotalLookahead = false;
    let labeledTotalMismatch: number | undefined;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!.trim();
      if (!line) continue;
      const payableAnchor = findPayableTotalAnchor(line);
      if (payableAnchor === null) continue;
      const hasNonPayable = nonPayableLineRe.test(line);

      const candidateLine = hasNonPayable ? line.slice(payableAnchor) : line;
      let candidate = candidateLine;
      if (!/\d/.test(candidate)) {
        sawHeaderOnlyTotalLookahead = true;
        let added = 0;
        for (let j = i + 1; j < lines.length && added < 2 && !/\d/.test(candidate); j += 1) {
          const next = lines[j]!.trim();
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
      } else if (/\d/.test(candidate) || /\p{Sc}/u.test(candidate)) {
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
      if (sawHeaderOnlyTotalLookahead) {
        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (!trimmed) continue;
          const isBreakdown = nonPayableLineRe.test(trimmed) || standaloneBreakdownLineRe.test(trimmed);
          const anchor = isBreakdown ? findPayableTotalAnchor(trimmed) : 0;
          if (isBreakdown && anchor === null) continue;
          const segment = isBreakdown && anchor !== null ? trimmed.slice(anchor) : trimmed;
          if (hasForeignCurrencyAmount(segment, params.decision.currency)) {
            return {
              ok: false,
              reason: `Checkout currency mismatch: page displays a different currency alongside header-only total lookahead (expected ${params.decision.currency} ${expectedFormatted})`,
              textExcerpt: snap.textExcerpt,
            };
          }
          if (hasUnparseableMonetaryToken(segment, params.decision.currency, { currencyMarkedOnly: true })) {
            return {
              ok: false,
              reason: `Checkout page contained an unparseable or ambiguous monetary amount alongside header-only total lookahead for ${params.decision.currency} (expected ${expectedFormatted})`,
              textExcerpt: snap.textExcerpt,
            };
          }
          const pageVals = extractMonetaryMinorValues(segment, params.decision.currency);
          const higher = pageVals.find((v) => v > expectedMinor);
          if (higher !== undefined) {
            return {
              ok: false,
              reason: `Checkout total mismatch: page displays ${formatMinorUnits(higher, params.decision.currency)} alongside header-only total lookahead, expected approved total ${expectedFormatted}`,
              textExcerpt: snap.textExcerpt,
            };
          }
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

    // Fallback when page has no explicit "Total:" label: fail closed if any foreign currency
    // amount appears anywhere on the page, require a boundary-checked whole monetary token
    // (never a substring of a larger amount like "12.99" inside "$1,212.99"), and refuse if a larger
    // total-like amount appears after subtotal/fee cues.
    if (hasForeignCurrencyAmount(combined, params.decision.currency)) {
      return {
        ok: false,
        reason: `Checkout currency mismatch: page displays a different currency than approved ${params.decision.currency} (${expectedFormatted})`,
        textExcerpt: snap.textExcerpt,
      };
    }
    if (hasUnparseableMonetaryToken(combined, params.decision.currency, { currencyMarkedOnly: true })) {
      return {
        ok: false,
        reason: `Checkout page contained an unparseable or ambiguous monetary amount for ${params.decision.currency} (expected ${expectedFormatted})`,
        textExcerpt: snap.textExcerpt,
      };
    }
    const allAmounts = extractMonetaryMinorValues(combined, params.decision.currency);
    if (!allAmounts.includes(expectedMinor)) {
      return {
        ok: false,
        reason: `Approved total ${expectedFormatted} is not visibly shown as a whole amount on the checkout page before submission`,
        textExcerpt: snap.textExcerpt,
      };
    }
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
    if ((params.requireLiveCardFilled ?? true) && !this.redactor.hasLiveMaterial(sessionId, pageId)) {
      return { status: 'refused', evaluatedBy: 'deterministic', reason: 'Card material was not armed on this checkout page prior to submission.' };
    }

    const termsCheck = await this.pageShowsApprovedTerms({ pageId, decision });
    if (!termsCheck.ok) {
      return { status: 'refused', evaluatedBy: 'deterministic', reason: termsCheck.reason };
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
        try {
          const run = await confirmationBattery.run(
            port,
            { title: scrubbedTitle, text: scrubbedText.slice(0, 2_000) },
            { site: 'mod-payments.confirmation' },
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
        } catch { /* fall through to deterministic classification */ }
      }

      const combined = `${scrubbedTitle}\n${scrubbedText}`.toLowerCase();
      if (/3-?d\s*secure|verify\s+purchase|enter\s+the\s+\d-digit|one-time\s+code|otp|captcha/.test(combined)) {
        return { status: 'verification_required', evaluatedBy: 'deterministic', url: resultUrl, title: scrubbedTitle, reason: 'Bank/3DS or verification challenge detected.' };
      }
      if (/declined|payment\s+failed|could\s+not\s+be\s+processed|card\s+rejected|insufficient\s+funds/.test(combined)) {
        return { status: 'failed', evaluatedBy: 'deterministic', url: resultUrl, title: scrubbedTitle, reason: 'Merchant reported payment failure or decline.' };
      }
      if (/thank\s+you\s+for\s+your\s+order|order\s*(#|number|confirmed)|receipt\s+emailed|purchase\s+complete/.test(combined)) {
        return { status: 'confirmed', evaluatedBy: 'deterministic', url: resultUrl, title: scrubbedTitle, reason: 'Order confirmation detected on merchant page.' };
      }
      return { status: 'unclear', evaluatedBy: 'deterministic', url: resultUrl, title: scrubbedTitle, reason: 'Post-submit outcome could not be confirmed automatically.' };
    } finally {
      // Clear ephemeral CVV immediately after submission attempt
      this.cardStore.clearEphemeralSecurityCode(sessionId, decision.profileId);
    }
  }
}
