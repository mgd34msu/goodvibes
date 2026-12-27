/** For what stands on a `Tab`: its effects end while another tab is shown, and begin again when it is opened again. */
import { useEffect, useInsertionEffect, useLayoutEffect, useRef, type RefObject } from 'react';

/** Runs `change` when the component comes up and when one of `values` has become another one, but not when its tab is opened again. */
export function useOnNew(values: readonly unknown[], change: () => void): void {
  const before = useRef<readonly unknown[]>(undefined);
  useEffect(() => {
    const isSame = before.current !== undefined && values.every((value, at) => Object.is(value, before.current?.[at]));
    before.current = values;
    if (!isSame) change();
  }, values);
}

/** Runs `change` when one of `values` has become another one: not when the component comes up, and not when its tab is opened again. */
export function useOnChange(values: readonly unknown[], change: () => void): void {
  const isUp = useRef(false);
  useOnNew(values, () => {
    if (isUp.current) change();
    isUp.current = true;
  });
}

/** Whether the component is on the tab and the page that are open now. */
export function useIsShown(): RefObject<boolean> {
  const isShown = useRef(false);
  useLayoutEffect(() => {
    isShown.current = true;
    return () => { isShown.current = false; };
  }, []);
  return isShown;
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
