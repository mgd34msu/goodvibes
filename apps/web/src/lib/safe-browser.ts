/**
 * Safe wrappers around browser APIs that can throw in restricted WebViews,
 * strict privacy modes or sandboxed iframes. All of it comes with the start of the page.
 */

export function safeGetLocalStorage(key: string): string | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function safeSetLocalStorage(key: string, value: string): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    window.localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function safeRemoveLocalStorage(key: string): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    window.localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/** What the names in the storage that begin with `prefix` go on with. */
export function storedIn(prefix: string): readonly string[] {
  try {
    return Object.keys(window.localStorage).filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
  } catch {
    // No storage, so nothing is kept in it.
    return [];
  }
}

const holders: Array<(isForgotten: (key: string) => boolean) => void> = [];
/** Has `forget` told which names are forgotten, for a part of the page that still holds what was stored under them. */
export function alsoForgotten(forget: (isForgotten: (key: string) => boolean) => void): void {
  holders.push(forget);
}

/** Removes all that is stored under names that begin with `prefix`, or what of it is of one computer. */
export function forgetStored(prefix: string, computer?: string): void {
  const start = computer === undefined ? prefix : `${prefix}${computer}:`;
  // The same address with a port is another computer
  const mayHavePort = computer !== undefined && /^direct:/.test(computer) && !/:\d+$/.test(computer);
  const isForgotten = (key: string): boolean => key.startsWith(start) && !(mayHavePort && /^\d+:/.test(key.slice(start.length)));
  for (const key of storedIn('')) if (isForgotten(key)) safeRemoveLocalStorage(key);
  for (const forget of holders) forget(isForgotten);
}

export function safeGetSessionStorage(key: string): string | null {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return null;
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

export function safeSetSessionStorage(key: string, value: string): boolean {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return false;
    window.sessionStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function safeRemoveSessionStorage(key: string): boolean {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return false;
    window.sessionStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/** Opens a database of the browser with one store. Undefined where the browser keeps none, as in some private windows. */
export function openBrowserStore(database: string, storeName: string): Promise<IDBDatabase | undefined> {
  return new Promise((resolve) => {
    try {
      const opening = indexedDB.open(database, 1);
      opening.onupgradeneeded = () => opening.result.createObjectStore(storeName);
      opening.onerror = () => resolve(undefined);
      opening.onsuccess = () => resolve(opening.result);
    } catch {
      resolve(undefined);
    }
  });
}

/** Runs one request on the store of such a database. Undefined when that fails. */
export function runOnStore<T>(db: IDBDatabase, storeName: string, mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  return new Promise((resolve) => {
    try {
      const transaction = db.transaction(storeName, mode);
      const request = run(transaction.objectStore(storeName));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

/** Runs one request in a database of its own, which is only open for it. */
export async function withBrowserStore<T>(
  database: string,
  storeName: string,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T | undefined> {
  const db = await openBrowserStore(database, storeName);
  if (!db) return undefined;
  const answer = await runOnStore(db, storeName, mode, run);
  db.close();
  return answer;
}

/**
 * A key that belongs to the input method for Japanese, Chinese or Korean: Enter then confirms a word, and the arrows
 * choose one. Safari says so only by the key code 229.
 */
export function isInputMethodKey({ nativeEvent }: { readonly nativeEvent: KeyboardEvent }): boolean {
  return nativeEvent.isComposing || nativeEvent.keyCode === 229;
}

export function isMobileViewport(maxWidthPx = 960): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function') {
    try {
      return window.matchMedia(`(max-width: ${maxWidthPx}px)`).matches;
    } catch {
      // Fallback to innerWidth
    }
  }
  return typeof window.innerWidth === 'number' && window.innerWidth > 0 && window.innerWidth <= maxWidthPx;
}
