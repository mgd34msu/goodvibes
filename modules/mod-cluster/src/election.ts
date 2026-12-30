import { createHash } from 'node:crypto';
import type { ClusterClock, ClusterTimerHandle } from './clock.ts';

/**
 * Per-Surface Spread Election, Opaque Surface IDs & Singleton Cluster Roles.
 *
 * INVARIANTS:
 * - Raw discriminators (Telegram bot tokens/IDs, ntfy topics, inbox accounts) NEVER cross the wire:
 *   only opaque 32-hex-char SHA-256 digests (`surfaceIdFor`) are transmitted.
 * - `compareSpreadRank`: (1) newest semver (prerelease < release), (2) fewest holdings,
 *   (3) deterministic FNV-1a avalanche hash of `(nodeId, surfaceId)`, (4) lexicographic `nodeId`.
 * - `compareStableRank`: drops holdings so split-brain dual-master reconciliation ALWAYS agrees on both sides.
 * - Preemption occurs ONLY on strictly newer build version; anti-oscillation yield ONLY when
 *   `localHoldings - peerHoldings >= 2`.
 * - Sleep/suspend wake (`onWakeFromSuspend`) drops stale peer liveness and triggers clean re-announcement.
 */

const SURFACE_ID_DOMAIN = 'goodvibes-cluster-surface-v1';
const SURFACE_ID_HEX_LENGTH = 32;
const SURFACE_ID_PATTERN = /^[0-9a-f]{32}$/;

export type ClusterSurfaceKind = 'telegram' | 'ntfy' | 'inbox' | 'slack' | 'discord' | 'custom';

export interface ClusterSurfaceKey {
  readonly kind: ClusterSurfaceKind;
  readonly discriminator: string;
}

export function canonicalSurfaceKey(key: ClusterSurfaceKey): string {
  return `${key.kind.trim().toLowerCase()}:${key.discriminator.trim()}`;
}

export function surfaceIdFor(key: ClusterSurfaceKey): string {
  return createHash('sha256')
    .update(SURFACE_ID_DOMAIN)
    .update('\u0000')
    .update(canonicalSurfaceKey(key))
    .digest('hex')
    .slice(0, SURFACE_ID_HEX_LENGTH);
}

export function isSurfaceId(value: unknown): value is string {
  return typeof value === 'string' && SURFACE_ID_PATTERN.test(value);
}

export function surfaceLabel(key: ClusterSurfaceKey): string {
  return `${key.kind}:${surfaceIdFor(key).slice(0, 8)}`;
}

/** Extract only the public numeric bot ID prefix before `:`; the bot secret is never read or hashed. */
export function telegramBotIdFromToken(token: string): string {
  const trimmed = token.trim();
  const sep = trimmed.indexOf(':');
  return sep === -1 ? trimmed : trimmed.slice(0, sep);
}

export function telegramSurface(botIdOrToken: string): ClusterSurfaceKey {
  return { kind: 'telegram', discriminator: telegramBotIdFromToken(botIdOrToken) };
}

export function ntfySurface(baseUrl: string, topic: string): ClusterSurfaceKey {
  let end = baseUrl.trim().length;
  const trimmed = baseUrl.trim();
  while (end > 0 && trimmed.charCodeAt(end - 1) === 47) end -= 1;
  return { kind: 'ntfy', discriminator: `${trimmed.slice(0, end).toLowerCase()}/${topic.trim()}` };
}

export function inboxSurface(providerId: string): ClusterSurfaceKey {
  return { kind: 'inbox', discriminator: providerId.trim() };
}

export function providerSurface(kind: ClusterSurfaceKind, discriminator: string): ClusterSurfaceKey {
  return { kind, discriminator: discriminator.trim() };
}

/** Deterministic non-cryptographic per-surface spread tiebreak (FNV-1a + 32-bit avalanche). */
export function stableSurfaceHash(nodeId: string, surfaceId: string): string {
  const value = JSON.stringify([nodeId, surfaceId]);
  let rank = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    rank = Math.imul(rank ^ value.charCodeAt(i), 0x01000193);
  }
  rank ^= rank >>> 16;
  rank = Math.imul(rank, 0x85ebca6b);
  rank ^= rank >>> 13;
  rank = Math.imul(rank, 0xc2b2ae35);
  rank ^= rank >>> 16;
  return (rank >>> 0).toString(16).padStart(8, '0');
}

interface ParsedVersion {
  readonly nums: readonly number[];
  readonly prerelease: readonly string[];
}

function parseVersion(raw: string): ParsedVersion {
  if (typeof raw !== 'string') return { nums: [0, 0, 0], prerelease: [] };
  const cleaned = raw.trim().replace(/^v/i, '').split('+')[0] ?? '0.0.0';
  const dashIdx = cleaned.indexOf('-');
  const core = dashIdx === -1 ? cleaned : cleaned.slice(0, dashIdx);
  const pre = dashIdx === -1 ? undefined : cleaned.slice(dashIdx + 1);
  const nums = core.split('.').map((part) => {
    const n = Number.parseInt(part, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  });
  const prerelease = pre ? pre.split('.') : [];
  return { nums, prerelease };
}

/** > 0 when `a` is newer than `b`, < 0 when older, 0 when equal (prerelease < release). */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  const len = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < len; i += 1) {
    const na = pa.nums[i] ?? 0;
    const nb = pb.nums[i] ?? 0;
    if (na !== nb) return na > nb ? 1 : -1;
  }
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1; // release > prerelease
  if (bPre.length === 0) return -1;
  const pLen = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < pLen; i += 1) {
    const sa = aPre[i];
    const sb = bPre[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    const na = /^\d+$/.test(sa) ? Number.parseInt(sa, 10) : null;
    const nb = /^\d+$/.test(sb) ? Number.parseInt(sb, 10) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (na !== null) {
      return -1;
    } else if (nb !== null) {
      return 1;
    } else if (sa !== sb) {
      return sa > sb ? 1 : -1;
    }
  }
  return 0;
}

export interface ClusterRankable {
  readonly nodeId: string;
  readonly version: string;
}

export interface ClusterSpreadRankable extends ClusterRankable {
  readonly holdings: number;
}

function compareHashThenId(a: ClusterRankable, b: ClusterRankable, surfaceId: string): number {
  if (a.nodeId === b.nodeId) return 0;
  const ha = stableSurfaceHash(a.nodeId, surfaceId);
  const hb = stableSurfaceHash(b.nodeId, surfaceId);
  if (ha !== hb) return ha < hb ? -1 : 1;
  return a.nodeId < b.nodeId ? -1 : 1;
}

/** Stable split-brain ordering (< 0 means `a` wins): newest version -> stable hash -> nodeId. */
export function compareStableRank(a: ClusterRankable, b: ClusterRankable, surfaceId: string): number {
  const byVersion = compareVersions(a.version, b.version);
  if (byVersion !== 0) return byVersion > 0 ? -1 : 1;
  return compareHashThenId(a, b, surfaceId);
}

/** Which of two machines that both have a surface keeps it (< 0 means `a` does): the one with more of a claim to it, and then as in `compareStableRank`. */
export function compareKeepers(
  a: ClusterRankable & { readonly claim: number }, b: ClusterRankable & { readonly claim: number }, surfaceId: string,
): number {
  return b.claim - a.claim || compareStableRank(a, b, surfaceId);
}

/** Spread election ordering (< 0 means `a` wins): newest version -> fewest holdings -> stable hash -> nodeId. */
export function compareSpreadRank(
  a: ClusterSpreadRankable,
  b: ClusterSpreadRankable,
  surfaceId: string,
): number {
  const byVersion = compareVersions(a.version, b.version);
  if (byVersion !== 0) return byVersion > 0 ? -1 : 1;
  if (a.holdings !== b.holdings) return a.holdings < b.holdings ? -1 : 1;
  return compareHashThenId(a, b, surfaceId);
}

export interface NodeRankingMetrics extends ClusterSpreadRankable {
  readonly healthy: boolean;
  readonly loadScore: number; // 0 (idle) .. 100 (saturated)
  readonly uptimeMs: number;
  readonly capabilities?: readonly string[] | undefined;
}

/**
 * Compute a deterministic composite rank score (higher is better) combining:
 * - health (unhealthy nodes receive 0)
 * - low load (0..100 -> 100..0 weight)
 * - capability richness (bounded bonus)
 * - uptime stability (logarithmic bonus)
 */
export function computeNodeRankScore(metrics: NodeRankingMetrics): number {
  if (!metrics.healthy) return 0;
  const clampedLoad = Number.isFinite(metrics.loadScore) ? Math.max(0, Math.min(100, metrics.loadScore)) : 100;
  const loadComponent = (100 - clampedLoad) * 10; // 0..1000
  const capComponent = Math.min(10, metrics.capabilities?.length ?? 0) * 15; // 0..150
  const uptimeSeconds = Math.max(0, Number.isFinite(metrics.uptimeMs) ? metrics.uptimeMs / 1000 : 0);
  const uptimeComponent = Math.min(100, Math.floor(Math.log2(1 + uptimeSeconds) * 5)); // 0..100
  const safeHoldings = Number.isFinite(metrics.holdings)
    ? Math.max(0, metrics.holdings)
    : metrics.holdings === Number.POSITIVE_INFINITY
      ? 1000
      : 0;
  const holdingsPenalty = safeHoldings * 50;
  return Math.max(1, Math.round(loadComponent + capComponent + uptimeComponent - holdingsPenalty));
}

/**
 * Deterministic multi-node ranking comparator (`< 0` means `a` ranks higher / wins):
 * 1. Healthy beats unhealthy.
 * 2. Strictly newer build version wins.
 * 3. Higher composite health/load/capability/uptime score wins.
 * 4. Fewest holdings wins.
 * 5. Deterministic surface hash + lexicographic `nodeId` tie-breaker.
 */
export function compareNodeRank(
  a: NodeRankingMetrics,
  b: NodeRankingMetrics,
  surfaceId = 'cluster-leader',
): number {
  if (a.healthy !== b.healthy) return a.healthy ? -1 : 1;
  const byVersion = compareVersions(a.version, b.version);
  if (byVersion !== 0) return byVersion > 0 ? -1 : 1;
  const scoreA = computeNodeRankScore(a);
  const scoreB = computeNodeRankScore(b);
  if (scoreA !== scoreB) return scoreA > scoreB ? -1 : 1;
  if (a.holdings !== b.holdings) return a.holdings < b.holdings ? -1 : 1;
  return compareHashThenId(a, b, surfaceId);
}

export interface ClusterHoldingsOptions {
  readonly holderTtlMs: number;
  readonly candidateTtlMs: number;
}

export interface ClusterHoldingRecord {
  readonly surfaceId: string;
  readonly nodeId: string;
}

interface HoldingEntry {
  readonly nodeId: string;
  seenMono: number;
}

/**
 * Per-surface holdings & candidate ledger.
 * Tracks active holders and capable candidates with independent monotonic TTLs.
 */
export class ClusterHoldingsLedger {
  private readonly holders = new Map<string, HoldingEntry>();
  private readonly candidates = new Map<string, Map<string, HoldingEntry>>();

  constructor(private readonly options: ClusterHoldingsOptions) {}

  noteHolder(surfaceId: string, nodeId: string, mono: number): void {
    this.holders.set(surfaceId, { nodeId, seenMono: mono });
    this.noteCandidate(surfaceId, nodeId, mono);
  }

  noteReleased(surfaceId: string, nodeId: string): void {
    if (this.holders.get(surfaceId)?.nodeId === nodeId) {
      this.holders.delete(surfaceId);
    }
  }

  noteCandidate(surfaceId: string, nodeId: string, mono: number): void {
    let perSurface = this.candidates.get(surfaceId);
    if (!perSurface) {
      perSurface = new Map<string, HoldingEntry>();
      this.candidates.set(surfaceId, perSurface);
    }
    const existing = perSurface.get(nodeId);
    if (existing) existing.seenMono = mono;
    else perSurface.set(nodeId, { nodeId, seenMono: mono });
  }

  holderOf(surfaceId: string, mono: number): string | null {
    const entry = this.holders.get(surfaceId);
    if (!entry) return null;
    if (mono - entry.seenMono > this.options.holderTtlMs) {
      this.holders.delete(surfaceId);
      return null;
    }
    return entry.nodeId;
  }

  holdingsOf(nodeId: string, mono: number): number {
    return this.surfacesHeldBy(nodeId, mono).length;
  }

  surfacesHeldBy(nodeId: string, mono: number): string[] {
    const held: string[] = [];
    for (const [surfaceId, entry] of [...this.holders]) {
      if (mono - entry.seenMono > this.options.holderTtlMs) {
        this.holders.delete(surfaceId);
        continue;
      }
      if (entry.nodeId === nodeId) held.push(surfaceId);
    }
    return held.sort();
  }

  candidatesFor(surfaceId: string, mono: number, exceptNodeId?: string, withinMs?: number): string[] {
    const perSurface = this.candidates.get(surfaceId);
    if (!perSurface) return [];
    const freshness = Math.min(withinMs ?? this.options.candidateTtlMs, this.options.candidateTtlMs);
    const alive: string[] = [];
    for (const [nodeId, entry] of [...perSurface]) {
      if (mono - entry.seenMono > this.options.candidateTtlMs) {
        perSurface.delete(nodeId);
        continue;
      }
      if (mono - entry.seenMono > freshness) continue;
      if (nodeId !== exceptNodeId) alive.push(nodeId);
    }
    if (perSurface.size === 0) this.candidates.delete(surfaceId);
    return alive.sort();
  }

  forgetAll(): void {
    this.holders.clear();
    this.candidates.clear();
  }

  snapshot(mono: number): ClusterHoldingRecord[] {
    const records: ClusterHoldingRecord[] = [];
    for (const [surfaceId, entry] of [...this.holders]) {
      if (mono - entry.seenMono > this.options.holderTtlMs) {
        this.holders.delete(surfaceId);
        continue;
      }
      records.push({ surfaceId, nodeId: entry.nodeId });
    }
    return records.sort((a, b) => (a.surfaceId < b.surfaceId ? -1 : 1));
  }
}

export type ElectionState = 'standby' | 'contesting' | 'holding' | 'resigning' | 'fenced';
export type ElectionYieldReason = 'preempted' | 'rebalance' | 'shutdown' | 'split-brain' | 'suspend';

export type ElectionMessage =
  | {
      readonly type: 'announce';
      readonly nodeId: string;
      readonly version: string;
      readonly surfaceId: string;
      readonly holdings: number;
      readonly state: ElectionState;
      readonly fencingToken?: number | undefined;
    }
  | {
      readonly type: 'yield';
      readonly nodeId: string;
      readonly version: string;
      readonly surfaceId: string;
      readonly reason: ElectionYieldReason;
      readonly fencingToken?: number | undefined;
    };

const ELECTION_STATES: ReadonlySet<string> = new Set([
  'holding',
  'contesting',
  'standby',
  'resigning',
  'fenced',
]);
const ELECTION_YIELD_REASONS: ReadonlySet<string> = new Set([
  'preempted',
  'rebalance',
  'shutdown',
  'split-brain',
  'suspend',
]);

const ALLOWED_ANNOUNCE_ELECTION_KEYS: ReadonlySet<string> = new Set([
  'type',
  'nodeId',
  'version',
  'surfaceId',
  'holdings',
  'state',
  'fencingToken',
]);
const ALLOWED_YIELD_ELECTION_KEYS: ReadonlySet<string> = new Set([
  'type',
  'nodeId',
  'version',
  'surfaceId',
  'reason',
  'fencingToken',
]);

const ELECTION_PROTOTYPE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export const MAX_FENCING_TOKEN_JUMP = 1024;
export const MAX_FENCING_TOKEN = 1_000_000_000_000;
export const MAX_CATCHUP_FENCING_TOKEN = MAX_FENCING_TOKEN - MAX_FENCING_TOKEN_JUMP;

const SEMVER_VERSION_PATTERN =
  /^v?(?:0|[1-9]\d{0,3})\.(?:0|[1-9]\d{0,3})\.(?:0|[1-9]\d{0,3})(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** Strict bounded semver validator for cluster member & election versions. */
export function isValidSemverVersion(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64 || value !== trimmed) return false;
  return SEMVER_VERSION_PATTERN.test(trimmed);
}

/** Strict runtime validator for inbound `ElectionMessage` wire payloads. */
export function isValidElectionMessage(value: unknown): value is ElectionMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const m = value as Record<string, unknown>;
  if (typeof m.nodeId !== 'string') return false;
  const trimmedNodeId = m.nodeId.trim();
  if (
    trimmedNodeId.length === 0 ||
    trimmedNodeId.length > 256 ||
    m.nodeId !== trimmedNodeId ||
    trimmedNodeId === '*' ||
    trimmedNodeId.includes('@') ||
    ELECTION_PROTOTYPE_KEYS.has(trimmedNodeId) ||
    ELECTION_PROTOTYPE_KEYS.has(trimmedNodeId.toLowerCase())
  ) {
    return false;
  }
  if (!isValidSemverVersion(m.version)) {
    return false;
  }
  if (!isSurfaceId(m.surfaceId)) return false;
  if (
    m.fencingToken !== undefined &&
    (typeof m.fencingToken !== 'number' ||
      !Number.isSafeInteger(m.fencingToken) ||
      m.fencingToken < 0 ||
      m.fencingToken > MAX_FENCING_TOKEN)
  ) {
    return false;
  }
  if (m.type === 'announce') {
    for (const key of Object.getOwnPropertyNames(m)) {
      if (!ALLOWED_ANNOUNCE_ELECTION_KEYS.has(key)) return false;
    }
    if (typeof m.holdings !== 'number' || !Number.isSafeInteger(m.holdings) || m.holdings < 0) {
      return false;
    }
    if (typeof m.state !== 'string' || !ELECTION_STATES.has(m.state)) {
      return false;
    }
    return true;
  }
  if (m.type === 'yield') {
    for (const key of Object.getOwnPropertyNames(m)) {
      if (!ALLOWED_YIELD_ELECTION_KEYS.has(key)) return false;
    }
    if (typeof m.reason !== 'string' || !ELECTION_YIELD_REASONS.has(m.reason)) {
      return false;
    }
    return true;
  }
  return false;
}

export interface ClusterConsumerGate {
  readonly id: string;
  readonly surface: ClusterSurfaceKey;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** For a surface that stays with one machine and isn't spread among them. */
  readonly rules?: GateRules | undefined;
}

export interface GateRules {
  /** How much a machine has a claim to the surface. The one that has more takes it from any other whenever it is on, whatever version they have. */
  claimOf(nodeId: string): number;
  /** Whether this machine has what the surface is for. */
  isAble(): boolean;
  /** Whether it has all it needs to take the surface, when nobody has it or from the machine that has it. */
  isReady(): boolean;
  /** Whether no machine has the surface any more. It is asked at the moment this one takes it, unless the one that had it has just said so. */
  isFree(): boolean;
  /** Whether no other machine is linked, so that nobody could answer. */
  isAlone(): boolean;
}

export interface ElectionTiming {
  readonly heartbeatIntervalMs: number;
  readonly peerTimeoutMs: number;
  readonly contestWindowMs: number;
  readonly yieldRebalanceGap: number;
  readonly yieldCooldownMs: number;
}

export const DEFAULT_ELECTION_TIMING: ElectionTiming = {
  heartbeatIntervalMs: 5_000,
  peerTimeoutMs: 15_000,
  contestWindowMs: 3_000,
  yieldRebalanceGap: 2,
  yieldCooldownMs: 8_000,
};

/** So much a time can be off by the rounding of its beginning and its end. */
const CLOCK_STEP_MS = 10;

interface PeerSurfaceObservation {
  readonly nodeId: string;
  readonly version: string;
  readonly reportedVersion: string;
  readonly holdings: number;
  readonly state: ElectionState;
  readonly fencingToken: number;
  readonly lastSeenMono: number;
}

interface SurfaceTracker {
  readonly gate: ClusterConsumerGate;
  readonly surfaceId: string;
  state: ElectionState;
  starting: boolean;
  transitionEpoch: number;
  contestStartedMono: number | null;
  /** The machine that had it has said that it is free, and nobody has it since. */
  isLeft: boolean;
  holderNodeId: string | null;
  /** The one that is to have it, as of the last time it was settled. */
  nextNodeId: string | null;
  fencingToken: number;
  highestSeenFencingToken: number;
  highestRemoteFencingToken: number;
  hasObservedRemoteToken: boolean;
  leaseExpiresAtMono: number | null;
  drainFailure: string | null;
  readonly peers: Map<string, PeerSurfaceObservation>;
  transitionChain: Promise<void>;
}

export interface ElectionNodeOptions {
  readonly nodeId: string;
  readonly version: string;
  readonly clock: ClusterClock;
  readonly send: (msg: ElectionMessage) => void;
  readonly timing?: Partial<ElectionTiming> | undefined;
  readonly initialFencingTokens?: Readonly<Record<string, number>> | undefined;
  readonly onFencingTokenAdvance?: ((surfaceId: string, token: number) => void) | undefined;
  readonly resolvePeerVersion?: ((nodeId: string, reportedVersion: string) => string | null) | undefined;
  /** Whether this machine may take the lead of that surface now, when no other one has it. `isLeft`: the one that had it has just said so. */
  readonly mayLead?: ((surfaceId: string, isLeft: boolean) => boolean) | undefined;
  /** Whether this machine may hand that surface on to that one only because it has less to do. */
  readonly mayHandOn?: ((surfaceId: string, nodeId: string) => boolean) | undefined;
  /** How much this machine counts as holding when it is settled who takes that surface; undefined for what it holds. */
  readonly holdingsFor?: ((surfaceId: string) => number | undefined) | undefined;
  /** `claimOf` of the rules of this surface. */
  readonly claimOf?: ((surfaceId: string, nodeId: string) => number) | undefined;
  /** Whether this machine has all it needs to take that surface from the one that has it. */
  readonly mayTakeOver?: ((surfaceId: string) => boolean) | undefined;
  /** Whether this machine has what that surface is for at all. */
  readonly isAble?: ((surfaceId: string) => boolean) | undefined;
}

export interface SurfaceElectionSnapshot {
  readonly gateId: string;
  readonly surfaceId: string;
  readonly state: ElectionState;
  readonly holderNodeId: string | null;
  readonly fencingToken: number;
  readonly leaseExpiresAtMono: number | null;
  readonly peerCount: number;
  readonly drainFailure?: string | undefined;
}

/**
 * Per-surface spread election engine with serialized async gate transitions,
 * strict version preemption, anti-oscillation rebalance yielding (`gap >= 2`),
 * stable split-brain reconciliation, monotonic fencing tokens, holdings ledger,
 * and suspend-wake recovery.
 */
export class ElectionNode {
  private readonly timing: ElectionTiming;
  private readonly surfaces = new Map<string, SurfaceTracker>();
  /** Those this machine leaves to the others from now on. */
  private readonly givenUp = new Set<string>();
  private readonly holdingsLedger: ClusterHoldingsLedger;
  private heartbeatTimer: ClusterTimerHandle | null = null;
  private lastTickElapsedMs: number | null = null;
  private lastTickMonoMs: number | null = null;
  /** Monotonic reading of this node's last voluntary rebalance yield; damps multi-surface cascades. */
  private lastYieldMono: number | null = null;
  private started = false;
  private disposed = false;
  private stopPromise: Promise<void> | null = null;

  constructor(private readonly opts: ElectionNodeOptions) {
    const baseTiming = { ...DEFAULT_ELECTION_TIMING, ...opts.timing };
    this.timing = {
      ...baseTiming,
      yieldCooldownMs:
        opts.timing?.yieldCooldownMs !== undefined
          ? Math.max(0, opts.timing.yieldCooldownMs)
          : baseTiming.contestWindowMs + baseTiming.heartbeatIntervalMs,
    };
    this.holdingsLedger = new ClusterHoldingsLedger({
      holderTtlMs: this.timing.peerTimeoutMs,
      candidateTtlMs: this.timing.peerTimeoutMs * 2,
    });
  }

  /**
   * Node-wide voluntary rebalance yield slot:
   * permits at most ONE rebalance yield per `yieldCooldownMs` across all surfaces so an
   * overloaded node converges step-by-step instead of simultaneously dropping multiple roles.
   */
  private tryReserveYield(nowMono: number): boolean {
    if (this.lastYieldMono !== null && nowMono - this.lastYieldMono < this.timing.yieldCooldownMs) {
      return false;
    }
    this.lastYieldMono = nowMono;
    return true;
  }

  getHoldingsLedger(): ClusterHoldingsLedger {
    return this.holdingsLedger;
  }

  registerGate(gate: ClusterConsumerGate): string {
    const surfaceId = surfaceIdFor(gate.surface);
    if (this.surfaces.has(surfaceId)) {
      throw new Error(`Duplicate cluster gate registered for surface "${surfaceLabel(gate.surface)}"`);
    }
    const rawInitialToken = this.opts.initialFencingTokens?.[surfaceId];
    const initialToken =
      typeof rawInitialToken === 'number' &&
      Number.isSafeInteger(rawInitialToken) &&
      rawInitialToken >= 0 &&
      rawInitialToken <= MAX_FENCING_TOKEN
        ? rawInitialToken
        : 0;
    this.surfaces.set(surfaceId, {
      gate,
      surfaceId,
      state: 'standby',
      starting: false,
      transitionEpoch: 0,
      contestStartedMono: null,
      isLeft: false,
      holderNodeId: null,
      nextNodeId: null,
      fencingToken: 0,
      highestSeenFencingToken: initialToken,
      highestRemoteFencingToken: 0,
      hasObservedRemoteToken: false,
      leaseExpiresAtMono: null,
      drainFailure: null,
      peers: new Map(),
      transitionChain: Promise.resolve(),
    });
    if (this.started && !this.disposed) {
      this.tickSurface(this.surfaces.get(surfaceId)!);
    }
    return surfaceId;
  }

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.lastTickElapsedMs = this.opts.clock.elapsed();
    this.lastTickMonoMs = this.opts.clock.monotonicNow();
    this.heartbeatTimer = this.opts.clock.setInterval(() => this.tickAll(), this.timing.heartbeatIntervalMs);
    this.tickAll();
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.disposed = true;
    this.started = false;
    this.heartbeatTimer?.cancel();
    this.heartbeatTimer = null;
    const stops: Promise<void>[] = [];
    for (const tracker of this.surfaces.values()) {
      if (tracker.state === 'fenced' || tracker.state === 'resigning') {
        stops.push(tracker.transitionChain);
      } else if (tracker.state === 'holding') {
        stops.push(this.enqueueResign(tracker, 'shutdown'));
      } else if (tracker.starting) {
        stops.push(this.enqueueTransition(tracker, 'standby'));
      } else {
        tracker.state = 'standby';
        tracker.fencingToken = 0;
        tracker.contestStartedMono = null;
        stops.push(tracker.transitionChain);
      }
    }
    this.stopPromise = Promise.all(stops).then(() => undefined);
    return this.stopPromise;
  }

  /** Leaves a surface to the others for good, before this machine ends. */
  giveUp(surfaceId: string): void {
    const tracker = this.surfaces.get(surfaceId);
    if (!tracker || !this.started || this.disposed) return;
    this.givenUp.add(surfaceId);
    if (tracker.state === 'holding') void this.enqueueResign(tracker, 'shutdown').catch(() => {});
    else this.evaluateSurface(tracker, this.opts.clock.monotonicNow());
  }

  /** Looks at a surface that nobody has without waiting for the next round. No event says that this machine is ready for it by now. */
  lookAgain(surfaceId: string): void {
    const tracker = this.surfaces.get(surfaceId);
    if (tracker && this.started && !this.disposed) this.evaluateSurface(tracker, this.opts.clock.monotonicNow());
  }

  /** Says once more how this machine stands to a surface, without waiting for the next time it does. */
  announceAgain(surfaceId: string): void {
    const tracker = this.surfaces.get(surfaceId);
    if (tracker && this.started && !this.disposed) this.announce(tracker);
  }

  /** The same for each surface, for a machine that is linked just now: it is about to take what it believes nobody has. */
  announceEach(): void {
    for (const surfaceId of this.surfaces.keys()) this.announceAgain(surfaceId);
  }

  private isHoldingLeaseActive(tracker: SurfaceTracker, nowMono = this.opts.clock.monotonicNow()): boolean {
    return tracker.state === 'holding' && !this.isLeaseOver(tracker, nowMono);
  }

  /**
   * Whether this machine has said nothing of a surface it has for so long that another one may have taken it. One that has
   * rules doesn't go with the time: its machine asks the others itself whether it still has it.
   */
  private isLeaseOver({ gate, leaseExpiresAtMono }: SurfaceTracker, nowMono: number): boolean {
    return gate.rules === undefined && leaseExpiresAtMono !== null && nowMono >= leaseExpiresAtMono;
  }

  localHoldingsCount(): number {
    const nowMono = this.opts.clock.monotonicNow();
    let count = 0;
    for (const tracker of this.surfaces.values()) {
      if (this.isHoldingLeaseActive(tracker, nowMono)) count += 1;
    }
    return count;
  }

  holdsSurface(surfaceId: string): boolean {
    const tracker = this.surfaces.get(surfaceId);
    if (!tracker) return false;
    return this.isHoldingLeaseActive(tracker);
  }

  holderOf(surfaceId: string): string | null {
    const tracker = this.surfaces.get(surfaceId);
    if (!tracker) return null;
    if (tracker.state === 'holding') {
      return this.isHoldingLeaseActive(tracker) ? this.opts.nodeId : null;
    }
    return tracker.holderNodeId;
  }

  /** The machine that has the surface, or is to have it while nobody has. */
  holderOrNextOf(surfaceId: string): string | null {
    return this.holderOf(surfaceId) ?? this.surfaces.get(surfaceId)?.nextNodeId ?? null;
  }

  fencingTokenOf(surfaceId: string): number {
    return this.surfaces.get(surfaceId)?.fencingToken ?? 0;
  }

  /** Return highest monotonic fencing tokens observed across registered surfaces (for admission/sync). */
  getFencingTokens(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [surfaceId, tracker] of this.surfaces.entries()) {
      const tok = Math.max(tracker.fencingToken, tracker.highestSeenFencingToken);
      if (Number.isSafeInteger(tok) && tok > 0 && tok <= MAX_FENCING_TOKEN) {
        out[surfaceId] = tok;
      }
    }
    return out;
  }

  /** Advance a surface's monotonic fencing token baseline from an authenticated cluster peer/admission sync. */
  syncFencingToken(
    surfaceId: string,
    token: number,
    options?: { readonly onlyWhenNotHolding?: boolean | undefined },
  ): void {
    if (this.disposed) return;
    if (!Number.isSafeInteger(token) || token < 1 || token > MAX_CATCHUP_FENCING_TOKEN) return;
    const tracker = this.surfaces.get(surfaceId);
    if (!tracker) return;
    if (options?.onlyWhenNotHolding && (tracker.state === 'holding' || tracker.starting)) {
      return;
    }
    tracker.hasObservedRemoteToken = true;
    if (token > tracker.highestSeenFencingToken) {
      tracker.highestSeenFencingToken = token;
      try {
        this.opts.onFencingTokenAdvance?.(tracker.surfaceId, tracker.highestSeenFencingToken);
      } catch {
        // isolate persistence errors from election state machine
      }
    }
  }

  /**
   * Re-resolve attested peer versions (and evict peers that are no longer active) across all
   * registered surfaces after an authority update, immediately re-evaluating affected surfaces.
   */
  refreshPeerVersions(): void {
    if (!this.started || this.disposed || !this.opts.resolvePeerVersion) return;
    const nowMono = this.opts.clock.monotonicNow();
    for (const tracker of this.surfaces.values()) {
      let changed = false;
      for (const [peerId, obs] of [...tracker.peers.entries()]) {
        const resolved = this.opts.resolvePeerVersion(peerId, obs.reportedVersion);
        if (resolved === null || !isValidSemverVersion(resolved)) {
          tracker.peers.delete(peerId);
          this.holdingsLedger.noteReleased(tracker.surfaceId, peerId);
          if (tracker.holderNodeId === peerId) {
            tracker.holderNodeId = null;
            tracker.leaseExpiresAtMono = null;
          }
          changed = true;
          continue;
        }
        if (resolved !== obs.version) {
          tracker.peers.set(peerId, { ...obs, version: resolved });
          changed = true;
        }
      }
      if (changed) {
        this.evaluateSurface(tracker, nowMono);
      }
    }
  }

  /**
   * Validate a split-brain fencing token for a surface: returns `true` ONLY if `token` is positive
   * and at least the highest monotonic token observed for that surface.
   */
  validateFencingToken(surfaceId: string, token: number): boolean {
    if (!Number.isSafeInteger(token) || token < 1 || token > MAX_FENCING_TOKEN) return false;
    const tracker = this.surfaces.get(surfaceId);
    if (!tracker) return false;
    return token >= tracker.highestSeenFencingToken;
  }

  snapshot(): SurfaceElectionSnapshot[] {
    return [...this.surfaces.values()].map((t) => ({
      gateId: t.gate.id,
      surfaceId: t.surfaceId,
      state: t.state,
      holderNodeId: t.state === 'holding' ? this.opts.nodeId : t.holderNodeId,
      fencingToken: t.state === 'holding' ? t.fencingToken : t.highestSeenFencingToken,
      leaseExpiresAtMono: t.leaseExpiresAtMono,
      peerCount: t.peers.size,
      ...(t.drainFailure !== null ? { drainFailure: t.drainFailure } : {}),
    }));
  }

  /** Wait until all queued async gate start/stop transitions settle. */
  async waitUntilSettled(): Promise<void> {
    await Promise.all([...this.surfaces.values()].map((t) => t.transitionChain));
  }

  /**
   * Handle host wake from suspend: if the wall/sleep gap exceeded `peerTimeoutMs`,
   * stop any frozen held consumers and yield to `standby` BEFORE re-contesting on subsequent ticks.
   * A surface with rules stays (`isLeaseOver`).
   */
  onWakeFromSuspend(gapMs: number): void {
    if (!this.started || this.disposed) return;
    this.lastTickElapsedMs = this.opts.clock.elapsed();
    this.lastTickMonoMs = this.opts.clock.monotonicNow();
    if (gapMs >= this.timing.peerTimeoutMs) {
      this.holdingsLedger.forgetAll();
      this.lastYieldMono = null;
      for (const tracker of this.surfaces.values()) {
        tracker.peers.clear();
        tracker.holderNodeId = null;
        tracker.leaseExpiresAtMono = null;
        tracker.contestStartedMono = null;
        tracker.hasObservedRemoteToken = false;
        if (tracker.state === 'fenced' || tracker.state === 'resigning') {
          continue;
        }
        if (tracker.state === 'holding' && tracker.gate.rules) {
          tracker.holderNodeId = this.opts.nodeId;
          tracker.leaseExpiresAtMono = this.lastTickMonoMs + this.timing.peerTimeoutMs;
          this.announce(tracker);
        } else if (tracker.state === 'holding') {
          void this.enqueueResign(tracker, 'suspend').catch(() => {});
        } else if (tracker.starting) {
          void this.enqueueTransition(tracker, 'standby').catch(() => {});
        } else {
          tracker.state = 'standby';
          tracker.fencingToken = 0;
        }
      }
      return;
    }
    this.tickAll();
  }

  handleMessage(msg: ElectionMessage): void {
    if (!this.started || this.disposed) return;
    if (!isValidElectionMessage(msg)) return;
    if (msg.nodeId === this.opts.nodeId) return;
    const tracker = this.surfaces.get(msg.surfaceId);
    if (!tracker) return;
    const nowMono = this.opts.clock.monotonicNow();
    let effectiveVersion = msg.version;
    if (this.opts.resolvePeerVersion) {
      const resolved = this.opts.resolvePeerVersion(msg.nodeId, msg.version);
      if (resolved === null || !isValidSemverVersion(resolved)) {
        return;
      }
      effectiveVersion = resolved;
    }
    const peerToken =
      typeof msg.fencingToken === 'number' &&
      Number.isSafeInteger(msg.fencingToken) &&
      msg.fencingToken >= 0 &&
      msg.fencingToken <= MAX_FENCING_TOKEN
        ? msg.fencingToken
        : 0;
    const tokenAuthoritative =
      msg.type === 'yield' || msg.state === 'holding' || msg.state === 'resigning';
    const catchUpEligible =
      msg.type === 'announce' &&
      (msg.state === 'holding' || msg.state === 'resigning') &&
      !tracker.hasObservedRemoteToken &&
      tracker.state !== 'holding' &&
      !tracker.starting;
    const tokenWithinNormalJump =
      peerToken <= MAX_FENCING_TOKEN &&
      peerToken <= tracker.highestSeenFencingToken + MAX_FENCING_TOKEN_JUMP;
    const tokenWithinCatchUp =
      catchUpEligible && peerToken <= MAX_CATCHUP_FENCING_TOKEN;
    const tokenAccepted = tokenAuthoritative && (tokenWithinNormalJump || tokenWithinCatchUp);
    if (tokenAccepted) {
      if (
        msg.type === 'announce' &&
        (msg.state === 'holding' || msg.state === 'resigning') &&
        peerToken > 0
      ) {
        tracker.hasObservedRemoteToken = true;
      }
      if (peerToken > tracker.highestSeenFencingToken) {
        tracker.highestSeenFencingToken = peerToken;
        try {
          this.opts.onFencingTokenAdvance?.(tracker.surfaceId, tracker.highestSeenFencingToken);
        } catch {
          // isolate persistence errors from election state machine
        }
      }
      if (peerToken > tracker.highestRemoteFencingToken) {
        tracker.highestRemoteFencingToken = peerToken;
      }
    }

    if (msg.type === 'yield') {
      const wasTheirs = tracker.holderNodeId === msg.nodeId;
      tracker.peers.delete(msg.nodeId);
      this.holdingsLedger.noteReleased(msg.surfaceId, msg.nodeId);
      if (wasTheirs) {
        tracker.holderNodeId = null;
        tracker.leaseExpiresAtMono = null;
      }
      this.evaluateSurface(tracker, nowMono, wasTheirs);
      return;
    }

    tracker.peers.set(msg.nodeId, {
      nodeId: msg.nodeId,
      version: effectiveVersion,
      reportedVersion: msg.version,
      holdings: msg.holdings,
      state: msg.state,
      fencingToken: tokenAccepted ? peerToken : 0,
      lastSeenMono: nowMono,
    });
    if (msg.state === 'holding') {
      this.holdingsLedger.noteHolder(msg.surfaceId, msg.nodeId, nowMono);
    } else if (msg.state === 'standby' || msg.state === 'contesting') {
      this.holdingsLedger.noteReleased(msg.surfaceId, msg.nodeId);
      this.holdingsLedger.noteCandidate(msg.surfaceId, msg.nodeId, nowMono);
    } else if (msg.state === 'fenced') {
      this.holdingsLedger.noteReleased(msg.surfaceId, msg.nodeId);
    }
    this.evaluateSurface(tracker, nowMono);
  }

  private safeSend(msg: ElectionMessage): void {
    try {
      this.opts.send(msg);
    } catch {
      // isolate transport errors so election state transitions and sibling surfaces keep progressing
    }
  }

  private tickAll(): void {
    if (!this.started || this.disposed) return;
    const nowElapsed = this.opts.clock.elapsed();
    const nowMono = this.opts.clock.monotonicNow();
    if (this.lastTickElapsedMs !== null && this.lastTickMonoMs !== null) {
      const elapsedDelta = nowElapsed - this.lastTickElapsedMs;
      const monoDelta = nowMono - this.lastTickMonoMs;
      const suspendGapMs = elapsedDelta - monoDelta;
      const effectiveGapMs = Math.max(suspendGapMs, monoDelta);
      if (effectiveGapMs >= this.timing.peerTimeoutMs) {
        this.onWakeFromSuspend(effectiveGapMs);
        return;
      }
    }
    this.lastTickElapsedMs = nowElapsed;
    this.lastTickMonoMs = nowMono;
    for (const tracker of this.surfaces.values()) {
      if (!this.started || this.disposed) return;
      this.tickSurface(tracker, nowMono);
    }
  }

  private tickSurface(tracker: SurfaceTracker, nowMono = this.opts.clock.monotonicNow()): void {
    if (!this.started || this.disposed) return;
    // Strictly enforce holding lease expiration BEFORE evaluating peers or renewing:
    // if a monotonic stall pushed us to or past `leaseExpiresAtMono`, step down immediately.
    if (tracker.state === 'holding' && this.isLeaseOver(tracker, nowMono)) {
      tracker.peers.clear();
      tracker.holderNodeId = null;
      tracker.leaseExpiresAtMono = null;
      void this.enqueueResign(tracker, 'suspend').catch(() => {});
      return;
    }
    // Expire dead peers
    for (const [peerId, peer] of tracker.peers.entries()) {
      if (nowMono - peer.lastSeenMono > this.timing.peerTimeoutMs) {
        tracker.peers.delete(peerId);
        this.holdingsLedger.noteReleased(tracker.surfaceId, peerId);
        if (tracker.holderNodeId === peerId) {
          tracker.holderNodeId = null;
          tracker.leaseExpiresAtMono = null;
        }
      }
    }
    if (this.isFenced(tracker)) {
      return;
    }
    this.evaluateSurface(tracker, nowMono);
    if (!this.started || this.disposed || this.isFenced(tracker)) {
      return;
    }
    if (tracker.state === 'holding') {
      if (this.isLeaseOver(tracker, nowMono)) {
        tracker.holderNodeId = null;
        tracker.leaseExpiresAtMono = null;
        void this.enqueueResign(tracker, 'suspend').catch(() => {});
        return;
      }
      tracker.leaseExpiresAtMono = nowMono + this.timing.peerTimeoutMs;
      this.holdingsLedger.noteHolder(tracker.surfaceId, this.opts.nodeId, nowMono);
    } else if (tracker.state === 'standby' || tracker.state === 'contesting') {
      this.holdingsLedger.noteReleased(tracker.surfaceId, this.opts.nodeId);
      this.holdingsLedger.noteCandidate(tracker.surfaceId, this.opts.nodeId, nowMono);
    }
    this.announce(tracker);
  }

  private announce(tracker: SurfaceTracker): void {
    const announceFencingToken =
      tracker.state === 'holding' || tracker.state === 'resigning' ? tracker.fencingToken : 0;
    this.safeSend({
      type: 'announce',
      nodeId: this.opts.nodeId,
      version: this.opts.version,
      surfaceId: tracker.surfaceId,
      holdings: this.localHoldingsCount(),
      // The one that has it would give it up for this machine, and nobody would have it until this one can take it.
      state: tracker.state === 'contesting' && !this.isReady(tracker) ? 'standby' : tracker.state,
      fencingToken: announceFencingToken,
    });
  }

  /** Whether this machine could take the surface right now, if it is one with rules. */
  private isReady({ gate, surfaceId }: SurfaceTracker): boolean {
    return gate.rules === undefined || this.opts.mayTakeOver?.(surfaceId) !== false;
  }

  /** Above 0 when `a` may take the surface from `b`: that machine has more of a claim to it, or a newer version. */
  private compareClaims(a: ClusterRankable, b: ClusterRankable, surfaceId: string): number {
    const { claimOf } = this.opts;
    return (claimOf ? claimOf(surfaceId, a.nodeId) - claimOf(surfaceId, b.nodeId) : 0) || compareVersions(a.version, b.version);
  }

  /** Which of two that both have the surface keeps it. */
  private compareHolders(a: ClusterRankable, b: ClusterRankable, surfaceId: string): number {
    const claimed = (machine: ClusterRankable): ClusterRankable & { readonly claim: number } => (
      { ...machine, claim: this.opts.claimOf?.(surfaceId, machine.nodeId) ?? 0 });
    return compareKeepers(claimed(a), claimed(b), surfaceId);
  }

  private isAble(surfaceId: string): boolean {
    return !this.givenUp.has(surfaceId) && this.opts.isAble?.(surfaceId) !== false;
  }

  /** For a surface somebody waits for: the others hear of this at once, and it is settled as soon as they had time to answer. */
  private contestAtOnce(tracker: SurfaceTracker): void {
    this.announce(tracker);
    this.opts.clock.setTimeout(() => {
      if (this.started && !this.disposed && tracker.state === 'contesting') this.evaluateSurface(tracker, this.opts.clock.monotonicNow());
    }, this.timing.contestWindowMs + CLOCK_STEP_MS);
  }

  /** `isLeft`: the machine that had it has just said that it is free. */
  private evaluateSurface(tracker: SurfaceTracker, nowMono: number, isLeft = false): void {
    // Terminal `fenced` surfaces NEVER contest or start again; `resigning` surfaces never re-enter resignation.
    if (tracker.state === 'fenced' || tracker.state === 'resigning') {
      return;
    }

    const localHoldings = this.localHoldingsCount();
    const selfRank: ClusterSpreadRankable = {
      nodeId: this.opts.nodeId,
      version: this.opts.version,
      holdings: this.opts.holdingsFor?.(tracker.surfaceId) ?? localHoldings,
    };

    const livePeers = [...tracker.peers.values()];
    const activeHolders = livePeers.filter((p) => p.state === 'holding');
    const drainingHolders = livePeers.filter((p) => p.state === 'resigning');
    const contestingPeers = livePeers.filter((p) => p.state === 'contesting' || p.state === 'holding');
    const rebalanceEligiblePeers = livePeers.filter((p) => p.state !== 'fenced' && p.state !== 'resigning');
    const effectivePeerHoldings = (p: PeerSurfaceObservation): number =>
      Math.max(p.holdings, this.holdingsLedger.holdingsOf(p.nodeId, nowMono));

    if (tracker.state === 'holding') {
      tracker.isLeft = false;
      if (this.isLeaseOver(tracker, nowMono)) {
        tracker.holderNodeId = null;
        tracker.leaseExpiresAtMono = null;
        void this.enqueueResign(tracker, 'suspend').catch(() => {});
        return;
      }
      if (!this.isAble(tracker.surfaceId)) {
        void this.enqueueResign(tracker, 'rebalance').catch(() => {});
        return;
      }
      // 1. Split-brain dual-master check using STABLE rank (no holdings tier -> guaranteed agreement)
      for (const other of activeHolders) {
        if (this.compareHolders(other, selfRank, tracker.surfaceId) < 0) {
          tracker.holderNodeId = other.nodeId;
          void this.enqueueResign(tracker, 'split-brain').catch(() => {});
          return;
        }
      }
      // 2. Strict preemption check (only actively contesting or holding peers may preempt)
      for (const peer of contestingPeers) {
        if (this.compareClaims(peer, selfRank, tracker.surfaceId) > 0) {
          void this.enqueueResign(tracker, 'preempted').catch(() => {});
          return;
        }
      }
      // 3. Anti-oscillation rebalance yield ONLY when strictly overloaded by >= yieldRebalanceGap (default 2)
      //    against observed ledger holdings floor, and the node-wide yield cooldown slot is available.
      const sameVersionIdle = rebalanceEligiblePeers.find(
        (p) =>
          this.compareClaims(p, selfRank, tracker.surfaceId) === 0 &&
          localHoldings - effectivePeerHoldings(p) >= this.timing.yieldRebalanceGap &&
          this.opts.mayHandOn?.(tracker.surfaceId, p.nodeId) !== false,
      );
      if (sameVersionIdle && this.tryReserveYield(nowMono)) {
        void this.enqueueResign(tracker, 'rebalance').catch(() => {});
        return;
      }
      tracker.holderNodeId = this.opts.nodeId;
      // After surviving a split-brain tie-break or observing a conflicting remote token >= our current token,
      // bump the monotonic fencing token above all observed tokens (guarded against MAX_SAFE_INTEGER overflow)
      // and immediately announce it so all peers converge and deposed leaders are fenced out.
      if (
        tracker.highestSeenFencingToken > tracker.fencingToken ||
        (tracker.highestRemoteFencingToken > 0 && tracker.highestRemoteFencingToken >= tracker.fencingToken)
      ) {
        const maxObserved = Math.max(
          tracker.fencingToken,
          tracker.highestSeenFencingToken,
          tracker.highestRemoteFencingToken,
        );
        if (maxObserved >= MAX_FENCING_TOKEN) {
          // Never reuse an already-issued token at MAX_FENCING_TOKEN — fail closed and fence.
          void this.enqueueFence(tracker, 'Fencing token space exhausted').catch(() => {});
          return;
        }
        const nextToken = maxObserved + 1;
        if (nextToken !== tracker.fencingToken) {
          tracker.fencingToken = nextToken;
          tracker.highestSeenFencingToken = nextToken;
          try {
            this.opts.onFencingTokenAdvance?.(tracker.surfaceId, tracker.highestSeenFencingToken);
          } catch {
            // isolate persistence errors from election state machine
          }
          tracker.leaseExpiresAtMono = nowMono + this.timing.peerTimeoutMs;
          this.holdingsLedger.noteHolder(tracker.surfaceId, this.opts.nodeId, nowMono);
          this.safeSend({
            type: 'announce',
            nodeId: this.opts.nodeId,
            version: this.opts.version,
            surfaceId: tracker.surfaceId,
            holdings: this.localHoldingsCount(),
            state: 'holding',
            fencingToken: tracker.fencingToken,
          });
        }
      }
      return;
    }

    // Not currently holding
    const occupyingHolders = activeHolders.length > 0 ? activeHolders : drainingHolders;
    tracker.isLeft = isLeft || (tracker.isLeft && occupyingHolders.length === 0);
    if (occupyingHolders.length > 0) {
      // Sort holders by stable rank to identify authoritative holder
      const bestHolder = [...occupyingHolders].sort((a, b) => this.compareHolders(a, b, tracker.surfaceId))[0]!;
      tracker.holderNodeId = bestHolder.nodeId;
      tracker.leaseExpiresAtMono = bestHolder.lastSeenMono + this.timing.peerTimeoutMs;
      // Only contest an active or draining holder if the surface is OURS or we have a strictly newer build version
      if (this.compareClaims(selfRank, bestHolder, tracker.surfaceId) <= 0 || this.opts.mayTakeOver?.(tracker.surfaceId) === false) {
        if (tracker.starting) {
          void this.enqueueTransition(tracker, 'standby').catch(() => {});
        } else {
          tracker.state = 'standby';
          tracker.fencingToken = 0;
          tracker.contestStartedMono = null;
        }
        return;
      }
    } else {
      tracker.holderNodeId = null;
      tracker.leaseExpiresAtMono = null;
    }

    // No active holder (or we have strictly newer version): evaluate spread rank among active contestants
    const candidates: ClusterSpreadRankable[] = [
      ...(this.isAble(tracker.surfaceId) ? [selfRank] : []),
      ...contestingPeers.map((p) => ({
        nodeId: p.nodeId,
        version: p.version,
        holdings: effectivePeerHoldings(p),
      })),
    ];
    candidates.sort((a, b) => -this.compareClaims(a, b, tracker.surfaceId) || compareSpreadRank(a, b, tracker.surfaceId));
    const best = candidates[0];
    tracker.nextNodeId = best?.nodeId ?? null;

    if (best?.nodeId !== this.opts.nodeId) {
      if (tracker.starting) {
        void this.enqueueTransition(tracker, 'standby').catch(() => {});
      } else {
        tracker.state = 'standby';
        tracker.fencingToken = 0;
        tracker.contestStartedMono = null;
      }
      return;
    }

    if (occupyingHolders.length > 0) {
      if (tracker.starting) {
        void this.enqueueTransition(tracker, 'standby').catch(() => {});
        return;
      }
      // Enter/remain in `'contesting'` so heartbeats signal the older holder to resign,
      // but NEVER promote to `'holding'` until all active/draining holders have yielded or expired.
      if (tracker.state !== 'contesting') {
        tracker.state = 'contesting';
        tracker.contestStartedMono = nowMono;
      }
      return;
    }

    if (tracker.starting) return;
    // The others hear of a contest only from a machine that is ready, and have to hear of it before it is over.
    if (livePeers.length > 0 && !this.isReady(tracker)) {
      tracker.state = 'standby';
      tracker.contestStartedMono = null;
      return;
    }

    const { rules } = tracker.gate;
    // No other machine that could take it has as much of a claim to it, or none is there.
    const isSettled = rules !== undefined && (rules.isAlone()
      || (tracker.isLeft && rebalanceEligiblePeers.every(({ nodeId }) => rules.claimOf(nodeId) < rules.claimOf(this.opts.nodeId))));
    if (tracker.state !== 'contesting') {
      tracker.state = 'contesting';
      tracker.contestStartedMono = nowMono;
      if (!isSettled) {
        if (rules) this.contestAtOnce(tracker);
        return;
      }
    }

    if (
      tracker.contestStartedMono !== null &&
      (isSettled || nowMono - tracker.contestStartedMono >= this.timing.contestWindowMs) &&
      this.opts.mayLead?.(tracker.surfaceId, isLeft) !== false
    ) {
      tracker.contestStartedMono = null;
      void this.enqueueTransition(tracker, 'holding').catch(() => {});
    }
  }

  private isFenced(tracker: SurfaceTracker): boolean {
    return tracker.state === 'fenced';
  }

  private isResigningOrFenced(tracker: SurfaceTracker): boolean {
    return tracker.state === 'resigning' || tracker.state === 'fenced';
  }

  private markFenced(tracker: SurfaceTracker, err: unknown): void {
    tracker.state = 'fenced';
    tracker.fencingToken = 0;
    tracker.starting = false;
    tracker.drainFailure = err instanceof Error ? err.message : String(err);
    tracker.contestStartedMono = null;
    tracker.leaseExpiresAtMono = null;
    if (tracker.holderNodeId === this.opts.nodeId) {
      tracker.holderNodeId = null;
    }
    this.holdingsLedger.noteReleased(tracker.surfaceId, this.opts.nodeId);
  }

  /**
   * Fail-closed terminal fence from `holding`: stops the active gate and transitions
   * to `fenced` without emitting a `yield` or reusing an exhausted fencing token.
   */
  private enqueueFence(tracker: SurfaceTracker, reason: string): Promise<void> {
    if (tracker.state === 'fenced') {
      return tracker.transitionChain;
    }
    const wasHolding = tracker.state === 'holding';
    tracker.transitionEpoch += 1;
    tracker.starting = false;
    tracker.state = 'resigning';
    tracker.contestStartedMono = null;
    tracker.leaseExpiresAtMono = null;
    if (tracker.holderNodeId === this.opts.nodeId) {
      tracker.holderNodeId = null;
    }
    const run = async (): Promise<void> => {
      if (wasHolding) {
        try {
          await tracker.gate.stop();
        } catch {
          // Surface is entering terminal fenced state regardless of stop error.
        }
      }
      this.markFenced(tracker, new Error(reason));
    };
    tracker.transitionChain = tracker.transitionChain.then(run, run);
    return tracker.transitionChain;
  }

  /**
   * Ordered resignation: transition `holding -> resigning` synchronously, await `gate.stop()` FIRST
   * inside `transitionChain`, and ONLY emit `yield` + transition to `standby` if `gate.stop()` resolves cleanly.
   * If `gate.stop()` rejects, enter terminal `fenced` with `drainFailure` and emit NO `yield`.
   */
  private enqueueResign(tracker: SurfaceTracker, reason: ElectionYieldReason): Promise<void> {
    if (tracker.state !== 'holding') {
      return tracker.transitionChain;
    }
    const yieldFencingToken = tracker.fencingToken;
    tracker.transitionEpoch += 1;
    tracker.starting = false;
    tracker.state = 'resigning';
    tracker.contestStartedMono = null;
    tracker.leaseExpiresAtMono = null;
    if (tracker.holderNodeId === this.opts.nodeId) {
      tracker.holderNodeId = null;
    }
    const run = async (): Promise<void> => {
      try {
        await tracker.gate.stop();
      } catch (err) {
        this.markFenced(tracker, err);
        return;
      }
      this.holdingsLedger.noteReleased(tracker.surfaceId, this.opts.nodeId);
      tracker.state = 'standby';
      tracker.fencingToken = 0;
      tracker.contestStartedMono = null;
      tracker.leaseExpiresAtMono = null;
      if (tracker.holderNodeId === this.opts.nodeId) {
        tracker.holderNodeId = null;
      }
      this.safeSend({
        type: 'yield',
        nodeId: this.opts.nodeId,
        version: this.opts.version,
        surfaceId: tracker.surfaceId,
        reason,
        fencingToken: yieldFencingToken,
      });
    };
    tracker.transitionChain = tracker.transitionChain.then(run, run);
    return tracker.transitionChain;
  }

  private enqueueTransition(tracker: SurfaceTracker, nextState: 'holding' | 'standby'): Promise<void> {
    if (tracker.state === 'fenced' || tracker.state === 'resigning') {
      return tracker.transitionChain;
    }
    if (nextState === 'holding') {
      if (tracker.state === 'holding' || tracker.starting) return tracker.transitionChain;
      const preBaseToken = Math.max(
        tracker.fencingToken,
        tracker.highestSeenFencingToken,
        tracker.highestRemoteFencingToken,
      );
      if (preBaseToken >= MAX_FENCING_TOKEN) {
        this.markFenced(tracker, new Error('Fencing token space exhausted'));
        return tracker.transitionChain;
      }
      tracker.starting = true;
      const myEpoch = ++tracker.transitionEpoch;
      const run = async (): Promise<void> => {
        if (
          this.disposed ||
          this.isResigningOrFenced(tracker) ||
          tracker.transitionEpoch !== myEpoch
        ) {
          if (tracker.transitionEpoch === myEpoch) tracker.starting = false;
          return;
        }
        const preStartToken = Math.max(
          tracker.fencingToken,
          tracker.highestSeenFencingToken,
          tracker.highestRemoteFencingToken,
        );
        if (preStartToken >= MAX_FENCING_TOKEN) {
          this.markFenced(tracker, new Error('Fencing token space exhausted'));
          return;
        }
        try {
          await tracker.gate.start();
        } catch {
          if (tracker.transitionEpoch === myEpoch && !this.isResigningOrFenced(tracker)) {
            tracker.starting = false;
            tracker.state = 'standby';
            tracker.fencingToken = 0;
            tracker.contestStartedMono = null;
            if (tracker.holderNodeId === this.opts.nodeId) tracker.holderNodeId = null;
            tracker.leaseExpiresAtMono = null;
            this.holdingsLedger.noteReleased(tracker.surfaceId, this.opts.nodeId);
          }
          return;
        }
        if (
          this.disposed ||
          this.isResigningOrFenced(tracker) ||
          tracker.transitionEpoch !== myEpoch
        ) {
          if (tracker.transitionEpoch === myEpoch) tracker.starting = false;
          try {
            await tracker.gate.stop();
          } catch (err) {
            this.markFenced(tracker, err);
          }
          return;
        }
        const baseToken = Math.max(
          tracker.fencingToken,
          tracker.highestSeenFencingToken,
          tracker.highestRemoteFencingToken,
        );
        if (baseToken >= MAX_FENCING_TOKEN) {
          tracker.starting = false;
          try {
            await tracker.gate.stop();
          } catch {
            // Surface is entering terminal fenced state regardless of stop error.
          }
          this.markFenced(tracker, new Error('Fencing token space exhausted'));
          return;
        }
        tracker.starting = false;
        const nowMono = this.opts.clock.monotonicNow();
        tracker.state = 'holding';
        tracker.fencingToken = baseToken + 1;
        tracker.highestSeenFencingToken = tracker.fencingToken;
        try {
          this.opts.onFencingTokenAdvance?.(tracker.surfaceId, tracker.highestSeenFencingToken);
        } catch {
          // isolate persistence errors from election state machine
        }
        tracker.holderNodeId = this.opts.nodeId;
        tracker.leaseExpiresAtMono = nowMono + this.timing.peerTimeoutMs;
        this.holdingsLedger.noteHolder(tracker.surfaceId, this.opts.nodeId, nowMono);
        this.safeSend({
          type: 'announce',
          nodeId: this.opts.nodeId,
          version: this.opts.version,
          surfaceId: tracker.surfaceId,
          holdings: this.localHoldingsCount(),
          state: 'holding',
          fencingToken: tracker.fencingToken,
        });
      };
      tracker.transitionChain = tracker.transitionChain.then(run, run);
      return tracker.transitionChain;
    }

    const wasStarting = tracker.starting;
    tracker.transitionEpoch += 1;
    tracker.starting = false;
    tracker.state = 'standby';
    tracker.fencingToken = 0;
    tracker.contestStartedMono = null;
    tracker.leaseExpiresAtMono = null;
    if (tracker.holderNodeId === this.opts.nodeId) {
      tracker.holderNodeId = null;
    }
    if (wasStarting) {
      this.holdingsLedger.noteReleased(tracker.surfaceId, this.opts.nodeId);
    }
    return tracker.transitionChain;
  }
}

export type ClusterRoleName = 'payments' | 'checkin' | 'occasions' | 'automation';

export const CLUSTER_ROLE_NAMES: readonly ClusterRoleName[] = Object.freeze([
  'payments',
  'checkin',
  'occasions',
  'automation',
]);

export function clusterRoleSurface(role: ClusterRoleName): ClusterSurfaceKey {
  return providerSurface('custom', `role:${role}`);
}

export function clusterRoleGate(
  role: ClusterRoleName,
  onGained?: () => Promise<void> | void,
  onLost?: () => Promise<void> | void,
): ClusterConsumerGate {
  return {
    id: `role:${role}`,
    surface: clusterRoleSurface(role),
    start: async () => {
      await onGained?.();
    },
    stop: async () => {
      await onLost?.();
    },
  };
}

export interface ClusterRoleSource {
  holdsRole(role: ClusterRoleName): boolean;
  roleHolder(role: ClusterRoleName): string | null;
  readonly enabled?: boolean | undefined;
}

/**
 * Runtime view of singleton cluster roles (`payments | checkin | occasions | automation`).
 * Unbound (clustering off): every role is held locally.
 */
export class ClusterRoles {
  private source: ClusterRoleSource | null = null;
  private readonly listeners = new Map<ClusterRoleName, Set<(held: boolean) => void>>();

  bind(source: ClusterRoleSource | null): void {
    this.source = source;
  }

  coordinated(): boolean {
    return this.source !== null && this.source.enabled !== false;
  }

  onRoleChange(role: ClusterRoleName, listener: (held: boolean) => void): () => void {
    const set = this.listeners.get(role) ?? new Set();
    set.add(listener);
    this.listeners.set(role, set);
    return () => {
      set.delete(listener);
    };
  }

  announce(role: ClusterRoleName, held: boolean): void {
    for (const listener of this.listeners.get(role) ?? []) {
      try {
        listener(held);
      } catch {
        // isolate individual listener errors
      }
    }
  }

  holds(role: ClusterRoleName): boolean {
    return this.source ? this.source.holdsRole(role) : true;
  }

  holder(role: ClusterRoleName): string | null {
    return this.source?.roleHolder(role) ?? null;
  }
}
