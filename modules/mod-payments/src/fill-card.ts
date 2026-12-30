import { registrableDomain as pslRegistrableDomain } from '@goodvibes/policy';
import type { CardMaterialStore } from './card-material.ts';
import type { CardFieldGuard } from './card-redaction.ts';
import { isOtherService, receiverOf, receiverOfPage, sayPageRefused, type CardReceiver, type FrameOnPage, type NoReceiver, type NotOnPage } from './payment-services.ts';

export interface SecretFillTargetSpec {
  readonly fieldName: string;
  readonly selector: string;
  readonly value: string;
  /** Set for a field in a frame: its ref, and the address the frame had when it was looked at. */
  readonly frame?: { readonly ref: string; readonly url: string } | undefined;
}

export interface SecretFillExecutionResult {
  readonly ok: boolean;
  readonly filled: readonly string[];
  readonly failedField?: string | undefined;
  readonly reason?: string | undefined;
  readonly typedAny?: boolean | undefined;
  /** Of a field in a frame: the frame shows another page by now, or nobody can see the field. */
  readonly problem?: 'moved' | 'unseen' | undefined;
}

/** What a page or a frame wants from the buyer: the card, the order, or something that comes before those, such as a sign-in. */
export type CheckoutAsk = 'card' | 'order' | 'more';

/** A button that takes the order, or one that leads on to the next step, such as "Continue". */
export type ButtonKind = 'order' | 'on';

/** A frame of a page as an order is sent from it and answered in it. */
export interface CheckoutFrame extends FrameOnPage {
  /** Stays the same while the frame is on the page. */
  readonly id: string;
  readonly text: string;
  /** A person can see the place where it sits in the page. */
  readonly isSeen: boolean;
  /** The card was filled into it, and nothing was loaded into it since. */
  readonly holdsCard: boolean;
  /** Its controls, by the refs they had when the page was looked at last. */
  readonly refs: readonly string[];
  readonly asks?: readonly CheckoutAsk[] | undefined;
  /** Something can be typed there. */
  readonly hasField?: boolean | undefined;
}

export interface CheckoutFrames {
  readonly frames: readonly CheckoutFrame[];
  /** The card was filled into a frame, and that one is gone or was loaded anew. */
  readonly isCardGone: boolean;
}

/** A step of the agent on a page of the purchase. */
export interface ShopStep {
  readonly chat: string;
  readonly signal?: AbortSignal | undefined;
  readonly onProgress?: ((said: string, since?: number) => void) | undefined;
  readonly isOnlyForNow: true;
  isCutShort?: boolean | undefined;
}

/**
 * Structural browser checkout port — zero import coupling to `@goodvibes/mod-browser`.
 */
export interface CheckoutBrowserEngine {
  /** What the user does in the browser themselves. While they have it, what an agent does there waits. */
  readonly views?: {
    beforeStep(chat: string, step: {
      readonly signal?: AbortSignal | undefined;
      readonly onProgress?: ((said: string, since?: number) => void) | undefined;
    }): Promise<{ readonly wasBusy: boolean } | undefined>;
    /** Does a step. With `isOnlyForNow` it ends when the user takes over in its middle, and `isCutShort` is set. */
    inStep<T>(step: ShopStep, act: () => Promise<T>): Promise<T>;
  } | undefined;
  cardFieldGuard(): CardFieldGuard;
  getPageUrl(pageId: string): string | undefined;
  getLivePageUrl?(pageId: string): Promise<string | undefined>;
  assertPageOwnedBySession?(pageId: string, sessionId: string): void;
  fillSecretBatch(
    pageId: string,
    entries: readonly SecretFillTargetSpec[],
    sessionIdOrOpts?: string | {
      readonly sessionId?: string | undefined;
      readonly secretFieldNames?: readonly string[] | undefined;
      readonly verifyPaymentFields?: boolean | undefined;
      readonly expectedOrigin?: string | undefined;
    },
  ): Promise<SecretFillExecutionResult>;
  snapshotControls?(pageId: string): Promise<{
    readonly url: string;
    readonly title: string;
    readonly textExcerpt: string;
    readonly frameTexts?: readonly string[] | undefined;
    readonly asks?: readonly CheckoutAsk[] | undefined;
    readonly hasField?: boolean | undefined;
    readonly controls: ReadonlyArray<{
      readonly ref: string;
      readonly tag: string;
      readonly name: string;
      readonly selector: string;
      readonly submits: boolean;
      readonly cardField?: boolean | undefined;
      readonly role?: string | undefined;
      readonly inputType?: string | undefined;
      readonly autocomplete?: string | undefined;
      /** Set when the control is in a frame from another site. */
      readonly frame?: string | undefined;
      readonly place?: 'screen' | 'hidden' | undefined;
    }>;
  }>;
  /** The pages that are open in a chat, each with when it was last looked at. */
  list?(sessionId: string): ReadonlyArray<{ readonly pageId: string; readonly url: string; readonly updatedAt: number }>;
  /**
   * From where a page was reached: the sites its tab has shown, the present one first, then those of the page that opened
   * the tab, and that page itself.
   */
  originOfPage?(pageId: string, sessionId: string): { readonly sites: readonly string[]; readonly openedBy?: string | undefined };
  /** Where the frame is that a control of the last snapshot lies in. */
  frameOfControl?(pageId: string, ref: string): FrameOnPage | undefined;
  /** The frames of a page that have a field for a card in them. */
  framesWithCardFields?(pageId: string, sessionId: string): Promise<readonly FrameOnPage[]>;
  /** The frames of a page with their texts, as an order is sent from them and answered in them. */
  checkoutFrames?(pageId: string, sessionId: string): Promise<CheckoutFrames>;
  /**
   * Non-RPC in-process capability for `BrowserCheckoutDriver`: enforces session ownership
   * and returns scrubbed checkout text on secret-contained pages strictly for internal verification.
   */
  observeCheckoutSnapshot?(pageId: string, sessionId: string): Promise<{
    readonly url: string;
    readonly title: string;
    readonly textExcerpt: string;
    /** The texts of the frames that the page itself fills. Those of others come with `checkoutFrames`. */
    readonly frameTexts?: readonly string[] | undefined;
    readonly asks?: readonly CheckoutAsk[] | undefined;
    readonly hasField?: boolean | undefined;
    readonly controls: ReadonlyArray<{
      readonly ref: string;
      readonly tag: string;
      readonly name: string;
      readonly selector: string;
      readonly submits: boolean;
      readonly cardField?: boolean | undefined;
      readonly role?: string | undefined;
      readonly inputType?: string | undefined;
    }>;
  }>;
  actRef?(pageId: string, input: {
    readonly ref: string;
    readonly action: 'click' | 'type' | 'select' | 'press' | 'scroll';
    readonly text?: string | undefined;
    readonly value?: string | undefined;
    readonly key?: string | undefined;
    readonly confirmed?: boolean | undefined;
  }): Promise<{
    readonly ok: boolean;
    readonly url?: string | undefined;
    readonly title?: string | undefined;
    readonly detail?: string | undefined;
  }>;
  /** The message or question box the shop has open on the page, for example "Place the order for $42.00?". */
  checkoutBox?(pageId: string, sessionId: string): {
    readonly type: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
    readonly message: string;
  } | undefined;
  /** Answers it as part of the approved purchase. */
  answerCheckoutBox?(pageId: string, sessionId: string, accept: boolean): Promise<void>;
  /**
   * Non-RPC in-process capability authorizing an approved checkout submit with an unforgeable payment-flow token.
   * `frame` is set for a button in a frame, and `expectedOrigin` is that of the frame then.
   */
  submitApprovedCheckoutRef?(
    pageId: string,
    ref: string,
    sessionId?: string,
    options?: {
      readonly expectedOrigin?: string | undefined;
      readonly frame?: Pick<CheckoutFrame, 'url' | 'holdsCard'> | undefined;
    },
  ): Promise<{
    readonly ok: boolean;
    readonly url?: string | undefined;
    readonly title?: string | undefined;
    readonly detail?: string | undefined;
    /** What the button does by its label. */
    readonly kind?: ButtonKind | undefined;
  }>;
  /**
   * While the buyer's bank checks a purchase, its pages stay open whatever else is opened, and only `bankStep` types and
   * presses on the page the bank asks on (`askedOn`). `chat` is where the user answers. Without `check` that is over.
   */
  noteBankCheck?(purchaseId: string, check?: { readonly pages: readonly string[]; readonly askedOn?: string | undefined; readonly chat: string }): void;
  /** Does what the bank asks for, with controls of the last snapshot in its page or frame. */
  bankStep?(pageId: string, sessionId: string, step: BankStep): Promise<BankStepResult>;
}

/** What to do at the bank, in this order. */
export interface BankStep {
  /** The address of the bank's page or frame when it was looked at. */
  readonly url: string;
  readonly field?: { readonly ref: string; readonly text: string } | undefined;
  /** An option of a list by its text, or without that a choice to be marked. */
  readonly choice?: { readonly ref: string; readonly option?: string | undefined } | undefined;
  readonly button?: { readonly ref: string } | undefined;
}

export interface BankStepResult {
  readonly isTyped: boolean;
  readonly isChosen: boolean;
  readonly isPressed: boolean;
  /** Why it went no further. */
  readonly problem?: string | undefined;
}

export interface ApprovedCheckoutDecision {
  readonly decisionId: string;
  readonly sessionId: string;
  readonly profileId: string;
  readonly approvedDomain: string;
  readonly approvedTotalMinor: number;
  readonly currency: string;
  readonly expiresAt: number;
  readonly active: boolean;
  /** Who may get the card, when the question before the purchase named somebody other than the shop's own address. */
  readonly cardGoesTo?: readonly string[] | undefined;
}

/** Whose page a payment is made on: the shop's, or one of a payment service that the shop led to. */
export const receiverAt = (engine: CheckoutBrowserEngine, pageId: string, sessionId: string, url: string, shopDomain: string): CardReceiver | NotOnPage =>
  receiverOfPage(url, engine.originOfPage?.(pageId, sessionId).sites ?? [], shopDomain);

export interface CardFieldSelectors {
  readonly number: string;
  readonly cardholderName?: string | undefined;
  readonly expMonth?: string | undefined;
  readonly expYear?: string | undefined;
  readonly expiry?: string | undefined;
  readonly securityCode?: string | undefined;
  readonly postalCode?: string | undefined;
}

export interface FillCardResult {
  readonly ok: boolean;
  readonly filled: readonly string[];
  readonly failedField?: string | undefined;
  readonly reason?: string | undefined;
  /** What still stands in the way of the order although the card was filled in. */
  readonly note?: string | undefined;
  readonly mayHaveTyped?: boolean | undefined;
  /** Who got the card, when it didn't go into the shop's page itself. */
  readonly wentTo?: string | undefined;
  /** Who would get it on this page, when that is another service than the user was asked with. */
  readonly wouldGoTo?: string | undefined;
}

/**
 * Extract and validate a canonical lowercase DNS hostname from either a bare hostname or an HTTP(S) URL.
 * Returns `''` on malformed input, non-HTTP(S) schemes, whitespace/path/query/fragment/port/userinfo on bare inputs,
 * IPv4/IPv6 literals, consecutive dots, invalid DNS labels, or all-numeric TLDs.
 */
export function extractCanonicalHostname(rawHostOrUrl: string): string {
  const trimmed = rawHostOrUrl.trim();
  if (!trimmed) return '';
  let host: string;
  if (trimmed.includes('://')) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return '';
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    if (parsed.username || parsed.password) {
      return '';
    }
    host = parsed.hostname.toLowerCase();
  } else {
    if (/[\s/?#:@\\]/.test(trimmed) || trimmed.includes('..')) {
      return '';
    }
    host = trimmed.toLowerCase();
  }
  if (!host || host.includes('..')) return '';
  if (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  if (!host) return '';
  if (host.startsWith('[') || host.endsWith(']') || host.includes(':')) return '';
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return '';
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)) {
    return '';
  }
  const labels = host.split('.');
  const tld = labels[labels.length - 1]!;
  if (!/[a-z]/.test(tld) && !tld.startsWith('xn--')) {
    return '';
  }
  return host;
}

export function parseHttpsUrlWithoutUserinfo(rawUrl: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'https:'
    || parsed.username
    || parsed.password
    || !parsed.origin
    || parsed.origin === 'null'
  ) {
    return null;
  }
  return parsed;
}

/**
 * Normalize a domain or HTTP(S) URL to its registrable domain (eTLD+1) using
 * the full bundled Mozilla Public Suffix List (both ICANN and PRIVATE sections).
 * Returns `''` for malformed hosts, IP literals, single labels, and bare public
 * or multi-tenant suffixes (e.g. `co.uk`, `ltd.uk`, `eu.org`, `myshopify.com`,
 * `github.io`, `vercel.app`, `pages.dev`, `weebly.com`, `s3.amazonaws.com`).
 */
export function registrableDomain(rawHostOrUrl: string): string {
  const host = extractCanonicalHostname(rawHostOrUrl);
  if (!host) return '';
  return pslRegistrableDomain(host) ?? '';
}

const ALLOWED_CARD_FIELD_NAMES = new Set([
  'number',
  'cardholderName',
  'expiry',
  'expMonth',
  'expYear',
  'securityCode',
  'postalCode',
]);
const SENSITIVE_CARD_FIELDS = new Set(['number', 'securityCode', 'expiry', 'expMonth', 'expYear']);
const ALLOWED_PAYMENT_INPUT_TYPES = new Set(['', 'text', 'password', 'tel', 'number']);
const UNSAFE_PAYMENT_SELECTOR_RE = /(?:^|[\s>+~#.[\]="'_-])(?:search|query|comment|message|notes?|feedback|review|chat|memo|hidden|bio|subject|body)(?:$|[\s>+~#.[\]="'_-])|^\s*textarea\b|type\s*=\s*['"]?(?:hidden|search|submit|button|reset|image|checkbox|radio|file)['"]?/i;

function stripAncestorBodyTag(selector: string): string {
  return selector.replace(/(^|>>>|[>+~\s])body(?=\s*(?:[>+~]|\s)(?!\s*$))/gi, '$1');
}

function splitCamelTokens(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase();
}

export interface CardTargetControlInfo {
  readonly tag: string;
  readonly name: string;
  readonly selector: string;
  readonly cardField?: boolean | undefined;
  readonly role?: string | undefined;
  readonly inputType?: string | undefined;
}

/**
 * Ensures PAN, CVV, and expiry values can NEVER be typed into search boxes, comments, hidden fields,
 * textareas, or non-payment inputs even on the approved merchant domain.
 */
export function cardMaterialMayGoInto(fieldName: string, control: CardTargetControlInfo): boolean {
  if (!SENSITIVE_CARD_FIELDS.has(fieldName)) return true;
  const tag = control.tag.toLowerCase();
  if (tag !== 'input' && !(tag === 'select' && (fieldName === 'expMonth' || fieldName === 'expYear'))) {
    return false;
  }
  if ((control.role ?? '').trim().toLowerCase() === 'searchbox') {
    return false;
  }
  if (tag === 'input') {
    const inputType = (control.inputType ?? '').trim().toLowerCase();
    const allowed = ALLOWED_PAYMENT_INPUT_TYPES.has(inputType) || (fieldName === 'expiry' && inputType === 'month');
    if (!allowed) {
      return false;
    }
  }
  const combined = splitCamelTokens(`${control.name} ${stripAncestorBodyTag(control.selector)}`);
  if (UNSAFE_PAYMENT_SELECTOR_RE.test(combined)) return false;
  if (control.cardField === false) return false;
  if (control.cardField === true) return true;
  return /(?:card|pan|cc[-_]?|cvv|cvc|csc|cid|security|exp|month|year|number|payment)/i.test(combined);
}

/** Whether a control is the shop's field for the card's security code. */
function isCvvField(control: CardTargetControlInfo & { readonly autocomplete?: string | undefined }): boolean {
  if (!cardMaterialMayGoInto('securityCode', control)) return false;
  if (/\bcc-csc\b/i.test(control.autocomplete ?? '')) return true;
  const words = splitCamelTokens(`${control.name} ${control.selector}`).replace(/[^a-z0-9]+/g, ' ');
  return /\b(?:cvv2?|cvc2?|csc|cid|security code|card code|card verification)\b/.test(words);
}

type PageControl = CardTargetControlInfo & {
  readonly ref: string;
  readonly autocomplete?: string | undefined;
  readonly frame?: string | undefined;
  readonly place?: 'screen' | 'hidden' | undefined;
};

/** A field of the page, in the shop's own page or in a frame that the card may go into. */
interface FoundField {
  readonly control: PageControl;
  readonly frame?: { readonly ref: string; readonly url: string } | undefined;
  readonly receiver?: CardReceiver | undefined;
}

const SHOW_IT_FIRST = ' If the shop shows it only after a choice, such as paying by card, make that choice first and look at the page again.';

/** The fields of a page as the card is filled in: which ones there are, and which of them may get it. */
class CardFields {
  constructor(
    private readonly controls: readonly PageControl[],
    private readonly frameOf: (ref: string) => FrameOnPage | undefined,
    private readonly shopDomain: string,
  ) {}

  /** The field that a selector or ref names, or why nothing goes into it. */
  find(wanted: string): FoundField | { readonly refused: string } | undefined {
    const named = this.controls.filter(({ selector, ref }) => selector === wanted || ref === wanted);
    // Of the shop's own page as well as of a frame: the shop's own.
    const own = named.find(({ frame }) => frame === undefined);
    if (own) return { control: own };
    const [control, ...others] = named;
    if (!control) return undefined;
    if (others.length > 0) return { refused: `${named.length} fields in the frames of this page have the selector "${wanted}".${this.list()}` };
    const frame = this.frameOf(control.ref);
    if (!frame) return { refused: this.sayRefused(control.ref, { refused: 'notSeen', host: control.frame }) };
    const receiver = receiverOf(frame, this.shopDomain);
    if ('refused' in receiver) return { refused: this.sayRefused(control.ref, receiver) };
    if (control.place === 'hidden') return { refused: `${control.ref} can't be seen on the page, so nothing goes into it.${this.list() || SHOW_IT_FIRST}` };
    return { control, frame: { ref: control.ref, url: frame.url }, receiver };
  }

  /** Whether the page has a field for the CVV that the card may go into. */
  hasCvvField(): boolean {
    return this.controls.some((each) => isCvvField(each) && (each.frame === undefined || (each.place !== 'hidden' && this.mayGetCard(each))));
  }

  /** The card fields that can be filled in, for the agent. Empty when there are none. */
  list(): string {
    const fields = this.controls.filter((each) => each.cardField && each.place !== 'hidden' && this.mayGetCard(each));
    return fields.length === 0
      ? ''
      : ` The card fields of this page are ${fields.map(({ ref, name, selector }) => `${ref} "${name || selector}"`).join(', ')}. Name them by these refs.`;
  }

  private mayGetCard({ frame, ref }: PageControl): boolean {
    const where = frame === undefined ? undefined : this.frameOf(ref);
    return frame === undefined || (where !== undefined && 'to' in receiverOf(where, this.shopDomain));
  }

  private sayRefused(ref: string, { refused, host, around }: NoReceiver): string {
    const others = this.list();
    const next = others || ' Tell the user to buy it in the shop themselves.';
    switch (refused) {
      case 'notSecure': return `${ref} is in a frame without a secure connection (https), so the card doesn't go there.${next}`;
      case 'notSeen': return `It isn't known yet what is around the frame of ${host} that ${ref} is in. Look at the page again with browser_snapshot, then fill in the card.`;
      case 'inStranger': return `${ref} is in a frame of ${host} that lies in a frame of ${around === undefined ? 'an unknown page' : `"${around}"`}, which isn't the shop's. So the card doesn't go there.${next}`;
      case 'unknown': return others
        ? `${ref} is in a frame of "${host}", which isn't the shop's and isn't known as a payment service. So the card doesn't go there.${others}`
        : `The shop takes the card in a frame of "${host}", which isn't known as a payment service. The card goes only to the shop and to known payment services, so nothing was filled in.${next}`;
    }
  }
}

function sayNotFilled(field: string | undefined, problem: SecretFillExecutionResult['problem'], others: string): string {
  if (field === undefined) return 'Card fields could not be filled on this checkout.';
  if (problem === 'moved') return `The frame with the "${field}" field shows another page than the one that was looked at, so nothing was typed into it. Look at the page again with browser_snapshot, then fill in the card again.`;
  if (problem === 'unseen') return `The field for "${field}" can't be seen on the page, so nothing was typed into it.${others || SHOW_IT_FIRST}`;
  return `The "${field}" field could not be filled on this checkout.`;
}

/**
 * Isolated payment card autofill.
 * Enforces ALL FOUR hard refusals before touching a single DOM input:
 * 1. An active, unexpired, owner-approved checkout decision must exist for `(sessionId, profileId)`.
 * 2. The page MUST be the one of `decision.approvedDomain`, or of a known payment service that it led to.
 * 3. `engine.cardFieldGuard() === redactor` object-identity check MUST pass (prevents spoofed/unwired guards).
 * 4. Complete card material must exist in the encrypted `CardMaterialStore` (and security code if `selectors.securityCode` is requested).
 *
 * Arms `redactor` on `(sessionId, pageId)` BEFORE typing a single character and returns ONLY field names.
 */
export async function fillCard(params: {
  readonly engine: CheckoutBrowserEngine;
  readonly redactor: CardFieldGuard;
  readonly cardStore: CardMaterialStore;
  readonly decision: ApprovedCheckoutDecision | null | undefined;
  readonly sessionId: string;
  readonly pageId: string;
  readonly selectors: CardFieldSelectors;
  /** The card as the user knows it, for messages: its label and last four digits. */
  readonly cardName?: string | undefined;
  readonly nowMs?: number | undefined;
  readonly assertStillAuthorized?: (() => string | null) | undefined;
}): Promise<FillCardResult> {
  const now = params.nowMs ?? Date.now();
  const { engine, redactor, cardStore, decision, sessionId, pageId, selectors } = params;

  // Hard Refusal 1: Active approved checkout decision
  if (!decision || !decision.active || decision.sessionId !== sessionId || decision.expiresAt <= now) {
    return {
      ok: false,
      filled: [],
      reason: 'Refused card fill: no active, unexpired owner-approved checkout decision for this session.',
    };
  }

  // Hard Refusal 1b: Browser page must belong to the approved checkout session
  if (engine.assertPageOwnedBySession) {
    try {
      engine.assertPageOwnedBySession(pageId, sessionId);
    } catch (err) {
      return {
        ok: false,
        filled: [],
        reason: err instanceof Error
          ? err.message
          : `Refused card fill: browser page "${pageId}" is not owned by session "${sessionId}".`,
      };
    }
  }

  // Hard Refusal 2: The live page must be the shop's, or one of a payment service that the shop led to
  const currentUrl = engine.getLivePageUrl
    ? await engine.getLivePageUrl(pageId)
    : engine.getPageUrl(pageId);
  if (!currentUrl) {
    return {
      ok: false,
      filled: [],
      reason: `Refused card fill: unknown browser page "${pageId}".`,
    };
  }
  if (!parseHttpsUrlWithoutUserinfo(currentUrl)) {
    return {
      ok: false,
      filled: [],
      reason: 'Refused card fill: checkout/credential page must use https: without URL userinfo.',
    };
  }
  const { approvedDomain } = decision;
  const onPage = receiverAt(engine, pageId, sessionId, currentUrl, approvedDomain);
  if ('refused' in onPage) return { ok: false, filled: [], reason: `Refused card fill: ${sayPageRefused(onPage, approvedDomain)}` };

  // Hard Refusal 3: Shared CardFieldGuard object-identity check
  if (engine.cardFieldGuard() !== redactor) {
    return {
      ok: false,
      filled: [],
      reason: 'Refused card fill: browser engine CardFieldGuard identity does not match payment redactor.',
    };
  }

  // Hard Refusal 4: Complete encrypted card material
  const material = cardStore.readForFill(decision.profileId);
  if (!material) {
    return {
      ok: false,
      filled: [],
      reason: 'Refused card fill: stored card material is missing or incomplete for this profile.',
    };
  }
  const enterCvv = `Tell the user to enter it once at ${params.cardName ? `the card ${params.cardName}` : 'this card'}, in the web app under Personal, Payments or in the terminal app under Purchases in the menu, Cards; it is stored with the card. Then fill the card in again.`;
  if (selectors.securityCode && !material.securityCode) {
    return {
      ok: false,
      filled: [],
      failedField: 'securityCode',
      reason: `Refused card fill: the shop wants the CVV (security code), and none is stored for this card. ${enterCvv}`,
    };
  }

  // Build atomic fill batch
  const entries: SecretFillTargetSpec[] = [
    { fieldName: 'number', selector: selectors.number, value: material.number },
  ];
  const mm = String(material.expMonth).padStart(2, '0');
  const yy = String(material.expYear).slice(-2);
  const yyyy = String(material.expYear);

  if (selectors.cardholderName) {
    entries.push({ fieldName: 'cardholderName', selector: selectors.cardholderName, value: material.cardholderName });
  }
  if (selectors.expiry) {
    entries.push({ fieldName: 'expiry', selector: selectors.expiry, value: `${mm}/${yy}` });
  } else {
    if (selectors.expMonth) {
      entries.push({ fieldName: 'expMonth', selector: selectors.expMonth, value: mm });
    }
    if (selectors.expYear) {
      entries.push({ fieldName: 'expYear', selector: selectors.expYear, value: yyyy });
    }
  }
  if (selectors.securityCode && material.securityCode) {
    entries.push({ fieldName: 'securityCode', selector: selectors.securityCode, value: material.securityCode });
  }
  if (selectors.postalCode && material.postalCode) {
    entries.push({ fieldName: 'postalCode', selector: selectors.postalCode, value: material.postalCode });
  }

  // Hard Refusal 5: Payment-input identity verification (refuse search boxes, comments, hidden inputs, textareas)
  for (const entry of entries) {
    if (SENSITIVE_CARD_FIELDS.has(entry.fieldName) && UNSAFE_PAYMENT_SELECTOR_RE.test(stripAncestorBodyTag(entry.selector))) {
      return {
        ok: false,
        filled: [],
        failedField: entry.fieldName,
        reason: `Refused card fill: target selector for "${entry.fieldName}" does not identify a valid payment input.`,
      };
    }
  }
  let pinnedUrl = currentUrl;
  let note: string | undefined;
  let fields: CardFields | undefined;
  /** Who gets the card, when that isn't the shop's page itself. */
  let receiver: CardReceiver | undefined = onPage.isShop ? undefined : onPage;
  let resolvedEntries: Array<{ readonly entry: SecretFillTargetSpec; readonly isMonthInput: boolean }> = entries.map((entry) => ({
    entry,
    isMonthInput: false,
  }));
  if (engine.snapshotControls) {
    const snap = await engine.snapshotControls(pageId);
    if (!parseHttpsUrlWithoutUserinfo(snap.url)) {
      return {
        ok: false,
        filled: [],
        reason: 'Refused card fill: checkout/credential page must use https: without URL userinfo.',
      };
    }
    const inSnapshot = receiverAt(engine, pageId, sessionId, snap.url, approvedDomain);
    if ('refused' in inSnapshot) return { ok: false, filled: [], reason: `Refused card fill: ${sayPageRefused(inSnapshot, approvedDomain)}` };
    receiver = inSnapshot.isShop ? undefined : inSnapshot;
    pinnedUrl = snap.url;
    fields = new CardFields(snap.controls, (ref) => engine.frameOfControl?.(pageId, ref), approvedDomain);
    if (!selectors.securityCode && fields.hasCvvField()) {
      note = material.securityCode
        ? 'This page has a field for the CVV (security code), which was left empty. The CVV is stored with the card: name that field in selectors.securityCode and fill the card in again.'
        : `This page has a field for the CVV (security code). It was left empty, because none is stored for this card. ${enterCvv} Name that field in selectors.securityCode.`;
    }
    resolvedEntries = [];
    for (const entry of entries) {
      const found = fields.find(entry.selector);
      if (found && 'refused' in found) {
        return { ok: false, filled: [], failedField: entry.fieldName, reason: `Refused card fill: ${found.refused}` };
      }
      const matched = found?.control;
      const frame = found?.frame;
      if (found?.receiver) {
        if (receiver && receiver.to !== found.receiver.to) {
          return {
            ok: false,
            filled: [],
            failedField: entry.fieldName,
            reason: `Refused card fill: these fields are in frames of ${receiver.to} and of ${found.receiver.to}, and the card goes to one of them only.${fields.list()}`,
          };
        }
        receiver = found.receiver;
      }
      if (SENSITIVE_CARD_FIELDS.has(entry.fieldName)) {
        if (!matched) {
          return {
            ok: false,
            filled: [],
            failedField: entry.fieldName,
            reason: `Refused card fill: target selector for "${entry.fieldName}" was not found among verified payment controls on the page.${fields.list()}`,
          };
        }
        if (
          !matched.selector.trim()
          || UNSAFE_PAYMENT_SELECTOR_RE.test(stripAncestorBodyTag(matched.selector))
          || !cardMaterialMayGoInto(entry.fieldName, matched)
        ) {
          return {
            ok: false,
            filled: [],
            failedField: entry.fieldName,
            reason: `Refused card fill: target control for "${entry.fieldName}" failed payment-field identity verification (not a payment input).`,
          };
        }
        const isMonthInput = entry.fieldName === 'expiry' && (matched.inputType ?? '').trim().toLowerCase() === 'month';
        const resolvedValue = isMonthInput
          ? `${yyyy.padStart(4, '0')}-${mm}`
          : entry.value;
        resolvedEntries.push({ entry: { ...entry, selector: matched.selector, value: resolvedValue, frame }, isMonthInput });
      } else {
        resolvedEntries.push({
          entry: matched && matched.selector.trim() ? { ...entry, selector: matched.selector, frame } : entry,
          isMonthInput: false,
        });
      }
    }
  }
  if (receiver && isOtherService(decision.cardGoesTo, receiver)) {
    return {
      ok: false,
      filled: [],
      wouldGoTo: receiver.to,
      reason: `Refused card fill: the user was asked with ${decision.cardGoesTo?.join(' or ')} as the one that gets the card, and on this page it is ${receiver.to}. Nothing was filled in. Open the purchase again with payments_window_open and replacesWindowId "${decision.decisionId}", so that the user is asked with the right one.`,
    };
  }

  const pinnedParsed = parseHttpsUrlWithoutUserinfo(pinnedUrl);
  if (!pinnedParsed) {
    return {
      ok: false,
      filled: [],
      mayHaveTyped: false,
      reason: 'Refused card fill: checkout/credential page must use https: without URL userinfo.',
    };
  }
  const expectedOrigin = pinnedParsed.origin;

  // Hard Refusal 6 (TOCTOU guard): Re-verify window approval, expiry, profile existence, and card material
  // immediately BEFORE arming redactor or injecting any PAN/CVV bytes into the DOM.
  const recheckNow = params.nowMs ?? Date.now();
  if (decision.expiresAt <= recheckNow) {
    return {
      ok: false,
      filled: [],
      mayHaveTyped: false,
      reason: 'Refused card fill: checkout approval decision expired before card injection.',
    };
  }
  const authRefusal = params.assertStillAuthorized?.();
  if (authRefusal) {
    return {
      ok: false,
      filled: [],
      mayHaveTyped: false,
      reason: authRefusal,
    };
  }
  const latestMaterial = cardStore.readForFill(decision.profileId);
  if (!latestMaterial) {
    return {
      ok: false,
      filled: [],
      mayHaveTyped: false,
      reason: 'Refused card fill: stored card material is missing or was deleted before card injection.',
    };
  }
  if (selectors.securityCode && !latestMaterial.securityCode) {
    return {
      ok: false,
      filled: [],
      mayHaveTyped: false,
      failedField: 'securityCode',
      reason: `Refused card fill: the CVV (security code) is no longer stored for this card. ${enterCvv}`,
    };
  }

  // Rebuild fill entries and armed secrets from `latestMaterial` so concurrent updates/rotations
  // during async snapshot capture never arm or inject stale card material.
  const latestMm = String(latestMaterial.expMonth).padStart(2, '0');
  const latestYy = String(latestMaterial.expYear).slice(-2);
  const latestYyyy = String(latestMaterial.expYear);
  const finalEntries: SecretFillTargetSpec[] = [];
  for (const { entry, isMonthInput } of resolvedEntries) {
    let latestValue: string | undefined;
    switch (entry.fieldName) {
      case 'number':
        latestValue = latestMaterial.number;
        break;
      case 'cardholderName':
        latestValue = latestMaterial.cardholderName;
        break;
      case 'expiry':
        latestValue = isMonthInput ? `${latestYyyy.padStart(4, '0')}-${latestMm}` : `${latestMm}/${latestYy}`;
        break;
      case 'expMonth':
        latestValue = latestMm;
        break;
      case 'expYear':
        latestValue = latestYyyy;
        break;
      case 'securityCode':
        latestValue = latestMaterial.securityCode;
        break;
      case 'postalCode':
        latestValue = latestMaterial.postalCode;
        break;
      default:
        latestValue = entry.value;
        break;
    }
    if (latestValue !== undefined) {
      finalEntries.push({ ...entry, value: latestValue });
    }
  }

  // Arm redactor BEFORE typing a single character
  const wasAlreadyArmed = redactor.hasLiveMaterial(sessionId, pageId);
  const liveSecrets: string[] = [latestMaterial.number];
  if (latestMaterial.securityCode) liveSecrets.push(latestMaterial.securityCode);
  redactor.arm(sessionId, pageId, liveSecrets);

  if (!redactor.hasLiveMaterial(sessionId, pageId)) {
    return {
      ok: false,
      filled: [],
      mayHaveTyped: false,
      reason: 'Refused card fill: redactor failed to arm live card material guard.',
    };
  }

  try {
    const res = await engine.fillSecretBatch(pageId, finalEntries, {
      sessionId,
      secretFieldNames: ['number', 'securityCode'],
      verifyPaymentFields: true,
      expectedOrigin,
    });
    const safeFilled = res.filled.filter((f) => ALLOWED_CARD_FIELD_NAMES.has(f));
    const mayHaveTyped = res.filled.length > 0 || res.typedAny !== false;
    if (!res.ok) {
      // H-5: Only clear a prior card binding if typing may have actually touched the DOM.
      // A Phase-1 preflight failure (mayHaveTyped === false) leaves any previously filled card
      // untouched, so its binding MUST remain intact to block cross-window/cross-profile submits.
      if (mayHaveTyped) {
        redactor.clearFilledCardBinding?.(sessionId, pageId);
      } else if (!wasAlreadyArmed) {
        // Fail-closed: NEVER disarm CardMaterialRedactor unless the browser driver explicitly proved
        // zero typing occurred (typedAny === false && filled.length === 0) and page was not previously armed.
        redactor.disarm(sessionId, pageId);
      }
    } else if (safeFilled.length > 0) {
      redactor.bindFilledCard?.(sessionId, pageId, {
        windowId: decision.decisionId,
        profileId: decision.profileId,
      });
    } else {
      if (mayHaveTyped) {
        redactor.clearFilledCardBinding?.(sessionId, pageId);
      } else if (!wasAlreadyArmed) {
        redactor.disarm(sessionId, pageId);
      }
    }
    const safeFailedField = res.failedField && ALLOWED_CARD_FIELD_NAMES.has(res.failedField)
      ? res.failedField
      : undefined;
    return {
      ok: res.ok,
      filled: safeFilled,
      ...(res.ok && note ? { note } : {}),
      ...(res.ok && receiver ? { wentTo: receiver.to } : {}),
      ...(!res.ok ? { mayHaveTyped } : {}),
      ...(safeFailedField ? { failedField: safeFailedField } : {}),
      ...(!res.ok ? { reason: sayNotFilled(safeFailedField, res.problem, fields?.list() ?? '') } : {}),
    };
  } catch {
    // Fail-closed: live PAN/CVV may already have been typed into the DOM before the driver threw.
    // NEVER disarm CardMaterialRedactor and NEVER swallow the throw (caller must mark partialFillFailed*).
    redactor.clearFilledCardBinding?.(sessionId, pageId);
    throw new Error('Card fill failed inside browser driver (raw error discarded for card containment).');
  }
}
