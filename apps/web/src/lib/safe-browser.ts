/**
 * Safe wrappers around browser APIs that can throw in restricted WebViews,
 * strict privacy modes, sandboxed iframes, or on malformed base64 input.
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

/**
 * Runs one request on a store of the browser's database, in a database of its own.
 * Undefined where the browser keeps none, as in some private windows, or when the request fails.
 */
export function withBrowserStore<T>(
  database: string,
  storeName: string,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T | undefined> {
  return new Promise((resolve) => {
    try {
      const opening = indexedDB.open(database, 1);
      opening.onupgradeneeded = () => opening.result.createObjectStore(storeName);
      opening.onerror = () => resolve(undefined);
      opening.onsuccess = () => {
        const db = opening.result;
        try {
          const transaction = db.transaction(storeName, mode);
          const request = run(transaction.objectStore(storeName));
          transaction.oncomplete = () => { db.close(); resolve(request.result); };
          transaction.onabort = () => { db.close(); resolve(undefined); };
        } catch {
          db.close();
          resolve(undefined);
        }
      };
    } catch {
      resolve(undefined);
    }
  });
}

/** The contents of a file, or of a part of it. `name` is for the message when it can't be read. */
export function blobAsBase64(blob: Blob, name: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`"${name}" can't be read any more. It was moved, changed or deleted.`));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : '');
    };
    reader.readAsDataURL(blob);
  });
}

export function safeAtob(encoded: string): string | null {
  try {
    const clean = encoded.replace(/\s+/g, '');
    if (!clean) return '';
    return atob(clean);
  } catch {
    return null;
  }
}

/**
 * Copies text and tells whether it is on the clipboard. Over plain http from another device the browser has no
 * `navigator.clipboard`; there the text goes through a hidden field and the browser's own copy command.
 */
export async function safeCopyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Refused, for example without focus: the copy command may still work.
  }
  if (typeof document === 'undefined' || !document.body || typeof document.execCommand !== 'function') return false;
  const before = document.activeElement;
  // An open dialog takes the focus back from anything outside it, and nothing would be selected.
  const parent = before?.closest('[role="dialog"], dialog') ?? document.body;
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.setAttribute('aria-hidden', 'true');
  field.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none;';
  // The copy command answers "done" also when it copied nothing, so what counts is whether the text was handed over.
  let handedOver = false;
  const onCopy = (event: ClipboardEvent): void => {
    if (!event.clipboardData) return;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
    event.stopImmediatePropagation();
    handedOver = true;
  };
  document.addEventListener('copy', onCopy, true);
  try {
    parent.appendChild(field);
    field.focus({ preventScroll: true });
    field.select();
    field.setSelectionRange(0, text.length);
    return document.execCommand('copy') && handedOver;
  } catch {
    return false;
  } finally {
    document.removeEventListener('copy', onCopy, true);
    field.remove();
    if (before instanceof HTMLElement) before.focus({ preventScroll: true });
  }
}

export function safeBase64UrlToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> | null {
  try {
    const clean = base64Url.trim();
    if (!clean) return null;
    const padding = '='.repeat((4 - (clean.length % 4)) % 4);
    const base64 = (clean + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const bytes = new Uint8Array(new ArrayBuffer(raw.length));
    for (let i = 0; i < raw.length; i += 1) {
      bytes[i] = raw.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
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
