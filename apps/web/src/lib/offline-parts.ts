/**
 * Keeps every part of the page on the device, not only those that were opened. An app that has left the network of the
 * computer it came from, and reaches it over a relay, can't get any more of them.
 */
import { isLoopbackBrowserOrigin } from './desktop-bridge.ts';

/** Written by `vite.config.ts`. */
const LIST = 'files.json';

/** The service worker, which keeps what the page fetches, takes over a moment after the first visit. */
async function untilKept(): Promise<ServiceWorkerContainer | undefined> {
  if (!('serviceWorker' in navigator)) return undefined;
  const { serviceWorker } = navigator;
  if (!serviceWorker.controller) {
    await new Promise((resolve) => { serviceWorker.addEventListener('controllerchange', resolve, { once: true }); });
  }
  return serviceWorker;
}

async function fetchAll(): Promise<void> {
  // The page of this computer is always there
  if (isLoopbackBrowserOrigin() || !await untilKept()) return;
  const list = await fetch(new URL(LIST, document.baseURI), { cache: 'no-cache' });
  if (!list.ok) return;
  const files: unknown = await list.json();
  if (!Array.isArray(files)) return;
  for (const file of files) {
    const address = new URL(String(file), document.baseURI).href;
    if (await caches.match(address)) continue;
    // One after the other, behind everything else
    await (await fetch(address, { priority: 'low' })).arrayBuffer();
  }
}

let running: Promise<void> | undefined;

/** Fetches what isn't there yet. When the line breaks, the next connection goes on with the rest. */
export function keepParts(): void {
  running ??= fetchAll().catch(() => {}).finally(() => { running = undefined; });
}
