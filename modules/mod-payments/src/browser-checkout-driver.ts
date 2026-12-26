import type { JudgmentPort } from '@goodvibes/judgment';
import { redactPaymentCards } from '@goodvibes/redaction';
import { confirmationBattery, orderListBattery } from './batteries.ts';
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
import { formatMinorUnits } from './money.ts';
import {
  ORDER_IS_MISSING,
  ORDER_OUTCOMES,
  waitForOrderAnswer,
  type OrderAnswer,
  type OrderAnswerTiming,
  type OrderListReading,
  type OrderReading,
} from './order-answer.ts';
import { readPage } from './page-reading.ts';
import { firstChars, unrefTimer } from '@goodvibes/contracts';
import type { PurchaseWindowRecord } from './checkout-flow.ts';

type SentPurchase = Pick<PurchaseWindowRecord, 'merchantDomain' | 'summary' | 'totalMinor' | 'currency' | 'createdAt'>;

export interface SubmitOrderResult {
  readonly status: 'confirmed' | 'failed' | 'verification_required' | 'unclear' | 'refused';
  readonly evaluatedBy: 'deterministic' | 'system-one';
  readonly url?: string | undefined;
  readonly title?: string | undefined;
  readonly reason: string;
}

/** An order that was sent stays sent: when its answer can't be read, what became of it is unclear. */
const readAnswer = (title: string, text: string): Promise<OrderReading | null> => readPage('readOrderAnswer', title, text).catch(() => null);

/**
 * Browser checkout automation driver lifted from v3 `platform/payments/browser-checkout-driver.ts`.
 * Couples to `mod-browser` ONLY through the structural `CheckoutBrowserEngine` port and enforces:
 * - Dual guard identity + armed check (`engine.cardFieldGuard() === redactor && redactor.hasLiveMaterial(sid, pid)`).
 * - Visible approved-terms verification (`pageShowsApprovedTerms`) before final submission.
 * - Post-submit outcome classification of what the shop shows in answer, on a new page or in the same one,
 *   via `confirmationBattery` (with deterministic fallback).
 * - `CardMaterialRedactor` stays armed on the open checkout tab until the tab closes or the session ends.
 */
export class BrowserCheckoutDriver {
  constructor(
    private readonly engine: CheckoutBrowserEngine,
    private readonly redactor: CardFieldGuard,
    private readonly cardStore: CardMaterialStore,
    private readonly judgmentPort?: () => JudgmentPort | undefined,
    private readonly answerTiming?: OrderAnswerTiming,
  ) {}

  async fillPaymentForm(params: {
    readonly decision: ApprovedCheckoutDecision;
    readonly sessionId: string;
    readonly pageId: string;
    readonly selectors: CardFieldSelectors;
    readonly cardName?: string | undefined;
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
      ...(params.cardName ? { cardName: params.cardName } : {}),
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
    readonly url?: string | undefined;
    readonly title?: string | undefined;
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
    const { textExcerpt, title } = snap;
    const { ok, reason } = await readPage('readApprovedTerms', {
      title,
      text: textExcerpt,
      totalMinor: params.decision.approvedTotalMinor,
      currency: params.decision.currency,
      shop: approvedReg,
    }).catch((err: Error) => ({ ok: false, reason: `The checkout page could not be checked: ${err.message}` }));
    return ok ? { ok, reason, textExcerpt, origin: verifiedOrigin, url: snap.url, title } : { ok, reason, textExcerpt };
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

    const scrub = (raw: string): string => this.redactor.redact(redactPaymentCards(raw), sessionId, pageId);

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
        reason: `The order button could not be pressed, so nothing was ordered.${act.detail ? ` ${scrub(act.detail)}` : ''}`,
      };
    }
    const answer = await waitForOrderAnswer({
      engine: this.engine,
      pageId,
      sessionId: decision.sessionId,
      before: { url: termsCheck.url ?? '', title: termsCheck.title ?? '', text: termsCheck.textExcerpt ?? '' },
      readAnswer,
      belongsToOrder: (question) => readPage('belongsToApprovedOrder', question, decision.approvedTotalMinor, decision.currency).catch(() => false),
      scrub,
      modelReads: this.judgmentPort?.() !== undefined,
      timing: this.answerTiming,
    });
    const title = answer.title || scrub(act.title ?? '');
    const rawResultUrl = answer.url ?? act.url ?? this.engine.getPageUrl(pageId);
    const url = rawResultUrl ? scrub(rawResultUrl) : undefined;

    if (!answer.text && answer.refusedQuestion !== undefined) {
      return {
        status: 'refused',
        evaluatedBy: 'deterministic',
        url,
        title,
        reason: `The shop asked "${firstChars(answer.refusedQuestion, 300)}". That is not part of the approved purchase, so it was answered with Cancel.`,
      };
    }
    return this.judgeAnswer({ ...answer, title, url });
  }

  /**
   * Whether an order that was sent has gone through by now, by what a page of the shop shows. `isAnswer` when it is the
   * page the shop answers the order on. Any other one, such as the list of orders, may speak of another order.
   */
  async readOrderPage(pageId: string, sessionId: string, purchase: SentPurchase, isAnswer: boolean): Promise<SubmitOrderResult> {
    const page = await this.readShopPage(pageId, sessionId, purchase.merchantDomain);
    if ('problem' in page) return { status: 'unclear', evaluatedBy: 'deterministic', reason: page.problem };
    const { url, title, text } = page;
    const res = await this.judgeAnswer({ url, title, text, reading: await readAnswer(title, text) ?? undefined });
    const isAboutThisOrder = isAnswer
      || (res.status !== 'failed' && await readPage('showsAmount', `${title}\n${text}`, purchase.totalMinor, purchase.currency).catch(() => false));
    return isAboutThisOrder ? res : { ...res, status: 'unclear', reason: 'The page does not show for certain what became of this order.' };
  }

  /** Whether the shop's list of orders lacks an order that was sent, so that the shop did not take it. */
  async readOrderList(pageId: string, sessionId: string, purchase: SentPurchase): Promise<OrderListReading> {
    const page = await this.readShopPage(pageId, sessionId, purchase.merchantDomain);
    if ('problem' in page) return { isMissing: false, reason: page.problem };
    const { summary, totalMinor, currency, createdAt } = purchase;
    const choice = await this.decide(async (port, signal) => {
      const run = await orderListBattery.run(
        port,
        {
          order: `${summary}, ${formatMinorUnits(totalMinor, currency)}, sent ${new Date(createdAt).toISOString().slice(0, 10)}`,
          title: page.title,
          text: firstChars(page.text, 6_000),
        },
        { site: 'mod-payments.orderList', signal },
      );
      if (run.readings.order.outcome !== 'act') return undefined;
      run.recordAction(`order:${run.readings.order.choice}`);
      return run.readings.order.choice;
    });
    if (choice === 'not_listed') return ORDER_IS_MISSING;
    if (choice === 'listed') return { isMissing: false, reason: 'The shop\'s list of orders has it.' };
    return readPage('readOrderList', page, totalMinor, currency)
      .catch((err: Error) => ({ isMissing: false, reason: `The page could not be read: ${err.message}` }));
  }

  private async readShopPage(pageId: string, sessionId: string, merchantDomain: string): Promise<{ readonly url: string; readonly title: string; readonly text: string } | { readonly problem: string }> {
    this.engine.assertPageOwnedBySession?.(pageId, sessionId);
    const snap = this.engine.observeCheckoutSnapshot
      ? await this.engine.observeCheckoutSnapshot(pageId, sessionId)
      : await this.engine.snapshotControls?.(pageId);
    if (!snap) return { problem: 'The page can\'t be read.' };
    const scrub = (raw: string): string => this.redactor.redact(redactPaymentCards(raw), sessionId, pageId);
    const domain = registrableDomain(snap.url);
    if (!domain || domain !== registrableDomain(merchantDomain)) return { problem: `The page is at ${domain || 'an unknown address'}, not at the shop.` };
    return { url: scrub(snap.url), title: scrub(snap.title), text: scrub(snap.textExcerpt) };
  }

  /** Asks the decision model, if one is set. When it doesn't answer, the wording decides. */
  private async decide<T>(ask: (port: JudgmentPort, signal: AbortSignal) => Promise<T | undefined>): Promise<T | undefined> {
    const port = this.judgmentPort?.();
    if (!port) return undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException('The decision model did not answer in time', 'TimeoutError')), 15_000);
    unrefTimer(timer);
    try {
      return await ask(port, controller.signal);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  private async judgeAnswer({ url, title, text, reading }: OrderAnswer): Promise<SubmitOrderResult> {
    // A page that shows nothing new has no answer to read; what it said before is about the time before the order.
    const choice = !text ? undefined : await this.decide(async (port, signal) => {
      const run = await confirmationBattery.run(port, { title, text: firstChars(text, 2_000) }, { site: 'mod-payments.confirmation', signal });
      if (run.readings.outcome.outcome !== 'act') return undefined;
      run.recordAction(`order:${run.readings.outcome.choice}`);
      return run.readings.outcome.choice;
    });
    const status = choice ?? reading?.status ?? 'unclear';
    return { status, evaluatedBy: choice ? 'system-one' : 'deterministic', url, title, reason: ORDER_OUTCOMES[status] };
  }
}
