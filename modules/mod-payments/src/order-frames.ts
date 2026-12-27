/** The frames of a page when an order is sent from it: where the button may lie, which total they show, and which of them can answer. */
import { sameRegistrableDomain } from '@goodvibes/policy';
import type { CheckoutAsk, CheckoutFrame, CheckoutFrames } from './fill-card.ts';
import type { BankPlace, OtherPlace, SentOrder, StrangerPlace } from './order-answer.ts';
import { isAmongPayees, paymentServiceAt, receiverOf, secureHost, siteOf, type CardReceiver, type FrameOnPage } from './payment-services.ts';
import type { TermsReading } from './terms-check.ts';

const LOOK_AGAIN = 'Nothing was pressed. Look at the page again with browser_snapshot.';
const NOTHING_DONE = 'Nothing was typed or pressed.';

export type PlaceOfButton =
  /** The frame it lies in, or none when it is on the page itself. */
  | { readonly frame?: CheckoutFrame | undefined }
  | {
    readonly refused: string;
    /** The fields of the card are empty again. */
    readonly isCardGone?: boolean | undefined;
  };

/**
 * Whether a button can be pressed for a purchase: one on the page itself, or in the frame that the card was filled into.
 * As long as no card is in, also one in a frame of the shop or of a payment service, such as "Pay with PayPal".
 */
export function placeOfButton(ref: string, lookedAt: FrameOnPage | undefined, { frames, isCardGone }: CheckoutFrames, shopDomain: string, isCardIn: boolean): PlaceOfButton {
  if (!lookedAt) return {};
  if (isCardGone && isCardIn) {
    return {
      isCardGone,
      refused: 'The frame with the card fields was loaded anew since the card was filled in, so the fields are empty again. Nothing was pressed. Look at the page with browser_snapshot, fill in the card again, then send the order.',
    };
  }
  const frame = frames.find(({ refs }) => refs.includes(ref));
  if (frame?.url !== lookedAt.url) return { refused: `The frame that ${ref} was in is gone, or it shows another page by now. ${LOOK_AGAIN}` };
  const { hostname } = new URL(frame.url);
  const isTaken = isCardIn ? 'to' in receiverOf(frame, shopDomain) : isAmongPayees(frame, shopDomain);
  if (!isTaken) return { refused: `${ref} is in a frame of "${hostname}" that no order is sent from: only the shop and known payment services take one. Nothing was pressed. Tell the user to buy it in the shop themselves.` };
  if (isCardIn && !frame.holdsCard) return { refused: `${ref} is in a frame of ${hostname} that the card was not filled into. An order is sent with a button on the shop's page or in the frame with the card. ${LOOK_AGAIN}` };
  if (!frame.isSeen) return { refused: `${ref} can't be seen on the page, so it was not pressed. ${LOOK_AGAIN}` };
  return { frame };
}

/**
 * The page or the frame in which something may be done for the bank: one that has come up since the order was sent, and isn't
 * the shop's. A payment service can ask for a code in the bank's place, but not where the card is.
 */
export function placeAtBank({ refs, page, shopDomain, frameOf, frames, known }: {
  readonly refs: readonly string[];
  /** The page itself, for a control that is in no frame. */
  readonly page: BankPlace;
  readonly shopDomain: string;
  readonly frameOf: (ref: string) => FrameOnPage | undefined;
  readonly frames: readonly CheckoutFrame[];
  /** What there was before the order. */
  readonly known: SentOrder['known'];
}): { readonly place: BankPlace } | { readonly refused: string } {
  const [first, ...others] = refs.map((ref) => {
    const lookedAt = frameOf(ref);
    if (!lookedAt) return { ...page, isSeen: true, holdsCard: false };
    const frame = frames.find((each) => each.refs.includes(ref));
    return frame?.url === lookedAt.url ? { ...frame, pageId: page.pageId } : undefined;
  });
  if (!first || others.some((each) => each?.id !== first.id)) return { refused: `The page has changed, or these controls are not in the same frame. ${LOOK_AGAIN}` };
  const { id, pageId, url, isSeen, holdsCard } = first;
  const host = secureHost(url);
  if (host === undefined) return { refused: `The page has to be at an https: address without a user name in it. ${NOTHING_DONE}` };
  if (sameRegistrableDomain(host, shopDomain)) return { refused: `${host} belongs to the shop. What the bank asks for is given only on the bank's own page. ${NOTHING_DONE}` };
  const isService = paymentServiceAt(host) !== undefined;
  const wasThere = known.some((each) => each.id === id && (isService ? each.url.split('#')[0] === url.split('#')[0] : URL.parse(each.url)?.host === URL.parse(url)?.host));
  if (wasThere || holdsCard) return { refused: `This part of ${host} was there before the order was sent, so it isn't where the bank asks. ${NOTHING_DONE}` };
  if (!isSeen) return { refused: `The frame of ${host} can't be seen on the page. ${LOOK_AGAIN}` };
  return { place: { id, pageId, url } };
}

const receiverIn = (frame: CheckoutFrame, shopDomain: string): CardReceiver | undefined => {
  const receiver = receiverOf(frame, shopDomain);
  return 'to' in receiver ? receiver : undefined;
};

/**
 * Compares the total wherever it stands, on the page or in the frames with the card and with the button. All that show one
 * have to show the approved one.
 */
export async function readTotal(input: {
  readonly page: { readonly title: string; readonly text: string; readonly frameTexts?: readonly string[] | undefined };
  readonly frames: readonly CheckoutFrame[];
  readonly shopDomain: string;
  /** The approved total in words. */
  readonly approved: string;
  readonly readTerms: (title: string, text: string) => Promise<TermsReading>;
}): Promise<TermsReading> {
  const { page, shopDomain, approved, readTerms } = input;
  const own = await readTerms(page.title, page.text);
  let total = own.hasNoTotal && page.frameTexts?.length ? await readTerms(page.title, [page.text, ...page.frameTexts].join('\n')) : own;
  if (!total.ok && !total.hasNoTotal) return total;
  for (const frame of input.frames) {
    if (!frame.text || !isAmongPayees(frame, shopDomain)) continue;
    const site = siteOf(frame.url);
    const there = await readTerms('', frame.text);
    if (!there.ok && !there.hasNoTotal) {
      const place = `${total.ok ? `the page displays ${approved}, and the` : 'the'} frame of ${site}`;
      return {
        ok: false,
        reason: there.otherTotal === undefined
          ? `The total was compared in the frame of ${site} as well. ${there.reason}`
          : `Checkout total mismatch: ${place} displays ${there.otherTotal}, expected approved total ${approved}.`,
      };
    }
    if (there.ok) total = there;
  }
  return total;
}

/** What the frames that can be seen want from the buyer. */
export const asksOfFrames = (frames: readonly CheckoutFrame[]): readonly CheckoutAsk[] => frames.flatMap(({ isSeen, asks = [] }) => (isSeen ? asks : []));

/**
 * What the page shows in frames: those of the shop and of payment services, which can answer an order, and those of others,
 * of which the buyer's bank may be one.
 */
export function placesIn(pageId: string, frames: readonly CheckoutFrame[], shopDomain: string): { readonly places: readonly OtherPlace[]; readonly strangers: readonly StrangerPlace[] } {
  const places: OtherPlace[] = [];
  const strangers: StrangerPlace[] = [];
  for (const frame of frames) {
    if (!frame.isSeen) continue;
    const { id, url, text, hasField = false } = frame;
    const receiver = receiverIn(frame, shopDomain);
    if (receiver) places.push({ id, pageId, url, text, isService: !receiver.isShop });
    else strangers.push({ id, pageId, url, text, hasField });
  }
  return { places, strangers };
}
