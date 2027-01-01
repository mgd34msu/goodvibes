/**
 * The keyboard keeps its place. When the control that has the focus goes away, the browser leaves the focus on the page
 * itself, where no key does anything. Here it goes to what stands there now: in a list to the next card, in a dialog to
 * something in that dialog, from a notice back to the field it came from, and otherwise to the message box. Never to a
 * button: a key pressed twice would allow, buy or delete what nobody has looked at. The first button is one Tab away.
 */
import { canTakeFocus, enterOpenDialog, FOCUSABLE_SELECTOR, NOTICES_ID, openDialog } from './modal-stack-state.ts';
import { messageField } from './toast-placement.ts';
import { hasEndedTyping, noteNewPlace } from './keypress-guard.ts';

const FIELD = 'input:not([type="checkbox"], [type="radio"], [type="button"]), textarea, select, [contenteditable="true"]';
/** Controls that show something and decide nothing. */
const SHOWS = 'a[href], summary, [role="tab"], .gv-nav-item';

let focused: HTMLElement | null = null;
let isInNotices = false;
let beforeNotices: Element | null = null;
/** Where the control was that has gone away, and what comes after it. */
let place: { readonly parent: Element; readonly next: Node | null } | null = null;
let isMoving = false;

const isField = (el: Element | null): boolean => el?.matches(FIELD) === true;
const isDisabled = (el: HTMLElement): boolean => el.matches(':disabled');
/** It is gone, or on a page or a tab that isn't shown now. */
const isAway = (el: HTMLElement): boolean => el.getClientRects().length === 0;

/** Whether somebody may still be typing into the field that has gone away. The rest must not land in another one. */
const isTyping = (): boolean => focused !== null && isField(focused) && !isDisabled(focused) && !hasEndedTyping();

function moveTo(el: HTMLElement | null | undefined): boolean {
  if (!el || !canTakeFocus(el)) return false;
  if (isField(el)) {
    if (isTyping()) return false;
    // It would open the keyboard of a phone, which nobody asked for who only pressed a control.
    if (!isField(focused) && !isInNotices && window.matchMedia('(pointer: coarse)').matches) return false;
  }
  el.focus();
  return document.activeElement === el;
}

function moveToPart(el: Element | null | undefined): boolean {
  if (!(el instanceof HTMLElement) || !canTakeFocus(el)) return false;
  const field = messageField();
  if (field && el.contains(field) && moveTo(field)) return true;
  if (el.matches(FIELD) || el.matches(SHOWS)) return moveTo(el);
  if (el.matches(FOCUSABLE_SELECTOR) || !(el.textContent?.trim() || el.querySelector(FOCUSABLE_SELECTOR))) return false;
  if (!el.hasAttribute('tabindex')) {
    el.tabIndex = -1;
    el.addEventListener('blur', () => el.removeAttribute('tabindex'), { once: true });
  }
  el.focus({ preventScroll: true });
  return document.activeElement === el;
}

/** What comes after the place, or before it, or else the smallest part of the page around it that still holds something. */
function moveToNeighbour(within: Element): boolean {
  if (!place) return false;
  let mark = place.next;
  for (let box: Element | null = place.parent; box && box !== within && within.contains(box); mark = box.nextSibling, box = box.parentElement) {
    while (mark && !(mark instanceof Element)) mark = mark.nextSibling;
    if (!mark && moveToPart(box.lastElementChild)) return true;
    // What came next can have gone too.
    if (mark?.parentElement === box && (moveToPart(mark) || moveToPart(mark.previousElementSibling))) return true;
    if (moveToPart(box)) return true;
  }
  return false;
}

function moveFrom(): void {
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

function move(): void {
  isMoving = false;
  if (!focused) return;
  const now = document.activeElement;
  // Some browsers leave the focus on what is hidden
  if (now && now !== document.body && !(now === focused && isAway(focused))) return;
  if (!isAway(focused)) {
    // Its list has another order now, for example. Whoever was typing there goes on.
    if (canTakeFocus(focused)) focused.focus();
    if (document.activeElement !== focused) moveToPart(focused);
    return;
  }
  moveFrom();
  noteNewPlace();
}

/** Whatever puts the focus somewhere by itself, such as a dialog that opens or closes, comes first. */
function moveSoon(): void {
  if (isMoving) return;
  isMoving = true;
  requestAnimationFrame(move);
}

/** Another page or tab is shown now, in `box`. The focus goes there from the one that stood there before. */
export function goOnIn(box: Element | null): void {
  if (!focused?.isConnected || !box || !isAway(focused)) return;
  place = { parent: box, next: null };
  moveSoon();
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
      moveSoon();
      // What only stands elsewhere now is still the place
      if (node.isConnected) continue;
      place = { parent: target, next: nextSibling };
      gone = target;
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
      // It loses the focus also when it only gets another place in its list, and has it again in a moment.
      if (isMoving) return;
      // A click beside everything, for example.
      if (!left || left !== focused || isAway(left) || isDisabled(left) || document.activeElement === left) return;
      focused = null;
      changes.disconnect();
    });
  });
}
