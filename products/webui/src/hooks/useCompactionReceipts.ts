/**
 * useCompactionReceipts, live compaction signal for ONE session's detail view.
 *
 * Subscribes to the `compaction` domain on the shared event stream's detail lane (see
 * lib/event-stream.ts; lib/compaction.ts explains why this is the only source of
 * post-compaction receipts and live token-usage numbers). The domain is daemon-wide, so
 * every frame is filtered to the given sessionId: a receipt for a DIFFERENT session must
 * never bleed into this view.
 *
 * Content-consuming, not invalidate-only: a compaction receipt has no queryable snapshot,
 * so the frame itself is the only copy of this data. Mount it only while a session's
 * detail pane is open; the detail lane closes when nothing on it is subscribed.
 */

import { useEffect, useState, useSyncExternalStore } from 'react';
import { accountKey, accountStorage } from '../lib/account-storage';
import { getActiveRoute, subscribeActiveRoute } from '../lib/active-route';
import { parseCompactionCheck, parseCompactionReceipt, type CompactionCheck, type CompactionReceipt } from '../lib/compaction';
import { subscribeEvents, useEventStreamState } from '../lib/event-stream';

export interface CompactionReceiptsState {
  receipts: CompactionReceipt[];
  latestCheck: CompactionCheck | null;
  connected: boolean;
  error: string | null;
}

const COMPACTION_RECEIPTS_STORAGE_KEY = 'goodvibes.webui.compactionReceipts' as const;
const MAX_PERSISTED_RECEIPTS = 25;
const MAX_PERSISTED_SESSIONS = 20;

function emptyReceiptStore(): Record<string, CompactionReceipt[]> {
  return Object.create(null) as Record<string, CompactionReceipt[]>;
}

function readReceiptStore(): Record<string, CompactionReceipt[]> {
  if (typeof window === 'undefined') return emptyReceiptStore();
  try {
    const raw = accountStorage()?.getItem(accountKey(COMPACTION_RECEIPTS_STORAGE_KEY));
    if (!raw) return emptyReceiptStore();
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return emptyReceiptStore();
    const store = emptyReceiptStore();
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(value)) continue;
      const valid = value.filter(
        (item): item is CompactionReceipt => typeof item === 'object' && item !== null && 'sessionId' in item,
      );
      if (valid.length > 0) store[id] = valid.slice(-MAX_PERSISTED_RECEIPTS);
    }
    return store;
  } catch {
    return emptyReceiptStore();
  }
}

export function loadPersistedReceipts(sessionId: string): CompactionReceipt[] {
  if (!sessionId || typeof window === 'undefined') return [];
  const store = readReceiptStore();
  return Object.hasOwn(store, sessionId) ? store[sessionId]! : [];
}

export function savePersistedReceipts(sessionId: string, receipts: readonly CompactionReceipt[]): void {
  if (!sessionId || typeof window === 'undefined') return;
  try {
    const store = readReceiptStore();
    delete store[sessionId];
    const trimmed = receipts.slice(-MAX_PERSISTED_RECEIPTS);
    if (trimmed.length > 0) store[sessionId] = trimmed;
    const keys = Object.keys(store);
    while (keys.length > MAX_PERSISTED_SESSIONS) {
      const oldest = keys.shift();
      if (oldest !== undefined) delete store[oldest];
    }
    const storage = accountStorage();
    if (!storage) return;
    const storageKey = accountKey(COMPACTION_RECEIPTS_STORAGE_KEY);
    if (Object.keys(store).length === 0) {
      storage.removeItem(storageKey);
    } else {
      storage.setItem(storageKey, JSON.stringify(store));
    }
  } catch {
    // Storage quota or private browsing: keep in-memory receipts only.
  }
}

/** Append a compaction receipt unless a non-empty `snapshotId` is already present (SSE replay dedupe). */
export function appendCompactionReceipt(
  current: CompactionReceipt[],
  receipt: CompactionReceipt,
): CompactionReceipt[] {
  const snapshotId = receipt.snapshotId?.trim();
  if (snapshotId && current.some((existing) => existing.snapshotId?.trim() === snapshotId)) {
    return current;
  }
  return [...current, receipt].slice(-MAX_PERSISTED_RECEIPTS);
}

export function useCompactionReceipts(sessionId: string, enabled: boolean): CompactionReceiptsState {
  const route = useSyncExternalStore(subscribeActiveRoute, getActiveRoute, getActiveRoute);
  const [receipts, setReceipts] = useState<CompactionReceipt[]>(() => loadPersistedReceipts(sessionId));
  const [latestCheck, setLatestCheck] = useState<CompactionCheck | null>(null);
  const stream = useEventStreamState('detail');
  // Reset the log when the session or active route changes, during render (the React-blessed
  // "adjust state when a prop changes" pattern), before the effect below
  // re-subscribes, avoiding a one-frame flash of the PREVIOUS session's or route's receipts.
  const trackingKey = `${route}:${sessionId}`;
  const [trackedKey, setTrackedKey] = useState(trackingKey);
  if (trackedKey !== trackingKey) {
    setTrackedKey(trackingKey);
    setReceipts(loadPersistedReceipts(sessionId));
    setLatestCheck(null);
  }

  const active = enabled && Boolean(sessionId);
  useEffect(() => {
    if (!active) return undefined;
    return subscribeEvents({
      domains: ['compaction'],
      events: ['compaction'],
      onEvent: (_name, payload) => {
        if (getActiveRoute() !== route) return;
        const receipt = parseCompactionReceipt(payload);
        if (receipt) {
          if (receipt.sessionId === sessionId) {
            setReceipts((current) => {
              const next = appendCompactionReceipt(current, receipt);
              if (next === current) return current;
              savePersistedReceipts(sessionId, next);
              return next;
            });
          }
          return;
        }
        const check = parseCompactionCheck(payload);
        if (check?.sessionId === sessionId) setLatestCheck(check);
      },
    });
  }, [active, sessionId, route]);

  const down = stream.status === 'paused' || stream.status === 'ended';
  return {
    receipts,
    latestCheck,
    connected: active && stream.status === 'live',
    error: active && down ? stream.message : null,
  };
}
