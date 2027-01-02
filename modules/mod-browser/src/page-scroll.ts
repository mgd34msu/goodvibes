/** Scrolls a page, or the part of it that a control is in, and says how far that went. */
import type { BrowserControllerHost, FrameAddress } from './controller-host.ts';
import { FIND_ELEMENT_DEEP_HELPER, noControl, type BrowserControlSnapshot } from './snapshot.ts';

/** So far it goes when it isn't said how far. */
const USUAL_PIXELS = 480;

interface Scrolled {
  readonly what: 'page' | 'frame' | 'around' | 'middle';
  readonly moved: number;
  /** What is left to scroll in the same direction. */
  readonly left: number;
}

const WHAT: Readonly<Record<Scrolled['what'], string>> = {
  page: 'the page',
  frame: 'the frame that the control is in',
  around: 'the part of the page that the control is in',
  middle: 'the part of the page in the middle of the window',
};

/** `scrollAround(el, by, part)` moves the nearest part around an element that can be scrolled, or else its page, and `scrollPage(by)` the page. Null when nothing there can be scrolled. */
const SCROLL_HELPER = `
  const canScroll = (box) => box.scrollHeight - box.clientHeight > 1;
  function move(box, by, what) {
    const before = box.scrollTop;
    box.scrollBy({ top: by, behavior: 'instant' });
    const left = by < 0 ? box.scrollTop : box.scrollHeight - box.clientHeight - box.scrollTop;
    return { what, moved: Math.round(box.scrollTop - before), left: Math.max(0, Math.floor(left)) };
  }
  function scrollAround(el, by, part) {
    for (let at = el; at;) {
      const doc = at.ownerDocument;
      const win = doc.defaultView;
      const root = doc.documentElement;
      for (; at; at = at.assignedSlot || at.parentElement || (at.parentNode && at.parentNode.host)) {
        // What is set for the body goes for the whole page, unless the page has something of its own.
        if (at === root || (at === doc.body && win.getComputedStyle(root).overflowY === 'visible')) continue;
        if (canScroll(at) && /^(?:auto|scroll)$/.test(win.getComputedStyle(at).overflowY)) return move(at, by, part);
      }
      const page = doc.scrollingElement || root;
      if (canScroll(page)) return move(page, by, win === win.top ? 'page' : 'frame');
      // A frame of another site doesn't know what is around it.
      at = win === win.top ? null : win.frameElement;
    }
    return null;
  }
  function scrollPage(by) {
    const page = document.scrollingElement || document.documentElement;
    return canScroll(page) ? move(page, by, 'page') : scrollAround(document.elementFromPoint(innerWidth / 2, innerHeight / 2), by, 'middle');
  }`;

const count = (n: number): string => n.toLocaleString('en-US');

function inWords(scrolled: Scrolled | null | undefined, by: number): string {
  if (!scrolled) return 'Nothing was scrolled: all of the page is in the window. To move a part of it, give the ref of a control in that part.';
  const [way, rest, end] = by < 0 ? ['up', 'above', 'beginning'] : ['down', 'below', 'end'];
  const what = WHAT[scrolled.what];
  if (scrolled.moved === 0) return `Nothing was scrolled: ${what} is at its ${end} already.`;
  const moved = `Scrolled ${what} ${way} by ${count(Math.abs(scrolled.moved))} pixels`;
  return scrolled.left > 0 ? `${moved}. ${count(scrolled.left)} more are ${rest}.` : `${moved}, to its ${end}.`;
}

interface ScrollInput {
  readonly ref?: string | undefined;
  /** Up when it is less than 0. Some models fill in everything that can be given: with 0 it isn't said how far either. */
  readonly deltaY?: number | undefined;
}

/**
 * With a control and no distance it brings that control to the middle of the window. With a distance it moves the part of
 * the page that the control is in, and without a control the page.
 */
export async function scrollImpl(
  host: BrowserControllerHost,
  pageId: string,
  { ref, deltaY }: ScrollInput,
): Promise<{ readonly ok: true; readonly ref?: string; readonly action: 'scroll'; readonly control?: BrowserControlSnapshot; readonly notes?: readonly string[] }> {
  const { cdp } = host.requireCdp(pageId);
  const by = deltaY || USUAL_PIXELS;
  const run = async (script: string, frame?: FrameAddress): Promise<unknown> => {
    const { evalRes } = await host.evaluateInIsolatedWorld(cdp, `(() => { ${script} })()`, { ...frame, isStep: true });
    return (evalRes['result'] as { readonly value?: unknown } | undefined)?.value;
  };
  const page = async (): Promise<string> => inWords(await run(`${SCROLL_HELPER} return scrollPage(${by});`) as Scrolled | null, by);
  if (ref === undefined) return { ok: true, action: 'scroll', notes: [await page()] };

  const { controls } = host.controlSnapshots.get(pageId) ?? await host.snapshotControls(pageId);
  const control = controls.find((each) => each.ref === ref);
  if (!control) throw new Error(noControl(pageId, ref));
  const answer = await run(`
    ${FIND_ELEMENT_DEEP_HELPER}
    ${SCROLL_HELPER}
    const el = findEl(${JSON.stringify(host.resolveInternalSelector(pageId, control))});
    if (!el || el.tagName.toLowerCase() !== ${JSON.stringify(control.tag)}) return 'gone';
    ${!deltaY ? `
      if (el.getClientRects().length === 0) return 'hidden';
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      return 'ok';` : `return scrollAround(el, ${by}, 'around');`}`, host.controlFrames.get(pageId)?.get(ref)?.address);
  if (answer === 'gone') throw new Error(noControl(pageId, ref));
  const done = { ok: true, ref, action: 'scroll', control } as const;
  if (answer === 'ok') return done;
  if (answer === 'hidden') return { ...done, notes: ['Nothing was scrolled: this control is hidden now, such as in a closed menu.'] };
  return { ...done, notes: [answer ? inWords(answer as Scrolled, by) : await page()] };
}
