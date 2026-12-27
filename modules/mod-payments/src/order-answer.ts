import type { CheckoutBrowserEngine } from './fill-card.ts';
import {
  extractMonetaryMinorValues,
  formatMinorUnits,
  hasForeignCurrencyAmount,
  hasUnparseableMonetaryToken,
  stripInvisibleFormatChars,
  type MinorUnits,
} from './money.ts';
import type { NextStep, StepPage } from './next-step.ts';

export interface OrderAnswerTiming {
  /** How long a changed page has to stay the same before the decision model reads it. */
  readonly settleMs: number;
  /** How long to wait for the shop's answer at most. */
  readonly maxMs: number;
}

export const ORDER_ANSWER_TIMING: OrderAnswerTiming = { settleMs: 3_000, maxMs: 20_000 };

/** What became of an order, as the agent and the list of purchases say it. */
export const ORDER_OUTCOMES = {
  confirmed: 'The shop confirmed the order.',
  failed: 'The shop did not take the payment.',
  verification_required: 'The bank wants the user to confirm the payment.',
  unclear: 'The shop\'s answer does not show whether it took the order.',
} as const;

export interface OrderReading {
  readonly status: 'confirmed' | 'failed' | 'verification_required';
  /** Only an order number says so, which a page may show before the order is through. */
  readonly byOrderNumber?: boolean | undefined;
}

/** A payment service speaks of the payment only, and the order is through once that is. */
const PAID_RE =
  /\bpayment\s+(?:(?:was|is|has\s+been)\s+)?(?:successful|successfully|complete|completed|received|approved|accepted)\b|\b(?:successfully|you(?:['’]ve|\s+have)?)\s+paid\b|\bzahlung\s+(?:war\s+|ist\s+)?erfolgreich\b|\bpaiement\s+(?:a\s+été\s+)?(?:réussi|accepté|effectué)|\bpago\s+(?:realizado|completado|aceptado)\b|\bpagamento\s+(?:completato|riuscito|effettuato)\b|\bbetaling\s+(?:is\s+)?(?:gelukt|geslaagd)\b/i;

/**
 * Reads a shop's answer to an order by its wording, or gives nothing when the wording doesn't show the outcome.
 * `isService` is for what a payment service shows in the shop's place.
 */
export function readOrderAnswer(title: string, text: string, isService = false): OrderReading | null {
  const cleanTitleLower = stripInvisibleFormatChars(title).toLowerCase();
  // Long empty stretches would take the expressions below very long.
  const combined = stripInvisibleFormatChars(`${title}\n${text}`).toLowerCase().replace(/\s{2,}/g, (gap) => (gap.includes('\n') ? '\n' : ' '));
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
    && /thank\s+you\s+for\s+your\s+order|order\s+confirmed|your\s+order\s+(?:is|has\s+been)\s+(?:confirmed|placed|received)|receipt\s+emailed|purchase\s+complete/.test(combined);
  // A page that thanks for the order and also speaks of a failed payment shows neither for certain.
  if (hasStrongConfirmation) return hasActivePaymentFailure ? null : { status: 'confirmed' };
  if (hasActiveVerificationChallenge) return { status: 'verification_required' };
  if (hasActivePaymentFailure) return { status: 'failed' };
  if (isService && !hasNegatedConfirmation && !hasFailureOrVerifyTitle && PAID_RE.test(combined)) return { status: 'confirmed' };
  const hasOrderRefConfirmation =
    !hasNegatedConfirmation
    && !hasFailureOrVerifyTitle
    && /order\s*(?:#|number)\s*[:#]?\s*[a-z0-9-]{2,}/.test(combined);
  return hasOrderRefConfirmation ? { status: 'confirmed', byOrderNumber: true } : null;
}

export const showsAmount = (text: string, amount: MinorUnits, currency: string): boolean =>
  extractMonetaryMinorValues(stripInvisibleFormatChars(text), currency).includes(amount);

// A list of orders says so in its address or its heading; other pages of a shop speak of orders as well.
const ORDERS_PATH_RE = /order|purchase|bestell|commande|pedido|compra|ordin[ei]|acquist/i;
const ORDERS_HEADING_RE = /\b(?:your|my|recent|past|previous|all|no)\s+(?:orders|purchases)\b|\b(?:order|purchase)\s+history\b|\b(?:meine|ihre|deine)\s+bestellungen\b|\b(?:mes|vos)\s+commandes\b|\b(?:mis|tus)\s+(?:pedidos|compras)\b|\bi\s+(?:miei|tuoi)\s+ordini\b/i;
const SIGN_IN_RE = /\b(?:sign|log)[\s-]?in\b|\bpassword\b|\banmelden\b|\bpasswort\b|\bmot de passe\b|\bcontraseña\b/i;

export interface OrderListReading {
  readonly isMissing: boolean;
  readonly reason: string;
}

export const ORDER_IS_MISSING: OrderListReading = { isMissing: true, reason: 'The order is not in the shop\'s list of orders.' };

/** Reads by its wording whether the shop's list of orders lacks an order of this total, and if not, why. */
export function readOrderList(page: { readonly url: string; readonly title: string; readonly text: string }, total: MinorUnits, currency: string): OrderListReading {
  const shown = `${page.title}\n${page.text}`;
  if (/\bloading\b|\bplease\s+wait\b|\bone\s+moment\b/i.test(shown)) return { isMissing: false, reason: 'The page is still loading.' };
  if (SIGN_IN_RE.test(shown)) return { isMissing: false, reason: 'The page asks to sign in.' };
  if (!page.text.trim() || !(ORDERS_PATH_RE.test(URL.parse(page.url)?.pathname ?? '') || ORDERS_HEADING_RE.test(shown))) {
    return { isMissing: false, reason: 'The page does not show the shop\'s list of orders.' };
  }
  if (showsAmount(shown, total, currency)) return { isMissing: false, reason: `The page shows ${formatMinorUnits(total, currency)}, so the order may be there.` };
  return ORDER_IS_MISSING;
}

const STILL_WORKING_RE =
  /\b(?:processing|submitting|sending|authori[sz]ing|verifying|redirecting|loading|please\s+wait|one\s+moment|just\s+a\s+(?:moment|second)|hold\s+on|do\s+not\s+(?:close|refresh|leave)|don['’]t\s+(?:close|refresh|leave))\b/i;

const ABOUT_THE_ORDER_RE = /\b(?:order|purchase|pay|payment|buy|charged?|place|submit|proceed|continue|confirm|sure)\b/i;
const ABOUT_SOMETHING_ELSE_RE =
  /\b(?:add|adding|also|upgrade|insur\w*|protect\w*|warranty|subscri\w*|newsletter|renew\w*|recurring|weekly|monthly|yearly|annual\w*|(?:an?|per|each|every)\s+(?:week|month|year)|trial|donat\w*|tip|gift|cancel\w*|remove|delete|discard|leave|lose)\b|\/\s*(?:wk|week|mo|month|yr|year)\b/i;

/** Whether OK to this question of the shop is part of the purchase the user approved: the same total and nothing else. */
export function belongsToApprovedOrder(question: string, totalMinor: MinorUnits, currency: string): boolean {
  if (
    hasForeignCurrencyAmount(question, currency)
    || hasUnparseableMonetaryToken(question, currency, { currencyMarkedOnly: true })
    || ABOUT_SOMETHING_ELSE_RE.test(question)
  ) return false;
  const amounts = extractMonetaryMinorValues(question, currency);
  if (amounts.length === 0) return ABOUT_THE_ORDER_RE.test(question);
  return amounts.includes(totalMinor) && amounts.every((amount) => amount <= totalMinor);
}

export interface OrderAnswer {
  readonly url?: string | undefined;
  readonly title: string;
  /** What the shop shows now that wasn't there before the order button was pressed. Empty when nothing changed. */
  readonly text: string;
  /** What that says by its wording. */
  readonly reading?: OrderReading | undefined;
  /** A question of the shop that was answered with Cancel because it isn't part of the approved purchase. */
  readonly refusedQuestion?: string | undefined;
  /** What the other places show now that wasn't there before. */
  readonly elsewhere?: readonly AnswerElsewhere[] | undefined;
  /** Where the checkout goes on, when the press seems to have sent no order. */
  readonly next?: NextStep | undefined;
}

/** What stands beside the page a button was pressed on, and where the checkout goes on by that and by the page itself. */
export interface Beside {
  readonly places: readonly OtherPlace[];
  /** The windows of the shop and of payment services that were opened from it. */
  readonly opened?: readonly StepPage[] | undefined;
  readonly next?: NextStep | undefined;
}

/** A frame on the page in which the order can be answered as well, or a page that led to this one or that it opened, with its title. */
export interface OtherPlace {
  readonly id: string;
  readonly url: string;
  readonly title?: string | undefined;
  readonly text: string;
  /** It belongs to a payment service and not to the shop. */
  readonly isService: boolean;
}

export interface AnswerElsewhere {
  readonly place: OtherPlace;
  readonly text: string;
  readonly reading?: OrderReading | undefined;
}

const pageAddress = (url: string): string => url.replace(/#.*$/s, '');
const textLines = (text: string): string[] => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

/** The text of a page and of the frames that the page itself fills. */
export const wholeText = ({ textExcerpt, frameTexts = [] }: { readonly textExcerpt: string; readonly frameTexts?: readonly string[] | undefined }): string =>
  [textExcerpt, ...frameTexts].join('\n');

/**
 * Waits for the shop's answer after the order button was pressed: a new page, a changed part of the same page or of a
 * frame in it, or a message box. A window of a payment service can also close itself, and the page that opened it answers.
 * It stops as soon as the wording shows the outcome or the checkout goes on to its next step, and otherwise when the page
 * stays as it is and a decision model can read it, or when the time is up. A frame or a page that goes away has no answer in
 * it, and what is there then counts.
 */
export async function waitForOrderAnswer(input: {
  readonly engine: CheckoutBrowserEngine;
  readonly pageId: string;
  readonly sessionId: string;
  readonly before: { readonly url: string; readonly title: string; readonly text: string; readonly elsewhere: readonly OtherPlace[] };
  /** The pages that led to this one, each with the next one before it. */
  readonly ledBy: readonly string[];
  readonly isCardIn: boolean;
  /** Asked only while the page itself has no answer. `page` is what is known of that now; without it, it has closed itself. */
  readonly readElsewhere: (page?: Omit<StepPage, 'pageId'>) => Promise<Beside>;
  /** Whether a page belongs to a payment service. */
  readonly isServiceAt: (url: string) => boolean;
  /** What a page says by its wording. */
  readonly readAnswer: (title: string, text: string, isService?: boolean) => Promise<OrderReading | null>;
  /** Whether OK to a question of the shop is part of the approved purchase. */
  readonly belongsToOrder: (question: string) => Promise<boolean>;
  readonly scrub: (raw: string) => string;
  readonly modelReads: boolean;
  readonly timing?: OrderAnswerTiming | undefined;
}): Promise<OrderAnswer> {
  const { engine, pageId, sessionId, before, scrub } = input;
  const { settleMs, maxMs } = input.timing ?? ORDER_ANSWER_TIMING;
  const oldLines = new Set(textLines(before.text));
  const messages: string[] = [];
  let refusedQuestion: string | undefined;
  let answer: OrderAnswer = { title: '', text: '' };
  let shown = '';
  let working = false;
  /** The page as it was at the last look. While it stays the same it isn't read again. */
  let last: { readonly url: string; readonly title: string; readonly text: string; readonly messages: number } | undefined;
  let elsewhere: readonly AnswerElsewhere[] = [];
  let next: NextStep | undefined;
  const start = Date.now();
  let changedAt = start;
  const isWorking = ({ text }: AnswerElsewhere): boolean => STILL_WORKING_RE.test(text);
  const isNextWorking = (): boolean => next !== undefined && (next.pageId === pageId ? working : elsewhere.some((each) => each.place.id === next?.pageId && isWorking(each)));
  /** What is new in the other places. One that is as it was at the last look isn't read again. */
  const lookElsewhere = async (page?: Omit<StepPage, 'pageId'>): Promise<readonly AnswerElsewhere[]> => {
    const beside: Beside = await input.readElsewhere(page).catch(() => ({ places: [] }));
    if (beside.next?.pageId !== next?.pageId || beside.next?.isSure !== next?.isSure) changedAt = Date.now();
    next = beside.next;
    const found = await Promise.all(beside.places.map(async (place) => {
      const known = elsewhere.find((each) => each.place.id === place.id);
      if (known && known.place.url === place.url && known.place.title === place.title && known.place.text === place.text) return known;
      const old = before.elsewhere.find(({ id }) => id === place.id);
      const isSamePage = old !== undefined && pageAddress(old.url) === pageAddress(place.url);
      const oldText = new Set(isSamePage ? textLines(old.text) : []);
      const newTitle = isSamePage && old.title === place.title ? '' : scrub(place.title ?? '');
      const text = scrub(textLines(place.text).filter((line) => !oldText.has(line)).join('\n')) || newTitle;
      return { place, text, reading: text ? await input.readAnswer(newTitle, text, place.isService) ?? undefined : undefined };
    }));
    return found.filter(({ text }) => text);
  };
  const isOpen = (id: string): boolean => engine.getPageUrl(id) !== undefined;
  const pages = [pageId, ...input.ledBy];

  while (pages.some(isOpen)) { // The shop may close its own page.
    const boxAt = pages.filter(isOpen).flatMap((id) => {
      const box = engine.answerCheckoutBox ? engine.checkoutBox?.(id, sessionId) : undefined;
      return box ? [{ id, box }] : [];
    })[0];
    if (boxAt) {
      const { id, box } = boxAt;
      let accept = box.type === 'alert' || box.type === 'beforeunload';
      if (box.type === 'alert') messages.push(box.message);
      if (box.type === 'confirm') accept = await input.belongsToOrder(box.message);
      if (!accept) refusedQuestion = scrub(box.message);
      await engine.answerCheckoutBox!(id, sessionId, accept).catch(() => {});
      changedAt = Date.now();
    } else {
      const isClosed = !isOpen(pageId);
      const snap = isClosed ? null : await (engine.observeCheckoutSnapshot
        ? engine.observeCheckoutSnapshot(pageId, sessionId)
        : engine.snapshotControls!(pageId)
      ).catch(() => null); // A page that is just being replaced can't be read for a moment.
      if (isClosed) working = false;
      if (snap) {
        const whole = wholeText(snap);
        if (last?.text !== whole || last.title !== snap.title || last.url !== snap.url || last.messages !== messages.length) {
          last = { url: snap.url, title: snap.title, text: whole, messages: messages.length };
          const samePage = pageAddress(snap.url) === pageAddress(before.url);
          const lines = samePage ? textLines(whole).filter((line) => !oldLines.has(line)) : textLines(whole);
          const text = scrub([...messages, ...lines].join('\n'));
          const newTitle = samePage && snap.title === before.title ? '' : scrub(snap.title);
          answer = { url: snap.url, title: scrub(snap.title), text: text || newTitle, reading: await input.readAnswer(newTitle, text, input.isServiceAt(snap.url)) ?? undefined };
          const now = `${snap.url}\n${newTitle}\n${text}`;
          if (now !== shown) {
            shown = now;
            changedAt = Date.now();
          }
          working = STILL_WORKING_RE.test(`${newTitle}\n${text}`);
        }
      }
      const ofPage = answer.reading && !(working && answer.reading.byOrderNumber) ? answer.reading : undefined;
      // As long as no card is in, a page that speaks of a code or a refusal can still be the next step.
      if (snap && ofPage && (input.isCardIn || ofPage.status === 'confirmed')) break;
      if (snap || isClosed) {
        const now = await lookElsewhere(snap ? { url: snap.url, asks: snap.asks ?? [], isEmpty: !wholeText(snap).trim() && snap.controls.length === 0 } : undefined);
        if (now.length !== elsewhere.length || now.some((each, i) => each.place.id !== elsewhere[i]!.place.id || each.text !== elsewhere[i]!.text)) changedAt = Date.now();
        elsewhere = now;
        const found = elsewhere.flatMap((each) => (each.reading && !(each.reading.byOrderNumber && isWorking(each)) ? [each.reading] : []));
        if (found.some(({ status }) => status === 'confirmed') || (next?.isSure && !isNextWorking())) break;
        if (ofPage || found.length > 0) break;
        const still = Date.now() - changedAt >= settleMs;
        const isAnswered = (answer.text !== '' && !isClosed) || elsewhere.length > 0;
        if (still && next && !isNextWorking()) break;
        if (still && !working && !elsewhere.some(isWorking) && (isAnswered ? input.modelReads : refusedQuestion !== undefined)) break;
      }
    }
    const waited = Date.now() - start;
    if (waited >= maxMs) break;
    await new Promise<void>((resolve) => { setTimeout(resolve, Math.min(waited < 3_000 ? 250 : 1_000, maxMs - waited)); });
  }
  if (!answer.text && messages.length > 0) {
    const text = scrub(messages.join('\n'));
    answer = { ...answer, text, reading: await input.readAnswer('', text) ?? undefined };
  }
  return { ...answer, elsewhere, next: next?.isSure || !isNextWorking() ? next : undefined, ...(refusedQuestion !== undefined ? { refusedQuestion } : {}) };
}
