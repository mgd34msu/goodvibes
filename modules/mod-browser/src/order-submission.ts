/**
 * Order placement through the ordinary browser tools.
 *
 * A purchase is budgeted only when it runs through the checkout flow
 * (`payments.windows.open` -> `payments.checkout.fillCard` ->
 * `payments.checkout.submit`): that is where the owner's limits, the notice and the purchase record live. A
 * merchant's saved payment method lets a page take an order with one click,
 * so a control whose own label says it places an order is refused to every
 * caller except the payment flow, whatever its markup (submit button, plain
 * button, link, scripted role=button), and so is Enter or a submit in a form
 * whose default submit control says so. The refusal names the path that
 * applies the limits. A control whose label does not say so is not recognised,
 * and nothing claims such a click was budgeted.
 */

/** Labels a control uses to take an order and charge for it. */
const ORDER_LABEL = /\b(?:place|submit|complete|confirm|finish)\s+(?:my\s+|your\s+|the\s+)?(?:order|purchase|payment)\b|\b(?:buy|order|pay|checkout|check\s+out)\s+now\b|\bpay\s+(?:with|by|using|securely)\b|^\s*(?:pay|buy|purchase)\s*(?:[$€£¥₹]|\d|$)|\bconfirm\s+and\s+pay\b|\bsubscribe\s+and\s+pay\b/iu;

/** Case-sensitive uppercase ISO-4217 currency code + amount (e.g. "Pay USD 49.00", "Buy EUR 19,99") without matching lowercase words or "Pay FAQ". */
const ORDER_LABEL_CURRENCY_AMOUNT = /^\s*(?:[Pp][Aa][Yy]|[Bb][Uu][Yy]|[Pp][Uu][Rr][Cc][Hh][Aa][Ss][Ee])\s+[A-Z]{3}\s*[$€£¥₹]?\s*\d/u;

/** Well-known ISO-4217 currency codes (case-insensitive) paired with a numeric amount (e.g. "pay usd 49.00"). */
const ORDER_LABEL_KNOWN_CURRENCY_AMOUNT = /^\s*(?:pay|buy|purchase)\s+(?:usd|eur|gbp|jpy|cad|aud|chf|cny|inr|brl|mxn|krw|sgd|hkd|nzd|sek|nok|dkk|pln|zar|aed|sar|thb|idr|php|myr|vnd|twd|ils|czk|huf|ron)\s*[$€£¥₹]?\s*\d/iu;

/**
 * The same labels in the other languages merchants commonly check out in
 * (German, French, Spanish, Italian, Dutch, Portuguese). German law requires
 * the order button to read "zahlungspflichtig bestellen" or an equivalent.
 */
const ORDER_LABEL_OTHER = /\b(?:zahlungspflichtig|kostenpflichtig)\s+(?:bestellen|abschlie(?:ß|ss)en|buchen)\b|\bjetzt\s+(?:kaufen|bezahlen)\b|\bkaufen\s+und\s+bezahlen\b|\b(?:valider|confirmer|passer)\s+(?:la|ma)\s+commande\b|\b(?:acheter|payer)\s+maintenant\b|\bcommander\s+et\s+payer\b|\b(?:realizar|confirmar|finalizar|tramitar)\s+(?:el\s+|mi\s+)?(?:pedido|compra|pago)\b|\b(?:comprar|pagar)\s+(?:ahora|agora|ya)\b|\b(?:conferma|completa)\s+(?:l'|l’)?(?:ordine|acquisto)\b|\b(?:acquista|paga)\s+ora\b|\b(?:nu\s+kopen|nu\s+betalen|bestellen\s+en\s+betalen|bestelling\s+plaatsen)\b|\bfinalizar\s+(?:a\s+)?(?:encomenda|compra)\b/iu;

/** Phrases that, on a link, only lead to the checkout page rather than take the order. */
const CHECKOUT_ENTRY = /\b(?:checkout|check\s+out)\s+now\b/iu;

const paymentFlowActions = new WeakSet<object>();

/** The payment flow marks the ownership object of the one click it submits an order with. */
export function markPaymentCheckoutAction(ownership: object): void {
  paymentFlowActions.add(ownership);
}

/** Whether this click belongs to the payment flow's own submit. */
export function isPaymentCheckoutAction(ownership: object | undefined): boolean {
  return ownership !== undefined && paymentFlowActions.has(ownership);
}

const INVISIBLE_FORMAT_RE = /[\p{Cf}\u00AD]/gu;

/** Strip invisible Unicode format characters (ZWSP, ZWNJ, ZWJ, WJ, BOM, soft hyphen, bidi controls). */
export function stripInvisibleFormatChars(text: string): string {
  return text.replace(INVISIBLE_FORMAT_RE, '');
}

function matchesOrderLabel(label: string): boolean {
  return ORDER_LABEL.test(label)
    || ORDER_LABEL_CURRENCY_AMOUNT.test(label)
    || ORDER_LABEL_KNOWN_CURRENCY_AMOUNT.test(label)
    || ORDER_LABEL_OTHER.test(label);
}

/**
 * Whether a control's label says that activating it places an order. Code
 * only; no page reading. A link labelled only "Checkout now" goes to the
 * checkout, where the order itself is placed through the payment flow.
 */
export function placesOrder(element: { readonly name: string; readonly role?: string | undefined }): boolean {
  const label = stripInvisibleFormatChars(element.name.normalize('NFKC'));
  if (!matchesOrderLabel(label)) return false;
  if (element.role === 'link' && CHECKOUT_ENTRY.test(label)) {
    return matchesOrderLabel(label.replace(CHECKOUT_ENTRY, ' '));
  }
  return true;
}

/** What a page or a frame of a checkout wants from the buyer: the card, the order, or something that comes before those. */
export type CheckoutAsk = 'card' | 'order' | 'more';

/** Labels that lead on in a checkout or a sign-in, and not back to the shop, which a page says that is done. */
const LEADS_ON = /\b(?:continue|next|review\s+(?:my\s+|your\s+|the\s+)?(?:order|purchase|payment)|log\s*in|sign\s*in|weiter|anmelden|einloggen|continuer|suivant|se\s+connecter|continuar|siguiente|iniciar\s+sesión|continua|avanti|accedi|doorgaan|volgende|inloggen)\b/iu;
const LEADS_BACK = /\b(?:shop|shopping|store|einkauf\w*|achats|compras|comprando|acquisti|winkel\w*)\b/iu;
const TYPED_INTO: readonly string[] = ['text', 'email', 'password', 'tel', 'number'];

/** What a button of a checkout does by its label: it takes the order, or it leads on to the next step. */
export function buttonKind(control: { readonly name: string; readonly role?: string | undefined }): 'order' | 'on' | undefined {
  if (placesOrder(control)) return 'order';
  return LEADS_ON.test(control.name) && !LEADS_BACK.test(control.name) ? 'on' : undefined;
}

const isTypedInto = ({ tag, inputType }: { readonly tag: string; readonly inputType?: string | undefined }): boolean =>
  tag === 'input' && TYPED_INTO.includes(inputType || 'text');

/** Whether something can be typed on the page, such as the code of a bank. */
export const hasField = (controls: readonly { readonly tag: string; readonly inputType?: string | undefined; readonly place?: string | undefined }[]): boolean =>
  controls.some((each) => each.place !== 'hidden' && (isTypedInto(each) || each.inputType === 'date'));

const BUTTON_TAGS: readonly string[] = ['a', 'button', 'input', 'select', 'textarea'];
const BUTTON_ROLES: readonly string[] = ['button', 'link', 'menuitem', 'tab', 'switch', 'radio', 'checkbox', 'combobox', 'textbox'];

/** Whether the name is that of the control alone. A whole row that can be clicked also has the words of the buttons in it. */
export const isNamedButton = ({ tag, role = '' }: { readonly tag: string; readonly role?: string | undefined }): boolean =>
  BUTTON_TAGS.includes(tag) || BUTTON_ROLES.includes(role);

/** Reads that from the controls that can be seen. */
export function checkoutAsks(controls: readonly {
  readonly tag: string;
  readonly name: string;
  readonly role?: string | undefined;
  readonly inputType?: string | undefined;
  readonly cardField?: boolean | undefined;
  readonly place?: string | undefined;
}[]): readonly CheckoutAsk[] {
  const asks = new Set<CheckoutAsk>();
  for (const control of controls) {
    if (control.place === 'hidden' || !isNamedButton(control)) continue;
    const kind = buttonKind(control);
    if (control.cardField) asks.add('card');
    else if (isTypedInto(control) || kind === 'on') asks.add('more');
    else if (kind === 'order') asks.add('order');
  }
  return [...asks];
}

export const ORDER_SUBMIT_REFUSAL_FIX =
  'Read the checkout and run the governed payment flow using the payment tools (payments_checkout_verify -> payments_window_open -> payments_window_fill_card -> payments_window_submit_order; daemon RPCs: payments.windows.open -> payments.checkout.fillCard -> payments.checkout.submit); it applies the user\'s spending limits and sends the order once. For a button that needs no card, such as "Pay with PayPal", leave out payments_window_fill_card and set requireLiveCardFilled false.';
