import { sameRegistrableDomain } from '@goodvibes/policy';

/** A service that takes card payments for shops, in a frame of its own on the shop's page. */
export interface PaymentService {
  /** The site a person knows it by. */
  readonly site: string;
  /** The hosts its card fields come from. `*.` stands for every name below that one. */
  readonly hosts: readonly string[];
}

/** Each host is named by the service itself, at the address above it or in the code it publishes there. */
export const PAYMENT_SERVICES: readonly PaymentService[] = [
  // https://docs.stripe.com/security/guide (hooks.stripe.com, also named there, is where the bank asks, not where the card goes)
  { site: 'stripe.com', hosts: ['js.stripe.com', '*.js.stripe.com', 'checkout.stripe.com'] },
  // The policy header of Shopify's own shop.com allows both as frames. checkout.shopifycs.com also answers with Shopify's
  // policy header for its card fields ("source_app=cardfields").
  { site: 'shopify.com', hosts: ['checkout.pci.shopifyinc.com', 'checkout.shopifycs.com'] },
  // https://braintree.github.io/braintree-web/current/
  { site: 'braintreepayments.com', hosts: ['assets.braintreegateway.com'] },
  // https://docs.adyen.com/online-payments/web-best-practices
  { site: 'adyen.com', hosts: ['*.adyen.com'] },
  // https://developer.squareup.com/docs/web-payments/content-security-policy
  { site: 'squareup.com', hosts: ['web.squarecdn.com'] },
  // https://developer.paypal.com/sdk/js/csp/
  { site: 'paypal.com', hosts: ['*.paypal.com'] },
  // https://www.checkout.com/docs/payments/accept-payments/upgrade-to-flow-from-frames/upgrade-from-frames-for-web
  { site: 'checkout.com', hosts: ['*.checkout.com'] },
  // https://docs.mollie.com/docs/mollie-components
  { site: 'mollie.com', hosts: ['js.mollie.com'] },
  // https://github.com/recurly/recurly-js, lib/recurly.js and lib/recurly/hosted-field.js: the frame is field.html at its API
  { site: 'recurly.com', hosts: ['api.recurly.com', 'api.eu.recurly.com'] },
  // https://developer.cybersource.com/demo/doc/microform_doc.html: "Microform is served over TLS 1.2+ from flex.cybersource.com"
  { site: 'cybersource.com', hosts: ['flex.cybersource.com'] },
  // https://cdn.paddle.com/paddle/v2/paddle.js: its checkoutFrontEndBase
  { site: 'paddle.com', hosts: ['buy.paddle.com'] },
  // https://developer.spreedly.com/docs/securing-iframe
  { site: 'spreedly.com', hosts: ['*.spreedly.com'] },
  // https://www.chargebee.com/docs/billing/2.0/kb/billing/content-security-policy-for-the-checkout-page
  { site: 'chargebee.com', hosts: ['*.chargebee.com'] },
  // https://developer.authorize.net/api/reference/features/accept-hosted.html
  { site: 'authorize.net', hosts: ['accept.authorize.net'] },
  // https://docs.worldpay.com/access/products/checkout/web/card-only
  { site: 'worldpay.com', hosts: ['access.worldpay.com'] },
];

export function paymentServiceAt(host: string): PaymentService | undefined {
  return PAYMENT_SERVICES.find(({ hosts }) => hosts.some((each) => (each.startsWith('*.') ? host.endsWith(each.slice(1)) : host === each)));
}

/** A frame on the shop's page: its address, and those of the frames around it, the page itself last. */
export interface FrameOnPage {
  readonly url: string;
  /** Missing when one of them isn't known. */
  readonly around?: readonly string[] | undefined;
}

/** Who gets the card with what is typed into a frame: a payment service, by its site, or another host of the shop. */
export interface CardReceiver {
  readonly to: string;
  readonly isShop: boolean;
}

/** Why the card doesn't go into a frame. */
export interface NoReceiver {
  readonly refused: 'notSecure' | 'unknown' | 'notSeen' | 'inStranger';
  readonly host?: string | undefined;
  /** The host around it that isn't the shop's. */
  readonly around?: string | undefined;
}

function secureHost(url: string): string | undefined {
  try {
    const { protocol, username, password, hostname } = new URL(url);
    return protocol === 'https:' && !username && !password ? hostname.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Who gets what is typed into a frame of a shop's page. The card goes to the shop's own hosts and to payment services, and
 * only into a frame that nobody else has put around it.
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
  return { to: service?.site ?? host, isShop };
}

/** Whether the question before a purchase named somebody else than the service that would get the card now. */
export function isOtherService(named: string | undefined, now: CardReceiver | undefined): boolean {
  return named !== undefined && now !== undefined && !now.isShop && now.to !== named;
}

/** The part of the question before a purchase that says who gets the card. */
export function sayWhoGetsCard(to: string, shopDomain: string): string {
  return sameRegistrableDomain(to, shopDomain)
    ? `The card goes to ${to}, which belongs to the shop.`
    : `The card goes to ${to}, which takes the payments for this shop.`;
}
