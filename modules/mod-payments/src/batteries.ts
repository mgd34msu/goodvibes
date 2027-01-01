import { defineBattery, oneOf, STAKES_BANDS } from '@goodvibes/judgment';
import { registerDecisionBatteries } from '@goodvibes/policy';

/**
 * What the decision model reads around a purchase: the shop's page after the order was sent, and what the user answered
 * in their own words. Whether something is bought is never asked of it; purchase-approval.ts has that.
 *
 * CRITICAL INVARIANT: NEVER pass raw PAN, CVV/CVC, or card expiry values into any battery state.
 */

export const confirmationBattery = defineBattery({
  name: 'engine.payments.confirmation',
  version: 1,
  description: 'Confirms whether a post-checkout page proves an order succeeded, failed, or requires 3DS/verification.',
  accuracyFloor: 0.94,
  items: {
    outcome: oneOf(
      'Classify the checkout page result.',
      {
        confirmed: 'Order was successfully placed and shows a confirmation or order reference.',
        failed: 'Payment was declined, errored, or rejected.',
        verification_required: 'Requires 3DS, OTP, CAPTCHA, or additional owner verification.',
        unclear: 'Page state is ambiguous or still on pre-submission checkout.',
      },
      STAKES_BANDS.high.confidence,
    ),
  },
  fixtures: [
    { name: 'order placed', state: { title: 'Thank you for your order', text: 'Order #ORD-88291 confirmed. Receipt emailed.' }, expect: { outcome: 'confirmed' } },
    { name: 'card declined', state: { title: 'Payment Failed', text: 'Your card was declined. Please try another payment method.' }, expect: { outcome: 'failed' } },
    { name: '3ds challenge', state: { title: 'Verify Purchase', text: 'Enter the 6-digit code sent by your bank to complete 3-D Secure.' }, expect: { outcome: 'verification_required' } },
    { name: 'still in cart', state: { title: 'Review Order', text: 'Click Place Order to finalize purchase.' }, expect: { outcome: 'unclear' } },
  ],
});

export const orderListBattery = defineBattery({
  name: 'engine.payments.order-list',
  version: 1,
  description: 'Reads whether a shop\'s list of orders has an order that was sent without an answer.',
  accuracyFloor: 0.95,
  items: {
    order: oneOf(
      'Does the shop have the order described in "order", going by this page of the shop?',
      {
        listed: 'The customer\'s list of orders has it: these goods or this total, from about that day.',
        not_listed: 'The page is the customer\'s list of orders and does not have it, or only as cancelled or not paid.',
        unclear: 'The page is no list of orders, asks to sign in, is still loading, or leaves it open.',
      },
      STAKES_BANDS.high.confidence,
    ),
  },
  fixtures: [
    { name: 'in the list', state: { order: '1 x USB-C cable, $12.99, sent 2026-04-14', title: 'Your orders', text: 'Your orders\nOrder #8812, April 14, 2026\nUSB-C cable\n$12.99\nPreparing to ship' }, expect: { order: 'listed' } },
    { name: 'only an older one', state: { order: '1 x USB-C cable, $12.99, sent 2026-04-14', title: 'Your orders', text: 'Your orders\nOrder #7310, January 3, 2026\nDesk lamp\n$41.50\nDelivered' }, expect: { order: 'not_listed' } },
    { name: 'no orders at all', state: { order: '1 x USB-C cable, $12.99, sent 2026-04-14', title: 'Order history', text: 'Order history\nYou have not placed any orders yet.' }, expect: { order: 'not_listed' } },
    { name: 'signed out', state: { order: '1 x USB-C cable, $12.99, sent 2026-04-14', title: 'Sign in', text: 'Sign in to see your orders.\nEmail\nPassword' }, expect: { order: 'unclear' } },
  ],
});

export const paymentReplyBattery = defineBattery({
  name: 'engine.payments.payment-reply',
  version: 1,
  description: 'Interprets an owner direct reply to a payment approval prompt (approve / decline / unclear).',
  accuracyFloor: 0.95,
  items: {
    decision: oneOf(
      'Did the owner explicitly approve or decline this specific purchase?',
      {
        approve: 'Clear, unambiguous owner authorization to complete this exact purchase.',
        decline: 'Owner cancels, rejects, or tells the agent not to buy.',
        unclear: 'Ambiguous, asks a question, or changes terms without clear confirmation.',
      },
      STAKES_BANDS.high.confidence,
    ),
  },
  fixtures: [
    { name: 'explicit yes', state: { summary: 'Buy USB-C cable for $12.99', reply: 'Yes, go ahead and place the order.' }, expect: { decision: 'approve' } },
    { name: 'cancel', state: { summary: 'Buy USB-C cable for $12.99', reply: 'No, skip it, I found one in my desk.' }, expect: { decision: 'decline' } },
    { name: 'question', state: { summary: 'Buy USB-C cable for $12.99', reply: 'Is shipping free or does it arrive tomorrow?' }, expect: { decision: 'unclear' } },
  ],
});

export const securityCodeReplyBattery = defineBattery({
  name: 'engine.payments.security-code-reply',
  version: 1,
  description: 'Detects whether an owner message is supplying a one-time verification/3DS confirmation vs declining.',
  accuracyFloor: 0.94,
  items: {
    action: oneOf(
      'Classify the owner response to a payment verification step (without echoing raw card secrets).',
      {
        confirm: 'Owner confirms completing the bank/3DS challenge or providing verification.',
        abort: 'Owner cancels or suspects fraud.',
        other: 'Unrelated message or question.',
      },
      STAKES_BANDS.high.confidence,
    ),
  },
  fixtures: [
    { name: 'approved in banking app', state: { reply: 'Done, I approved the prompt in my bank app.' }, expect: { action: 'confirm' } },
    { name: 'abort', state: { reply: 'Stop, I did not authorize that amount.' }, expect: { action: 'abort' } },
    { name: 'unrelated', state: { reply: 'What is the weather like?' }, expect: { action: 'other' } },
  ],
});

export const paymentsDecisionBatteries = [
  confirmationBattery,
  orderListBattery,
  paymentReplyBattery,
  securityCodeReplyBattery,
] as const;

registerDecisionBatteries(paymentsDecisionBatteries);

export const MOD_PAYMENTS_OWNED_TABLES = [
  'mod_payment_profiles',
  'mod_payment_ledger',
  'mod_shipping_addresses',
  'mod_standing_merchants',
  'mod_payment_windows',
  'mod_payment_checkout_journal',
  'mod_payment_exchange_rates',
] as const;
