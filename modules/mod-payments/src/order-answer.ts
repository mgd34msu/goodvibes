import type { CheckoutBrowserEngine } from './fill-card.ts';
import {
  extractMonetaryMinorValues,
  hasForeignCurrencyAmount,
  hasUnparseableMonetaryToken,
  stripInvisibleFormatChars,
  type MinorUnits,
} from './money.ts';

export interface OrderAnswerTiming {
  /** How long a changed page has to stay the same before the decision model reads it. */
  readonly settleMs: number;
  /** How long to wait for the shop's answer at most. */
  readonly maxMs: number;
}

export const ORDER_ANSWER_TIMING: OrderAnswerTiming = { settleMs: 3_000, maxMs: 20_000 };

export interface OrderReading {
  readonly status: 'confirmed' | 'failed' | 'verification_required';
  readonly reason: string;
  /** Only an order number says so, which a page may show before the order is through. */
  readonly byOrderNumber?: boolean | undefined;
}

/** Reads a shop's answer to an order by its wording, or gives nothing when the wording doesn't show the outcome. */
export function readOrderAnswer(title: string, text: string): OrderReading | null {
  const cleanTitleLower = stripInvisibleFormatChars(title).toLowerCase();
  const combined = stripInvisibleFormatChars(`${title}\n${text}`).toLowerCase();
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
  if (hasStrongConfirmation) return hasActivePaymentFailure ? null : { status: 'confirmed', reason: 'Order confirmation detected on merchant page.' };
  if (hasActiveVerificationChallenge) {
    return { status: 'verification_required', reason: 'Bank/3DS or verification challenge detected.' };
  }
  if (hasActivePaymentFailure) return { status: 'failed', reason: 'Merchant reported payment failure or decline.' };
  const hasOrderRefConfirmation =
    !hasNegatedConfirmation
    && !hasFailureOrVerifyTitle
    && /order\s*(?:#|number)\s*[:#]?\s*[a-z0-9-]{2,}/.test(combined);
  if (hasOrderRefConfirmation) {
    return { status: 'confirmed', reason: 'Order confirmation detected on merchant page.', byOrderNumber: true };
  }
  return null;
}

const STILL_WORKING_RE =
  /\b(?:processing|submitting|sending|authori[sz]ing|verifying|redirecting|loading|please\s+wait|one\s+moment|just\s+a\s+(?:moment|second)|hold\s+on|do\s+not\s+(?:close|refresh|leave)|don['’]t\s+(?:close|refresh|leave))\b/i;

const ABOUT_THE_ORDER_RE = /\b(?:order|purchase|pay|payment|buy|charged?|place|submit|proceed|continue|confirm|sure)\b/i;
const ABOUT_SOMETHING_ELSE_RE =
  /\b(?:add|adding|also|upgrade|insur\w*|protect\w*|warranty|subscri\w*|newsletter|renew\w*|recurring|weekly|monthly|yearly|annual\w*|(?:an?|per|each|every)\s+(?:week|month|year)|trial|donat\w*|tip|gift|cancel\w*|remove|delete|discard|leave|lose)\b|\/\s*(?:wk|week|mo|month|yr|year)\b/i;

/** Whether OK to this question of the shop is part of the purchase the user approved: the same total and nothing else. */
function belongsToApprovedOrder(question: string, totalMinor: MinorUnits, currency: string): boolean {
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
}

const pageAddress = (url: string): string => url.replace(/#.*$/s, '');
const textLines = (text: string): string[] => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

/**
 * Waits for the shop's answer after the order button was pressed: a new page, a changed part of the same page, or a
 * message box. It stops as soon as the wording shows the outcome, and otherwise when the page stays as it is and a
 * decision model can read it, or when the time is up.
 */
export async function waitForOrderAnswer(input: {
  readonly engine: CheckoutBrowserEngine;
  readonly pageId: string;
  readonly sessionId: string;
  readonly before: { readonly url: string; readonly title: string; readonly text: string };
  readonly totalMinor: MinorUnits;
  readonly currency: string;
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
  const start = Date.now();
  let changedAt = start;

  while (engine.getPageUrl(pageId) !== undefined) { // The shop may close its own page.
    const box = engine.answerCheckoutBox ? engine.checkoutBox?.(pageId, sessionId) : undefined;
    if (box) {
      let accept = box.type === 'alert' || box.type === 'beforeunload';
      if (box.type === 'alert') messages.push(box.message);
      if (box.type === 'confirm') accept = belongsToApprovedOrder(box.message, input.totalMinor, input.currency);
      if (!accept) refusedQuestion = scrub(box.message);
      await engine.answerCheckoutBox!(pageId, sessionId, accept).catch(() => {});
      changedAt = Date.now();
    } else {
      const snap = await (engine.observeCheckoutSnapshot
        ? engine.observeCheckoutSnapshot(pageId, sessionId)
        : engine.snapshotControls!(pageId)
      ).catch(() => null); // A page that is just being replaced can't be read for a moment.
      if (snap) {
        const samePage = pageAddress(snap.url) === pageAddress(before.url);
        const lines = samePage ? textLines(snap.textExcerpt).filter((line) => !oldLines.has(line)) : textLines(snap.textExcerpt);
        const text = scrub([...messages, ...lines].join('\n'));
        const newTitle = samePage && snap.title === before.title ? '' : scrub(snap.title);
        const reading = readOrderAnswer(newTitle, text) ?? undefined;
        answer = { url: snap.url, title: scrub(snap.title), text: text || newTitle, reading };
        const now = `${snap.url}\n${newTitle}\n${text}`;
        if (now !== shown) {
          shown = now;
          changedAt = Date.now();
        }
        const working = STILL_WORKING_RE.test(`${newTitle}\n${text}`);
        if (reading && !(working && reading.byOrderNumber)) break;
        const still = Date.now() - changedAt >= settleMs;
        if (still && !working && (answer.text ? input.modelReads : refusedQuestion !== undefined)) break;
      }
    }
    const waited = Date.now() - start;
    if (waited >= maxMs) break;
    await new Promise<void>((resolve) => { setTimeout(resolve, Math.min(waited < 3_000 ? 250 : 1_000, maxMs - waited)); });
  }
  if (!answer.text && messages.length > 0) {
    const text = scrub(messages.join('\n'));
    answer = { ...answer, text, reading: readOrderAnswer('', text) ?? undefined };
  }
  return { ...answer, ...(refusedQuestion !== undefined ? { refusedQuestion } : {}) };
}
