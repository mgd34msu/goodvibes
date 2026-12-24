import type { JudgmentPort } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import { memoryUsageBattery } from './batteries.ts';
import type { MemoryConsolidationReceipt, MemoryRecord, MemoryStore } from './index.ts';
import { unrefTimer } from '@goodvibes/contracts';

/**
 * Formats a concise one-line consolidation receipt suitable for session attach banners.
 * Returns `null` when the scan produced no merges, stale marks, or proposals (no-op scan).
 */
export function formatConsolidationReceipt(receipt: MemoryConsolidationReceipt): string | null {
  if (receipt.merged === 0 && receipt.archived === 0 && receipt.proposalsCreated === 0) {
    return null;
  }
  const parts = [`Memory consolidation (${receipt.scope}): scanned ${receipt.scanned}`];
  if (receipt.merged > 0) parts.push(`merged ${receipt.merged}`);
  if (receipt.archived > 0) parts.push(`marked stale ${receipt.archived}`);
  if (receipt.proposalsCreated > 0) parts.push(`${receipt.proposalsCreated} proposal(s) awaiting review`);
  return parts.join(' · ');
}

export interface MemoryUsageTrackerOptions {
  readonly store: MemoryStore;
  readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  readonly timeoutMs?: number | undefined;
}

interface PendingTurnInjection {
  readonly turnId: string;
  readonly sessionId: string;
  readonly memoryIds: readonly string[];
  readonly composedAt: number;
}

/**
 * Tracks per-turn injected memories and assesses which records the assistant actually applied.
 * Aborted/failed turns never increment `assessedCount`, ensuring unassessed memories never decay.
 */
export class MemoryUsageTracker {
  private pending = new Map<string, PendingTurnInjection>();
  private latestTurnBySession = new Map<string, string>();
  private disposed = false;
  private readonly inflightControllers = new Set<AbortController>();

  constructor(private readonly options: MemoryUsageTrackerOptions) {}

  dispose(): void {
    this.disposed = true;
    for (const ctrl of this.inflightControllers) {
      ctrl.abort(new Error('MemoryUsageTracker disposed'));
    }
    this.inflightControllers.clear();
    this.pending.clear();
    this.latestTurnBySession.clear();
  }

  onComposed(turnId: string, memoryIds: readonly string[], now = Date.now(), sessionId = 'default'): void {
    if (this.disposed) return;
    const unique = [...new Set(memoryIds.filter(Boolean))];
    if (unique.length === 0) return;
    this.latestTurnBySession.delete(sessionId);
    this.latestTurnBySession.set(sessionId, turnId);
    if (this.latestTurnBySession.size > 256) {
      const oldestSess = this.latestTurnBySession.keys().next().value;
      if (oldestSess !== undefined) this.latestTurnBySession.delete(oldestSess);
    }
    this.pending.set(turnId, { turnId, sessionId, memoryIds: unique, composedAt: now });
    // Cap pending map to prevent leaks if turns vanish
    if (this.pending.size > 64) {
      const oldest = this.pending.keys().next().value;
      if (oldest) this.pending.delete(oldest);
    }
    this.options.store.recordInjected(unique, now);
  }

  onTurnAborted(turnId: string): void {
    this.pending.delete(turnId);
  }

  async onTurnCompleted(
    turnId: string,
    assistantResponse: string,
    now = Date.now(),
  ): Promise<{ readonly assessed: readonly string[]; readonly referenced: readonly string[] }> {
    if (this.disposed) {
      return { assessed: [], referenced: [] };
    }
    const entry = this.pending.get(turnId);
    this.pending.delete(turnId);
    if (!entry || entry.memoryIds.length === 0) {
      return { assessed: [], referenced: [] };
    }
    const records = entry.memoryIds
      .map((id) => this.options.store.get(id))
      .filter((r): r is MemoryRecord => r !== undefined);
    if (records.length === 0) {
      return { assessed: [], referenced: [] };
    }

    const responseTrimmed = assistantResponse.trim();
    if (!responseTrimmed) {
      return { assessed: [], referenced: [] };
    }

    const referencedIds = new Set<string>();
    const port = this.options.judgmentPort?.();
    if (port) {
      const controller = new AbortController();
      this.inflightControllers.add(controller);
      const rawTimeoutMs = this.options.timeoutMs;
      const timeoutMs = typeof rawTimeoutMs === 'number' && Number.isFinite(rawTimeoutMs)
        ? Math.max(500, Math.min(60_000, Math.floor(rawTimeoutMs)))
        : 8_000;
      const timer = setTimeout(() => controller.abort(new DOMException('Memory usage check timed out', 'TimeoutError')), timeoutMs);
      unrefTimer(timer);
      try {
        const explicitSecrets = this.options.getExtraSecrets?.();
        const storeSecrets = this.options.store.getExtraSecretsValues();
        const extraSecrets = explicitSecrets && storeSecrets
          ? [...explicitSecrets, ...storeSecrets]
          : (explicitSecrets ?? storeSecrets);
        // Map memory IDs to collision-proof candidate keys so reserved rerank sentinels
        // (e.g. a memory saved with id === 'none') never cause rankTogether() to throw RangeError.
        const candidateKeyToMemoryId = new Map<string, string>();
        const candidates = records.map((r, idx) => {
          const candidateKey = `mem_${idx}`;
          candidateKeyToMemoryId.set(candidateKey, r.id);
          return {
            id: candidateKey,
            content: `${redactLocalText(r.title, extraSecrets)}: ${redactLocalText(r.content, extraSecrets).slice(0, 400)}`,
          };
        });
        const ranked = await memoryUsageBattery.rerank(
          port,
          redactLocalText(responseTrimmed, extraSecrets).slice(0, 3000),
          candidates,
          { site: 'mod-memory.usage-tracker', signal: controller.signal },
        );
        if (this.disposed || controller.signal.aborted) {
          return { assessed: [], referenced: [] };
        }
        // Drop stale result only if a newer turn in the SAME session has already started composing
        const latestForSession = this.latestTurnBySession.get(entry.sessionId);
        if (latestForSession && latestForSession !== turnId) {
          return { assessed: [], referenced: [] };
        }
        for (const item of ranked.ranked) {
          if (item.reading.verdict === 'yes' && item.reading.outcome === 'act') {
            const realMemoryId = candidateKeyToMemoryId.get(item.id);
            if (realMemoryId !== undefined) {
              referencedIds.add(realMemoryId);
            }
          }
        }
      } catch {
        // Timeout/abort => do NOT increment assessedCount (never decay on unassessed)
        return { assessed: [], referenced: [] };
      } finally {
        clearTimeout(timer);
        this.inflightControllers.delete(controller);
      }
    } else {
      // Deterministic lexical fallback when no System One port is configured (bounded to prevent CPU spikes)
      const lowerResp = responseTrimmed.slice(0, 16_384).toLowerCase();
      for (const rec of records) {
        if (lowerResp.includes(rec.id.toLowerCase())) {
          referencedIds.add(rec.id);
          continue;
        }
        const boundedSource = `${rec.title.slice(0, 256)} ${rec.content.slice(0, 2_000)}`;
        const tokens = boundedSource
          .toLowerCase()
          .split(/[^a-z0-9_-]+/)
          .filter((t) => t.length >= 4);
        const uniqueTokens = [...new Set(tokens)].slice(0, 64);
        if (uniqueTokens.length === 0) continue;
        let hits = 0;
        for (const tok of uniqueTokens) {
          if (lowerResp.includes(tok)) hits += 1;
        }
        if (hits >= Math.min(3, Math.ceil(uniqueTokens.length * 0.35))) {
          referencedIds.add(rec.id);
        }
      }
    }

    if (this.disposed) {
      return { assessed: [], referenced: [] };
    }
    const assessedIds = records.map((r) => r.id);
    const refList = [...referencedIds];
    this.options.store.recordUsageOutcome(assessedIds, refList, now);
    return { assessed: assessedIds, referenced: refList };
  }
}

export interface MemoryConsolidationSchedulerOptions {
  readonly store: MemoryStore;
  readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
  readonly isIdle?: (() => boolean) | undefined;
  readonly intervalMs?: number | undefined;
  readonly minIdleMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly onReceipt?: ((receipt: MemoryConsolidationReceipt, formatted: string) => void) | undefined;
}

const CURSOR_META_KEY = 'consolidation_cursor_ms';
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const DEFAULT_MIN_IDLE_MS = 2 * 60 * 1000; // 2 minutes
const MAX_POLL_INTERVAL_MS = 86_400_000; // 24 hours (safely below 2^31 - 1 timer limit)
const MAX_SCHEDULER_INTERVAL_MS = 30 * 86_400_000;
const BASE_FAILURE_BACKOFF_MS = 30_000;
const MAX_FAILURE_BACKOFF_MS = 3_600_000; // 1 hour

/**
 * Idle-gated periodic consolidation scheduler with persisted cursor and busy-fallback (`4 * intervalMs`).
 */
export class MemoryConsolidationScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private startedAtMs: number | null = null;
  private idleSinceMs: number | null = null;
  private inFlight = false;
  private stopped = false;
  private runGeneration = 0;
  private activeAbortController: AbortController | null = null;
  private lastReceipt: MemoryConsolidationReceipt | null = null;
  private consecutiveFailures = 0;
  private nextAllowedAttemptAtMs = 0;

  constructor(private readonly options: MemoryConsolidationSchedulerOptions) {}

  private now(): number {
    const raw = this.options.now ? this.options.now() : Date.now();
    return Number.isFinite(raw) ? raw : Date.now();
  }

  getLastRunAt(): number {
    const raw = this.options.store.getMeta(CURSOR_META_KEY);
    const parsed = raw ? Number(raw) : 0;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  getLastReceipt(): MemoryConsolidationReceipt | null {
    return this.lastReceipt;
  }

  start(pollIntervalMs = 60_000): void {
    this.stopped = false;
    if (this.timer) return;
    const finitePoll = typeof pollIntervalMs === 'number' && Number.isFinite(pollIntervalMs)
      ? pollIntervalMs
      : 60_000;
    const interval = Math.max(1_000, Math.min(MAX_POLL_INTERVAL_MS, Math.floor(finitePoll)));
    this.timer = setInterval(() => {
      void this.tick().catch(() => {});
    }, interval);
    unrefTimer(this.timer);
  }

  stop(): void {
    this.stopped = true;
    this.runGeneration += 1;
    this.consecutiveFailures = 0;
    this.nextAllowedAttemptAtMs = 0;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.activeAbortController) {
      this.activeAbortController.abort(new Error('Memory consolidation scheduler stopped'));
      this.activeAbortController = null;
    }
  }

  async tick(): Promise<MemoryConsolidationReceipt | null> {
    if (this.stopped || this.inFlight) return null;
    const now = this.now();
    // Guard against backward clock jumps wedging startedAtMs, idleSinceMs, cursor, or failure backoff
    if (this.startedAtMs === null || this.startedAtMs > now) this.startedAtMs = now;
    if (this.nextAllowedAttemptAtMs > now + MAX_FAILURE_BACKOFF_MS) {
      this.nextAllowedAttemptAtMs = now;
    }
    if (now < this.nextAllowedAttemptAtMs) return null;

    const rawIntervalMs = this.options.intervalMs;
    const intervalMs = typeof rawIntervalMs === 'number' && Number.isFinite(rawIntervalMs) && rawIntervalMs > 0
      ? Math.max(1_000, Math.min(MAX_SCHEDULER_INTERVAL_MS, Math.floor(rawIntervalMs)))
      : DEFAULT_INTERVAL_MS;
    const rawMinIdleMs = this.options.minIdleMs;
    const minIdleMs = typeof rawMinIdleMs === 'number' && Number.isFinite(rawMinIdleMs) && rawMinIdleMs >= 0
      ? Math.min(MAX_POLL_INTERVAL_MS, Math.floor(rawMinIdleMs))
      : DEFAULT_MIN_IDLE_MS;

    let lastRunAt = this.getLastRunAt();
    if (lastRunAt > now) {
      // Clamp future cursor caused by a backward clock step so consolidation never permanently wedges
      lastRunAt = now;
      this.options.store.setMeta(CURSOR_META_KEY, String(now));
    }
    const elapsed = lastRunAt > 0 ? Math.max(0, now - lastRunAt) : Math.max(0, now - this.startedAtMs);

    const idle = this.options.isIdle ? this.options.isIdle() : true;
    if (idle) {
      if (this.idleSinceMs === null || this.idleSinceMs > now) this.idleSinceMs = now;
    } else {
      this.idleSinceMs = null;
    }

    const idleFor = this.idleSinceMs !== null ? Math.max(0, now - this.idleSinceMs) : 0;
    const dueIdle = (lastRunAt === 0 || elapsed >= intervalMs) && idle && idleFor >= minIdleMs;
    const dueBusyFallback = elapsed >= intervalMs * 4;

    if (!dueIdle && !dueBusyFallback) return null;

    const gen = this.runGeneration;
    const controller = new AbortController();
    this.activeAbortController = controller;
    this.inFlight = true;
    try {
      const result = await this.options.store.consolidateAsync({
        judgmentPort: this.options.judgmentPort?.(),
        now,
        signal: controller.signal,
      });
      if (this.stopped || this.runGeneration !== gen) {
        return null;
      }
      this.consecutiveFailures = 0;
      this.nextAllowedAttemptAtMs = 0;
      this.options.store.setMeta(CURSOR_META_KEY, String(now));
      this.lastReceipt = result.receipt;
      const formatted = formatConsolidationReceipt(result.receipt);
      if (formatted !== null) {
        this.options.onReceipt?.(result.receipt, formatted);
      }
      return result.receipt;
    } catch (err) {
      if (this.stopped || this.runGeneration !== gen) {
        return null;
      }
      this.consecutiveFailures += 1;
      const baseBackoff = Math.min(BASE_FAILURE_BACKOFF_MS, intervalMs);
      const backoffMs = Math.min(MAX_FAILURE_BACKOFF_MS, baseBackoff * (2 ** Math.min(this.consecutiveFailures - 1, 10)));
      this.nextAllowedAttemptAtMs = now + backoffMs;
      throw err;
    } finally {
      if (this.activeAbortController === controller) {
        this.activeAbortController = null;
      }
      this.inFlight = false;
    }
  }
}
