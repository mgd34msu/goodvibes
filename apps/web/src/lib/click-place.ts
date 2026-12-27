/**
 * A list is read again by itself when something changes elsewhere, a notice goes away, a question comes up: then something
 * else can stand under the pointer or the finger just as it presses. That press was meant for what stood there before,
 * so it does nothing here, and says so.
 *
 * It takes proof for that: something else stood there a moment ago. So the controls are looked at right before something
 * is shown that nobody here did, and that counts for as long as nobody could have seen what is new. Whatever else moves
 * the page, a picture or a sidebar, then never keeps a press from counting.
 */
import { isAroundDialog, NOTICES_ID, openDialog } from './modal-stack-state.ts';

/** Where a click only puts the cursor. */
export const FIELD = 'textarea, [contenteditable="true"], input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"], [type="file"], [type="range"], [type="color"], [type="hidden"])';
const CONTROL = `button, a[href], summary, select, label, input:not([type="hidden"]), [role="button"], [role="switch"], [role="tab"], ${FIELD}`;
/** What comes up by itself, over the page or in the middle of it. */
const COMES_UP = '[role="dialog"], [role="alertdialog"], [role="alert"]';
/** A chat goes on moving while an answer is written, and everybody sees that. */
const CHAT = '.gv-chat-scroll';
/** What has more entries than this is a list, and most of them are out of view. */
const MANY = 50;
/** A list of thousands has its entries in these. */
const LIST_PART = '.gv-list-part';
/** Nobody sees something new, decides and presses within this time. */
const NOT_SEEN_MS = 400;
/** What changes this soon after a press comes of it. */
const COMES_OF_IT_MS = 500;
const LOOK_EVERY_MS = 100;
/** Longer than a press waits on a busy page before it gets here. */
const KEPT_MS = 2_000;
/** A page that is still rolling after a push goes on saying so at least this often. */
const STILL_ROLLING_MS = 150;
/** A click comes this soon after the button or the finger went up. */
const CLICK_COMES_MS = 500;
/** What moves by less than this, as a window does that is still growing, is under the pointer as before. */
const ABOUT_PX = 12;

interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** Where the controls in `page`, or in the dialog that lay over it, stood up to the moment `upTo` for certain. */
interface Layout {
  readonly page: HTMLElement;
  readonly pageBox: Box;
  /** Whether it only says where the dialog stood. */
  readonly isPlaceOnly: boolean;
  /** Whether the page is still as it was then. */
  isHeld: boolean;
  upTo: number;
  readonly boxes: ReadonlyMap<Element, Box>;
  /** Those of them that belong to a notice, which can't be seen from them any more once it is gone. */
  readonly inNotices: ReadonlySet<Element>;
}

/** Those of the last moments since the person here did something, the oldest first. */
let layouts: readonly Layout[] = [];
let lookedAt = -Infinity;
let pressedAt = -Infinity;
let rolledAt = -Infinity;
let isMouseHere = false;
let fingers: MediaQueryList | undefined;
/** What the button or the finger went down on, until the click comes of it. */
let pressed: { readonly control: Element | null; readonly isMeant: boolean; upAt?: number } | undefined;
let tell: ((text: string) => void) | undefined;

/** What a press on this belongs to. */
export const controlOf = (target: EventTarget | null): Element | null => (target instanceof Element ? target.closest(CONTROL) : null);
/** The same, or what lies around a dialog: a press there does something too, it closes the dialog. */
const answersTo = (target: EventTarget | null): Element | null =>
  controlOf(target) ?? (target instanceof Element && isAroundDialog(target) ? target : null);
const isPartOf = (a: Element, b: Element): boolean => a.contains(b) || b.contains(a);
const isInChat = (node: Node | null): boolean => (node instanceof Element ? node : node?.parentElement)?.closest(CHAT) != null;
const isAt = ({ left, top, right, bottom }: Box, x: number, y: number, about = 0): boolean =>
  x >= left - about && x < right + about && y >= top - about && y < bottom + about;

/** The entries of a list that are in view. They stand one below the other, so there is no need to look at the rest. */
function* entriesInView(list: Element): Iterable<Element> {
  const { children } = list;
  const top = Math.max(0, list.getBoundingClientRect().top);
  let from = 0;
  for (let to = children.length; from < to;) {
    const middle = (from + to) >> 1;
    if (children[middle]!.getBoundingClientRect().bottom <= top) from = middle + 1;
    else to = middle;
  }
  for (let i = from; i < children.length; i += 1) {
    const entry = children[i]!;
    if (entry.getBoundingClientRect().top >= window.innerHeight) return;
    yield entry;
  }
}

/** The first chat in a part of the page, or the first entry that shows that there is a long list. */
const firstLong = (part: Element): Element | null => part.querySelector(`${CHAT}, ${LIST_PART}, :nth-child(${MANY + 1})`);

/** The controls in view, except those in a chat. `long` is given when it is known already: it takes the longest to find. */
function* controlsIn(part: Element, long = firstLong(part)): Iterable<Element> {
  if (part.matches(CHAT)) return;
  if (part.matches(CONTROL)) yield part;
  if (!long) {
    yield* part.querySelectorAll(CONTROL);
  } else if (part.childElementCount > MANY || (long.parentElement === part && long.matches(LIST_PART))) {
    for (const entry of entriesInView(part)) yield* controlsIn(entry);
  } else {
    let isBefore = true;
    for (const entry of part.children) {
      const isIn = entry.contains(long);
      if (isIn) isBefore = false;
      yield* controlsIn(entry, isIn ? long : isBefore ? null : firstLong(entry));
    }
  }
}

function look(isPlaceOnly: boolean): Layout {
  const { innerHeight, innerWidth } = window;
  const boxes = new Map<Element, Box>();
  const page = openDialog() ?? document.body;
  const notices = document.getElementById(NOTICES_ID);
  for (const part of isPlaceOnly ? [] : notices && !page.contains(notices) ? [page, notices] : [page]) {
    for (const el of controlsIn(part)) {
      const box = el.getBoundingClientRect();
      if (box.width > 0 && box.bottom > 0 && box.top < innerHeight && box.right > 0 && box.left < innerWidth) boxes.set(el, box);
    }
  }
  const inNotices = new Set(notices?.querySelectorAll(CONTROL));
  return { page, pageBox: page.getBoundingClientRect(), isPlaceOnly, isHeld: true, upTo: performance.now(), boxes, inNotices };
}

/** Does `work` when the page has been drawn as it is now. */
const onceDrawn = (work: () => void): void => { requestAnimationFrame(() => { requestAnimationFrame(work); }); };

/** What was seen holds on until the page is changed and drawn anew, if no picture of the page comes in between. */
function holdUntilChanged(layout: Layout): void {
  const end = (): void => {
    layout.isHeld = false;
    observer.disconnect();
  };
  const observer = new MutationObserver((changes) => {
    if (changes.every(({ target }) => isInChat(target))) return;
    end();
    layout.upTo = performance.now();
    onceDrawn(() => { layout.upTo = performance.now(); });
  });
  observer.observe(document.body, { childList: true, characterData: true, subtree: true });
  onceDrawn(end);
}

/** To be called right before the page may change without anything that the person here did. */
export function aboutToChange(): void {
  const now = performance.now();
  if (document.hidden || !(isMouseHere || fingers?.matches)) return;
  // What comes of a press is no surprise, but a dialog that moves is one. Where that stands takes no time to find.
  const isPlaceOnly = now - lookedAt < LOOK_EVERY_MS || Math.min(now - pressedAt, now - rolledAt) < COMES_OF_IT_MS;
  if (isPlaceOnly && (!openDialog() || layouts.at(-1)?.isHeld)) return;
  if (!isPlaceOnly) lookedAt = now;
  const layout = look(isPlaceOnly);
  layouts = [...layouts.filter(({ upTo }) => upTo > now - KEPT_MS), layout];
  holdUntilChanged(layout);
}

/** What a control says, and what stands beside it in its entry. */
function wordsAt(control: Element): string {
  const own = `${control.tagName} ${control.getAttribute('aria-label') ?? ''} ${control.textContent}`;
  const row = control.closest<HTMLElement>('[data-row]')?.dataset['row'];
  if (row !== undefined) return `${own} ${row}`;
  for (let entry = control.parentElement; entry; entry = entry.parentElement) {
    let beside = '';
    const texts = document.createTreeWalker(entry, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (node) => (
      node instanceof Element ? (node.matches(CONTROL) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP) : NodeFilter.FILTER_ACCEPT
    ));
    while (texts.nextNode()) beside += texts.currentNode.textContent ?? '';
    if (beside.trim()) return `${own} ${beside}`;
  }
  return own;
}

/** Whether this is what was there before, also when the page has made it anew. */
const isSame = (before: Element, now: Element): boolean =>
  isPartOf(before, now) || (!before.isConnected && wordsAt(before) === wordsAt(now));

/** Whether the control only came up beside what still stands there, as the buttons of a row do under the pointer. */
function isBeside(control: Element, el: Element, then: Box): boolean {
  const { left, top } = el.getBoundingClientRect();
  return el.parentElement?.contains(control) === true && left === then.left && top === then.top;
}

/** False when it is certain that something else stood here when the person decided to press. */
function isMeantFor(control: Element | null, { clientX: x, clientY: y, timeStamp }: PointerEvent): boolean {
  if (!control || control.matches(FIELD)) return true;
  const recent = layouts.filter(({ upTo }) => upTo > timeStamp - NOT_SEEN_MS);
  // Notices move a dialog, and one can come up or go by itself: beside it is what was beside this same one
  const wasBeside = ({ page, pageBox, isPlaceOnly }: Layout): boolean => (control.contains(page) ? !isAt(pageBox, x, y) : isPlaceOnly);
  if (isAroundDialog(control) && !recent.every(wasBeside)) return false;
  const before = recent.find(({ isPlaceOnly }) => !isPlaceOnly);
  if (!before) return true;
  const boxes = [...before.boxes];
  const stoodHere = boxes.filter(([, box]) => isAt(box, x, y));
  const notices = stoodHere.filter(([el]) => before.inNotices.has(el));
  if (notices.length > 0) return notices.some(([el]) => isSame(el, control));
  if (boxes.some(([el, box]) => isAt(box, x, y, ABOUT_PX) && isSame(el, control))) return true;
  const cameUp = isInChat(control) ? null : control.closest(COMES_UP);
  // What a dialog lay over that has closed since was there before it
  if (cameUp && cameUp !== before.page && before.page.isConnected && !boxes.some(([el]) => cameUp.contains(el))) return false;
  return stoodHere.length === 0 || stoodHere.some(([el, box]) => isBeside(control, el, box));
}

/** From here on the page changes because of what the person did. */
function noteOwn(): void {
  pressedAt = performance.now();
  layouts = [];
}

function onPointerDown(event: PointerEvent): void {
  const control = answersTo(event.target);
  pressed = { control, isMeant: isMeantFor(control, event) };
  // Whoever presses again has seen it.
  noteOwn();
}

/** A list opens and a slider moves before there is a click. */
function onMouseDown(event: MouseEvent): void {
  if (pressed?.isMeant !== false) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}

function noteRolled(): void {
  rolledAt = performance.now();
  layouts = [];
}

function onScroll(): void {
  const now = performance.now();
  if (Math.min(now - pressedAt, now - rolledAt) < STILL_ROLLING_MS) noteRolled();
}

/** Does `work` once nothing is being pressed. What it changes would otherwise move the page under a press that isn't over. */
export function afterPress(work: () => void): void {
  if (!pressed || pressed.upAt !== undefined) {
    work();
    return;
  }
  const isOver = new AbortController();
  const options = { capture: true, signal: isOver.signal };
  const end = (): void => {
    isOver.abort();
    setTimeout(work);
  };
  for (const kind of ['pointerup', 'pointercancel', 'contextmenu', 'keyup'] as const) window.addEventListener(kind, end, options);
  // The page isn't told that the button went up when that was over a menu or the list of a select.
  window.addEventListener('pointermove', ({ buttons }) => { if (buttons === 0) end(); }, options);
}

/** Says why a press did nothing. */
export function tellOfClicks(say: (text: string) => void): () => void {
  tell = say;
  return () => { tell = undefined; };
}

/** Whether this click was meant for something else. Then nobody else may hear of it. */
export function isForAnother({ detail, target, timeStamp }: MouseEvent): boolean {
  const from = pressed;
  const clicked = answersTo(target);
  // A key, a screen reader and a test click without a button that went down. Most of those clicks have no number.
  if (detail === 0 || !from || !clicked) return false;
  pressed = undefined;
  if (from.upAt === undefined || timeStamp - from.upAt > CLICK_COMES_MS) return false;
  // It can have changed while the button or the finger was down, too.
  if (from.isMeant && (!from.control || isSame(from.control, clicked))) return false;
  tell?.('Press again: this just came up');
  return true;
}

export function watchPlaces(): void {
  fingers = window.matchMedia?.('(any-pointer: coarse)');
  const page = document.documentElement;
  page.addEventListener('pointerenter', ({ pointerType }) => { isMouseHere ||= pointerType !== 'touch'; });
  page.addEventListener('pointerleave', ({ pointerType }) => { if (pointerType !== 'touch') isMouseHere = false; });
  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('pointerup', ({ timeStamp }) => { if (pressed) pressed.upAt = timeStamp; }, true);
  window.addEventListener('pointercancel', () => { pressed = undefined; }, true);
  window.addEventListener('mousedown', onMouseDown, true);
  window.addEventListener('keydown', noteOwn, true);
  window.addEventListener('scroll', onScroll, { capture: true, passive: true });
  for (const kind of ['wheel', 'touchmove', 'resize'] as const) {
    window.addEventListener(kind, noteRolled, { capture: true, passive: true });
  }
}
