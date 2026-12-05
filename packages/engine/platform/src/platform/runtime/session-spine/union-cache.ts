/**
 * union-cache.ts, the platform session read facade (moved from goodvibes-tui).
 *
 * The cache-backed read layer that lets panel/read consumers keep their
 * SYNCHRONOUS listSessions()/getSession() shape while telling the truth about
 * cross-surface sessions.
 *
 * The problem it solves: in adopted-daemon mode a surface's OWN
 * SharedSessionBroker only holds the sessions THIS process created, so a panel
 * reading it misses every session hosted on the adopted daemon from other surfaces
 * (companion, webui, other TUIs). The daemon's own reads are ASYNC
 * (HttpTransport.operator.sessions.list returns a Promise) while the local broker's
 * are SYNC, a signature mismatch that blocks a drop-in swap.
 *
 * This facade bridges that: in adopted mode it pulls the wire union when adopted
 * and on demand (a session picker opening awaits `refresh()`), caches the
 * last-known rows, and serves them synchronously alongside the local rows. A
 * one-row liveness probe runs on a modest interval for the footer's online/offline
 * word; the full list is never polled. It NEVER lies:
 *
 *  - EMBEDDED mode (this process's own broker IS the daemon's broker): pure
 *    passthrough to the local broker, it already IS the truth, no wire, no
 *    'offline' segment.
 *  - ADOPTED mode, wire reachable: serve union(local, wire), deduped by id (local
 *    wins for its own session), with lastSyncAt + a `stale` flag.
 *  - ADOPTED mode, wire UNREACHABLE (daemon died mid-session): degrade to 'offline'
 *   , serve ONLY the local rows plus an honest 'cross-surface view offline' note,
 *    rather than presenting the stale last-known union as if it were live.
 *  - LOCAL/dormant (never adopted, or non-external mode): passthrough local, no
 *    cross-surface claim.
 *
 * The wire refresh runs on its OWN interval timer (injectable) and is never invoked
 * from the render/keystroke hot path, reads are served from the cache
 * synchronously, so the facade adds zero awaits to any interactive path.
 *
 * MOVE NOTE (One-Platform): this generalizes cleanly (platform-clean deps,
 * already parameterized via injected local + wireReader, generation-guarded probes)
 * and serves the union goal, so it now lives in the platform alongside the spine client.
 * That "generalizes cleanly" is ARCHITECTURAL until a second real consumer imports
 * it, today only the TUI does.
 */

import { logger } from '../../utils/logger.js';
import type { SharedSessionBroker, SharedSessionRecord } from '../../control-plane/index.js';
import { sortSessions } from '../../control-plane/session-broker-state.js';

/** The synchronous local read source, the in-process SharedSessionBroker. */
export type LocalSessionReader = Pick<SharedSessionBroker, 'listSessions' | 'getSession'>;

/** The async wire reader, HttpTransport.operator.sessions.list against an adopted daemon. */
export interface WireSessionReader {
  list(limit?: number, options?: { readonly signal?: AbortSignal | undefined; readonly retry?: false | undefined }): Promise<readonly SharedSessionRecord[]>;
}

export type SessionUnionMode = 'local' | 'embedded' | 'adopted';

/**
 * Honest cross-surface posture for the panels to render. `offlineNote` is non-null
 * ONLY in adopted mode when the wire is unreachable, that is the exact string a
 * panel should show next to its (local-only) session rows.
 */
export interface CrossSurfaceView {
  readonly mode: SessionUnionMode;
  /** True only after a successful wire refresh in adopted mode. */
  readonly online: boolean;
  /** True when the served rows are not a confirmed-live union (offline, or aged past the freshness window). */
  readonly stale: boolean;
  /**
   * Wall-clock ms of the last successful pull of the served rows, or null if
   * never. The interval liveness probe does not move it: it confirms the wire,
   * not the rows.
   */
  readonly lastSyncAt: number | null;
  /** Honest operator note when the cross-surface view is offline, else null. */
  readonly offlineNote: string | null;
}

/**
 * The read surface panels/openers consume in place of the raw broker. Declares its
 * own signatures (readonly returns) rather than inheriting the broker's mutable
 * ones, so both the broker-backed cache and the cache itself satisfy it.
 */
export interface SessionReadFacade {
  listSessions(limit?: number): readonly SharedSessionRecord[];
  getSession(sessionId: string): SharedSessionRecord | null;
  readonly crossSurfaceView: CrossSurfaceView;
  /** Pull the cross-surface rows now (a reader about to show them awaits it). */
  refresh?(): Promise<void>;
}

export interface SessionUnionCacheOptions {
  readonly local: LocalSessionReader;
  readonly now?: () => number;
  /** Liveness probe cadence in adopted mode (default 5s); each probe asks for one row. */
  readonly refreshIntervalMs?: number;
  /** A served union older than this reads as `stale` even while nominally online (default 20s). */
  readonly staleAfterMs?: number;
  /** Upper bound on rows pulled from the wire per refresh (default 200). */
  readonly wireLimit?: number;
  /**
   * Bound how long a single refresh() will wait on the wire before treating it as a
   * failed probe (default 4s, under the 5s refresh cadence). A dead daemon usually
   * rejects the fetch promptly (ECONNREFUSED), but a process that dies mid-connection
   * can leave a stale keep-alive socket that the runtime/OS doesn't notice for a long
   * time (well past any acceptable UI latency), this timeout caps the wait so the
   * probe can never hang past ~1 refresh interval.
   */
  readonly probeTimeoutMs?: number;
  /**
   * Optional live accessor for the TRUE shared identity of "which wire rows
   * are mine", typically `() => sessionSpineClient.mirroredSessionIds`
   * (see {@link SessionSpineClient.mirroredSessionIds}). When supplied, every
   * wire row whose id appears in this set is dropped from the wire side of
   * the union BEFORE merging with `local`: the module doc's own invariant is
   * that `local` holds exactly this surface's own sessions, so `local` is
   * always the authoritative view for them regardless of what id the wire
   * mirror happens to carry for the same conceptual session.
   *
   * Why this matters: the plain merge below dedups by raw `record.id`
   * equality between `wireCache` and `local.listSessions()`. That is only
   * correct if whatever mirrored a local session onto the wire used the EXACT
   * same id the local reader reports for it, an assumption this facade
   * cannot verify and a caller can violate (e.g. a local record created
   * without an explicit id, auto-assigned one scheme, mirrored to the wire
   * under a separately-chosen id). When that happens, id-only dedup counts
   * the surface's own session TWICE: once from `wireCache` under the
   * wire-registered id, once from `local` under its own id, a constant +1
   * that can spuriously trip a caller's overflow cap. Filtering wireCache by
   * the CANONICAL registered-id set fixes this for any number of self
   * sessions, with no special-casing, and is a no-op (byte-identical result)
   * whenever the ids already agree.
   */
  readonly selfSessionIds?: (() => ReadonlySet<string>) | undefined;
  /** Injectable timer seam for deterministic tests. */
  readonly scheduler?: {
    setInterval?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
    clearInterval?: (handle: ReturnType<typeof setInterval>) => void;
    setTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
    clearTimeout?: (handle: ReturnType<typeof setTimeout>) => void;
  };
  readonly log?: Pick<typeof logger, 'debug'>;
}

const DEFAULT_REFRESH_INTERVAL_MS = 5_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_STALE_AFTER_MS = 20_000;
const DEFAULT_WIRE_LIMIT = 200;
const DEFAULT_PROBE_TIMEOUT_MS = 4_000;
const OFFLINE_NOTE = 'cross-surface view offline';

/**
 * Derive the footer's spine online/offline segment from the FRESHEST liveness
 * signal. The spine client's own status() is ACTIVITY-gated, it only flips on a
 * register/heartbeat/close wire call, so after the daemon dies mid-idle the footer
 * keeps reading 'online' until the next activity (seconds to minutes). The union
 * cache, by contrast, probes the wire (one row) every refreshIntervalMs (5s) in
 * adopted mode, so ITS `online` flag is a genuine liveness heartbeat with a bounded
 * staleness.
 *
 * Rule (one signal, no new timer): once the wire has been confirmed reachable at
 * least once (`lastSyncAt !== null`), the union probe is authoritative for the
 * footer, a failed 5s probe reads 'offline' within one interval of the daemon
 * dying, and recovers on the next success. Before any confirmation (or when not
 * adopted), fall back to the spine client's own status.
 */
export function deriveSpineFooterStatus(
  spineStatus: 'unknown' | 'online' | 'offline',
  view: Pick<CrossSurfaceView, 'mode' | 'online' | 'lastSyncAt'>,
): 'unknown' | 'online' | 'offline' {
  if (view.mode === 'adopted' && view.lastSyncAt !== null) {
    return view.online ? 'online' : 'offline';
  }
  return spineStatus;
}

export class SessionUnionCache implements SessionReadFacade {
  private readonly local: LocalSessionReader;
  private readonly now: () => number;
  private readonly refreshIntervalMs: number;
  private readonly staleAfterMs: number;
  private readonly wireLimit: number;
  private readonly probeTimeoutMs: number;
  private readonly selfSessionIds: (() => ReadonlySet<string>) | undefined;
  private readonly scheduler: {
    setInterval: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
    clearInterval: (handle: ReturnType<typeof setInterval>) => void;
    setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
    clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
  };
  private readonly log: Pick<typeof logger, 'debug'>;

  private mode: SessionUnionMode = 'local';
  private wireReader: WireSessionReader | null = null;
  private wireCache: readonly SharedSessionRecord[] = [];
  private online = false;
  /**
   * When the served wire rows were last pulled; drives `stale` and the view's
   * lastSyncAt. A liveness probe moves `online` only.
   */
  private rowsSyncedAt: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private consecutiveFailures = 0;
  private activeProbeController: AbortController | null = null;
  /** Guards against overlapping refresh() calls racing the same wire. */
  private refreshInFlight: Promise<void> | null = null;
  /** Whether the call in flight pulls the rows (a refresh) or only probes liveness. */
  private refreshInFlightPullsRows = false;
  /**
   * Bumped on every activate()/markEmbedded()/deactivate(), stamps which adoption is
   * CURRENT. A performRefresh() call captures this at start and checks it again once
   * its wire promise settles; if it has moved on, the whole write-back (cache, online,
   * lastSyncAt, onTransition) is dropped, so a probe started under a superseded reader
   * can never overwrite a newer reader's state or paint a phantom liveness flip for a
   * UI that has already moved on.
   */
  private generation = 0;
  /**
   * Fired whenever a refresh() flips `online` (either direction). A consumer wires
   * this to requestRender() so a liveness change is never just correct DATA sitting
   * uncomposited, without it the flip is only PAINTED whenever some unrelated
   * activity happens to trigger the next render, which during an idle stretch can be
   * minutes away.
   */
  private onTransition: ((online: boolean) => void) | null = null;

  constructor(options: SessionUnionCacheOptions) {
    this.local = options.local;
    this.now = options.now ?? Date.now;
    this.refreshIntervalMs = options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
    this.staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
    this.wireLimit = options.wireLimit ?? DEFAULT_WIRE_LIMIT;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.selfSessionIds = options.selfSessionIds;
    this.scheduler = {
      setInterval: options.scheduler?.setInterval ?? ((fn, ms) => {
        const handle = setInterval(fn, ms);
        handle.unref?.(); // a background poll must never keep the process alive on its own
        return handle;
      }),
      clearInterval: options.scheduler?.clearInterval ?? ((handle) => clearInterval(handle)),
      setTimeout: options.scheduler?.setTimeout ?? ((fn, ms) => setTimeout(fn, ms)),
      clearTimeout: options.scheduler?.clearTimeout ?? ((handle) => clearTimeout(handle)),
    };
    this.log = options.log ?? logger;
  }

  /** Current facade mode, for diagnostics/tests. */
  getMode(): SessionUnionMode {
    return this.mode;
  }

  /**
   * Register a callback fired whenever a refresh() flips the online/offline liveness
   * state, so a consumer can repaint the footer's spine segment promptly on a real
   * transition instead of waiting for incidental render activity. Pass null to clear.
   */
  setOnTransition(callback: ((online: boolean) => void) | null): void {
    this.onTransition = callback;
  }

  /**
   * Enter ADOPTED mode against a reachable daemon's wire reader. Kicks an immediate
   * refresh and schedules the adaptive liveness probe. Idempotent per reader.
   */
  activate(wireReader: WireSessionReader): void {
    this.stopTimer();
    this.abortActiveProbe('superseded by new daemon adoption');
    this.generation += 1; // supersede any probe still in flight under the prior reader
    this.wireReader = wireReader;
    this.mode = 'adopted';
    this.online = false; // unconfirmed until the first successful refresh
    this.rowsSyncedAt = null;
    this.wireCache = [];
    this.consecutiveFailures = 0;
    this.refreshInFlight = null; // a new adoption starts a fresh probe, not a stale prior reader's
    void this.refresh();
  }

  /**
   * Enter EMBEDDED mode, this process's broker IS the daemon's broker, so the local
   * reads are already the whole truth. Pure passthrough, no wire.
   */
  markEmbedded(): void {
    this.stopTimer();
    this.abortActiveProbe('entered embedded mode');
    this.generation += 1; // supersede any adopted-mode probe still in flight
    this.mode = 'embedded';
    this.resetWireState();
  }

  /** Return to LOCAL/dormant mode (non-external daemon, or adoption lost). */
  deactivate(reason: string): void {
    if (this.mode === 'adopted') {
      this.log.debug('[session-union] deactivating adopted read facade', { reason });
    }
    this.stopTimer();
    this.abortActiveProbe(reason);
    this.generation += 1; // supersede any probe still in flight from before deactivation
    this.mode = 'local';
    this.resetWireState();
  }

  /**
   * Pull the wire union once and update the cache. Awaitable so tests drive it
   * deterministically. A rejecting wire degrades to offline WITHOUT dropping to a lie:
   * `online` flips false so listSessions() serves local-only rows.
   *
   * The wire call is raced against probeTimeoutMs so a stale/hung connection can't
   * hold `online` at a stale `true` indefinitely. An in-flight guard collapses
   * overlapping calls into the SAME pending probe. Fires onTransition exactly when
   * `online` actually flips (not on every tick).
   */
  async refresh(): Promise<void> {
    return this.pull(true);
  }

  /**
   * The interval liveness probe: one row, so the daemon builds and sends almost
   * nothing; the cached rows stay. Until a pull has brought rows (the first one
   * failed) it pulls them, so `online` never vouches for rows nobody fetched.
   */
  private probe(): Promise<void> {
    return this.pull(this.rowsSyncedAt === null);
  }

  private async pull(rows: boolean): Promise<void> {
    if (this.mode !== 'adopted' || !this.wireReader) return;
    // A full pull asked for while a probe is out waits for it and then pulls the rows.
    if (this.refreshInFlight) {
      const pending = this.refreshInFlight;
      if (!rows || this.refreshInFlightPullsRows) return pending;
      await pending.catch(() => undefined);
      if (this.refreshInFlight === pending) this.refreshInFlight = null;
      return this.pull(true);
    }
    const generation = this.generation;
    const run = this.performRefresh(generation, rows);
    this.refreshInFlightPullsRows = rows;
    this.refreshInFlight = run;
    try {
      await run;
    } finally {
      // Only clear OUR OWN in-flight slot: if a newer activate()/deactivate() already
      // replaced it with a fresher reader's in-flight promise, clearing unconditionally
      // here would null out that fresher guard and let a second concurrent wire call
      // slip through against the new reader.
      if (this.refreshInFlight === run) this.refreshInFlight = null;
    }
  }

  private async performRefresh(generation: number, pullRows: boolean): Promise<void> {
    const wasOnline = this.online;
    let rows: readonly SharedSessionRecord[] | undefined;
    let succeeded = false;
    const controller = new AbortController();
    this.activeProbeController = controller;
    try {
      rows = await this.raceWithProbeTimeout(
        this.wireReader!.list(pullRows ? this.wireLimit : 1, { signal: controller.signal, retry: false }),
        controller,
      );
      succeeded = true;
    } catch (err) {
      this.log.debug('[session-union] wire refresh failed; serving local-only', { error: String(err) });
    } finally {
      if (this.activeProbeController === controller) this.activeProbeController = null;
    }
    // This probe's reader may have been superseded by a newer
    // activate()/markEmbedded()/deactivate() while the wire call was pending. If so,
    // this settlement, success or failure, belongs to a reader nobody is reading
    // through anymore: drop the ENTIRE write-back.
    if (generation !== this.generation) return;
    if (succeeded) {
      if (pullRows) {
        this.wireCache = rows!;
        this.rowsSyncedAt = this.now();
      }
      this.online = true;
      this.consecutiveFailures = 0;
    } else {
      // Degrade honestly: keep the last rows but stop serving them as live.
      this.online = false;
      this.consecutiveFailures += 1;
    }
    if (this.online !== wasOnline) {
      this.onTransition?.(this.online);
    }
    this.scheduleNextProbe(generation);
  }

  /** Compute the next probe delay with exponential backoff on consecutive failures (5s -> 10s -> 20s -> 30s cap). */
  nextProbeDelayMs(): number {
    if (this.consecutiveFailures <= 0) return this.refreshIntervalMs;
    const cap = Math.max(DEFAULT_MAX_BACKOFF_MS, this.refreshIntervalMs);
    return Math.min(cap, this.refreshIntervalMs * (2 ** Math.min(this.consecutiveFailures, 6)));
  }

  private scheduleNextProbe(generation: number): void {
    if (generation !== this.generation || this.mode !== 'adopted' || !this.wireReader) return;
    this.stopTimer();
    const delayMs = this.nextProbeDelayMs();
    const handle = this.scheduler.setTimeout(() => {
      if (this.timer === handle) this.timer = null;
      if (generation !== this.generation || this.mode !== 'adopted') return;
      void this.probe();
    }, delayMs);
    handle?.unref?.();
    this.timer = handle;
  }

  /**
   * Bound how long refresh() will wait on the wire promise and abort the
   * underlying HTTP request when the timeout fires so hung sockets/retries do
   * not accumulate in the background.
   */
  private raceWithProbeTimeout<T>(promise: Promise<T>, controller: AbortController): Promise<T> {
    if (!(this.probeTimeoutMs > 0)) return promise;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timer = this.scheduler.setTimeout(() => {
        if (settled) return;
        settled = true;
        const timeoutError = new Error(`wire probe timed out after ${this.probeTimeoutMs}ms`);
        if (!controller.signal.aborted) controller.abort(timeoutError);
        reject(timeoutError);
      }, this.probeTimeoutMs);
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          this.scheduler.clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          this.scheduler.clearTimeout(timer);
          reject(err);
        },
      );
    });
  }

  listSessions(limit?: number): readonly SharedSessionRecord[] {
    // Embedded / local / adopted-but-offline: local is the honest answer.
    if (this.mode !== 'adopted' || !this.online) {
      return this.local.listSessions(limit);
    }
    // Adopted + online: serve the deduped union (local wins for its own rows).
    // `mine` is the TRUE shared identity of "wire rows this surface itself
    // mirrored" (see SessionUnionCacheOptions.selfSessionIds), every such row
    // is dropped from the wire side before merging, so `local` (documented to
    // hold exactly this surface's own sessions) is unconditionally
    // authoritative for them regardless of what id the wire copy carries.
    // When ids already agree (the common case, and the whole story when no
    // selfSessionIds accessor is supplied) this is a no-op: local's overlay
    // below re-adds the identical row under the identical key.
    const mine = this.selfSessionIds?.();
    const merged = new Map<string, SharedSessionRecord>();
    for (const record of this.wireCache) {
      if (mine?.has(record.id)) continue;
      merged.set(record.id, record);
    }
    for (const record of this.local.listSessions()) merged.set(record.id, record);
    // Newest first, as the broker orders its own list: wire rows come first in the map,
    // so slicing it unsorted would drop this surface's own newer sessions beyond `limit`.
    const union = sortSessions(merged.values());
    return typeof limit === 'number' && limit >= 0 ? union.slice(0, limit) : union;
  }

  getSession(sessionId: string): SharedSessionRecord | null {
    const localRecord = this.local.getSession(sessionId);
    if (localRecord) return localRecord;
    if (this.mode === 'adopted' && this.online) {
      // A wire row this surface itself mirrored is not a genuine cross-surface
      // hit once `local` failed to resolve it under this exact id, honest
      // behavior is "not found" (matching listSessions()'s exclusion) rather
      // than surfacing a stale self-mirror the local view no longer vouches for.
      if (this.selfSessionIds?.().has(sessionId)) return null;
      return this.wireCache.find((record) => record.id === sessionId) ?? null;
    }
    return null;
  }

  get crossSurfaceView(): CrossSurfaceView {
    if (this.mode !== 'adopted') {
      return { mode: this.mode, online: false, stale: false, lastSyncAt: null, offlineNote: null };
    }
    const aged = this.rowsSyncedAt === null || this.now() - this.rowsSyncedAt > this.staleAfterMs;
    const stale = !this.online || aged;
    return {
      mode: 'adopted',
      online: this.online,
      stale,
      lastSyncAt: this.rowsSyncedAt,
      offlineNote: this.online ? null : OFFLINE_NOTE,
    };
  }

  dispose(): void {
    this.generation += 1;
    this.deactivate('session union cache disposed');
    this.onTransition = null;
  }

  private abortActiveProbe(reason: string): void {
    if (this.activeProbeController && !this.activeProbeController.signal.aborted) {
      this.activeProbeController.abort(new Error(reason));
    }
    this.activeProbeController = null;
  }

  private resetWireState(): void {
    this.wireReader = null;
    this.wireCache = [];
    this.online = false;
    this.rowsSyncedAt = null;
    this.consecutiveFailures = 0;
    this.refreshInFlight = null;
  }

  private stopTimer(): void {
    if (this.timer !== null) {
      this.scheduler.clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
