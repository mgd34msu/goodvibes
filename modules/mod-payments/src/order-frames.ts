/** The frames of a page when an order is sent from it: where the button may lie, which total they show, and which of them can answer. */
import type { CheckoutAsk, CheckoutFrame, CheckoutFrames } from './fill-card.ts';
import type { OtherPlace } from './order-answer.ts';
import { isAmongPayees, receiverOf, siteOf, type CardReceiver, type FrameOnPage } from './payment-services.ts';
import type { TermsReading } from './terms-check.ts';

const LOOK_AGAIN = 'Nothing was pressed. Look at the page again with browser_snapshot.';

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

/** The frames of the shop and of payment services that the page shows. What any other one says of an order doesn't count. */
export function answeringPlaces(frames: readonly CheckoutFrame[], shopDomain: string): readonly OtherPlace[] {
  return frames.flatMap((frame) => {
    const receiver = frame.isSeen ? receiverIn(frame, shopDomain) : undefined;
    return receiver ? [{ id: frame.id, url: frame.url, text: frame.text, isService: !receiver.isShop }] : [];
  });
}
