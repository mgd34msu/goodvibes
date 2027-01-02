/**
 * Presses a control as a person does: with the mouse, in its middle. Many menus and lists open as the mouse button goes down,
 * which a page doesn't hear of when a script clicks.
 *
 * Between the last look at a page and the press it can change. So the script that looks also waits for the press, in the
 * browser's own world, and looks once more as it arrives. A press that would meet something else reaches nothing.
 */
import { withinLimit } from '@goodvibes/sandbox';
import type { CdpSessionClient } from './cdp-client.ts';
import type { BrowserControllerHost, PlacedFrame } from './controller-host.ts';
import { PageBoxOpenError } from './page-dialog.ts';
import { untilDrawn } from './page-windows.ts';

/**
 * `first` finds where the mouse can press the control, and waits for it there. Where it can't, that brings the control into
 * sight, as `show` always does. `again` finds it likewise, and presses as `script` does where the mouse still can't, as the
 * control is hidden or something lies over it.
 */
export type PressWay = 'first' | 'show' | 'again' | 'script';

/** `pressByScript(el)`: all that a page hears of a press of the mouse, in a script. */
export const PRESS_BY_SCRIPT_HELPER = `function pressByScript(el) {
    const win = el.ownerDocument && el.ownerDocument.defaultView;
    const hears = (Kind, type, more) => {
      const box = el.getBoundingClientRect();
      const about = { bubbles: true, cancelable: true, composed: true, view: win, detail: 1, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
      return el.dispatchEvent(new Kind(type, { ...about, ...more }));
    };
    const mouse = { pointerId: 1, pointerType: 'mouse', isPrimary: true, width: 1, height: 1, detail: 0 };
    if (win && typeof PointerEvent === 'function' && typeof el.getBoundingClientRect === 'function') {
      const isFree = hears(PointerEvent, 'pointerdown', { ...mouse, buttons: 1, pressure: 0.5 });
      if (isFree && hears(MouseEvent, 'mousedown', { buttons: 1 })) el.focus({ preventScroll: true });
      hears(PointerEvent, 'pointerup', mouse);
      if (isFree) hears(MouseEvent, 'mouseup', {});
    }
    el.click();
  }`;

/** How a point in a frame is found, and what a person would press there. */
const PLACE_HELPER = `
  const hitAt = (doc, x, y) => {
    let hit = doc.elementFromPoint(x, y);
    for (let inside; hit && hit.shadowRoot && (inside = hit.shadowRoot.elementFromPoint(x, y)) && inside !== hit;) hit = inside;
    return hit;
  };
  /** Where a point in the frame \`holder\` lies in the page around it. Nothing when it is out of sight there. */
  const outOf = (holder, x, y) => {
    const box = holder.getBoundingClientRect();
    const style = holder.ownerDocument.defaultView.getComputedStyle(holder);
    const at = {
      x: box.left + (holder.clientLeft + parseFloat(style.paddingLeft) + x) * (holder.offsetWidth ? box.width / holder.offsetWidth : 1),
      y: box.top + (holder.clientTop + parseFloat(style.paddingTop) + y) * (holder.offsetHeight ? box.height / holder.offsetHeight : 1),
    };
    return hitAt(holder.ownerDocument, at.x, at.y) === holder ? at : undefined;
  };`;

/** What takes a press for itself, also inside something else that can be pressed, such as a button in a row. */
const TAKES_A_PRESS = 'a[href],button,input,select,textarea,summary,label,[contenteditable],[role="button"],[role="link"],[role="checkbox"],[role="switch"],[role="tab"],[role="menuitem"]';
/** For these the browser opens a window of its own, or takes the place of the press as the value. */
const NOT_BY_MOUSE = '/^(?:date|time|datetime-local|month|week|color|file|range)$/';
/** The middle first, then what is left when something lies there. */
const PLACES_IN_IT = '[[0.5, 0.5], [0.5, 0.25], [0.5, 0.75], [0.25, 0.5], [0.75, 0.5], [0.1, 0.5], [0.9, 0.5]]';

const SHOW = 'el.scrollIntoView({ block: \'center\', inline: \'center\', behavior: \'instant\' }); return \'scrolled\';';

/** `aimAt(el, mayScroll, changed)`: says where to press, or `scrolled`, or nothing. `changed` tells what is no more as it was looked at. */
const AIM_HELPER = `${PLACE_HELPER}
  function aimAt(el, mayScroll, changed) {
    const doc = el.ownerDocument;
    const win = doc && doc.defaultView;
    if (!win || typeof doc.elementFromPoint !== 'function' || typeof el.getClientRects !== 'function') return undefined;
    if (el.localName === 'select' || (el.localName === 'input' && ${NOT_BY_MOUSE}.test(el.type))) return undefined;
    const isIt = (hit) => {
      for (let at = hit; at; at = at.assignedSlot || at.parentElement || (at.parentNode && at.parentNode.host) || null) {
        if (at === el || (at.localName === 'label' && at.control === el)) return true;
        if (at.matches('${TAKES_A_PRESS}')) return false;
      }
      return false;
    };
    const inPage = (x, y) => {
      let at = { x, y };
      for (let each = win; at && each !== window;) {
        const holder = each.frameElement;
        if (!holder) return undefined;
        at = outOf(holder, at.x, at.y);
        each = holder.ownerDocument.defaultView;
      }
      return at;
    };
    const find = () => {
      const isMark = el.localName === 'input' && /^(?:checkbox|radio)$/.test(el.type);
      const boxes = [el, ...(isMark ? el.labels || [] : [])].flatMap((each) => [...each.getClientRects()]);
      for (const box of boxes) {
        const [left, top] = [Math.max(box.left, 0), Math.max(box.top, 0)];
        const [width, height] = [Math.min(box.right, win.innerWidth) - left, Math.min(box.bottom, win.innerHeight) - top];
        if (width < 1 || height < 1) continue;
        for (const [across, down] of ${PLACES_IN_IT}) {
          const own = { x: left + width * across, y: top + height * down };
          const at = isIt(hitAt(doc, own.x, own.y)) ? inPage(own.x, own.y) : undefined;
          if (at) return { own, at };
        }
      }
      return undefined;
    };
    const found = find();
    if (!found) {
      if (!mayScroll || typeof el.scrollIntoView !== 'function') return undefined;
      ${SHOW}
    }

    if (globalThis.__gv_press) globalThis.__gv_press.end();
    const { own } = found;
    const before = el.getBoundingClientRect();
    const press = { state: 'silent' };
    const over = new AbortController();
    const on = (type, act) => win.addEventListener(type, (event) => {
      // The user's own press is none of this.
      if (event.isTrusted && Math.abs(event.clientX - own.x) < 2 && Math.abs(event.clientY - own.y) < 2) act(event);
    }, { capture: true, signal: over.signal });
    // A control can call itself something else once the mouse is over it, and is still the one to press.
    let since;
    for (const type of ['pointerover', 'pointermove']) on(type, () => { since ??= changed(); });
    on('pointerdown', (event) => {
      if (press.state !== 'silent') return;
      press.state = !el.isConnected || !isIt(event.composedPath()[0]) ? 'elsewhere' : (since ?? changed()) || 'down';
      if (press.state !== 'down') { event.preventDefault(); event.stopImmediatePropagation(); }
    });
    for (const type of ['mousedown', 'pointerup', 'mouseup', 'click']) {
      on(type, (event) => {
        if (press.state === 'silent') return;
        if (press.state === 'down' || press.state === 'clicked') {
          if (type === 'click' && isIt(event.composedPath()[0])) press.state = 'clicked';
          return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
      });
    }
    /** Gone from under the mouse while the button was down, as when a field that is left shows a remark above it. */
    const hasMoved = () => {
      const now = el.getBoundingClientRect();
      return el.isConnected && Math.abs(now.left - before.left) + Math.abs(now.top - before.top) > 1 && !isIt(hitAt(doc, own.x, own.y)) && find() !== undefined;
    };
    press.end = () => { over.abort(); delete globalThis.__gv_press; };
    press.read = () => { press.end(); return press.state === 'down' && hasMoved() ? 'moved' : press.state; };
    globalThis.__gv_press = press;
    return 'at ' + found.at.x + ' ' + found.at.y;
  }`;

/** What came of the press. Without an answer the page is another one by now, so it was pressed. */
const READ_PRESS = 'globalThis.__gv_press ? globalThis.__gv_press.read() : \'gone\'';
const DROP_PRESS = 'globalThis.__gv_press && globalThis.__gv_press.end()';

/** What a script does at its end to press `el`. `changed` is the body of a function that says what is no more as it was looked at. */
export const pressIn = (way: PressWay, changed: string): string => (way === 'show'
  ? SHOW
  : `${PRESS_BY_SCRIPT_HELPER}
    ${way === 'script' ? '' : `${AIM_HELPER}
    const aimed = aimAt(el, ${way === 'first'}, () => { ${changed} return ''; });
    if (aimed) return aimed;`}
    pressByScript(el);
    return 'ok';`);

/** After so many presses that met nothing, a script presses. */
const TRIES = 3;

interface Point {
  readonly x: number;
  readonly y: number;
}

const valueOf = (evalRes: Record<string, unknown>): unknown => (evalRes['result'] as { readonly value?: unknown } | undefined)?.value;

const pointOf = (said: unknown): Point | undefined => {
  const [, x, y] = typeof said === 'string' ? /^at (\S+) (\S+)$/.exec(said) ?? [] : [];
  return x === undefined || y === undefined ? undefined : { x: Number(x), y: Number(y) };
};

/** Where a point of a frame lies in the page. Nothing when something in the page lies over it there. */
async function inPage(cdp: CdpSessionClient, placed: PlacedFrame | undefined, own: Point): Promise<Point | undefined> {
  let at = own;
  for (const { frameId, cdpSessionId, holds } of placed?.around ?? []) {
    const { backendNodeId } = await cdp.sendToFrame('DOM.getFrameOwner', { frameId: holds }, cdpSessionId);
    const { executionContextId } = await cdp.sendToFrame('Page.createIsolatedWorld', { frameId, worldName: '__gv_trusted_dom' }, cdpSessionId);
    const { object } = await cdp.sendToFrame('DOM.resolveNode', { backendNodeId, executionContextId }, cdpSessionId);
    const { result } = await cdp.sendToFrame('Runtime.callFunctionOn', {
      objectId: (object as { readonly objectId?: unknown }).objectId,
      functionDeclaration: `function (x, y) { ${PLACE_HELPER} const at = outOf(this, x, y); return at && 'at ' + at.x + ' ' + at.y; }`,
      arguments: [{ value: at.x }, { value: at.y }],
      returnByValue: true,
    }, cdpSessionId);
    const around = pointOf((result as { readonly value?: unknown } | undefined)?.value);
    if (!around) return undefined;
    at = around;
  }
  return at;
}

/** The button goes down and up again at once, so that the press doesn't come up between those of the user. */
async function strike(host: BrowserControllerHost, cdp: CdpSessionClient, { x, y }: Point): Promise<void> {
  const button = { x, y, button: 'left', clickCount: 1 };
  const all = Promise.allSettled([
    cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 }),
    cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...button, buttons: 1 }),
    cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...button, buttons: 0 }),
  ]);
  for (const each of await withinLimit(all, host.stop)) {
    if (each.status === 'fulfilled' || cdp.isClosed()) continue; // It may have closed its own tab.
    // A box that the press has opened answers only once it is closed.
    if (!(each.reason instanceof PageBoxOpenError) || each.reason.interrupted === undefined) throw each.reason;
  }
}

/**
 * Presses a control with the script that `script` gives for each way, which ends with `pressIn`. The value of the answer is
 * `ok` when it was pressed, and otherwise what that script says. `isInOneGo` leaves out the mouse, so that nothing can come
 * between the checks of the script and the press.
 */
export async function pressControl(
  host: BrowserControllerHost,
  pageId: string,
  placed: PlacedFrame | undefined,
  script: (way: PressWay) => string,
  isInOneGo: boolean,
): Promise<{ readonly evalRes: Record<string, unknown>; readonly frameUrl?: string | undefined }> {
  const { cdp } = host.requireCdp(pageId);
  const run = (way: PressWay): ReturnType<BrowserControllerHost['evaluateInIsolatedWorld']> =>
    host.evaluateInIsolatedWorld(cdp, script(way), { ...placed?.address, action: true });
  const after = (expression: string): Promise<unknown> =>
    host.evaluateInIsolatedWorld(cdp, expression, { ...placed?.address, isHeard: true }).then(({ evalRes }) => valueOf(evalRes));
  if (isInOneGo || (placed && !placed.around)) return run('script');

  let way: PressWay = 'first';
  for (let tries = 0; tries < TRIES;) {
    const answer = await run(way);
    const said = valueOf(answer.evalRes);
    if (said === 'scrolled') {
      await untilDrawn(host, pageId);
      way = 'again';
      continue;
    }
    const own = pointOf(said);
    if (!own) return answer;
    const at = await inPage(cdp, placed, own).catch(() => undefined);
    // It can be in sight in its frame while the frame is not.
    if (!at && way === 'first') {
      way = 'show';
      continue;
    }
    if (!at) break;
    if (await host.untilAgents()) continue;
    const since = performance.now();
    await strike(host, cdp, at);
    const read = after(READ_PRESS).catch(() => 'gone');
    const requests = host.documentRequests.get(pageId);
    const came = requests ? await requests.orNext(read, since, placed?.address.cdpSessionId) ?? 'gone' : await read;
    host.stop?.throwIfAborted();
    if (came !== 'silent' && came !== 'elsewhere' && came !== 'moved') {
      const isPressed = came === 'clicked' || came === 'down' || came === 'gone';
      return { ...answer, evalRes: { result: { value: isPressed ? 'ok' : came } } };
    }
    tries += 1;
    way = 'first';
  }
  await after(DROP_PRESS).catch(() => undefined);
  return run('script');
}
