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

/** A tablet with a real keyboard, known as above. The pen of some phones looks like a mouse too, so the size counts. */
const tabletWithKeys = globalThis.matchMedia?.(
  '(any-pointer: fine) and (any-hover: hover) and (min-device-width: 600px) and (min-device-height: 600px)',
);

function subscribe(tell: () => void): () => void {
  for (const list of [touch, tabletWithKeys]) list?.addEventListener('change', tell);
  return () => { for (const list of [touch, tabletWithKeys]) list?.removeEventListener('change', tell); };
}

/** Whether this device is used with the fingers alone, so that a text names the button and not the key. */
export const useTouch = (): boolean =>
  useSyncExternalStore(subscribe, () => touch?.matches === true && tabletWithKeys?.matches !== true, () => false);

/** Puts the key that does the same behind a text, on devices that have it. */
export function useWithKey(): (text: string, key: string) => string {
  const isTouch = useTouch();
  return (text, key) => (isTouch ? text : `${text} (${key})`);
}
