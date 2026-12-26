/**
 * A list is read again by itself when something changes elsewhere, a notice goes away, a question comes up: then something
 * else can stand under the pointer or the finger just as it presses. That press was meant for what stood there before,
 * so it does nothing here, and says so.
 */
import { NOTICES_ID, openDialog } from './modal-portal.ts';

/** Where a click only puts the cursor. */
const FIELD = 'textarea, [contenteditable="true"], input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"], [type="file"], [type="range"], [type="color"], [type="hidden"])';
const CONTROL = `button, a[href], summary, select, label, input:not([type="hidden"]), [role="button"], [role="switch"], [role="tab"], ${FIELD}`;
/** What comes up by itself, over the page or in the middle of it. */
const COMES_UP = '[role="dialog"], [role="alertdialog"], [role="alert"]';
/** A chat goes on moving while an answer is written, and everybody sees that. */
const CHAT = '.gv-chat-scroll';
/** Nobody sees something new, decides and presses within this time. */
const NOT_SEEN_MS = 400;
/** What changes this soon after a press comes of it. */
const COMES_OF_IT_MS = 500;
const LOOK_EVERY_MS = 100;
/** A page that is still rolling after a push goes on saying so at least this often. */
const STILL_ROLLING_MS = 150;

interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** Where the controls stood from `at` on. */
interface Layout {
  readonly at: number;
  readonly boxes: ReadonlyMap<Element, Box>;
}

/** Those of the last moments, and the one before them. */
let layouts: readonly Layout[] = [];
let looksAgain: ReturnType<typeof setTimeout> | undefined;
let pressedAt = -Infinity;
let rolledAt = -Infinity;
/** What the button or the finger went down on, until the click comes of it. */
let pressed: { readonly control: Element | null; readonly isMeant: boolean } | undefined;
let tell: ((text: string) => void) | undefined;

/** What a press on this belongs to. */
export const controlOf = (target: EventTarget | null): Element | null => (target instanceof Element ? target.closest(CONTROL) : null);
const isPartOf = (a: Element, b: Element): boolean => a.contains(b) || b.contains(a);
const isNotice = (el: Element): boolean => el.closest(`#${NOTICES_ID}`) !== null;
const isInChat = (node: EventTarget | null): boolean => (node instanceof Element ? node : node instanceof Node ? node.parentElement : null)?.closest(CHAT) != null;

function look(): void {
  looksAgain = undefined;
  const now = performance.now();
  const { innerHeight } = window;
  const within = openDialog() ?? document;
  const chat = document.querySelector(CHAT);
  const boxes = new Map<Element, Box>();
  for (const el of document.querySelectorAll(CONTROL)) {
    if (chat?.contains(el) || !(within.contains(el) || isNotice(el))) continue;
    const box = el.getBoundingClientRect();
    if (box.width > 0 && box.bottom > 0 && box.top < innerHeight) boxes.set(el, box);
  }
  if (Math.min(now - pressedAt, now - rolledAt) < COMES_OF_IT_MS) {
    layouts = [{ at: -Infinity, boxes }];
  } else {
    const before = layouts.findLastIndex(({ at }) => at <= now - NOT_SEEN_MS);
    layouts = [...layouts.slice(Math.max(0, before)), { at: now, boxes }];
  }
}

function lookSoon(): void {
  looksAgain ??= setTimeout(look, LOOK_EVERY_MS);
}

/** Whether the control only came up beside what still stands there, as the buttons of a row do under the pointer. */
function isBeside(control: Element, el: Element, then: Box): boolean {
  const { left, top } = el.getBoundingClientRect();
  return el.parentElement?.contains(control) === true && left === then.left && top === then.top;
}

/** Whether this stood here when the person decided to press. */
function isMeantFor(control: Element | null, x: number, y: number): boolean {
  const then = layouts.findLast(({ at }) => at <= performance.now() - NOT_SEEN_MS);
  if (!control || !then || control.matches(FIELD)) return true;
  const cameUp = isInChat(control) ? null : control.closest(COMES_UP);
  if (cameUp && ![...then.boxes.keys()].some((el) => cameUp.contains(el))) return false;
  const stoodHere = [...then.boxes].filter(([, { left, top, right, bottom }]) => x >= left && x < right && y >= top && y < bottom);
  const notices = stoodHere.filter(([el]) => isNotice(el));
  const onTop = notices.length > 0 ? notices : stoodHere;
  return onTop.length === 0 || onTop.some(([el, box]) => isPartOf(el, control) || isBeside(control, el, box));
}

function onPointerDown({ target, clientX, clientY }: PointerEvent): void {
  const control = controlOf(target);
  const isMeant = isMeantFor(control, clientX, clientY);
  pressed = { control, isMeant };
  pressedAt = performance.now();
  // Whoever presses again has seen it.
  if (!isMeant) layouts = [];
}

/** A list opens and a slider moves before there is a click. */
function onMouseDown(event: MouseEvent): void {
  if (pressed?.isMeant !== false) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}

function onScroll({ target }: Event): void {
  const now = performance.now();
  if (Math.min(now - pressedAt, now - rolledAt) < STILL_ROLLING_MS) {
    rolledAt = now;
    layouts = [];
  }
  if (!isInChat(target)) lookSoon();
}

/** Says why a press did nothing. */
export function tellOfClicks(say: (text: string) => void): () => void {
  tell = say;
  return () => { tell = undefined; };
}

/** Whether this click was meant for something else. Then nobody else may hear of it. */
export function isForAnother(event: MouseEvent): boolean {
  // A key on a button makes a click as well: that has no number, and the button has the focus.
  if (event.detail === 0 || !pressed) return false;
  const { control, isMeant } = pressed;
  pressed = undefined;
  const clicked = controlOf(event.target);
  // It can have changed while the button or the finger was down, too.
  if (isMeant && (!control || !clicked || isPartOf(control, clicked))) return false;
  tell?.('Press again: this just came up');
  return true;
}

export function watchPlaces(): void {
  new MutationObserver((changes) => {
    if (looksAgain === undefined && !changes.every(({ target }) => isInChat(target))) lookSoon();
  }).observe(document.body, { childList: true, characterData: true, subtree: true });
  window.addEventListener('resize', () => { layouts = []; lookSoon(); });
  window.addEventListener('scroll', onScroll, { capture: true, passive: true });
  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('mousedown', onMouseDown, true);
  window.addEventListener('keydown', () => { pressedAt = performance.now(); }, true);
  for (const kind of ['wheel', 'touchmove'] as const) {
    window.addEventListener(kind, () => { rolledAt = performance.now(); }, { capture: true, passive: true });
  }
  lookSoon();
}
