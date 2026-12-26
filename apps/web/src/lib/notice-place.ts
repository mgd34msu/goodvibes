import { useSyncExternalStore } from 'react';

let height = 0;
const listeners = new Set<() => void>();

function set(next: number): void {
  if (next === height) return;
  height = next;
  for (const listener of listeners) listener();
}

/** `ref` of what holds the message box: the notices stay above it, so that none lies over its controls. */
export function keepNoticesAbove(box: HTMLElement | null): (() => void) | undefined {
  if (!box || typeof ResizeObserver === 'undefined') return undefined;
  const observer = new ResizeObserver(() => set(box.offsetHeight));
  observer.observe(box);
  return () => {
    observer.disconnect();
    set(0);
  };
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** How far from the lower edge the notices begin, in pixels. */
export const useNoticePlace = (): number => useSyncExternalStore(subscribe, () => height, () => 0);
