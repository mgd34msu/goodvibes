/** For `mod-payments` only: the frames of a shop's page, as a purchase reads them and sends its order from them. */
import { firstChars } from '@goodvibes/contracts';
import { KEPT_TEXT_CHARS } from './controller-actions.ts';
import type { BrowserControllerHost, PlacedFrame } from './controller-host.ts';
import { isCardFrame, isFrameSeen, readOtherFrames, readPageScript } from './frames.ts';
import { checkoutAsks, hasField, type CheckoutAsk } from './order-submission.ts';
import { isCardFieldControl } from './snapshot.ts';

export interface CheckoutFrame {
  /** Stays the same while the frame is on the page. */
  readonly id: string;
  readonly url: string;
  /** The addresses of the frames around it, the page itself last. Missing when one of them isn't known. */
  readonly around?: readonly string[] | undefined;
  readonly text: string;
  /** A person can see the place where it sits in the page. */
  readonly isSeen: boolean;
  /** The card was typed into it, and nothing was loaded into it since. */
  readonly holdsCard: boolean;
  /** Its controls, by the refs they had when the page was looked at last. */
  readonly refs: readonly string[];
  readonly asks: readonly CheckoutAsk[];
  readonly hasField: boolean;
}

export interface CheckoutFrames {
  readonly frames: readonly CheckoutFrame[];
  /** The card was typed into a frame, and that one is gone or was loaded anew. */
  readonly isCardGone: boolean;
}

const keyOf = ({ address: { cdpSessionId, frameId } }: PlacedFrame): string => JSON.stringify([cdpSessionId, frameId]);

export async function readCheckoutFrames(host: BrowserControllerHost, pageId: string, sessionId: string): Promise<CheckoutFrames> {
  const { page, cdp } = host.requireCdp(pageId);
  const mark = host.cardMarks.get(pageId);
  const known = [...host.controlFrames.get(pageId) ?? []].map(([ref, placed]) => ({ ref, key: keyOf(placed) }));
  const read = await readOtherFrames(host, cdp, pageId, readPageScript());
  const holdsCard = async ({ address }: PlacedFrame): Promise<boolean> => {
    if (mark === undefined) return false;
    const { evalRes } = await host.evaluateInIsolatedWorld(cdp, isCardFrame(mark), address);
    return (evalRes['result'] as { readonly value?: unknown } | undefined)?.value === true;
  };
  const frames = await Promise.all(read.frames.map(async ({ placed, text: raw, controls }): Promise<CheckoutFrame> => {
    const id = keyOf(placed);
    const text = host.scrubForPage(raw, pageId, page.sessionId);
    if (text) host.recordUntrustedRead(page, sessionId, placed.url, firstChars(text, KEPT_TEXT_CHARS));
    return {
      id,
      url: placed.url,
      around: placed.around?.map(({ url }) => url),
      text,
      isSeen: await isFrameSeen(cdp, placed).catch(() => false),
      holdsCard: await holdsCard(placed).catch(() => false),
      refs: known.filter(({ key }) => key === id).map(({ ref }) => ref),
      asks: checkoutAsks(controls.map((each) => ({ ...each, cardField: isCardFieldControl(each) }))),
      hasField: hasField(controls),
    };
  }));
  return { frames, isCardGone: mark !== undefined && !frames.some((frame) => frame.holdsCard) };
}
