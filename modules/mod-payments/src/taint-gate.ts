/**
 * Who started a purchase, and whether you have to approve it yourself.
 *
 * - A purchase that a web page, mail or message started (`origin: 'content'`) is refused.
 * - A purchase of yours may open its approval window whatever the session has read: the item, the total and the
 *   shop normally stand on the page the agent has just read. After reading, or when the agent found the shop
 *   itself, a standing rule never approves it. You approve it yourself before anything is paid.
 */

export type PaymentIntentOrigin = 'owner' | 'content';

export interface OwnerOriginIntent {
  readonly origin: 'owner';
  readonly merchantDiscovered: boolean;
}

export interface ContentOriginIntent {
  readonly origin: 'content';
}

export type PaymentIntent = OwnerOriginIntent | ContentOriginIntent;

export interface PaymentTaintDecision {
  readonly allowed: boolean;
  readonly requiresExplicitOwnerApproval: boolean;
  readonly reason: string | null;
}

export function describeContentInitiatedRefusal(): string {
  return (
    'Refused: content-initiated purchase is not allowed. Untrusted web pages, emails, or external messages '
    + 'cannot initiate a purchase or move funds, even with an approval request. Ask the owner directly to start the purchase.'
  );
}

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
  return {
    allowed: true,
    requiresExplicitOwnerApproval: Boolean(options?.sessionExposed || intent.merchantDiscovered),
    reason: null,
  };
}
