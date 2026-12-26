import type { MouseEvent } from 'react';

/** A click in the list above the message box leaves the keyboard in the box. */
export const keepFocus = (e: MouseEvent): void => e.preventDefault();

/** Scrolls that list, and nothing else, to the row the arrow keys have got to. */
export function intoView(row: HTMLElement | null): void {
  const list = row?.parentElement;
  if (!row || !list) return;
  const below = row.offsetTop + row.offsetHeight - list.clientHeight;
  if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop;
  else if (below > list.scrollTop) list.scrollTop = below;
}
