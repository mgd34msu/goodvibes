import { CALL_LIMIT_MS, withCallLimit, type JudgmentPort } from '@goodvibes/judgment';
import { redactPaymentCards } from '@goodvibes/redaction';
import { confirmationBattery, orderListBattery } from './batteries.ts';
import type { CardMaterialStore } from './card-material.ts';
import type { CardFieldGuard } from './card-redaction.ts';
import {
  fillCard,
  parseHttpsUrlWithoutUserinfo,
  receiverAt,
  registrableDomain,
  type ApprovedCheckoutDecision,
  type BankStep,
  type ButtonKind,
  type CardFieldSelectors,
  type CheckoutAsk,
  type CheckoutBrowserEngine,
  type CheckoutFrame,
  type CheckoutFrames,
  type FillCardResult,
} from './fill-card.ts';
import { formatMinorUnits } from './money.ts';
import type { BankCheck } from './bank-checks.ts';
import type { BankReading } from './bank-page.ts';
import { ORDER_IS_MISSING, type OrderListReading } from './order-list-page.ts';
import {
  ORDER_OUTCOMES,
  findAgain,
  shownPage,
  waitForOrderAnswer,
  wholeText,
  type BankPlace,
  type Beside,
  type OrderAnswer,
  type OrderAnswerTiming,
  type PageBefore,
  type SeenStranger,
  type SentOrder,
  type ShownPage,
  type StrangerPlace,
} from './order-result.ts';
import type { OrderReading } from './order-answer-page.ts';
import { findNextStep, type Press, type StepPage } from './checkout-next-step.ts';
import { asksOfFrames, placeAtBank, placeOfButton, placesIn, readTotal } from './order-frames.ts';
import { readPage } from './page-reading.ts';
import { isServicePage, sayPageRefused, siteOf } from './payment-services.ts';
import type { TermsReading } from './terms-check.ts';
import { firstChars } from '@goodvibes/contracts';
import type { PurchaseWindowRecord } from './checkout-flow.ts';

type SentPurchase = Pick<PurchaseWindowRecord, 'merchantDomain' | 'summary' | 'totalMinor' | 'currency' | 'createdAt'>;

export interface SubmitOrderResult {
  /** `next_page`: the button sent no order but led on to the next step of the payment. */
  readonly status: 'confirmed' | 'failed' | 'verification_required' | 'unclear' | 'refused' | 'next_page';
  readonly evaluatedBy: 'deterministic' | 'system-one';
  readonly url?: string | undefined;
  readonly title?: string | undefined;
  /** The page on which it goes on. */
  readonly pageId?: string | undefined;
  readonly reason: string;
  /** What the page of the bank shows, or that of somebody else who may be the bank. */
  readonly bankShows?: string | undefined;
  /** With `verification_required`: where the bank asks, and since when. For the purchase, not for the agent. */
  readonly bank?: (BankCheck & { readonly since: number }) | undefined;
  /** With `unclear`: the order as it was sent, since the bank can still ask. For the purchase as well. */
  readonly sent?: SentOrder | undefined;
}

type Purchase = Pick<PurchaseWindowRecord, 'merchantDomain' | 'totalMinor' | 'currency'>;

/** What is to be done at the bank. Whether the user wrote what is typed is looked at before. */
export type BankAnswer = Omit<BankStep, 'url'> & { readonly pageId: string };

export interface TermsCheck {
  readonly ok: boolean;
  readonly reason: string;
  readonly textExcerpt?: string | undefined;
  /** The origin of the page, or of the frame that the order button lies in. */
  readonly origin?: string | undefined;
  readonly url?: string | undefined;
  readonly title?: string | undefined;
  readonly frame?: CheckoutFrame | undefined;
  /** What was shown before the order, so that the answer to it can be told from that. */
  readonly before?: PageBefore & { readonly asks: readonly CheckoutAsk[] } | undefined;
  /** The page does not show the approved total. */
  readonly isAboutTotal?: boolean | undefined;
  /** The fields that the card was filled into are empty again. */
  readonly isCardGone?: boolean | undefined;
}

interface PayPage extends ShownPage {
  readonly isShop: boolean;
  /** It speaks of a payment, as a payment service does. With a payment link that is the shop's page as well. */
  readonly isService: boolean;
}

/** An order that was sent stays sent: when its answer can't be read, what became of it is unclear. */
const readAnswer = (title: string, text: string, isService?: boolean): Promise<OrderReading | null> => readPage('readOrderAnswer', title, text, isService).catch(() => null);

const besideOf = ({ places, strangers = [] }: Pick<Beside, 'places' | 'strangers'>): Pick<PageBefore, 'elsewhere' | 'strangers'> => ({ elsewhere: places, strangers });

/** What is quoted of a page of a stranger. */
const SHOWN_CHARS = 1_000;

/**
 * Browser checkout automation driver.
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
   * Whether the page is the shop's and shows the approved total, and with `submitRef` whether the order can be sent with
   * that button.
   */
  async pageShowsApprovedTerms(params: {
    readonly pageId: string;
    readonly decision: ApprovedCheckoutDecision;
    readonly submitRef?: string | undefined;
  }): Promise<TermsCheck> {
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
    const { approvedDomain, sessionId } = params.decision;
    const onPage = receiverAt(this.engine, params.pageId, sessionId, url, approvedDomain);
    if ('refused' in onPage) return { ok: false, reason: sayPageRefused(onPage, approvedDomain) };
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
    const inSnapshot = receiverAt(this.engine, params.pageId, sessionId, snap.url, approvedDomain);
    if ('refused' in inSnapshot) return { ok: false, reason: sayPageRefused(inSnapshot, approvedDomain) };
    const { textExcerpt, title, frameTexts, asks = [] } = snap;
    const { approvedTotalMinor: totalMinor, currency } = params.decision;
    const { submitRef } = params;
    const read = await this.readFrames(params.pageId, sessionId);
    const readTerms = (shownTitle: string, text: string): Promise<TermsReading> =>
      readPage('readApprovedTerms', { title: shownTitle, text, totalMinor, currency, shop: approvedDomain });
    const compareTotal = async (): Promise<TermsReading> => {
      const here = await readTotal({
        page: { title, text: textExcerpt, frameTexts },
        frames: read.frames.filter(({ holdsCard, refs }) => holdsCard || (submitRef !== undefined && refs.includes(submitRef))),
        shopDomain: approvedDomain,
        approved: formatMinorUnits(totalMinor, currency),
        readTerms,
      });
      if (here.ok || !here.hasNoTotal) return here;
      // The window of a payment service can leave the total to the page that opened it.
      for (const id of this.pagesLeadingTo(params.pageId, sessionId, approvedDomain)) {
        const page = await this.readPayPage(id, sessionId, approvedDomain);
        const there = 'text' in page ? await readTerms(page.title, page.text) : here;
        if (!there.hasNoTotal) return there;
      }
      return here;
    };
    const { ok, reason } = await compareTotal()
      .catch((err: Error) => ({ ok: false, reason: `The checkout page could not be checked: ${err.message}` }));
    if (!ok) return { ok, reason, textExcerpt, isAboutTotal: true };
    const button = submitRef === undefined
      ? {}
      : placeOfButton(submitRef, this.engine.frameOfControl?.(params.pageId, submitRef), read, approvedDomain, this.isCardIn(params.decision, params.pageId));
    if ('refused' in button) return { ok: false, reason: button.refused, textExcerpt, isCardGone: button.isCardGone };
    const { frame } = button;
    return {
      ok,
      reason,
      textExcerpt,
      origin: frame ? new URL(frame.url).origin : verifiedOrigin,
      url: snap.url,
      title,
      before: {
        url: snap.url,
        title,
        text: wholeText(snap),
        asks: [...asks, ...asksOfFrames(read.frames)],
        ...besideOf(placesIn(params.pageId, read.frames, approvedDomain)),
      },
      frame,
    };
  }

  /**
   * The open pages that led to a window of a payment service, each with the next one before it. When the payment is done
   * the window often closes itself, and the page that opened it goes on.
   */
  pagesLeadingTo(pageId: string, sessionId: string, shopDomain: string): readonly string[] {
    const pages: string[] = [];
    let id = this.engine.originOfPage?.(pageId, sessionId).openedBy;
    while (id !== undefined && !pages.includes(id)) {
      const url = this.engine.getPageUrl(id);
      if (url === undefined || 'refused' in receiverAt(this.engine, id, sessionId, url, shopDomain)) break;
      pages.push(id);
      id = this.engine.originOfPage?.(id, sessionId).openedBy;
    }
    return pages;
  }

  private isStranger(pageId: string, sessionId: string, url: string, shopDomain: string): boolean {
    return 'refused' in receiverAt(this.engine, pageId, sessionId, url, shopDomain);
  }

  /** The open windows that pages have brought up, and those that came out of these. */
  private windowsFrom(pages: readonly string[], sessionId: string): readonly { readonly pageId: string; readonly url: string }[] {
    const open = this.engine.list?.(sessionId) ?? [];
    const found: { readonly pageId: string; readonly url: string }[] = [];
    const known = new Set(pages);
    for (let last = -1; last !== found.length;) {
      last = found.length;
      for (const page of open) {
        const openedBy = known.has(page.pageId) ? undefined : this.engine.originOfPage?.(page.pageId, sessionId).openedBy;
        if (openedBy === undefined || !known.has(openedBy)) continue;
        known.add(page.pageId);
        found.push(page);
      }
    }
    return found;
  }

  /** The open windows of the shop and of payment services that a page has brought up. */
  windowsOpenedBy(pages: readonly string[], sessionId: string, shopDomain: string): readonly string[] {
    return this.windowsFrom(pages, sessionId).filter(({ pageId, url }) => !this.isStranger(pageId, sessionId, url, shopDomain)).map(({ pageId }) => pageId);
  }

  /**
   * What stands beside the page a button was pressed on: its frames, and the pages that led to it or that it opened, with
   * theirs. With the press, also where the checkout goes on after it if it sent no order.
   */
  private async lookBeside(
    { pageId, sessionId, shopDomain, ledBy }: { readonly pageId: string; readonly sessionId: string; readonly shopDomain: string; readonly ledBy: readonly string[] },
    press?: Press,
    shown?: ShownPage,
  ): Promise<Beside> {
    const opened = this.windowsFrom([pageId, ...ledBy], sessionId).map((window) => window.pageId);
    const looked = await Promise.all([pageId, ...ledBy, ...opened].filter((id) => this.engine.getPageUrl(id) !== undefined).map(async (id) => {
      const { frames } = await this.readFrames(id, sessionId);
      const page = id === pageId ? shown : await this.lookAt(id, sessionId).catch(() => undefined);
      const isStranger = page !== undefined && this.isStranger(id, sessionId, page.url, shopDomain);
      const inFrames = placesIn(id, frames, shopDomain);
      const place = page && { id, pageId: id, url: page.url, title: page.title, text: page.text };
      return {
        id,
        // What the page itself says is read apart from this.
        places: [...(place && id !== pageId && !isStranger ? [{ ...place, isService: isServicePage(place.url) }] : []), ...inFrames.places],
        strangers: [...(place && isStranger ? [{ ...place, hasField: page.hasField }] : []), ...inFrames.strangers],
        steps: page && (id === pageId || !isStranger) ? [{ pageId: id, url: page.url, isEmpty: page.isEmpty, asks: [...page.asks, ...asksOfFrames(frames)] }] : [],
      };
    }));
    const stepsOf = (ids: readonly string[]): readonly StepPage[] => looked.flatMap(({ id, steps }) => (ids.includes(id) ? steps : []));
    const windows = stepsOf(opened);
    return {
      places: looked.flatMap(({ places }) => places),
      strangers: looked.flatMap(({ strangers }) => strangers),
      opened: windows,
      next: press && findNextStep(press, {
        page: stepsOf([pageId])[0],
        opened: windows.filter((window) => !press.wereOpen.some(({ pageId: id, url }) => id === window.pageId && url === window.url)),
        ledBy: stepsOf(ledBy),
      }),
    };
  }

  private async readFrames(pageId: string, sessionId: string): Promise<CheckoutFrames> {
    const none = { frames: [], isCardGone: false };
    return await this.engine.checkoutFrames?.(pageId, sessionId).catch(() => none) ?? none;
  }

  /** Whether a card is filled in for this purchase, on this page or on another one, or any card on this page. */
  private isCardIn({ sessionId, decisionId, profileId }: ApprovedCheckoutDecision, pageId: string): boolean {
    return this.redactor.hasLiveMaterial(sessionId, pageId)
      || (this.engine.list?.(sessionId) ?? []).some((page) => this.redactor.hasLiveCardForDecision?.(sessionId, page.pageId, decisionId, profileId));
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
    const isCardIn = this.isCardIn(decision, pageId);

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

    const termsCheck = await this.pageShowsApprovedTerms({ pageId, decision, submitRef });
    if (!termsCheck.ok) {
      if (termsCheck.isCardGone) this.redactor.clearFilledCardBinding?.(sessionId, pageId);
      return { status: 'refused', evaluatedBy: 'deterministic', reason: termsCheck.reason };
    }
    const shopDomain = decision.approvedDomain;
    const ledBy = this.pagesLeadingTo(pageId, sessionId, shopDomain);
    const from = { pageId, sessionId, shopDomain, ledBy };
    const before = termsCheck.before ?? { url: '', title: '', text: '', asks: [], elsewhere: [], strangers: [] };
    const windows = this.windowsFrom([pageId], sessionId).map((window) => window.pageId);
    const beside: Beside = ledBy.length > 0 || windows.length > 0 ? await this.lookBeside(from) : { places: before.elsewhere, strangers: before.strangers };
    const goesOn = isCardIn ? undefined : beside.opened?.find((page) => windows.includes(page.pageId) && isServicePage(page.url) && (page.isEmpty || page.asks.length > 0));
    if (goesOn) {
      return {
        status: 'refused',
        evaluatedBy: 'deterministic',
        reason: `The payment already goes on at ${siteOf(goesOn.url)}, on page "${goesOn.pageId}" that this one opened. Nothing was pressed. Look at that page with browser_snapshot and go on there, or leave it by its own link back to the shop.`,
      };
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

    const scrub = this.scrubber(sessionId, pageId);
    const known = [...(this.engine.list?.(sessionId) ?? []).map((page) => ({ id: page.pageId, url: page.url })), ...beside.places, ...beside.strangers ?? []]
      .map(({ id, url }) => ({ id, url }));

    let act: {
      readonly ok: boolean;
      readonly url?: string | undefined;
      readonly title?: string | undefined;
      readonly detail?: string | undefined;
      readonly kind?: ButtonKind | undefined;
    };
    try {
      act = this.engine.submitApprovedCheckoutRef
        ? await this.engine.submitApprovedCheckoutRef(pageId, submitRef, decision.sessionId, { expectedOrigin, frame: termsCheck.frame })
        : await this.engine.actRef!(pageId, { ref: submitRef, action: 'click' });
    } catch (err) {
      if (!(err instanceof Error && /^Refused checkout submit:/i.test(err.message))) throw err;
      // The frame can have been loaded anew at the last moment.
      const now = termsCheck.frame && placeOfButton(submitRef, termsCheck.frame, await this.readFrames(pageId, sessionId), shopDomain, isCardIn);
      const isCardGone = now !== undefined && 'refused' in now && now.isCardGone;
      if (isCardGone) this.redactor.clearFilledCardBinding?.(sessionId, pageId);
      return { status: 'refused', evaluatedBy: 'deterministic', reason: isCardGone ? now.refused : scrub(err.message) };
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
    const press: Press = {
      from: { pageId, url: before.url, asks: before.asks, isEmpty: false },
      wereOpen: beside.opened ?? [],
      kind: act.kind,
      isCardIn,
      isServiceAt: isServicePage,
    };
    // With the card in, it has to be the same purchase that a new button would order.
    const isSamePurchase = async (id: string): Promise<boolean> => (await this.pageShowsApprovedTerms({ pageId: id, decision }).catch(() => undefined))?.ok === true;
    return this.readOutcome({
      order: { pageId, ledBy, known, before: { url: before.url, title: before.title, text: before.text, ...besideOf(beside) } },
      sessionId,
      purchase: { merchantDomain: shopDomain, totalMinor: decision.approvedTotalMinor, currency: decision.currency },
      isCardIn,
      pressed: { press, url: act.url, title: act.title, isSamePurchase },
    });
  }

  /** What became of a purchase that the bank checks. */
  async readBankCheck(check: BankCheck, sessionId: string, purchase: Purchase): Promise<SubmitOrderResult> {
    return this.readOutcome({ order: check.order, sessionId, purchase, isCardIn: true, bank: { place: check.place, isAnswered: false } });
  }

  /** Whether the bank asks by now for an order whose answer left it open. Looks once. */
  async findBankCheck(order: SentOrder, sessionId: string, purchase: Purchase): Promise<SubmitOrderResult | undefined> {
    const own = await this.lookAt(order.pageId, sessionId).catch(() => undefined);
    const { strangers = [] } = await this.lookBeside({ pageId: order.pageId, sessionId, shopDomain: purchase.merchantDomain, ledBy: order.ledBy }, undefined, own);
    const asking = (await Promise.all(strangers.map(async (place) => ({ place, reading: await this.readBank(place, purchase) }))))
      .flatMap(({ place, reading }) => {
        const wasThere = order.before.strangers.some(({ id, url, text }) => id === place.id && url === place.url && text === place.text);
        return reading === 'asks' && !wasThere ? [place] : [];
      });
    const place = asking.find(({ hasField }) => hasField) ?? asking[0];
    return place && this.askedBy(place, order, Date.now(), this.scrubber(sessionId, order.pageId));
  }

  private readBank({ title = '', text, hasField }: StrangerPlace, { totalMinor, currency }: Purchase): Promise<BankReading | null> {
    return readPage('readBankPage', title, text, hasField, { totalMinor, currency }).catch(() => null);
  }

  private askedBy({ id, pageId, url, title = '', text }: StrangerPlace, order: SentOrder, since: number, scrub: (raw: string) => string, boxes = ''): SubmitOrderResult {
    return {
      status: 'verification_required',
      evaluatedBy: 'deterministic',
      url: scrub(url),
      title: scrub(title),
      pageId,
      bankShows: scrub(firstChars([boxes, text].filter(Boolean).join('\n'), SHOWN_CHARS)),
      reason: ORDER_OUTCOMES.verification_required,
      bank: { order, since, place: { id, pageId, url } },
    };
  }

  /**
   * Types, picks or presses what the bank asks for, and reads what comes of it. Only in a page or a frame that has come up
   * since the order was sent and isn't the shop's.
   */
  async answerBank(check: BankCheck, sessionId: string, purchase: Purchase, answer: BankAnswer, onTyped: () => void): Promise<SubmitOrderResult> {
    const { order } = check;
    const { pageId, ...step } = answer;
    const refuse = (reason: string): SubmitOrderResult => ({ status: 'refused', evaluatedBy: 'deterministic', reason });
    if (!this.engine.bankStep) return refuse('This browser can\'t type or press on a page of a bank.');
    const ownPages = [order.pageId, ...order.ledBy];
    if (!ownPages.includes(pageId) && !this.windowsFrom(ownPages, sessionId).some((window) => window.pageId === pageId)) {
      return refuse(`Page "${pageId}" is not the one the order was sent on, nor a window that came up from it, so nothing was typed or pressed.`);
    }
    const page = await this.lookAt(pageId, sessionId);
    if (!page) return refuse('The page can\'t be read.');
    const refs = [step.field, step.choice, step.button].flatMap((each) => each?.ref ?? []);
    const { frames } = await this.readFrames(pageId, sessionId);
    const found = placeAtBank({
      refs,
      page: { id: pageId, pageId, url: page.url },
      shopDomain: purchase.merchantDomain,
      frameOf: (ref) => this.engine.frameOfControl?.(pageId, ref),
      frames,
      known: order.known,
    });
    if ('refused' in found) return refuse(found.refused);
    const { place } = found;
    const from = { pageId: order.pageId, sessionId, shopDomain: purchase.merchantDomain, ledBy: order.ledBy };
    const own = pageId === order.pageId ? page : await this.lookAt(order.pageId, sessionId).catch(() => undefined);
    const beside = await this.lookBeside(from, undefined, own);
    const done = await this.engine.bankStep(pageId, sessionId, { ...step, url: place.url });
    if (done.isTyped) onTyped();
    const didAnything = done.isTyped || done.isChosen || done.isPressed;
    const problem = done.problem === undefined
      ? undefined
      : [...(done.isTyped ? ['It was typed.'] : []), ...(done.isChosen ? ['The choice was made.'] : []), done.problem, ...(step.button ? ['The button was not pressed.'] : [])].join(' ');
    if (!didAnything) return refuse(problem ?? 'Nothing was done.');
    const res = await this.readOutcome({
      order: { ...order, before: { url: own?.url ?? '', title: own?.title ?? '', text: own?.text ?? '', ...besideOf(beside) } },
      sessionId,
      purchase,
      isCardIn: true,
      bank: { place, isAnswered: problem === undefined },
    });
    return { ...res, ...(res.bank ? { bank: { ...res.bank, order } } : {}), ...(res.sent ? { sent: order } : {}), reason: problem === undefined ? res.reason : `${problem} ${res.reason}` };
  }

  /** Waits for the answer to an order that was sent, and reads it. */
  private async readOutcome({ order, sessionId, purchase, isCardIn, pressed, bank }: {
    readonly order: SentOrder;
    readonly sessionId: string;
    readonly purchase: Purchase;
    readonly isCardIn: boolean;
    /** The press that sent it, when that was just now. */
    readonly pressed?: {
      readonly press: Press;
      readonly url?: string | undefined;
      readonly title?: string | undefined;
      readonly isSamePurchase: (pageId: string) => Promise<boolean>;
    } | undefined;
    readonly bank?: { readonly place?: BankPlace | undefined; readonly isAnswered: boolean } | undefined;
  }): Promise<SubmitOrderResult> {
    const { pageId, ledBy } = order;
    const { merchantDomain, totalMinor, currency } = purchase;
    const scrub = this.scrubber(sessionId, pageId);
    const answer = await waitForOrderAnswer({
      engine: this.engine,
      sessionId,
      order,
      isCardIn,
      bank,
      readElsewhere: (shown) => this.lookBeside({ pageId, sessionId, shopDomain: merchantDomain, ledBy }, pressed?.press, shown),
      isServiceAt: isServicePage,
      isStrangerAt: (url) => this.isStranger(pageId, sessionId, url, merchantDomain),
      readAnswer,
      readBank: (place) => this.readBank(place, purchase),
      belongsToOrder: (question) => readPage('belongsToApprovedOrder', question, totalMinor, currency).catch(() => false),
      scrub,
      modelReads: this.judgmentPort?.() !== undefined,
      timing: this.answerTiming,
    });
    const title = answer.title || scrub(pressed?.title ?? '');
    const rawResultUrl = answer.url ?? pressed?.url ?? this.engine.getPageUrl(pageId);
    const url = rawResultUrl ? scrub(rawResultUrl) : undefined;

    const elsewhere = answer.elsewhere ?? [];
    const strangers = answer.strangers ?? [];
    const asking = strangers.filter(({ reading }) => reading === 'asks');
    const known = bank?.place && findAgain(strangers, bank.place);
    const isWaiting = known !== undefined && known.reading !== 'gaveUp' && known.reading !== 'done';
    const asksIn = asking.find(({ place }) => place.hasField) ?? asking[0] ?? (isWaiting ? known : undefined);
    const atBank = (seen: SeenStranger | undefined): SubmitOrderResult => {
      const since = answer.askedAt ?? Date.now();
      return seen
        ? this.askedBy(seen.place, order, since, scrub, answer.boxes)
        : { status: 'verification_required', evaluatedBy: 'deterministic', url, title, reason: ORDER_OUTCOMES.verification_required, bank: { order, since } };
    };
    if (!answer.text && elsewhere.length === 0 && !asksIn && answer.refusedQuestion !== undefined) {
      return {
        status: 'refused',
        evaluatedBy: 'deterministic',
        url,
        title,
        reason: `The shop asked "${firstChars(answer.refusedQuestion, 300)}". That is not part of the approved purchase, so it was answered with Cancel.`,
      };
    }
    // What shows the outcome by its wording comes first, and the page before what stands beside it.
    const isBanks = asksIn?.place.id === pageId || known?.place.id === pageId;
    const onPage = { url, title, text: isBanks ? '' : answer.text, reading: answer.reading };
    const inOthers = elsewhere.map(({ place, text, reading }) => (place.title === undefined
      ? { url, title, text, reading }
      : { url: scrub(place.url), title: scrub(place.title), text, reading }));
    const said = [onPage, ...inOthers].sort((a, b) => Number(b.reading !== undefined) - Number(a.reading !== undefined));
    const { next } = answer;
    const nextPage: SubmitOrderResult | undefined = next && {
      status: 'next_page',
      evaluatedBy: 'deterministic',
      url: scrub(next.url),
      pageId: next.pageId,
      reason: `Nothing was ordered yet. The payment goes on at ${siteOf(next.url)}.`,
    };
    if (nextPage && next?.isSure && !isCardIn && !said.some(({ reading }) => reading?.status === 'confirmed')) return nextPage;
    for (const each of said) {
      const res = await this.judgeAnswer(each);
      // Before the card is in, a code that a page asks for belongs to its sign-in.
      if (res.status === 'unclear' || (nextPage && !isCardIn && res.status === 'verification_required')) continue;
      if (res.status !== 'verification_required') return res;
      return { ...atBank(asksIn ?? strangers.find(({ place, text }) => text && place.id === pageId)), evaluatedBy: res.evaluatedBy };
    }
    if (asksIn) return atBank(asksIn);
    if (nextPage && next && (!isCardIn || await pressed?.isSamePurchase(next.pageId))) return nextPage;
    // What a stranger shows without the words of a bank can still be one, in a language that isn't known here.
    const others = strangers.filter(({ text, reading }) => text && reading === undefined);
    for (const seen of others) {
      if ((await this.judgeAnswer({ title: scrub(seen.place.title ?? ''), text: scrub(seen.text) })).status === 'verification_required') return atBank(seen);
    }
    const unclear = { status: 'unclear', evaluatedBy: 'deterministic', url, title, sent: order } as const;
    const hostOf = (each: string): string => new URL(each).hostname;
    if (bank?.place && !known) return { ...unclear, reason: `The page of the bank at ${hostOf(bank.place.url)} is gone. ${ORDER_OUTCOMES.unclear}` };
    const ofBank = known ?? others[0];
    return ofBank
      ? { ...unclear, reason: `${ORDER_OUTCOMES.unclear} In bankShows is what ${hostOf(ofBank.place.url)} shows.`, bankShows: scrub(firstChars(ofBank.place.text, SHOWN_CHARS)) }
      : { ...unclear, reason: ORDER_OUTCOMES.unclear };
  }

  /**
   * Whether an order that was sent has gone through by now, by what a page of the shop or of its payment service shows.
   * `isAnswer` when it is the page the order is answered on. Any other one, such as the list of orders, may speak of
   * another order.
   */
  async readOrderPage(pageId: string, sessionId: string, purchase: SentPurchase, isAnswer: boolean): Promise<SubmitOrderResult> {
    const page = await this.readPayPage(pageId, sessionId, purchase.merchantDomain);
    if ('problem' in page) return { status: 'unclear', evaluatedBy: 'deterministic', reason: page.problem };
    const { url, title, text } = page;
    const res = await this.judgeAnswer({ url, title, text, reading: await readAnswer(title, text, page.isService) ?? undefined });
    const isAboutThisOrder = isAnswer
      || (res.status !== 'failed' && await readPage('showsAmount', `${title}\n${text}`, purchase.totalMinor, purchase.currency).catch(() => false));
    return isAboutThisOrder ? res : { ...res, status: 'unclear', reason: 'The page does not show for certain what became of this order.' };
  }

  /** Whether the shop's list of orders lacks an order that was sent, so that the shop did not take it. */
  async readOrderList(pageId: string, sessionId: string, purchase: SentPurchase): Promise<OrderListReading> {
    const page = await this.readPayPage(pageId, sessionId, purchase.merchantDomain);
    if ('problem' in page) return { isMissing: false, reason: page.problem };
    if (!page.isShop) return { isMissing: false, reason: `The page is at ${registrableDomain(page.url)}, not at the shop.` };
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
    return readPage('readOrderList', page, totalMinor, currency, createdAt)
      .catch((err: Error) => ({ isMissing: false, reason: `The page could not be read: ${err.message}` }));
  }

  /** Reads a page of the shop, or one of a payment service that the shop led to. */
  private async readPayPage(pageId: string, sessionId: string, shopDomain: string): Promise<PayPage | { readonly problem: string }> {
    const page = await this.lookAt(pageId, sessionId);
    if (!page) return { problem: 'The page can\'t be read.' };
    const domain = registrableDomain(page.url);
    const isShop = domain !== '' && domain === registrableDomain(shopDomain);
    if (!isShop && this.isStranger(pageId, sessionId, page.url, shopDomain)) return { problem: `The page is at ${domain || 'an unknown address'}, not at the shop.` };
    return { ...page, url: this.scrubber(sessionId, pageId)(page.url), isShop, isService: isServicePage(page.url) };
  }

  private scrubber(sessionId: string, pageId: string): (raw: string) => string {
    return (raw) => this.redactor.redact(redactPaymentCards(raw), sessionId, pageId);
  }

  /** A page as it is now, with its texts cleaned of the card. */
  private async lookAt(pageId: string, sessionId: string): Promise<ShownPage | undefined> {
    this.engine.assertPageOwnedBySession?.(pageId, sessionId);
    const snap = this.engine.observeCheckoutSnapshot
      ? await this.engine.observeCheckoutSnapshot(pageId, sessionId)
      : await this.engine.snapshotControls?.(pageId);
    if (!snap) return undefined;
    const scrub = this.scrubber(sessionId, pageId);
    const page = shownPage(snap);
    return { ...page, title: scrub(page.title), text: scrub(page.text) };
  }

  /** Asks the decision model, if one is set. When it doesn't answer, the wording decides. */
  private async decide<T>(ask: (port: JudgmentPort, signal: AbortSignal) => Promise<T | undefined>): Promise<T | undefined> {
    const port = this.judgmentPort?.();
    if (!port) return undefined;
    try {
      return await withCallLimit(port, CALL_LIMIT_MS, undefined, (signal) => ask(port, signal));
    } catch {
      return undefined;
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
