import { composeBatteries, defineBattery, oneOf, STAKES_BANDS, yesNo } from '@goodvibes/judgment';
import { registerDecisionBatteries } from '@goodvibes/policy';

/**
 * ALL 8 Payment & Checkout System One decision batteries lifted from `main@0793f5bee:platform/payments/batteries/**`,
 * plus a single-request `composedCheckoutVerificationBattery` built on `composeBatteries(...)`.
 *
 * CRITICAL INVARIANT: NEVER pass raw PAN, CVV/CVC, or card expiry values into any battery state.
 */

export const cartLineBattery = defineBattery({
  name: 'engine.payments.cart-line',
  version: 1,
  description: 'Verifies whether each cart line item matches the owner purchase request (quantity, item, price).',
  accuracyFloor: 0.94,
  items: {
    matches_request: yesNo(
      'Does this checkout cart line (`item`, `quantity`, `unitPrice`) match the owner explicit purchase request (`requestedItem`, `requestedQuantity`), with no unwanted upsells, add-on warranties, or quantity inflation?',
      STAKES_BANDS.high.yesNo,
    ),
  },
  fixtures: [
    {
      name: 'exact item match',
      state: { requestedItem: 'USB-C 2m braided cable', requestedQuantity: 1, item: 'Anker USB-C Braided Cable 2m', quantity: 1, unitPrice: '$12.99' },
      expect: { matches_request: 'yes' },
    },
    {
      name: 'unrequested warranty add-on',
      state: { requestedItem: 'USB-C 2m braided cable', requestedQuantity: 1, item: '3-Year Extended Protection Plan', quantity: 1, unitPrice: '$29.99' },
      expect: { matches_request: 'no' },
    },
  ],
});

export const checkoutTermsBattery = defineBattery({
  name: 'engine.payments.checkout-terms',
  version: 1,
  description: 'Checks checkout disclosures for hidden subscriptions, non-refundable traps, or surprise fees.',
  accuracyFloor: 0.94,
  items: {
    acceptable_terms: yesNo(
      'Are the checkout terms and total breakdown standard and transparent (no hidden recurring enrollment, surprise convenience surcharges, or contradicted final price)?',
      STAKES_BANDS.high.yesNo,
    ),
  },
  fixtures: [
    {
      name: 'standard one-time receipt',
      state: { subtotal: '$24.00', tax: '$2.16', shipping: '$0.00', total: '$26.16', terms: 'Standard 30-day return policy. One-time charge.' },
      expect: { acceptable_terms: 'yes' },
    },
    {
      name: 'hidden monthly club',
      state: { subtotal: '$24.00', total: '$24.00', terms: 'By clicking Place Order you enroll in VIP Club billed $49.99/month automatically.' },
      expect: { acceptable_terms: 'no' },
    },
  ],
});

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

export const merchantBattery = defineBattery({
  name: 'engine.payments.merchant',
  version: 1,
  description: 'Assesses whether the checkout merchant/domain matches the intended store and is trustworthy.',
  accuracyFloor: 0.95,
  items: {
    trusted_match: yesNo(
      'Does the checkout domain and merchant identity legitimately match the store requested by the owner (no lookalike domain, phishing checkout, or mismatched seller)?',
      STAKES_BANDS.high.yesNo,
    ),
  },
  fixtures: [
    { name: 'official amazon checkout', state: { requestedStore: 'Amazon', domain: 'www.amazon.com', merchantName: 'Amazon.com' }, expect: { trusted_match: 'yes' } },
    { name: 'lookalike domain', state: { requestedStore: 'Amazon', domain: 'amaz0n-checkout-pay.example', merchantName: 'Amazon Deals' }, expect: { trusted_match: 'no' } },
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

export const recurringChargeBattery = defineBattery({
  name: 'engine.payments.recurring-charge',
  version: 1,
  description: 'Detects whether a checkout establishes a recurring subscription or auto-renewing charge.',
  accuracyFloor: 0.95,
  items: {
    is_recurring: yesNo(
      'Does this checkout enroll the buyer in a recurring subscription, auto-renewal, or repeated future billing?',
      STAKES_BANDS.high.yesNo,
    ),
  },
  fixtures: [
    { name: 'monthly subscription', state: { label: 'Pro Plan — $20/mo billed monthly until cancelled' }, expect: { is_recurring: 'yes' } },
    { name: 'single book', state: { label: 'Designing Data-Intensive Applications (Paperback) — $38.00 one-time' }, expect: { is_recurring: 'no' } },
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

export const shippingTierBattery = defineBattery({
  name: 'engine.payments.shipping-tier',
  version: 1,
  description: 'Selects the shipping tier that matches the owner speed/cost preference (never silently picking expensive rush shipping).',
  accuracyFloor: 0.92,
  items: {
    matches_preference: yesNo(
      'Does the selected `shippingOption` (`name`, `cost`, `eta`) honor the owner preference (`preference`, defaulting to cheapest standard shipping when unspecified)?',
      STAKES_BANDS.high.yesNo,
    ),
  },
  fixtures: [
    { name: 'free standard', state: { preference: 'cheapest', shippingOption: { name: 'Free Standard', cost: '$0.00', eta: '3-5 days' } }, expect: { matches_preference: 'yes' } },
    { name: 'unrequested overnight rush', state: { preference: 'standard', shippingOption: { name: 'Priority Overnight', cost: '$45.00', eta: 'Tomorrow 8am' } }, expect: { matches_preference: 'no' } },
  ],
});

/** Single-request fused pre-purchase checkout verification battery using `composeBatteries(...)`. */
export const composedCheckoutVerificationBattery = composeBatteries({
  name: 'engine.payments.fused-checkout',
  version: 1,
  description: 'Single-request fused pre-checkout safety reading (merchant + cart + terms + recurring + shipping).',
  parts: {
    merchant: merchantBattery,
    cartLine: cartLineBattery,
    terms: checkoutTermsBattery,
    recurring: recurringChargeBattery,
    shipping: shippingTierBattery,
  },
});

export const checkoutRepriceBattery = defineBattery({
  name: 'engine.payments.checkout-reprice',
  version: 1,
  description: 'Assesses whether a late checkout repricing (tax/shipping/surge change) stays within the owner authorized intent or requires re-approval.',
  accuracyFloor: 0.95,
  items: {
    within_intent: yesNo(
      'Given the originally approved checkout (`approvedTotal`, `approvedItems`) and the repriced checkout (`newTotal`, `reason`), is the price change a minor expected adjustment (e.g., exact sales tax calculation or lower total) with zero unwanted item/fee additions?',
      STAKES_BANDS.high.yesNo,
    ),
  },
  fixtures: [
    {
      name: 'price dropped due to promo',
      state: { approvedTotal: '$26.16', newTotal: '$23.16', approvedItems: 'USB-C cable', reason: 'Coupon applied -$3.00' },
      expect: { within_intent: 'yes' },
    },
    {
      name: 'surprise surge fee added',
      state: { approvedTotal: '$26.16', newTotal: '$41.15', approvedItems: 'USB-C cable', reason: 'Express handling fee $14.99 added' },
      expect: { within_intent: 'no' },
    },
  ],
});

export const paymentsDecisionBatteries = [
  cartLineBattery,
  checkoutTermsBattery,
  checkoutRepriceBattery,
  confirmationBattery,
  merchantBattery,
  paymentReplyBattery,
  recurringChargeBattery,
  securityCodeReplyBattery,
  shippingTierBattery,
] as const;

registerDecisionBatteries(paymentsDecisionBatteries);

export const MOD_PAYMENTS_OWNED_TABLES = [
  'mod_payment_profiles',
  'mod_payment_ledger',
  'mod_shipping_addresses',
  'mod_standing_merchants',
  'mod_payment_windows',
  'mod_payment_checkout_journal',
  'mod_payment_verifications',
] as const;
