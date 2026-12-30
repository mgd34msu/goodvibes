import { inferRouteKindFromUrl, type ClientRoute } from '@goodvibes/client-runtime';
import {
  getLastDiscoveredLocalDaemonWsUrl,
  isTauriDesktop,
  validateDaemonWsUrl,
} from '../lib/desktop-bridge.ts';
import { normalizeDeepLinkPath } from '../lib/work-deeplink.ts';

/** `assistant` is the page to set it up, and its list once that is done. Its chat is under `chat` as every other one. */
export type Destination = 'chat' | 'work' | 'library' | 'personal' | 'places' | 'plugins' | 'assistant' | 'profile';

export function readHashDestination(): Destination {
  const rawHash = typeof window !== 'undefined' ? window.location.hash : '';
  const hash = normalizeDeepLinkPath(rawHash).split('?')[0] ?? '';
  if (hash === 'phone') return 'places';
  if (hash === 'plugins' || hash.startsWith('plugins/')) return 'plugins';
  if (hash === 'work' || hash === 'library' || hash === 'personal' || hash === 'places' || hash === 'assistant' || hash === 'profile') return hash;
  return 'chat';
}

export function buildClientRoutes(
  wsUrl: string,
  extraRoutes?: readonly ClientRoute[] | undefined,
): ClientRoute[] {
  const routes: ClientRoute[] = [];
  const seenKindUrl = new Set<string>();
  const seenUrls = new Set<string>();
  for (const r of extraRoutes ?? []) {
    const cleanUrl = r.url.trim();
    if (!cleanUrl) continue;
    const key = `${r.kind}:${cleanUrl}`;
    if (!seenKindUrl.has(key)) {
      seenKindUrl.add(key);
      seenUrls.add(cleanUrl);
      routes.push({ ...r, url: cleanUrl });
    }
  }
  const trimmed = wsUrl.trim();
  if (trimmed && !seenUrls.has(trimmed)) {
    const primary: ClientRoute = {
      id: 'primary',
      kind: inferRouteKindFromUrl(trimmed),
      url: trimmed,
      primary: routes.every((r) => !r.primary),
    };
    seenKindUrl.add(`${primary.kind}:${primary.url}`);
    routes.unshift(primary);
  }
  return routes;
}

/**
 * Normalize a daemon or cluster route URL into an HTTP(S) base URL:
 * converts `ws://` -> `http://`, `wss://` -> `https://`, strips trailing `/ws`,
 * and strips query, hash, and trailing slashes.
 */
export function normalizeHttpBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
    else if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
    parsed.pathname = parsed.pathname.replace(/\/+$/, '').replace(/\/ws$/, '');
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return trimmed
      .replace(/^wss:\/\//i, 'https://')
      .replace(/^ws:\/\//i, 'http://')
      .replace(/\/ws\/?$/i, '')
      .replace(/\/+$/, '');
  }
}

export function isDefaultLocalDaemonTarget(
  validated: Extract<ReturnType<typeof validateDaemonWsUrl>, { readonly ok: true }>,
): boolean {
  if (!validated.isLoopback) return false;
  if (isTauriDesktop()) {
    const discoveredWsUrl = getLastDiscoveredLocalDaemonWsUrl();
    return discoveredWsUrl !== null && validated.wsUrl.toLowerCase() === discoveredWsUrl.toLowerCase();
  }
  return validated.isSameOrigin;
}
