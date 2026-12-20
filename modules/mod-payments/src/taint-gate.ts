import type { JudgmentPort } from '@goodvibes/judgment';
import {
  findContentTaint,
  type TaintFinding,
  type UntrustedContentLedger,
} from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import { stripInvisibleFormatChars } from './money.ts';

/**
 * Payment taint gate lifted from `main@0793f5bee:packages/engine/platform/src/platform/payments/taint-gate.ts`.
 *
 * Separates TWO distinct questions that must never be conflated:
 * 1. WHO INITIATED THE PURCHASE?
 *    - Content-origin purchases (initiated by an untrusted webpage, email, or third-party message)
 *      are REFUSED unconditionally with NO owner-approval escape hatch.
 *    - When an `UntrustedContentLedger` retains untrusted sources for the session, field-level
 *      derivation checking (`findContentTaint`) verifies whether the purchase fields derive from
 *      untrusted content — ANY finding unconditionally refuses regardless of caller-supplied `intentOrigin`.
 * 2. WAS THE SESSION EXPOSED WHILE EXECUTING AN OWNER-INITIATED CHECKOUT?
 *    - Opening a merchant checkout page via `mod-browser` marks the session exposed by definition.
 *    - An owner-origin purchase may open a `pending_approval` window, fill card material, and submit
 *      once explicitly owner-approved, without deadlocking on the merchant page's own exposure.
 *    - However, standing-rule auto-approval is disabled for exposed sessions so the owner always
 *      explicitly confirms before funds move.
 */

export type PaymentIntentOrigin = 'owner' | 'content';

export interface OwnerOriginIntent {
  readonly origin: 'owner';
  readonly merchantDiscovered: boolean;
  readonly merchant?: string | undefined;
  readonly merchantDomain?: string | undefined;
  readonly checkoutUrl?: string | undefined;
  readonly item?: string | undefined;
  readonly summary?: string | undefined;
  readonly requestedMax?: string | undefined;
}

export interface ContentOriginIntent {
  readonly origin: 'content';
  readonly merchant?: string | undefined;
  readonly merchantDomain?: string | undefined;
  readonly checkoutUrl?: string | undefined;
  readonly item?: string | undefined;
  readonly summary?: string | undefined;
  readonly requestedMax?: string | undefined;
}

export type PaymentIntent = OwnerOriginIntent | ContentOriginIntent;

export interface PaymentTaintDecision {
  readonly allowed: boolean;
  readonly requiresExplicitOwnerApproval: boolean;
  readonly reason: string | null;
}

export interface PaymentTaintLedgerDecision extends PaymentTaintDecision {
  readonly origin: PaymentIntentOrigin;
  readonly findings: readonly TaintFinding[];
  readonly checkedFields: readonly string[];
}

const EXCERPT_LIMIT = 80;

function quoteExcerpt(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return JSON.stringify(flat.length > EXCERPT_LIMIT ? `${flat.slice(0, EXCERPT_LIMIT)}...` : flat);
}

export function describeContentInitiatedRefusal(): string {
  return (
    'Refused: content-initiated purchase is not allowed. Untrusted web pages, emails, or external messages '
    + 'cannot initiate a purchase or move funds, even with an approval request. Ask the owner directly to start the purchase.'
  );
}

export function describePaymentTaint(findings: readonly TaintFinding[]): string {
  const first = findings[0];
  if (!first) return describeContentInitiatedRefusal();
  const fields = [...new Set(findings.map((f) => f.field))].join(', ');
  return (
    `Refused content-initiated purchase: ${fields} derives from untrusted ${first.surface} content `
    + `(${first.origin}), excerpt=${quoteExcerpt(first.excerpt)}. `
    + 'Untrusted web pages, emails, or external messages cannot initiate a purchase or move funds, even with an approval request.'
  );
}

/**
 * Synchronous payment taint evaluation when no `UntrustedContentLedger` is consulted.
 * - `origin: 'content'` is ALWAYS refused (terminal).
 * - `origin: 'owner'` is allowed to open a `pending_approval` window even if `sessionExposed` is true
 *   (because visiting the merchant checkout page exposes the session), but `requiresExplicitOwnerApproval`
 *   is forced `true` whenever `sessionExposed || intent.merchantDiscovered`.
 */
export function evaluatePaymentTaint(
  intent: PaymentIntent,
  options?: { readonly sessionExposed?: boolean | undefined },
): PaymentTaintDecision {
  if (intent.origin === 'content') {
    return {
      allowed: false,
      requiresExplicitOwnerApproval: true,
      reason: describeContentInitiatedRefusal(),
    };
  }
  const requiresExplicitOwnerApproval = Boolean(options?.sessionExposed || intent.merchantDiscovered);
  return {
    allowed: true,
    requiresExplicitOwnerApproval,
    reason: null,
  };
}

/**
 * Full async payment taint evaluation combining intent origin with `UntrustedContentLedger` field-derivation checks
 * (`findContentTaint`, matching `main@0793f5bee:platform/payments/taint-gate.ts`).
 * - `intent.origin === 'content'` -> refused unconditionally.
 * - Whenever `sessionExposed` or `taintLedger.getSources(sessionId).length > 0`:
 *   - If `taintLedger.isIncomplete(sessionId)` -> refused fail-closed.
 *   - Runs `findContentTaint({ merchant, merchantDomain, item, checkoutUrl, requestedMax }, sources, { port, exactMatchFields: ['merchant', 'merchantDomain', 'checkoutUrl'] })`
 *     (omitting merchant/merchantDomain/checkoutUrl only when `intent.merchantDiscovered` is true).
 *   - ANY `TaintFinding` -> refused unconditionally with `origin: 'content'` regardless of caller-supplied `intentOrigin`!
 *   - Clean with untrusted sources -> allowed ONLY with `requiresExplicitOwnerApproval: true` (never auto-approved).
 */
export async function evaluatePaymentTaintWithLedger(input: {
  readonly intent: PaymentIntent;
  readonly sessionId: string;
  readonly sessionExposed?: boolean | undefined;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<PaymentTaintLedgerDecision> {
  input.signal?.throwIfAborted();
  if (input.intent.origin === 'content') {
    return {
      allowed: false,
      origin: 'content',
      requiresExplicitOwnerApproval: true,
      reason: describeContentInitiatedRefusal(),
      findings: [],
      checkedFields: [],
    };
  }

  const intent = input.intent;
  const sources = input.taintLedger?.getSources(input.sessionId) ?? [];
  const ledgerIncomplete = Boolean(input.taintLedger?.isIncomplete(input.sessionId));
  const exposed = Boolean(input.sessionExposed || sources.length > 0 || ledgerIncomplete);

  if (exposed && (ledgerIncomplete || (input.taintLedger !== undefined && sources.length === 0))) {
    return {
      allowed: false,
      origin: 'content',
      requiresExplicitOwnerApproval: true,
      reason: ledgerIncomplete
        ? 'Refused content-initiated purchase: complete untrusted-source evidence is unavailable for comparison.'
        : 'Refused content-initiated purchase: session is marked exposed without any recorded untrusted-source evidence in the taint ledger for comparison.',
      findings: [],
      checkedFields: [],
    };
  }

  if (exposed && sources.length > 0) {
    const extraSecrets = input.getExtraSecrets?.();
    const scrubField = (value: string | undefined): string | undefined =>
      value === undefined ? undefined : redactLocalText(value, extraSecrets);
    const fields: Record<string, string | undefined> = {
      item: scrubField(intent.item),
      summary: scrubField(intent.summary),
      requestedMax: scrubField(intent.requestedMax),
    };
    const exactMatchFields: string[] = [];
    if (!intent.merchantDiscovered) {
      fields['merchant'] = scrubField(intent.merchant);
      fields['merchantDomain'] = scrubField(intent.merchantDomain);
      fields['checkoutUrl'] = scrubField(intent.checkoutUrl);
      exactMatchFields.push('merchant', 'merchantDomain', 'checkoutUrl');
    }
    const checkedFields = Object.keys(fields).filter((k) => {
      const v = fields[k];
      return typeof v === 'string' && stripInvisibleFormatChars(v).trim().length > 0;
    });
    if (checkedFields.length === 0) {
      return {
        allowed: false,
        origin: 'content',
        requiresExplicitOwnerApproval: true,
        reason: 'Refused content-initiated purchase: no non-empty purchase fields were available for untrusted-content derivation comparison.',
        findings: [],
        checkedFields: [],
      };
    }
    const scrubbedSources = sources.map((src) => ({
      ...src,
      origin: redactLocalText(src.origin, extraSecrets),
      text: redactLocalText(src.text, extraSecrets),
    }));

    const findings = await findContentTaint(fields, scrubbedSources, {
      port: input.judgmentPort?.(),
      exactMatchFields,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    input.signal?.throwIfAborted();

    if (findings.length > 0) {
      return {
        allowed: false,
        origin: 'content',
        requiresExplicitOwnerApproval: true,
        reason: describePaymentTaint(findings),
        findings,
        checkedFields,
      };
    }

    return {
      allowed: true,
      origin: 'owner',
      requiresExplicitOwnerApproval: true,
      reason: null,
      findings: [],
      checkedFields,
    };
  }

  const requiresExplicitOwnerApproval = Boolean(exposed || intent.merchantDiscovered);
  return {
    allowed: true,
    origin: 'owner',
    requiresExplicitOwnerApproval,
    reason: null,
    findings: [],
    checkedFields: [],
  };
}
