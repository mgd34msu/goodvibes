import { useCallback, useState } from 'react';
import { safeGetLocalStorage, safeSetLocalStorage } from './safe-browser.ts';

function keptIds(key: string): ReadonlySet<string> {
  try {
    const kept: unknown = JSON.parse(safeGetLocalStorage(key) ?? '[]');
    return new Set(Array.isArray(kept) ? kept.filter((id) => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

/** Some ids this browser remembers, such as those of the folders that are open in the sidebar. */
export function useKeptIds(key: string): readonly [ids: ReadonlySet<string>, set: (id: string, isIn: boolean) => void] {
  const [ids, setIds] = useState(() => keptIds(key));
  const set = useCallback((id: string, isIn: boolean): void => {
    setIds((before) => {
      if (before.has(id) === isIn) return before;
      const now = new Set(before);
      if (isIn) now.add(id);
      else now.delete(id);
      safeSetLocalStorage(key, JSON.stringify([...now]));
      return now;
    });
  }, [key]);
  return [ids, set];
}
