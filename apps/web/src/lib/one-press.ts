/**
 * One key press does one thing. A key that is still held down, or pressed a second time at once, does nothing to what has
 * just come to stand under it, such as the next question after one was answered.
 */
import { APPROVAL_HOTKEY_GRACE_MS } from './approval-hotkey-guard.ts';
import { controlOf, isForAnother, watchPlaces } from './click-place.ts';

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

/** Whether the last key was one that ends what is typed into a field. */
export const hasEndedTyping = (): boolean => lastKey === 'Enter' || lastKey === 'Escape';

/** The focus went somewhere by itself, or something new stands under it. */
export function noteNewPlace(): void {
  movedAt = performance.now();
}

/** Where a key that is held down goes on writing. The terminal takes its keys in such a field too. */
const isWriting = (target: EventTarget | null, key: string): boolean =>
  target instanceof HTMLTextAreaElement
  || (target instanceof HTMLElement && target.isContentEditable)
  || (key === ' ' && target instanceof HTMLInputElement && !/^(?:checkbox|radio|button|submit|reset|file|color|range)$/.test(target.type));

function onKeyDown(event: KeyboardEvent): void {
  const { key, repeat, target } = event;
  lastKey = key;
  if (!repeat) countPress(false);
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
  // A key on a button, or a label for its checkbox, makes a click as well: those have no number.
  if (event.detail === 0) return;
  const control = controlOf(event.target);
  if ((control && isForAnother(event)) || (event.detail > 1 && control !== clicked)) {
    event.preventDefault();
    event.stopImmediatePropagation();
  } else if (event.detail === 1) {
    clicked = control;
  }
}

/** To be called before anything else listens for keys and clicks. */
export function onePress(): void {
  watchPlaces();
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('click', onClick, true);
  // The space bar presses a button when it is let go.
  window.addEventListener('keyup', (event) => {
    if (event.key === ' ' && isTaken) event.preventDefault();
  }, true);
}
