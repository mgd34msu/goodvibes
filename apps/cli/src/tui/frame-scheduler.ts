import type { ClientRuntimeState } from '@goodvibes/client-runtime';
import { unrefTimer } from '@goodvibes/contracts';

export type RenderPriority = 'immediate' | 'frame';

export const TUI_FRAME_INTERVAL_MS = 16;
/** Two frames are no further apart than this while something changes, however long one takes. */
const MAX_INTERVAL_MS = 100;

export interface FrameSchedulerTimerHandle {
  readonly cancel: () => void;
}

export interface FrameSchedulerOptions {
  /** When `true`, renders flush synchronously (still coalescing within `batch(...)` blocks). */
  readonly syncRender: boolean;
  /** Target frame interval in milliseconds for `'frame'` coalescing (defaults to 16ms / 60fps). */
  readonly frameIntervalMs?: number | undefined;
  /** Injectable clock for deterministic unit testing without real sleeps. */
  readonly now?: (() => number) | undefined;
  /** Injectable timer factory for deterministic unit testing without real sleeps. */
  readonly scheduleTimer?: ((fn: () => void, delayMs: number) => FrameSchedulerTimerHandle) | undefined;
}

export interface FrameScheduler {
  /** Request a frame paint (`'immediate'` flushes now unless batched; `'frame'` coalesces to 16ms). */
  readonly scheduleRender: (priority?: RenderPriority) => void;
  /**
   * Run `fn` while coalescing all `scheduleRender` calls into a single flush at the end.
   * When `maxPriority` is `'frame'`, the post-batch flush is capped at `'frame'` priority.
   */
  readonly batch: <T>(fn: () => T, maxPriority?: RenderPriority) => T;
  /** Whether it is inside of `batch`. */
  readonly isBatching: () => boolean;
  /** Flush any pending dirty frame immediately (no-op if not dirty or disposed). */
  readonly flushNow: () => void;
  /** Cancel any pending frame timer and prevent future paints. */
  readonly dispose: () => void;
  /** Whether a dirty frame is currently waiting to be flushed. */
  readonly isDirty: () => boolean;
}

function defaultScheduleTimer(fn: () => void, delayMs: number): FrameSchedulerTimerHandle {
  const handle = setTimeout(fn, delayMs);
  unrefTimer(handle);
  return {
    cancel: () => {
      clearTimeout(handle);
    },
  };
}

/**
 * 60fps dirty-frame coalescing scheduler for the TUI compositor.
 *
 * - In `syncRender: false` (live interactive TTY), `'frame'` requests coalesce within a 16ms
 *   window (leading paint when idle for >= 16ms, single trailing paint for all updates inside
 *   the 16ms budget) while `'immediate'` requests flush synchronously outside `batch(...)`.
 * - In `syncRender: true` (deterministic test harnesses), renders flush synchronously outside
 *   `batch(...)` while still coalescing multi-event batches (`feedDecoded`) into one render.
 */
export function createFrameScheduler(
  renderFn: () => void,
  options: FrameSchedulerOptions,
): FrameScheduler {
  const syncRender = options.syncRender;
  const frameIntervalMs = Math.max(1, Math.floor(options.frameIntervalMs ?? TUI_FRAME_INTERVAL_MS));
  const now = options.now ?? (() => Date.now());
  const scheduleTimer = options.scheduleTimer ?? defaultScheduleTimer;

  let disposed = false;
  let dirty = false;
  let batchDepth = 0;
  let batchPriority: RenderPriority = 'frame';
  let batchCap: RenderPriority = 'immediate';
  let pendingTimer: FrameSchedulerTimerHandle | null = null;
  let lastRenderAt = -Infinity;
  let intervalMs = frameIntervalMs;

  const cancelTimer = (): void => {
    if (pendingTimer) {
      pendingTimer.cancel();
      pendingTimer = null;
    }
  };

  const paint = (): void => {
    if (disposed) return;
    cancelTimer();
    dirty = false;
    const from = now();
    renderFn();
    // From its end on: a frame that took longer than the interval would otherwise be followed by the next one at once.
    lastRenderAt = now();
    // What comes in gets as much time as the drawing of it. Otherwise a busy computer would do nothing but draw.
    intervalMs = Math.max(frameIntervalMs, Math.min(MAX_INTERVAL_MS, lastRenderAt - from));
  };

  const scheduleRender = (priority: RenderPriority = 'immediate'): void => {
    if (disposed) return;
    dirty = true;
    if (batchDepth > 0) {
      if (priority === 'immediate' && batchCap === 'immediate') {
        batchPriority = 'immediate';
      }
      return;
    }
    if (syncRender || priority === 'immediate') {
      paint();
      return;
    }
    const elapsed = now() - lastRenderAt;
    if (elapsed >= intervalMs && !pendingTimer) {
      paint();
      return;
    }
    if (!pendingTimer) {
      const remaining = Math.max(1, intervalMs - Math.max(0, elapsed));
      pendingTimer = scheduleTimer(() => {
        pendingTimer = null;
        if (!disposed && dirty) {
          paint();
        }
      }, remaining);
    }
  };

  const batch = <T>(fn: () => T, maxPriority: RenderPriority = 'immediate'): T => {
    if (batchDepth === 0) {
      batchPriority = 'frame';
      batchCap = maxPriority;
    } else if (maxPriority === 'frame') {
      batchCap = 'frame';
      batchPriority = 'frame';
    }
    batchDepth += 1;
    try {
      return fn();
    } finally {
      batchDepth -= 1;
      if (batchDepth === 0 && dirty && !disposed) {
        const eff: RenderPriority = batchCap === 'frame' ? 'frame' : batchPriority;
        batchPriority = 'frame';
        batchCap = 'immediate';
        scheduleRender(eff);
      } else if (batchDepth === 0) {
        batchPriority = 'frame';
        batchCap = 'immediate';
      }
    }
  };

  const flushNow = (): void => {
    if (disposed || !dirty) return;
    paint();
  };

  const dispose = (): void => {
    disposed = true;
    dirty = false;
    cancelTimer();
  };

  return {
    scheduleRender,
    batch,
    isBatching: () => batchDepth > 0,
    flushNow,
    dispose,
    isDirty: () => dirty,
  };
}

/**
 * Detect whether a `GoodVibesClient` state transition only mutated live-streaming token fields
 * (`streaming` message content/tools, `thinkingByMessage`, `lastUsageBySession`, `cursor`)
 * without altering any non-streaming UI state (`connection`, `permissionMode`, `sessions`,
 * `approvals`, `fleet`, `queuedBySession`, or committed message list shape).
 *
 * When `true`, `subscribeState` skips a redundant paint because `subscribeEvents` immediately
 * follows in the same tick and renders the streaming delta directly — preventing 2× paints/token.
 */
export function isStreamingOnlyStateDelta(
  prev: ClientRuntimeState,
  next: ClientRuntimeState,
  activeSessionId: string,
): boolean {
  if (
    prev.connection !== next.connection
    || prev.permissionMode !== next.permissionMode
    || prev.autonomyLevel !== next.autonomyLevel
    || prev.defaultDriver !== next.defaultDriver
    || prev.providerDrivers !== next.providerDrivers
    || prev.drivers !== next.drivers
    || prev.projects !== next.projects
    || prev.sessions !== next.sessions
    || prev.approvals !== next.approvals
    || prev.fleet !== next.fleet
    || prev.queuedBySession !== next.queuedBySession
    || prev.checkpointsBySession !== next.checkpointsBySession
    || prev.pendingSecretPrompts !== next.pendingSecretPrompts
    || prev.suspendedBySession !== next.suspendedBySession
    || prev.programServers !== next.programServers
    || prev.programAccounts !== next.programAccounts
    || prev.failedModules !== next.failedModules
    || prev.modulesOff !== next.modulesOff
    || prev.copiedHome !== next.copiedHome
    || prev.pluginScreen !== next.pluginScreen
    || prev.lastSignalBySession !== next.lastSignalBySession
    || prev.lastError !== next.lastError
    || prev.waitingCalls !== next.waitingCalls
    || prev.endsAfter !== next.endsAfter
    || prev.needsResync !== next.needsResync
  ) {
    return false;
  }
  if (prev.messagesBySession === next.messagesBySession) {
    return true;
  }
  const prevMsgs = prev.messagesBySession[activeSessionId];
  const nextMsgs = next.messagesBySession[activeSessionId];
  if (prevMsgs === nextMsgs) {
    return true;
  }
  if (!prevMsgs || !nextMsgs || prevMsgs.length !== nextMsgs.length) {
    return false;
  }
  for (let i = 0; i < prevMsgs.length; i += 1) {
    const a = prevMsgs[i]!;
    const b = nextMsgs[i]!;
    if (a === b) continue;
    if (a.id !== b.id || a.role !== b.role || a.deliveryState !== b.deliveryState) {
      return false;
    }
    if (b.deliveryState !== 'streaming') {
      return false;
    }
  }
  return true;
}
