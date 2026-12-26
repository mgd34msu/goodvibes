import { useRef } from 'react';

/**
 * Keys for the rows of a form that have no name of their own. `drop` is called when a row is removed, so that its button
 * goes with it: otherwise the next row slips under the button, and pressing it again removes that one too.
 */
export function useRowKeys(length: number): { readonly keys: readonly number[]; readonly drop: (at: number) => void } {
  const { current: rows } = useRef<{ next: number; keys: number[] }>({ next: 0, keys: [] });
  while (rows.keys.length < length) {
    rows.keys.push(rows.next);
    rows.next += 1;
  }
  rows.keys.length = length;
  return { keys: rows.keys, drop: (at) => { rows.keys.splice(at, 1); } };
}
