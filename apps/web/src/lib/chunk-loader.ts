/**
 * Fetches the files of a part of the page before the part is imported. Some browsers never ask again for a file whose
 * import failed before, but an ordinary request can be repeated. In the built page each `import()` goes through here, see
 * `vite.config.ts`.
 */

export class PartFileError extends Error {
  /** @param isGone the service answered that it doesn't have this file, such as after an update */
  constructor(address: string, readonly isGone: boolean) {
    super(`${address} ${isGone ? 'is not there any more' : 'could not be loaded'}`);
  }
}

/** Those that are there, and those under way. */
const files = new Map<string, Promise<void>>();
/** Those that could not be loaded the last time. */
const broken = new Set<string>();

async function fetchFile(address: string): Promise<void> {
  let isGone = false;
  try {
    // What the browser has kept of a broken one doesn't count
    const response = await fetch(address, { cache: broken.has(address) ? 'reload' : 'default' });
    // An older service answers with the start page
    isGone = response.status === 404 || (response.ok && response.headers.get('content-type')?.startsWith('text/html') === true);
    if (!response.ok || isGone) throw new Error();
    // Only what was read to its end is there for the import. A line that breaks off in the head of an answer leaves an empty file.
    if ((await response.arrayBuffer()).byteLength === 0) throw new Error();
    broken.delete(address);
  } catch {
    broken.add(address);
    throw new PartFileError(address, isGone);
  }
  if (address.endsWith('.css')) await addStyles(address);
}

function addStyles(address: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = address;
    link.onload = () => resolve();
    link.onerror = () => {
      link.remove();
      reject(new PartFileError(address, false));
    };
    document.head.append(link);
  });
}

function fileOf(address: string): Promise<void> {
  let file = files.get(address);
  if (!file) {
    file = fetchFile(address);
    files.set(address, file);
    file.catch(() => files.delete(address));
  }
  return file;
}

/**
 * @param load the `import()` itself
 * @param needed what it needs, each by its way from the file `importer`
 */
export async function importPart<T>(load: () => Promise<T>, needed: readonly string[] = [], importer = ''): Promise<T> {
  if (files.size === 0) {
    // These came with the page
    for (const link of document.querySelectorAll<HTMLLinkElement>('link[rel="modulepreload"], link[rel="stylesheet"]')) files.set(link.href, Promise.resolve());
    for (const script of document.scripts) files.set(script.src, Promise.resolve());
  }
  await Promise.all(needed.map((file) => fileOf(new URL(file, importer).href)));
  return load();
}
