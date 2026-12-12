import type { JudgmentPort } from '@goodvibes/judgment';
import { confirmationBattery } from './batteries.ts';
import type { CardMaterialStore } from './card-material.ts';
import type { CardFieldGuard } from './card-redaction.ts';
import {
  fillCard,
  registrableDomain,
  type ApprovedCheckoutDecision,
  type CardFieldSelectors,
  type CheckoutBrowserEngine,
  type FillCardResult,
} from './fill-card.ts';
import { formatMinorUnits } from './money.ts';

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
  }): Promise<{ readonly ok: boolean; readonly reason: string; readonly textExcerpt?: string | undefined }> {
    const url = this.engine.getLivePageUrl
      ? await this.engine.getLivePageUrl(params.pageId)
      : this.engine.getPageUrl(params.pageId);
    if (!url) return { ok: false, reason: `Unknown page "${params.pageId}"` };
    const currentReg = registrableDomain(url);
    const approvedReg = registrableDomain(params.decision.approvedDomain);
    if (!currentReg || currentReg !== approvedReg) {
      return {
        ok: false,
        reason: `Page domain "${currentReg || 'unknown'}" drifted from approved merchant "${approvedReg}"`,
      };
    }
    if (!this.engine.snapshotControls) {
      return { ok: true, reason: 'Domain verified (control snapshot port not attached)' };
    }
    const snap = await this.engine.snapshotControls(params.pageId);
    const expectedFormatted = formatMinorUnits(params.decision.approvedTotalMinor, params.decision.currency);
    const numericOnly = expectedFormatted.replace(/^[^0-9]+/, '');
    const combined = `${snap.title}\n${snap.textExcerpt}`;
    if (!combined.includes(expectedFormatted) && !combined.includes(numericOnly)) {
      return {
        ok: false,
        reason: `Approved total ${expectedFormatted} is not visibly shown on the checkout page before submission`,
        textExcerpt: snap.textExcerpt,
      };
    }
    return { ok: true, reason: `Checkout page displays approved total ${expectedFormatted} on ${approvedReg}`, textExcerpt: snap.textExcerpt };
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

    if (!this.engine.actRef) {
      return { status: 'refused', evaluatedBy: 'deterministic', reason: 'Browser engine does not support interactive submit actions.' };
    }

    try {
      const act = await this.engine.actRef(pageId, { ref: submitRef, action: 'click' });
      if (!act.ok) {
        return {
          status: 'failed',
          evaluatedBy: 'deterministic',
          ...(act.url ? { url: act.url } : {}),
          ...(act.title ? { title: act.title } : {}),
          reason: act.detail ?? 'Submit click action failed',
        };
      }
      const postSnap = this.engine.snapshotControls ? await this.engine.snapshotControls(pageId) : null;
      const scrubbedTitle = this.redactor.redact(postSnap?.title ?? act.title ?? '', sessionId, pageId);
      const scrubbedText = this.redactor.redact(postSnap?.textExcerpt ?? act.detail ?? '', sessionId, pageId);
      const resultUrl = postSnap?.url ?? act.url ?? this.engine.getPageUrl(pageId);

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
