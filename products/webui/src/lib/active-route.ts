export type ConnectionRoute = 'direct' | 'relay';

// ---------------------------------------------------------------------------
// Route store, a tiny module-level pub/sub. Plain (non-React) code, like
// routedFetch and account-storage, reads the snapshot directly; React reads
// it reactively via useSyncExternalStore in useDaemonHealth.
//
// Direct and relay routes can reach different daemons or hold different
// credentials (HttpOnly cookie vs in-memory relay bearer), so client-lifetime.ts
// advances ClientLifetime whenever the active route changes. A page starts on
// the direct route: the relay pairing is held in memory only (relay-pairing.ts),
// so a reload has no relay to start on.
// ---------------------------------------------------------------------------

let activeRoute: ConnectionRoute = 'direct';
const listeners = new Set<() => void>();

/** Current active route: 'direct' until the relay answers where the direct route does not. */
export function getActiveRoute(): ConnectionRoute {
  return activeRoute;
}

/** Switch the active route without notifying listeners yet; returns true when the route changed. */
export function setActiveRouteSilently(route: ConnectionRoute): boolean {
  if (activeRoute === route) return false;
  activeRoute = route;
  return true;
}

/** Notify route subscribers (used after an atomic multi-step transition such as unpairRelay). */
export function notifyActiveRouteListeners(): void {
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* A failing route observer must not block others from resetting. */ }
  }
}

/** Switch the active route. A no-op notify-wise if unchanged (avoids extra renders). */
export function setActiveRoute(route: ConnectionRoute): void {
  if (!setActiveRouteSilently(route)) return;
  notifyActiveRouteListeners();
}

export function subscribeActiveRoute(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
