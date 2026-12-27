/**
 * The keyboard on the screen of a phone or tablet. Shift can't be held down there, so Enter alone makes the new line in a
 * field for several lines, and a button does what Enter does on a real keyboard.
 */
import { useSyncExternalStore, type KeyboardEvent } from 'react';

const touch = globalThis.matchMedia?.('(pointer: coarse)');
const anyTouch = globalThis.matchMedia?.('(any-pointer: coarse)');
/** A pen is a fine pointer too, but most of them can't hover. */
const mouse = globalThis.matchMedia?.('(any-pointer: fine) and (any-hover: hover)');

/**
 * Whether this is Enter on such a keyboard. On Android its keys have no `code`, which is the place of a key on a real
 * keyboard. Elsewhere a tablet with a real keyboard is known by the trackpad or mouse that comes with it.
 */
export function isTouchEnter({ key, ctrlKey, metaKey, nativeEvent: { code } }: KeyboardEvent): boolean {
  if (key !== 'Enter' || ctrlKey || metaKey) return false;
  if (!code || code === 'Unidentified') return anyTouch?.matches === true;
  return touch?.matches === true && mouse?.matches !== true;
}

function subscribe(tell: () => void): () => void {
  touch?.addEventListener('change', tell);
  return () => touch?.removeEventListener('change', tell);
}

/** Whether this device is used with the fingers, so that a text names the button and not the key. */
export const useTouch = (): boolean => useSyncExternalStore(subscribe, () => touch?.matches === true, () => false);
