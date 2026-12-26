/** For what stands on a `Tab`: its effects end while another tab is shown, and begin again when it is opened again. */
import { useEffect, useInsertionEffect, useRef, type RefObject } from 'react';

/** Runs `change` when one of `values` has become another one: not when the component comes up, and not when its tab is opened again. */
export function useOnChange(values: readonly unknown[], change: () => void): void {
  const before = useRef(values);
  useEffect(() => {
    const isSame = values.every((value, at) => Object.is(value, before.current[at]));
    before.current = values;
    if (!isSame) change();
  }, values);
}

/** Whether the component is still on the page, also while another tab is shown. `onGone` runs once it isn't any more. */
export function useIsThere(onGone?: () => void): RefObject<boolean> {
  const isThere = useRef(true);
  // Of all effects, only this kind goes on while a tab is hidden
  useInsertionEffect(() => {
    isThere.current = true;
    return () => {
      isThere.current = false;
      onGone?.();
    };
  }, []);
  return isThere;
}
