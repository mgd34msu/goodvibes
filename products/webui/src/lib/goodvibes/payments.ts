import type { OperatorMethodInput, OperatorMethodOutput } from '@goodvibes/engine/contracts';
import type {
  PaymentWindowView,
  PaymentWindowAnswer,
  PaymentPurchaseStatus,
  PaymentOperationView,
  PaymentOperationCancellation,
} from '@goodvibes/engine/platform/platform/payments';
import type {
  PaymentSecurityCodeRequestView,
  PaymentSecurityCodeAcceptance,
} from '@goodvibes/engine/platform/platform/payments/browser';
import {
  readPaymentWindowStatus,
  readPaymentWindowAnswer,
  readPaymentSecurityCodeAcceptance,
  readPaymentOperation,
  readPaymentOperationCancellation,
  PAYMENT_PURCHASE_RECONCILE_HTTP,
} from '@goodvibes/engine/platform/platform/payments/browser';
import {
  EXTRA_METHOD_ROUTES,
  asRecord,
  invokeOperator,
  requestJson,
  type RouteDefinition,
} from './transport';

// ─── Payment cards (payments.cards.*) ────────────────────────────────────────

/**
 * A stored card as every surface may see it: metadata only. There is no field for the
 * number, the expiry as typed, the CVV or the cardholder name, because the daemon has no
 * method that returns them. `issuerCapMinorUnits` is the owner's declaration (a purchase over it is refused before
 * checkout); `materialComplete` says whether every secret field is present, never
 * which, and never the values.
 */
export type PaymentCardMetadata = OperatorMethodOutput<'payments.cards.list'>['cards'][number];

/** What `payments.cards.create` accepts. Card material goes in here and never comes back out. */
export type PaymentCardCreateRequest = OperatorMethodInput<'payments.cards.create'>;

/** What payments.checkout.approve recorded: one single-use approval bound to these three fields. */
export interface PaymentAdvanceApproval {
  readonly merchantDomain: string;
  readonly item: string;
  readonly amount: string;
  readonly expiresAt: string;
}

/**
 * What approving again does after an answer that was lost or unreadable: the daemon
 * returns the unexpired approval whose merchant, item and amount match, never a second one.
 */
export const SAME_ADVANCE_APPROVAL_AGAIN = 'Approving the same merchant, item and amount again returns that approval, not a second one';

/** Routes remain derived from the canonical catalog/facade, never a second
 * hand-written URL table. Explicit-user metadata belongs only to answer clicks. */
function purchaseWindowRoute(action: 'status' | 'approve' | 'deny' | 'cancel'): RouteDefinition {
  const route = EXTRA_METHOD_ROUTES[`payments.purchase.${action}`];
  if (route?.method !== (action === 'status' ? 'GET' : 'POST')) {
    throw new Error('The connected client does not provide the purchase-window route.');
  }
  return route;
}

async function readPurchaseWindows(signal?: AbortSignal): Promise<PaymentPurchaseStatus> {
  const route = purchaseWindowRoute('status');
  return readPaymentWindowStatus(await requestJson(route.path, { method: 'GET', signal }));
}

async function answerPurchaseWindow(action: 'approve' | 'deny' | 'cancel', input: Pick<PaymentWindowView, 'purchaseId' | 'windowId'>, signal?: AbortSignal): Promise<PaymentWindowAnswer> {
  const route = purchaseWindowRoute(action);
  const purchaseId = input.purchaseId, windowId = input.windowId;
  const result = readPaymentWindowAnswer(await requestJson(route.path, { method: 'POST', body: { purchaseId, windowId, confirm: true }, explicitUserRequest: true, signal }));
  if (result.purchaseId !== purchaseId || result.windowId !== windowId) throw new Error('The purchase answer did not match the selected window. Refresh its status.');
  return result;
}

/** The owner's own POST payment acts other than window answers, by their catalog route. */
function ownerPaymentRoute(methodId: 'payments.purchase.securityCode' | 'payments.checkout.approve'): RouteDefinition {
  const route = EXTRA_METHOD_ROUTES[methodId];
  if (route?.method !== 'POST') throw new Error(`The connected daemon does not provide ${methodId}.`);
  return route;
}

/** Hand the typed card security code to the one purchase waiting for it. The code is sent once and kept nowhere here. */
async function supplyPurchaseSecurityCode(input: Pick<PaymentSecurityCodeRequestView, 'purchaseId' | 'windowId'>, code: string, signal?: AbortSignal): Promise<PaymentSecurityCodeAcceptance> {
  const route = ownerPaymentRoute('payments.purchase.securityCode');
  const purchaseId = input.purchaseId, windowId = input.windowId;
  const result = readPaymentSecurityCodeAcceptance(await requestJson(route.path, { method: 'POST',
    body: { purchaseId, windowId, code, confirm: true }, explicitUserRequest: true, signal }));
  if (result.purchaseId !== purchaseId || result.windowId !== windowId) throw new Error('The acknowledgement did not match the selected purchase. Refresh its status.');
  return result;
}

/** Approve one purchase in advance: the merchant's domain, the item, and the most it may cost. */
async function approvePurchaseInAdvance(input: { merchantDomain: string; item: string; amount: string }, signal?: AbortSignal): Promise<PaymentAdvanceApproval> {
  const route = ownerPaymentRoute('payments.checkout.approve');
  const raw = asRecord(await requestJson(route.path, { method: 'POST', body: { ...input, confirm: true }, explicitUserRequest: true, signal }));
  const field = (key: string): string => { const value = raw[key]; return typeof value === 'string' ? value : ''; };
  const result = { merchantDomain: field('merchantDomain'), item: field('item'), amount: field('amount'), expiresAt: field('expiresAt') };
  if (raw.approved !== true || !result.merchantDomain || !result.item || !result.amount || !result.expiresAt) {
    throw Object.assign(
      new Error(`The daemon received the request but its answer did not confirm the approval, so it may have been approved. ${SAME_ADVANCE_APPROVAL_AGAIN}.`),
      { code: 'OUTCOME_UNKNOWN' },
    );
  }
  return result;
}

async function stopPurchaseOperation(input: Pick<PaymentOperationView, 'purchaseId' | 'operationId'>, signal?: AbortSignal): Promise<PaymentOperationCancellation> {
  const route = purchaseWindowRoute('cancel');
  const purchaseId = input.purchaseId, operationId = input.operationId;
  const result = readPaymentOperationCancellation(await requestJson(route.path, { method: 'POST',
    body: { purchaseId, operationId, confirm: true }, explicitUserRequest: true, signal }));
  if (result.purchaseId !== purchaseId || result.operationId !== operationId) throw new Error('The stop acknowledgement did not match the selected purchase. Refresh its status.');
  return result;
}

async function reconcilePurchaseOperation(input: Pick<PaymentOperationView, 'purchaseId' | 'operationId'>,
  outcome: 'purchased' | 'not-purchased', signal?: AbortSignal): Promise<PaymentOperationView> {
  const purchaseId = input.purchaseId, operationId = input.operationId;
  const result = readPaymentOperation(await requestJson(PAYMENT_PURCHASE_RECONCILE_HTTP.path, { method: PAYMENT_PURCHASE_RECONCILE_HTTP.method,
    body: { purchaseId, operationId, outcome, inspectedMerchantHistory: true, confirm: true },
    explicitUserRequest: true, signal }));
  if (result.purchaseId !== purchaseId || result.operationId !== operationId || result.outcome !== `owner-confirmed-${outcome}`) {
    throw new Error('The reconciliation did not match the selected purchase. Refresh its status before taking action.');
  }
  return result;
}

// payments.cards.*, the ONLY path card material takes off this surface.
//
// create() carries the number, expiry, CVV and cardholder name to the
// daemon, which puts them in its own secret store encrypted at rest, under
// keys derived from the config path, daemon scope, so the daemon can read
// them for an unattended purchase with every surface closed. That is the
// owner's standing rule: anything configured on a surface stays available
// to the daemon after that surface is gone.
//
// payments.cards.* are REST-routed by the generated facade, so they resolve
// through EXTRA_METHOD_ROUTES with no hand-written row, and create()'s
// route is POST, which is what puts the card in the request BODY.
// invokeOperator sends a GET method's input as a query string; a route
// flipped to GET would therefore put a card number in a URL, in browser
// history and in every server log along the way. payments-cards.test.ts
// asserts the method stays POST for exactly that reason.
//
// There is deliberately NO read method for card material. list() answers
// with metadata only (id, label, brand, last four, kind, expiry month/year,
// declared issuer cap, and a materialComplete flag), and create()'s own
// response is that same metadata, it never echoes what was submitted,
// because an echo would be a read path and no read path exists.
export const paymentsClient = {
  purchase: {
    status: readPurchaseWindows,
    stopOperation: stopPurchaseOperation,
    reconcile: reconcilePurchaseOperation,
    approve: (input: Pick<PaymentWindowView, 'purchaseId' | 'windowId'>, signal?: AbortSignal) => answerPurchaseWindow('approve', input, signal),
    deny: (input: Pick<PaymentWindowView, 'purchaseId' | 'windowId'>, signal?: AbortSignal) => answerPurchaseWindow('deny', input, signal),
    cancel: (input: Pick<PaymentWindowView, 'purchaseId' | 'windowId'>, signal?: AbortSignal) => answerPurchaseWindow('cancel', input, signal),
    securityCode: supplyPurchaseSecurityCode,
  },
  checkout: {
    // The owner approves one purchase in advance; a matching begin within five minutes spends it.
    approve: approvePurchaseInAdvance,
  },
  cards: {
    // list() also carries `defaultCardId`, the card the daemon would charge.
    list: () => invokeOperator('payments.cards.list', {}),
    create: (input: PaymentCardCreateRequest) => invokeOperator('payments.cards.create', input),
    delete: (id: string) => invokeOperator('payments.cards.delete', { id }),
  },
};
