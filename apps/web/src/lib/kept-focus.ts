/**
 * The keyboard keeps its place. When the control that has the focus goes away, the browser leaves the focus on the page
 * itself, where no key does anything. Here it goes to what stands there now: in a dialog to something in that dialog, from
 * a notice back to the field it came from, and otherwise to the message box.
 */
import { canTakeFocus, enterOpenDialog, FOCUSABLE_SELECTOR, NOTICES_ID, openDialog } from './modal-portal.ts';
import { messageField } from './notice-place.ts';

const FIELD = 'input:not([type="checkbox"], [type="radio"], [type="button"]), textarea, select, [contenteditable="true"]';

let focused: HTMLElement | null = null;
let isInNotices = false;
let beforeNotices: Element | null = null;
/** Where the control was that has gone away, and what comes after it. */
let place: { readonly parent: Element; readonly next: Node | null } | null = null;
let isMoving = false;

const isField = (el: Element | null): boolean => el?.matches(FIELD) === true;
const isDisabled = (el: HTMLElement): boolean => el.matches(':disabled');
const isAtOrAfter = (el: Node, mark: Node): boolean =>
  mark === el || (mark.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

function moveTo(el: HTMLElement | null | undefined): boolean {
  if (!el || !canTakeFocus(el)) return false;
  // A field would open the keyboard of a phone, which nobody asked for who only pressed a control.
  if (isField(el) && !isField(focused) && !isInNotices && window.matchMedia('(pointer: coarse)').matches) return false;
  el.focus();
  return document.activeElement === el;
}

/** The next control after the place, or the one before it, in the smallest part of the page that has any. */
function moveToNeighbour(within: Element): boolean {
  if (!place) return false;
  let mark = place.next;
  for (let box: Element | null = place.parent; box && within.contains(box); mark = box, box = box.parentElement) {
    const from = mark?.isConnected ? mark : null;
    const all = [...box.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)];
    const after = from ? all.filter((el) => isAtOrAfter(el, from)) : [];
    const before = all.slice(0, all.length - after.length).reverse();
    if (after.some(moveTo) || before.some(moveTo)) return true;
  }
  return false;
}

function move(): void {
  isMoving = false;
  if (!focused || (document.activeElement && document.activeElement !== document.body)) return;
  if (focused.isConnected) {
    moveTo(focused);
    return;
  }
  if (isInNotices) {
    if (beforeNotices instanceof HTMLElement && isField(beforeNotices) && moveTo(beforeNotices)) return;
  } else {
    const within = openDialog() ?? document.getElementById('root');
    const isInChat = place?.parent.closest('.gv-chat-scroll') != null;
    if (within && !isInChat && moveToNeighbour(within)) return;
  }
  if (openDialog()) enterOpenDialog();
  else moveTo(messageField());
}

/** Whatever puts the focus somewhere by itself, such as a dialog that opens or closes, comes first. */
function moveSoon(): void {
  if (isMoving) return;
  isMoving = true;
  requestAnimationFrame(move);
}

function onChange(records: readonly MutationRecord[]): void {
  if (!focused) return;
  let gone: Node = place?.parent ?? focused;
  for (const { type, target, removedNodes, nextSibling } of records) {
    if (type === 'attributes') {
      if (target === focused && !isDisabled(focused)) moveSoon();
      continue;
    }
    for (const node of removedNodes) {
      if (!node.contains(gone) || !(target instanceof Element)) continue;
      place = { parent: target, next: nextSibling };
      gone = target;
      moveSoon();
    }
  }
}

export function keepFocus(): void {
  const changes = new MutationObserver(onChange);
  document.addEventListener('focusin', ({ target, relatedTarget }) => {
    if (!(target instanceof HTMLElement)) return;
    const wasInNotices = isInNotices;
    isInNotices = target.closest(`#${NOTICES_ID}`) !== null;
    if (isInNotices && !wasInNotices) beforeNotices = relatedTarget instanceof Element ? relatedTarget : null;
    focused = target;
    place = null;
    // The message box stays, and most of what changes on the page changes while it has the focus.
    if (target === messageField()) changes.disconnect();
    else changes.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
  });
  document.addEventListener('focusout', () => {
    const left = focused;
    setTimeout(() => {
      // A click beside everything, for example.
      if (!left || left !== focused || !left.isConnected || isDisabled(left) || document.activeElement === left) return;
      focused = null;
      changes.disconnect();
    });
  });
}
