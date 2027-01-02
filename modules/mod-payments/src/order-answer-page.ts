/** Reads what a shop, or its payment service, shows in answer to an order. */
import { withoutLastStep } from './checkout-steps.ts';
import { stripInvisibleFormatChars } from './money.ts';
import { readInOtherLanguages } from './order-answers-by-language.ts';

export interface OrderReading {
  readonly status: 'confirmed' | 'failed' | 'verification_required';
  /** Only an order number says so, which a page may show before the order is through. */
  readonly byOrderNumber?: boolean | undefined;
}

/** A payment service speaks of the payment only, and the order is through once that is. */
export const PAID_RE =
  /\bpayment\s+(?:(?:was|is|has\s+been)\s+)?(?:successful|successfully|complete|completed|received|approved|accepted)\b|\b(?:successfully|you(?:['’]ve|\s+have)?)\s+paid\b|\bzahlung\s+(?:war\s+|ist\s+)?erfolgreich\b|\bpaiement\s+(?:a\s+été\s+)?(?:réussi|accepté|effectué)|\bpago\s+(?:realizado|completado|aceptado)\b|\bpagamento\s+(?:completato|riuscito|effettuato)\b|\bbetaling\s+(?:is\s+)?(?:gelukt|geslaagd)\b/i;

/** A shop also writes what happens "once your payment is received", so there a sentence has to say just that and nothing else. */
const PAID_AT_SHOP_RE = new RegExp(
  `^[^\\p{L}?]*(?:(?:thank\\s+you|thanks|success|merci|danke|vielen\\s+dank|gracias|grazie|bedankt)[^\\p{L}?]+)?(?:(?:your|the|ihre|die|votre|le|su|el|il|uw|je|de)\\s+)?(?:${PAID_RE.source})(?:[^\\p{L}?]*$|[^\\p{L}?]+(?:and|thank|thanks|we|und|et|y|e|en)\\b)`,
  'iu',
);

/** From here to the end of its sentence a page says what may happen, or happens only in some case. */
const ONLY_PERHAPS_RE =
  /(?<![\w'])(?:if|in\s+case|unless|until|before|after|once(?!\s+again\b)|when(?:ever)?|as\s+soon\s+as|should\s+(?:you|your|the|an?|this|there)|(?:may|might)\s+(?:be|also|not|ask|need|have|want|require))\b[^]*$/;
/** Of orders and payments in general, unless the sentence speaks of this one as well. */
const IN_GENERAL_RE = /\b(?:orders|payments|cards|purchases|transactions)\b|\b(?:an?|any|every|each|whose)\s+(?:[\w-]+\s+)?(?:order|payment|card|purchase|transaction)\b/;
const OF_THIS_ONE_RE = /\b(?:your|this)\b/;

const THANKS_RES: readonly RegExp[] = [
  /\b(?:thank\s+you|thanks)\s+for\s+your\s+(?:order|purchase)\b/,
  /\border\s+confirmed\b|\breceipt\s+emailed\b|\bpurchase\s+completed?\b/,
  /\byour\s+order\s+(?:is\s+(?:confirmed|placed|received)\b(?!\s*…)|(?:was|has\s+been)\s+(?:successfully\s+)?(?:confirmed|placed|received)\b)/,
  /^\W*(?:your\s+)?order\s+(?:received|placed|completed?)[^\S\n]*(?:$|[^\w\s…])/m,
];

/** The buyer is asked for something before the payment goes through. */
const ASKS_FOR_PAYMENT_RES: readonly RegExp[] = [
  // For a code. That of the card itself is for the shop's own fields.
  /\b(?:enter|type|provide|input|submit)\b[^.!?;\n]{0,60}(?<!\bcard(?:'s)?\s)\b(?:(?:\d+|four|six|eight)[\s-]digit\s+(?:(?:verification|security|confirmation|one[\s-]time|sms)\s+)?(?:code|pin)|(?:verification|security|one[\s-]time|single[\s-]use|sms)\s+(?:code|passcode|password|pin)|otp)\b(?![^.!?;\n]*\b(?:cv[vc]2?|back\s+of)\b)/,
  /\b(?:sent|texted|resend)\s+(?:(?:you|the|an?|your|new)\s+)*(?:(?:\d+|four|six|eight)[\s-]digit\s+)?(?:(?:verification|security|one[\s-]time|sms)\s+)?(?:code|passcode|otp)\b/,
  /\b(?:code|passcode|password|pin)\b[^.!?;\n]{0,40}\b(?:from|by)\s+(?:your|the)\s+bank\b/,
  /^\W*(?:one[\s-]time\s+(?:code|passcode|password)|otp)\W*$/m,
  // To confirm it. A shop also says what it verifies itself.
  /(?<!\bwe(?:'ll|\s+(?:will|must|need\s+to|have\s+to|also|always))?\s)\bverify\s+(?:that\s+)?(?:it'?s\s+(?:really\s+)?you|yourself|(?:(?:your|this|the)\s+)?(?:purchase|identity|payment|card|transaction))\b/,
  /\b(?:confirm|approve|authori[sz]e)\b[^.!?;\n]{0,60}\b(?:bank(?:ing)?\s+app|(?:with|at|through)\s+your\s+bank)\b/,
  /\b(?:complete|continue|finish|pass|start|open|proceed|redirect\w*|requires?|required|need(?:s|ed)?|waiting|pending|confirm|approve|verify|authenticate)\b[^.!?;\n]{0,60}\b(?:3-?d[\s-]*secure|3ds)\b/,
  /\b(?:3-?d[\s-]*secure|3ds)\b[^.!?;\n]{0,60}\b(?:requires?|required|needed|pending|waiting|failed|in\s+progress|confirm|approve|verify|authenticate)\b/,
  /^\W*security\s+verification\b/m,
];
const IS_3DS_TITLE_RE = /3-?d\s*secure/;

/** A thank-you page can have such a check beside a form of its own, for a newsletter or a review. */
const ASKS_FOR_HUMAN_RES: readonly RegExp[] = [
  /\b(?:complete|solve|enter|type|pass|fill\s+(?:in|out)|check|tick)\b[^.!?;\n]{0,40}captcha/,
  /captcha\b[^.!?;\n]{0,30}\b(?:required|needed|failed|incorrect|invalid|expired|challenge|verification)\b/,
  /\bnot\s+a\s+robot\b|\bi\s+am\s+human\b|\byou(?:'re|\s+are)\s+(?:an?\s+)?human\b/,
];

const REFUSED_RES: readonly RegExp[] = [
  /\b(?:declined|insufficient\s+funds)\b/,
  /\b(?:payment|card|transaction|purchase)\s+(?:(?:was|is|has|have|got)\s+)?(?:been\s+)?(?:failed|unsuccessful|rejected|refused|not\s+(?:been\s+)?(?:successful|accepted|authori[sz]ed|approved))\b/,
  /\b(?:order|payment|card|transaction|purchase|charge|request)\b(?:[^\S\n]+[\w#-]+){0,4}?[^\S\n]+(?:(?:could|can)(?:\s*not|n't)\s+be\s+(?:processed|completed|placed|accepted|submitted|charged|authori[sz]ed|finali[sz]ed)|was(?:\s+not|n't)\s+(?:processed|completed|placed|accepted|authori[sz]ed))\b/,
  /(?:\b(?:could|can)(?:\s*not|n't)|\bw(?:as|ere)(?:\s+not|n't)\s+able\s+to|\b(?:unable|failed)\s+to)\s+(?:process|complete|place|accept|submit|charge|authori[sz]e|finali[sz]e|take)\s+(?:(?:your|the|this)\s+)?(?:[\w-]+\s+)?(?:order|payment|card|transaction|purchase)\b/,
];

const NOT_ORDERED_RE =
  /^(?=[^\n]*\b(?:order|payment|purchase|transaction|checkout|it)\b|\W*not\b)[^\n]*(?:\bnot|\bnever|n't|\bunable\s+to)\s+(?:yet\s+)?(?:be(?:en)?\s+)?(?:yet\s+)?(?:confirmed|placed|completed)\b/m;

/** With these on the page, a number of an order proves nothing. */
const TROUBLE_RES: readonly RegExp[] = [
  /^\W*(?:error|problem|oops|sorry)\b/m,
  /\bwent\s+wrong\b|\b(?:an?|unexpected|internal|server)\s+error\b|\berror\s+(?:occurred|processing|while)\b/,
  /\b(?:there\s+(?:was|is|were|has\s+been)|we\s+(?:had|have|hit|encountered|ran\s+into))\s+(?:an?|some)\s+(?:[\w-]+\s+)?(?:problem|issue|error|trouble)\b/,
  /(?:\b(?:could|can)(?:\s*not|n't)|\bunable\s+to)\s+(?:be\s+)?(?:process|complet|plac|accept|submit|charg|find|reach|continu|proceed)\w*/,
  /(?:\bno\s+longer|\bnot|n't)\s+(?:currently\s+)?(?:in\s+stock|available)\b|\bout\s+of\s+stock\b|\bsold\s+out\b/,
  /\bexpired\b|\b(?:order|was|is|been)\s+cancell?ed\b/,
  /\b(?:nothing|no\s+(?:money|charge|amount|payment))\s+(?:was|has\s+been|were)\s+(?:charged|taken|debited|made)\b|\b(?:was|were|has|have|had)(?:\s+not|n't|\s+never)\s+(?:yet\s+)?(?:been\s+)?charged\b/,
];

/** A number, or letters with one, behind "order number" or under it. */
const ORDER_NUMBER_RE =
  /\border[^\S\n]*(?:#|(?:number|no\.?|id|reference)(?![a-z]))[^\S\n]*(?:(?:is|was)[^\S\n]*)?[:#]*[^\S\n]*(?:(?=[a-z-]*\d)[a-z0-9-]{2,}(?![\w/])|\n[^\S\n]*#?(?=[a-z-]*\d)[a-z0-9-]{2,}[^\S\n]*(?:\n|$))/;

/** What a question states besides what it asks: "Payment failed, try again?" */
const beforeTheQuestion = (sentence: string): string =>
  sentence.slice(0, Math.max(...[',', ':', '—', '–'].map((mark) => sentence.lastIndexOf(mark))) + 1);

const isSaid = (by: readonly RegExp[], text: string): boolean => by.some((re) => re.test(text));

/**
 * Reads a shop's answer to an order by its wording, or gives nothing when the wording doesn't show the outcome. Only what
 * the page states about this order counts: a shop also writes what happens to orders whose payment is declined, that it
 * takes 3-D Secure, or to have the order number ready. `isService` is for what a payment service shows in the shop's place.
 */
export function readOrderAnswer(title: string, text: string, isService = false): OrderReading | null {
  // Long empty stretches would take the expressions above very long.
  const clean = (raw: string): string =>
    stripInvisibleFormatChars(raw).toLowerCase().replaceAll('’', '\'').replace(/\s{2,}/g, (gap) => (gap.includes('\n') ? '\n' : ' '));
  const shown = clean(`${title}\n${text}`);
  const sentences = (shown.match(/[^.!?;|•·\n]+[.!?;|•·\n]?/g) ?? [])
    .map((sentence) => (sentence.endsWith('?') ? beforeTheQuestion(sentence) : sentence).replace(ONLY_PERHAPS_RE, '…').trim());
  const stated = sentences.join('\n');
  const ofThisOne = sentences.filter((sentence) => !IN_GENERAL_RE.test(sentence) || OF_THIS_ONE_RE.test(sentence)).join('\n');

  const answers = withoutLastStep(sentences);
  const elsewhere = readInOtherLanguages(sentences, answers);
  const isNotOrdered = NOT_ORDERED_RE.test(ofThisOne);
  const isRefused = isSaid(REFUSED_RES, ofThisOne) || elsewhere.isRefused;
  const isAsking = isSaid(ASKS_FOR_PAYMENT_RES, stated) || IS_3DS_TITLE_RE.test(clean(title));
  // A page that thanks for the order and also speaks of a failed payment shows neither for certain.
  if ((isSaid(THANKS_RES, answers.join('\n')) || elsewhere.isThanking) && !isNotOrdered && !isAsking) return isRefused ? null : { status: 'confirmed' };
  if (isAsking || isSaid(ASKS_FOR_HUMAN_RES, stated)) return { status: 'verification_required' };
  const isPaid = isService ? PAID_RE.test(shown) : shown.split(/[\n.!;]+/).some((sentence) => PAID_AT_SHOP_RE.test(sentence));
  if (isRefused) return isPaid ? null : { status: 'failed' };
  if (isNotOrdered) return null;
  if (isPaid) return { status: 'confirmed' };
  return ORDER_NUMBER_RE.test(shown) && !isSaid(TROUBLE_RES, ofThisOne) ? { status: 'confirmed', byOrderNumber: true } : null;
}
