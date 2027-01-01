import { useSyncExternalStore } from 'react';

let height = 0;
let shownBox: HTMLElement | null = null;
const listeners = new Set<() => void>();

function set(next: number): void {
  if (next === height) return;
  height = next;
  for (const listener of listeners) listener();
}

/**
 * `ref` of what holds the message box: the notices stay above it, so that none lies over its controls. On a wide page they
 * stand over the messages, above everything that is below those; where a new chat has its box in the middle, at the edge.
 */
export function keepNoticesAbove(box: HTMLElement | null): (() => void) | undefined {
  if (!box) return undefined;
  shownBox = box;
  const chat = box.parentElement;
  const messages = chat?.querySelector('.gv-chat-scroll');
  const measure = (): void => {
    if (window.innerWidth <= 900 || !messages) set(box.offsetHeight);
    else set(chat?.dataset['state'] === 'new' ? 0 : Math.round(window.innerHeight - messages.getBoundingClientRect().bottom));
  };
  const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
  for (const part of [box, messages, chat]) if (part) observer?.observe(part);
  return () => {
    observer?.disconnect();
    if (shownBox === box) shownBox = null;
    set(0);
  };
}

/** Where a message is typed, when a conversation is on screen. */
export const messageField = (): HTMLElement | null => shownBox?.querySelector('textarea') ?? null;

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** How far from the lower edge the notices begin, in pixels. */
export const useNoticePlace = (): number => useSyncExternalStore(subscribe, () => height, () => 0);
