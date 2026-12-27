/**
 * One key press does one thing. A key that is still held down, or pressed a second time at once, does nothing to what has
 * just come to stand under it, such as the next question after one was answered.
 */
import { controlOf, FIELD, isForAnother, watchPlaces } from './click-place.ts';
import { NOTICES_ID } from './modal-stack-state.ts';
import { messageField } from './notice-place.ts';

/** A key that comes this soon after something new was meant for what stood there before. The letters that answer a question wait as long. */
export const APPROVAL_HOTKEY_GRACE_MS = 600;

let movedAt = -Infinity;
let pressedIn: EventTarget | null = null;
let isTaken = false;
let lastKey = '';
let presses = 0;
let isDoubled = false;

/** Counts the presses. A double click is one. */
export const pressNumber = (): number => presses;
/** Whether the last press was the second half of a double click. */
export const isSecondClick = (): boolean => isDoubled;

function countPress(isSecondHalf: boolean): void {
  isDoubled = isSecondHalf;
  if (!isSecondHalf) presses += 1;
}

/** What is done in one window says nothing about what another one is at, such as the question for a passkey. */
const WINDOW = `[role="dialog"], [role="alertdialog"], #${NOTICES_ID}`;
/** For each window, and for the page itself, the control that was pressed last there and how often something was typed or chosen. */
const changes = new WeakMap<Element, { pressed?: Element; count: number }>();

function changesAt(target: EventTarget | null): { pressed?: Element; count: number } {
  const place = (target instanceof Element ? target.closest(WINDOW) : null) ?? document.body;
  const known = changes.get(place) ?? { count: 0 };
  changes.set(place, known);
  return known;
}

/** Goes up whenever something is typed or chosen in the window of `target`, or another button is pressed there. */
export const changeNumber = (target: EventTarget | null): number => changesAt(target).count;

const typedAt = new WeakMap<EventTarget, number>();
/** When somebody last typed or chose something in a field. */
export const lastTypedAt = (field: EventTarget): number => typedAt.get(field) ?? -Infinity;

function noteChoice(control: Element | null): void {
  if (!control || control.matches(FIELD)) return;
  const at = changesAt(control);
  if (at.pressed === control) return;
  at.pressed = control;
  at.count += 1;
}

/** Whether the last key was one that ends what is typed into a field. */
export const hasEndedTyping = (): boolean => lastKey === 'Enter' || lastKey === 'Escape';
/** A shortcut was pressed. It ends that too: who makes a new chat goes on typing there. */
export function noteShortcut(): void {
  lastKey = 'Escape';
}

/** The focus went somewhere by itself, or something new stands under it. */
export function noteNewPlace(): void {
  movedAt = performance.now();
}

/** Where a key that is held down goes on writing. The terminal takes its keys in such a field too. */
const isWriting = (target: EventTarget | null, key: string): boolean =>
  target instanceof HTMLTextAreaElement
  || (target instanceof HTMLElement && target.isContentEditable)
  || (key === ' ' && target instanceof HTMLInputElement && !/^(?:checkbox|radio|button|submit|reset|file|color|range)$/.test(target.type));

/** What stood where a letter was begun since the last key. */
let beganOver: string | undefined;
/** The same for the key that is just being pressed: Safari can begin the letter before it tells of the key. */
let beganBefore: string | undefined;
let mark = '';
let isWithoutKeys: HTMLElement | null = null;

/**
 * Option+N on a Mac also begins a letter, with the mark `˜` in the field. When it is a shortcut here, the field loses the
 * keyboard until the next key goes down or up: then no mark gets into it, and the system forgets the letter.
 */
export function dropBegunLetter(): void {
  const field = document.activeElement;
  if (!(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement)) return;
  const { value } = field;
  const end = field.selectionStart ?? 0;
  const start = end - mark.length;
  const over = beganBefore;
  const isMarked = over !== undefined && mark !== '' && value.slice(0, end).endsWith(mark);
  // On a Mac, WebKit gives up a letter that it has begun when something else is selected.
  if (isMarked) field.select();
  field.blur();
  isWithoutKeys = field;
  if (!isMarked) return;
  field.setRangeText(value.slice(0, start) + over + value.slice(end), 0, field.value.length);
  field.setSelectionRange(start, start + over.length);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

function giveKeysBack(): void {
  if (!isWithoutKeys) return;
  // The field can have gone with its page.
  const field = isWithoutKeys.isConnected ? isWithoutKeys : messageField();
  isWithoutKeys = null;
  if (document.activeElement === document.body) field?.focus({ preventScroll: true });
}

function onKeyDown(event: KeyboardEvent): void {
  const { key, repeat, target } = event;
  beganBefore = beganOver;
  beganOver = undefined;
  if (!repeat) {
    lastKey = key;
    countPress(false);
    giveKeysBack();
  }
  if (key !== 'Enter' && key !== ' ' && key !== 'Escape') return;
  const isNew = performance.now() - movedAt < APPROVAL_HOTKEY_GRACE_MS;
  isTaken = repeat
    ? !(target === pressedIn && isWriting(target, key))
    : isNew && !(key === ' ' && isWriting(target, key));
  if (!repeat) pressedIn = target;
  if (!isTaken) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}

let clicked: Element | null = null;

/** The second half of a double click belongs to what was clicked first, not to what has come under the pointer since: another button, or a question that a click beside it would close. */
function onClick(event: MouseEvent): void {
  countPress(event.detail > 1);
  const control = controlOf(event.target);
  // A key on a button, or a label for its checkbox, makes a click as well: those have no number.
  if (event.detail > 0 && ((control && isForAnother(event)) || (event.detail > 1 && control !== clicked))) {
    event.preventDefault();
    event.stopImmediatePropagation();
    return;
  }
  if (event.detail === 1) clicked = control;
  noteChoice(control);
}

/** To be called before anything else listens for keys and clicks. */
export function onePress(): void {
  watchPlaces();
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('click', onClick, true);
  window.addEventListener('input', ({ target }) => {
    changesAt(target).count += 1;
    if (target) typedAt.set(target, performance.now());
  }, true);
  window.addEventListener('compositionstart', ({ data }) => { beganOver = data; mark = ''; }, true);
  window.addEventListener('compositionupdate', ({ data }) => { mark = data; }, true);
  // The space bar presses a button when it is let go.
  window.addEventListener('keyup', (event) => {
    beganOver = undefined;
    giveKeysBack();
    if (event.key === ' ' && isTaken) event.preventDefault();
  }, true);
}
