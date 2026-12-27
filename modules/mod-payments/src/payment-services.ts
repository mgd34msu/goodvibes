import { sameRegistrableDomain } from '@goodvibes/policy';

/** A service that takes card payments for shops, in a frame on the shop's page or on a page of its own. */
export interface PaymentService {
  /** The site a person knows it by. */
  readonly site: string;
  /** The hosts of its card fields and of its payment pages. `*.` stands for every name below that one. */
  readonly hosts: readonly string[];
}

/** Each host is named by the service itself, at the address above it or in the code it publishes there. */
export const PAYMENT_SERVICES: readonly PaymentService[] = [
  // https://docs.stripe.com/security/guide (hooks.stripe.com, also named there, is where the bank asks, not where the card goes)
  // https://docs.stripe.com/api/payment-link/object: buy, book and donate are what the address of a payment link begins with
  { site: 'stripe.com', hosts: ['js.stripe.com', '*.js.stripe.com', 'checkout.stripe.com', 'buy.stripe.com', 'book.stripe.com', 'donate.stripe.com'] },
  // The policy header of Shopify's own shop.com allows both as frames. checkout.shopifycs.com also answers with Shopify's
  // policy header for its card fields ("source_app=cardfields").
  { site: 'shopify.com', hosts: ['checkout.pci.shopifyinc.com', 'checkout.shopifycs.com'] },
  // https://braintree.github.io/braintree-web/current/
  { site: 'braintreepayments.com', hosts: ['assets.braintreegateway.com'] },
  // https://docs.adyen.com/online-payments/web-best-practices
  { site: 'adyen.com', hosts: ['*.adyen.com'] },
  // https://developer.squareup.com/docs/web-payments/content-security-policy
  // https://developer.squareup.com/reference/square/checkout-api/create-payment-link: both are in its example of an answer
  { site: 'squareup.com', hosts: ['web.squarecdn.com', 'square.link', 'checkout.square.site'] },
  // https://developer.paypal.com/sdk/js/csp/
  { site: 'paypal.com', hosts: ['*.paypal.com'] },
  // https://www.checkout.com/docs/payments/accept-payments/upgrade-to-flow-from-frames/upgrade-from-frames-for-web
  { site: 'checkout.com', hosts: ['*.checkout.com'] },
  // https://docs.mollie.com/docs/mollie-components
  // https://docs.mollie.com/reference/handling-errors: the page of a payment is https://www.mollie.com/payscreen/select-method/…
  { site: 'mollie.com', hosts: ['js.mollie.com', 'www.mollie.com'] },
  // https://github.com/recurly/recurly-js, lib/recurly.js and lib/recurly/hosted-field.js: the frame is field.html at its API
  // https://docs.recurly.com/recurly-subscriptions/docs/hosted-payment-pages: https://:your_subdomain.recurly.com/subscribe/…
  { site: 'recurly.com', hosts: ['*.recurly.com'] },
  // https://developer.cybersource.com/demo/doc/microform_doc.html: "Microform is served over TLS 1.2+ from flex.cybersource.com"
  // https://developer.cybersource.com/docs/cybs/en-us/endpoints/reference/all/na/endpoints.md: the pages of Secure Acceptance
  { site: 'cybersource.com', hosts: ['flex.cybersource.com', 'secureacceptance.cybersource.com', 'secureacceptance.in.cybersource.com'] },
  // https://cdn.paddle.com/paddle/v2/paddle.js: its checkoutFrontEndBase
  { site: 'paddle.com', hosts: ['buy.paddle.com'] },
  // https://developer.spreedly.com/docs/securing-iframe
  { site: 'spreedly.com', hosts: ['*.spreedly.com'] },
  // https://www.chargebee.com/docs/billing/2.0/kb/billing/content-security-policy-for-the-checkout-page
  { site: 'chargebee.com', hosts: ['*.chargebee.com'] },
  // https://developer.authorize.net/api/reference/features/accept-hosted.html
  { site: 'authorize.net', hosts: ['accept.authorize.net'] },
  // https://docs.worldpay.com/access/products/checkout/web/card-only
  // https://docs.worldpay.com/access/products/hosted-payment-pages/setup-a-payment
  { site: 'worldpay.com', hosts: ['access.worldpay.com', 'payments.worldpay.com'] },
];

export function paymentServiceAt(host: string): PaymentService | undefined {
  return PAYMENT_SERVICES.find(({ hosts }) => hosts.some((each) => (each.startsWith('*.') ? host.endsWith(each.slice(1)) : host === each)));
}

/** A frame on the page of a payment: its address, and those of the frames around it, the page itself last. */
export interface FrameOnPage {
  readonly url: string;
  /** Missing when one of them isn't known. */
  readonly around?: readonly string[] | undefined;
}

/** Who gets the card with what is typed somewhere: a payment service, by its site, or a host of the shop. */
export interface CardReceiver {
  readonly to: string;
  readonly isShop: boolean;
}

/** Why the card doesn't go into a frame, or with the other reasons into a page. */
export interface NoReceiver<Why = 'notSecure' | 'unknown' | 'notSeen' | 'inStranger'> {
  readonly refused: Why;
  readonly host?: string | undefined;
  /** The host around it, or before it, that isn't the shop's. */
  readonly around?: string | undefined;
}

export type NotOnPage = NoReceiver<'notSecure' | 'unknown' | 'notFromShop' | 'fromStranger'>;

/** The host of an https: address without a user name in it. */
export function secureHost(url: string): string | undefined {
  try {
    const { protocol, username, password, hostname } = new URL(url);
    return protocol === 'https:' && !username && !password ? hostname.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a page is one of a payment service, which speaks of the payment and not of the order. */
export function isServicePage(url: string): boolean {
  const host = secureHost(url);
  return host !== undefined && paymentServiceAt(host) !== undefined;
}

/** A purchase can begin at a payment service itself, with a payment link. Its card fields are those of that page then. */
function receiverAtShop(host: string, shopDomain: string): CardReceiver {
  const service = paymentServiceAt(host);
  return { to: service && service === paymentServiceAt(shopDomain) ? shopDomain : host, isShop: true };
}

/**
 * Who gets what is typed into a frame on the page of a payment. The card goes to the shop's own hosts and to payment
 * services, and only into a frame that nobody else has put around it.
 */
export function receiverOf(frame: FrameOnPage, shopDomain: string): CardReceiver | NoReceiver {
  const host = secureHost(frame.url);
  if (host === undefined) return { refused: 'notSecure' };
  const isShop = sameRegistrableDomain(host, shopDomain);
  const service = isShop ? undefined : paymentServiceAt(host);
  if (!isShop && !service) return { refused: 'unknown', host };
  if (!frame.around?.length) return { refused: 'notSeen', host };
  for (const url of frame.around) {
    const around = secureHost(url);
    const belongs = around !== undefined && (sameRegistrableDomain(around, shopDomain) || (service !== undefined && paymentServiceAt(around) === service));
    if (!belongs) return { refused: 'inStranger', host, around };
  }
  return service ? { to: service.site, isShop } : receiverAtShop(host, shopDomain);
}

/** A site as a person knows it: a payment service by its name, any other by its host. */
export function siteOf(url: string): string {
  const { hostname } = new URL(url);
  return paymentServiceAt(hostname)?.site ?? hostname;
}

/**
 * Whether a frame and all around it belong to the shop or to payment services. One service can hold the button of another,
 * and no card goes into such a frame.
 */
export function isAmongPayees({ url, around }: FrameOnPage, shopDomain: string): boolean {
  return around !== undefined && around.length > 0 && [url, ...around].every((each) => {
    const host = secureHost(each);
    return host !== undefined && (sameRegistrableDomain(host, shopDomain) || paymentServiceAt(host) !== undefined);
  });
}

/**
 * Who gets what is typed into a page itself: the shop, or a payment service when the shop led to its page. `sites` are
 * those that led there, the nearest first. Only payment services may lie between it and the shop.
 */
export function receiverOfPage(url: string, sites: readonly string[], shopDomain: string): CardReceiver | NotOnPage {
  const host = secureHost(url);
  if (host === undefined) return { refused: 'notSecure' };
  if (sameRegistrableDomain(host, shopDomain)) return receiverAtShop(host, shopDomain);
  const service = paymentServiceAt(host);
  if (!service) return { refused: 'unknown', host };
  for (const site of sites) {
    const before = secureHost(site);
    if (before !== undefined && sameRegistrableDomain(before, shopDomain)) return { to: service.site, isShop: false };
    if (before === undefined || !paymentServiceAt(before)) return { refused: 'fromStranger', host, around: before ?? site };
  }
  return { refused: 'notFromShop', host };
}

/** Why nothing is filled in or ordered on a page, for the agent. */
export function sayPageRefused({ refused, host, around }: NotOnPage, shopDomain: string): string {
  switch (refused) {
    case 'unknown': return `This page is at "${host}", not at the shop (${shopDomain}), and GoodVibes doesn't know it as a page of a payment service. The card and the order go only to the shop and to known payment services, so nothing was filled in or pressed. Tell the user to buy it in the shop themselves.`;
    case 'fromStranger': return `This page of ${host} was reached from "${around}", which isn't the shop's (${shopDomain}), so nothing was filled in or pressed. Open the shop's checkout and go on from there. If it always leads here this way, tell the user to buy it in the shop themselves.`;
    case 'notFromShop': return `This page of ${host} was not reached from the shop (${shopDomain}), so it isn't known whose payment it is. Nothing was filled in or pressed. Open the shop's checkout and go on from there. If the purchase begins on this page, as with a payment link, open the purchase with merchantDomain "${host}".`;
    case 'notSecure': return 'The page has to be at an https: address without a user name in it, so nothing was filled in or pressed.';
  }
}

/** Whether the question before a purchase named others than the service that would get the card now. */
export function isOtherService(named: readonly string[] | undefined, now: CardReceiver | undefined): boolean {
  return named !== undefined && now !== undefined && !now.isShop && !named.includes(now.to);
}

/** The part of the question before a purchase that says who gets the card. There are several when the page offers a choice. */
export function sayWhoGetsCard(to: readonly string[], shopDomain: string): string {
  const own = to.filter((each) => sameRegistrableDomain(each, shopDomain));
  const services = to.filter((each) => !own.includes(each));
  return `The card goes to ${[
    ...(own.length > 0 ? [`${own.join(' or ')}, which ${own.length > 1 ? 'belong' : 'belongs'} to the shop`] : []),
    ...(services.length > 0 ? [`${services.join(' or ')}, which ${services.length > 1 ? 'take' : 'takes'} the payments for this shop`] : []),
  ].join(', or to ')}.`;
}
