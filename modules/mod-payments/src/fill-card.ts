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
}

/**
 * Structural browser checkout port — zero import coupling to `@goodvibes/mod-browser`.
 */
export interface CheckoutBrowserEngine {
  cardFieldGuard(): CardFieldGuard;
  getPageUrl(pageId: string): string | undefined;
  getLivePageUrl?(pageId: string): Promise<string | undefined>;
  fillSecretBatch(
    pageId: string,
    entries: readonly SecretFillTargetSpec[],
    sessionIdOrOpts?: string | { readonly sessionId?: string | undefined; readonly secretFieldNames?: readonly string[] | undefined },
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
    }>;
  }>;
  actRef?(pageId: string, input: {
    readonly ref: string;
    readonly action: 'click' | 'type' | 'select' | 'press' | 'scroll';
    readonly text?: string | undefined;
    readonly value?: string | undefined;
    readonly key?: string | undefined;
  }): Promise<{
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
}

const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk',
  'com.au', 'net.au', 'org.au', 'edu.au',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp',
  'co.nz', 'net.nz', 'org.nz',
  'com.br', 'net.br', 'org.br',
  'com.mx', 'org.mx',
  'co.in', 'net.in', 'org.in', 'firm.in',
  'com.sg', 'net.sg', 'org.sg',
  'co.kr', 'or.kr', 'ne.kr',
  'co.za', 'org.za', 'net.za',
  'com.cn', 'net.cn', 'org.cn',
  'com.hk', 'org.hk', 'net.hk',
  'com.tw', 'org.tw', 'net.tw',
  'com.ar', 'com.co', 'com.pe', 'com.tr', 'co.il', 'co.id', 'com.my', 'com.ph', 'com.vn', 'com.ua', 'com.pl',
]);

/**
 * Normalize a domain or URL to its registrable domain (eTLD+1 across common 2-label ccTLDs).
 * For unknown 2-label country-code suffixes (`*.xx.yy` where `xx` is 2-3 chars and `yy` is 2 chars),
 * conservatively retains 3 labels so two unrelated merchants under an unlisted ccTLD NEVER collapse.
 */
export function registrableDomain(rawHostOrUrl: string): string {
  let host = rawHostOrUrl.trim().toLowerCase();
  try {
    if (host.includes('://')) {
      host = new URL(host).hostname.toLowerCase();
    }
  } catch {
    return '';
  }
  host = host.replace(/\.$/, '');
  const parts = host.split('.').filter(Boolean);
  if (parts.length <= 1) return '';
  if (parts.length === 2) {
    if (MULTI_PART_PUBLIC_SUFFIXES.has(parts.join('.'))) return '';
    return parts.join('.');
  }
  const last2 = parts.slice(-2).join('.');
  const tld = parts[parts.length - 1]!;
  const sld = parts[parts.length - 2]!;
  const isLikelyCcSecondLevel = tld.length === 2 && (sld === 'co' || sld === 'com' || sld === 'org' || sld === 'net' || sld === 'gov' || sld === 'edu' || sld === 'ac');
  if (MULTI_PART_PUBLIC_SUFFIXES.has(last2) || isLikelyCcSecondLevel) {
    return parts.slice(-3).join('.');
  }
  return last2;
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
  readonly nowMs?: number | undefined;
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
  const material = cardStore.readForFill(decision.profileId, sessionId);
  if (!material) {
    return {
      ok: false,
      filled: [],
      reason: 'Refused card fill: stored card material is missing or incomplete for this profile.',
    };
  }
  if (selectors.securityCode && !material.securityCode) {
    return {
      ok: false,
      filled: [],
      failedField: 'securityCode',
      reason: 'Refused card fill: security code (CVV/CVC) is required but not provided for this checkout.',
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

  // Arm redactor BEFORE typing a single character
  const liveSecrets: string[] = [material.number];
  if (material.securityCode) liveSecrets.push(material.securityCode);
  redactor.arm(sessionId, pageId, liveSecrets);

  if (!redactor.hasLiveMaterial(sessionId, pageId)) {
    return {
      ok: false,
      filled: [],
      reason: 'Refused card fill: redactor failed to arm live card material guard.',
    };
  }

  try {
    const res = await engine.fillSecretBatch(pageId, entries, {
      sessionId,
      secretFieldNames: ['number', 'securityCode'],
    });
    return {
      ok: res.ok,
      filled: [...res.filled],
      ...(res.failedField ? { failedField: res.failedField } : {}),
      ...(res.reason ? { reason: res.reason } : {}),
    };
  } catch {
    return {
      ok: false,
      filled: [],
      reason: 'Card fill failed inside browser driver (raw error discarded for card containment).',
    };
  }
}
