import { registrableDomain as pslRegistrableDomain } from '@goodvibes/policy';
import type { CardMaterialStore } from './card-material.ts';
import type { CardFieldGuard } from './card-redaction.ts';

export interface SecretFillTargetSpec {
  readonly fieldName: string;
  readonly selector: string;
  readonly value: string;
}

export interface SecretFillExecutionResult {
  readonly ok: boolean;
  readonly filled: readonly string[];
  readonly failedField?: string | undefined;
  readonly reason?: string | undefined;
  readonly typedAny?: boolean | undefined;
}

/**
 * Structural browser checkout port — zero import coupling to `@goodvibes/mod-browser`.
 */
export interface CheckoutBrowserEngine {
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
    }>;
  }>;
  /**
   * Non-RPC in-process capability for `BrowserCheckoutDriver`: enforces session ownership
   * and returns scrubbed checkout text on secret-contained pages strictly for internal verification.
   */
  observeCheckoutSnapshot?(pageId: string, sessionId: string): Promise<{
    readonly url: string;
    readonly title: string;
    readonly textExcerpt: string;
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
  /** Non-RPC in-process capability authorizing an approved checkout submit with an unforgeable payment-flow token. */
  submitApprovedCheckoutRef?(
    pageId: string,
    ref: string,
    sessionId?: string,
    options?: { readonly expectedOrigin?: string | undefined },
  ): Promise<{
    readonly ok: boolean;
    readonly url?: string | undefined;
    readonly title?: string | undefined;
    readonly detail?: string | undefined;
  }>;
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
}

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
 * Payment-input identity check lifted from `main@0793f5bee:browser-secret-fill.ts` (`cardMaterialMayGoInto`).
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

/**
 * Isolated payment card autofill lifted from v3 `platform/payments/fill-card.ts`.
 * Enforces ALL FOUR hard refusals before touching a single DOM input:
 * 1. An active, unexpired, owner-approved checkout decision must exist for `(sessionId, profileId)`.
 * 2. Current browser page registrable domain MUST match `decision.approvedDomain`.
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

  // Hard Refusal 2: Live page domain must match approved checkout registrable domain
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
  const currentReg = registrableDomain(currentUrl);
  const approvedReg = registrableDomain(decision.approvedDomain);
  if (!currentReg || !approvedReg || currentReg !== approvedReg) {
    return {
      ok: false,
      filled: [],
      reason: `Refused card fill: page domain "${currentReg || 'unknown'}" does not match approved checkout domain "${approvedReg || 'unknown'}".`,
    };
  }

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
  const enterCvv = `Tell the user to enter it once in the Personal screen, under Payments, in the CVV field at ${params.cardName ? `the card ${params.cardName}` : 'this card'}; it is stored with the card. Then fill the card in again.`;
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
    const snapReg = registrableDomain(snap.url);
    if (!snapReg || snapReg !== approvedReg) {
      return {
        ok: false,
        filled: [],
        reason: `Refused card fill: live snapshot domain "${snapReg || 'unknown'}" drifted from approved checkout domain "${approvedReg}".`,
      };
    }
    pinnedUrl = snap.url;
    if (!selectors.securityCode && snap.controls.some((c) => c.frame === undefined && isCvvField(c))) {
      note = material.securityCode
        ? 'This page has a field for the CVV (security code), which was left empty. The CVV is stored with the card: name that field in selectors.securityCode and fill the card in again.'
        : `This page has a field for the CVV (security code). It was left empty, because none is stored for this card. ${enterCvv} Name that field in selectors.securityCode.`;
    }
    resolvedEntries = [];
    for (const entry of entries) {
      // The card only goes into the shop's own page: a field in a frame from another site is never a target.
      const matched = snap.controls.find((c) => c.frame === undefined && (c.selector === entry.selector || c.ref === entry.selector));
      if (SENSITIVE_CARD_FIELDS.has(entry.fieldName)) {
        if (!matched) {
          return {
            ok: false,
            filled: [],
            failedField: entry.fieldName,
            reason: `Refused card fill: target selector for "${entry.fieldName}" was not found among verified payment controls on the page.`,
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
        resolvedEntries.push({ entry: { ...entry, selector: matched.selector, value: resolvedValue }, isMonthInput });
      } else {
        resolvedEntries.push({
          entry: matched && matched.selector.trim() ? { ...entry, selector: matched.selector } : entry,
          isMonthInput: false,
        });
      }
    }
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
      finalEntries.push({ fieldName: entry.fieldName, selector: entry.selector, value: latestValue });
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
      ...(!res.ok ? { mayHaveTyped } : {}),
      ...(safeFailedField ? { failedField: safeFailedField } : {}),
      ...(!res.ok
        ? {
            reason: safeFailedField
              ? `The "${safeFailedField}" field could not be filled on this checkout.`
              : 'Card fields could not be filled on this checkout.',
          }
        : {}),
    };
  } catch {
    // Fail-closed: live PAN/CVV may already have been typed into the DOM before the driver threw.
    // NEVER disarm CardMaterialRedactor and NEVER swallow the throw (caller must mark partialFillFailed*).
    redactor.clearFilledCardBinding?.(sessionId, pageId);
    throw new Error('Card fill failed inside browser driver (raw error discarded for card containment).');
  }
}
