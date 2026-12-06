import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getActiveRoute, subscribeActiveRoute } from '../lib/active-route';
import { getClientLifetime, isRouteAndLifetimeCurrent, subscribeClientLifetime } from '../lib/client-lifetime';
import { client as platformClient, type DaemonReceipt } from '../lib/goodvibes';

/**
 * useDaemonReceipts, read the daemon's undelivered receipts once per connect
 * and expose them as dismissible notices.
 *
 * The daemon holds a small queue of one-line receipts (a crash restart, a
 * self-update, a migration) and hands them over when control.status is called
 * with { receipts: 'peek' }, marking them delivered only on { receipts: 'ack',
 * ids } for the ones shown. This hook fires that read on the ATTACH EDGE (the transition into connected +
 * signed-in), never on the recurring health poll, so plain status reads stay
 * receipt-neutral and each receipt surfaces exactly once.
 *
 * Belt-and-suspenders: every id ever surfaced is remembered, so a dismissed
 * receipt, or one seen on a prior connect, never re-appears even if a
 * reconnect re-reads. A failed read marks nothing delivered daemon-side,
 * so it is retried on the next attach edge.
 */
export interface DaemonReceiptsState {
  readonly receipts: readonly DaemonReceipt[];
  readonly dismiss: (id: string) => void;
}

function isDaemonReceipt(value: unknown): value is DaemonReceipt {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === 'string'
    && typeof candidate.text === 'string'
    && typeof candidate.at === 'number'
  );
}

export function useDaemonReceipts(connected: boolean, signedIn: boolean): DaemonReceiptsState {
  const [receipts, setReceipts] = useState<DaemonReceipt[]>([]);
  const seenIdsRef = useRef<Set<string>>(new Set());
  // Latches true once we've consumed for the current connect; a drop resets it
  // so the next reconnect is a fresh attach edge.
  const consumedForConnectRef = useRef(false);
  const route = useSyncExternalStore(subscribeActiveRoute, getActiveRoute, getActiveRoute);
  const lifetimeRevision = useSyncExternalStore(
    subscribeClientLifetime,
    () => getClientLifetime().revision,
    () => getClientLifetime().revision,
  );

  // Switching route or identity retires prior daemon's receipts and re-arms the attach edge.
  useEffect(() => {
    setReceipts([]);
    seenIdsRef.current.clear();
    consumedForConnectRef.current = false;
  }, [route, lifetimeRevision]);

  useEffect(() => {
    const attached = connected && signedIn;
    if (!attached) {
      consumedForConnectRef.current = false;
      return;
    }
    if (consumedForConnectRef.current) return;
    consumedForConnectRef.current = true;

    // Deliberately NOT gated behind an effect-cleanup "cancelled" flag: the ack
    // marks the receipts delivered daemon-side, so discarding the resolved result
    // (e.g. on StrictMode's double-invoke cleanup, or a transient prop toggle)
    // would lose them for good. Gated on ClientLifetime + activeRoute instead so
    // StrictMode still completes while sign-out, account switch, or route flip
    // never acks or displays another daemon's receipts.
    const lifetime = getClientLifetime();
    const startRoute = getActiveRoute();
    const isCurrent = () => isRouteAndLifetimeCurrent(lifetime, startRoute);
    void (async () => {
      try {
        // peek leaves the receipts with the daemon until the ack, so a response
        // lost in transit offers them again on the next attach.
        const result = await platformClient.operator.control.status({ receipts: 'peek' });
        if (!isCurrent()) return;
        const raw = (result as { receipts?: unknown }).receipts;
        const incoming = Array.isArray(raw) ? raw.filter(isDaemonReceipt) : [];
        const fresh = incoming.filter((receipt) => !seenIdsRef.current.has(receipt.id));
        for (const receipt of fresh) seenIdsRef.current.add(receipt.id);
        if (fresh.length > 0) setReceipts((current) => [...current, ...fresh]);
        // Acknowledge after they are surfaced; a failed ack only means the
        // daemon offers them again, and seenIds keeps them from repeating.
        const ids = incoming.map((receipt) => receipt.id);
        try {
          for (let index = 0; index < ids.length; index += 100) {
            if (!isCurrent()) break;
            await platformClient.operator.control.status({ receipts: 'ack', ids: ids.slice(index, index + 100).join(',') });
          }
        } catch { /* offered again on the next attach */ }
      } catch {
        // Nothing was marked delivered on a thrown call; allow the next attach
        // edge to retry rather than silently dropping the queue.
        if (isCurrent()) consumedForConnectRef.current = false;
      }
    })();
  }, [connected, signedIn, route, lifetimeRevision]);

  const dismiss = useCallback((id: string) => {
    setReceipts((current) => current.filter((receipt) => receipt.id !== id));
  }, []);

  return { receipts, dismiss };
}
