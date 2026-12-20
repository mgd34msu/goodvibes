/**
 * Dual count + UTF-8 byte stream budget tracker and lossless opt-in wire ID interning
 * (`$ids` table for repeated `id` / `*Id` / `*Ids` strings).
 */

export const DEFAULT_STREAM_BUDGET_MAX_ITEMS = 1_000;
export const DEFAULT_STREAM_BUDGET_MAX_BYTES = 8 * 1024 * 1024; // 8 MiB
export const DEFAULT_STREAM_BUDGET_WINDOW_MS = 1_000;

export type StreamBudgetOverflowReason = 'max-items' | 'max-bytes';

export interface StreamBudgetOptions {
  readonly maxItems?: number | undefined;
  readonly maxBytes?: number | undefined;
  /**
   * Rolling burst accounting window in milliseconds. When > 0, entries older than
   * `now - windowMs` age out naturally on subsequent `push()` calls, while bursts
   * spanning multiple async macrotasks inside the window accumulate and trip overflow.
   * When omitted or `0` (or `manualAck: true`), entries remain accounted until
   * explicitly acknowledged via `ack()`/`consume()`/`drain()`/`reset()`.
   */
  readonly windowMs?: number | undefined;
  /** Disable automatic time-window expiration so callers drive explicit `ack()`/`consume()`. */
  readonly manualAck?: boolean | undefined;
  /** Optional clock override for deterministic rolling-window tests. */
  readonly nowFn?: (() => number) | undefined;
  /** Optional callback invoked immediately when overflow first trips (`trippedNow === true`). */
  readonly onOverflow?: ((snapshot: StreamBudgetSnapshot) => void) | undefined;
}

export interface StreamBudgetSnapshot {
  readonly items: number;
  readonly bytes: number;
  readonly maxItems: number;
  readonly maxBytes: number;
  readonly overflowed: boolean;
  readonly overflowReason?: StreamBudgetOverflowReason | undefined;
  readonly droppedItems: number;
  readonly droppedBytes: number;
}

export interface StreamBudgetPushResult {
  readonly accepted: boolean;
  readonly overflowed: boolean;
  readonly trippedNow: boolean;
  readonly reason?: StreamBudgetOverflowReason | undefined;
  readonly itemBytes: number;
  readonly totalItems: number;
  readonly totalBytes: number;
}

const textEncoder = new TextEncoder();

export function measureUtf8Bytes(value: unknown): number {
  if (typeof value === 'string') {
    return textEncoder.encode(value).byteLength;
  }
  if (value instanceof Uint8Array) {
    return value.byteLength;
  }
  if (value instanceof ArrayBuffer) {
    return value.byteLength;
  }
  if (value === undefined) {
    return 0;
  }
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? 0 : textEncoder.encode(serialized).byteLength;
  } catch {
    return 0;
  }
}

/**
 * Dual count + UTF-8 byte-size queue/window budget tracker.
 * Trips cleanly into `overflow` when queued/in-window items exceed `maxItems` (default 1,000)
 * or cumulative UTF-8 serialized size exceeds `maxBytes` (default 8 MiB), allowing
 * clients to trigger a cursor resync instead of unbounded memory growth.
 */
export class StreamBudgetTracker {
  private readonly maxItems: number;
  private readonly maxBytes: number;
  private readonly windowMs: number;
  private readonly nowFn: () => number;
  private readonly onOverflow?: ((snapshot: StreamBudgetSnapshot) => void) | undefined;
  private readonly queuedEntries: Array<{ readonly bytes: number; readonly at: number }> = [];
  private totalBytes = 0;
  private overflowed = false;
  private overflowReason: StreamBudgetOverflowReason | undefined;
  private droppedItems = 0;
  private droppedBytes = 0;

  constructor(options?: StreamBudgetOptions) {
    const rawItems = options?.maxItems;
    const rawBytes = options?.maxBytes;
    const rawWindow = options?.manualAck ? 0 : options?.windowMs;
    this.maxItems = typeof rawItems === 'number' && Number.isFinite(rawItems) && rawItems >= 1
      ? Math.trunc(rawItems)
      : DEFAULT_STREAM_BUDGET_MAX_ITEMS;
    this.maxBytes = typeof rawBytes === 'number' && Number.isFinite(rawBytes) && rawBytes >= 1
      ? Math.trunc(rawBytes)
      : DEFAULT_STREAM_BUDGET_MAX_BYTES;
    this.windowMs = typeof rawWindow === 'number' && Number.isFinite(rawWindow) && rawWindow > 0
      ? Math.trunc(rawWindow)
      : 0;
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.onOverflow = options?.onOverflow;
  }

  private pruneExpired(now: number): void {
    if (this.windowMs <= 0 || this.queuedEntries.length === 0) return;
    const cutoff = now - this.windowMs;
    let removeCount = 0;
    let removedBytes = 0;
    while (removeCount < this.queuedEntries.length && this.queuedEntries[removeCount]!.at <= cutoff) {
      removedBytes += this.queuedEntries[removeCount]!.bytes;
      removeCount += 1;
    }
    if (removeCount > 0) {
      this.queuedEntries.splice(0, removeCount);
      this.totalBytes = Math.max(0, this.totalBytes - removedBytes);
    }
  }

  get itemCount(): number {
    return this.queuedEntries.length;
  }

  get byteCount(): number {
    return this.totalBytes;
  }

  isOverflowed(): boolean {
    return this.overflowed;
  }

  snapshot(): StreamBudgetSnapshot {
    return {
      items: this.queuedEntries.length,
      bytes: this.totalBytes,
      maxItems: this.maxItems,
      maxBytes: this.maxBytes,
      overflowed: this.overflowed,
      ...(this.overflowReason !== undefined ? { overflowReason: this.overflowReason } : {}),
      droppedItems: this.droppedItems,
      droppedBytes: this.droppedBytes,
    };
  }

  push(item: unknown, explicitByteLength?: number): StreamBudgetPushResult {
    const itemBytes = explicitByteLength !== undefined && Number.isFinite(explicitByteLength) && explicitByteLength >= 0
      ? Math.trunc(explicitByteLength)
      : measureUtf8Bytes(item);

    if (this.overflowed) {
      this.droppedItems += 1;
      this.droppedBytes += itemBytes;
      return {
        accepted: false,
        overflowed: true,
        trippedNow: false,
        ...(this.overflowReason !== undefined ? { reason: this.overflowReason } : {}),
        itemBytes,
        totalItems: this.queuedEntries.length,
        totalBytes: this.totalBytes,
      };
    }

    const now = this.nowFn();
    this.pruneExpired(now);

    let tripReason: StreamBudgetOverflowReason | undefined;
    if (this.queuedEntries.length + 1 > this.maxItems) {
      tripReason = 'max-items';
    } else if (this.totalBytes + itemBytes > this.maxBytes) {
      tripReason = 'max-bytes';
    }

    if (tripReason !== undefined) {
      this.overflowed = true;
      this.overflowReason = tripReason;
      this.droppedItems += 1;
      this.droppedBytes += itemBytes;
      if (this.onOverflow) {
        try {
          this.onOverflow(this.snapshot());
        } catch {
          // Observer errors never break overflow accounting
        }
      }
      return {
        accepted: false,
        overflowed: true,
        trippedNow: true,
        reason: tripReason,
        itemBytes,
        totalItems: this.queuedEntries.length,
        totalBytes: this.totalBytes,
      };
    }

    this.queuedEntries.push({ bytes: itemBytes, at: now });
    this.totalBytes += itemBytes;
    return {
      accepted: true,
      overflowed: false,
      trippedNow: false,
      itemBytes,
      totalItems: this.queuedEntries.length,
      totalBytes: this.totalBytes,
    };
  }

  ack(count = 1): { readonly items: number; readonly bytes: number } {
    return this.consume(count);
  }

  consume(count = 1): { readonly items: number; readonly bytes: number } {
    const n = Math.max(0, Math.min(this.queuedEntries.length, Math.trunc(count)));
    if (n === 0) return { items: 0, bytes: 0 };
    const removed = this.queuedEntries.splice(0, n);
    let removedBytes = 0;
    for (const entry of removed) removedBytes += entry.bytes;
    this.totalBytes = Math.max(0, this.totalBytes - removedBytes);
    return { items: removed.length, bytes: removedBytes };
  }

  drain(): { readonly items: number; readonly bytes: number } {
    const items = this.queuedEntries.length;
    const bytes = this.totalBytes;
    this.queuedEntries.length = 0;
    this.totalBytes = 0;
    return { items, bytes };
  }

  reset(): void {
    this.queuedEntries.length = 0;
    this.totalBytes = 0;
    this.overflowed = false;
    this.overflowReason = undefined;
    this.droppedItems = 0;
    this.droppedBytes = 0;
  }
}

// ─── Lossless Wire ID Interning (`$ids` table) ───────────────────────────────

export interface CompactWireIdsOptions {
  /** Minimum number of times an ID string must appear to be interned (default 2). */
  readonly minOccurrences?: number | undefined;
  /** Minimum string length for an ID to be eligible for interning (default 1). */
  readonly minLength?: number | undefined;
}

export interface ExpandWireIdsOptions {
  /** Maximum cumulative UTF-8 bytes expanded across all `$<index>` references in a single payload (default 8 MiB). */
  readonly maxExpandedBytes?: number | undefined;
  /** Maximum number of entries allowed in the `$ids` table (default 65,536). */
  readonly maxTableEntries?: number | undefined;
  /** Maximum UTF-8 byte length of a single `$ids` table entry (default 4,096). */
  readonly maxEntryBytes?: number | undefined;
}

export interface ExpandWireIdsResult<T> {
  readonly value: T;
  readonly expanded: boolean;
  readonly addedBytes: number;
}

const SINGLE_ID_KEY_RE = /^(?:id|.+Id)$/;
const MULTI_ID_KEY_RE = /^.+Ids$/;
const ID_REF_TOKEN_RE = /^\$(0|[1-9]\d*)$/;
const DOLLAR_IDS_KEY_RE = /^\$+ids$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function isSingleIdKey(key: string): boolean {
  return SINGLE_ID_KEY_RE.test(key);
}

function isMultiIdKey(key: string): boolean {
  return MULTI_ID_KEY_RE.test(key);
}

export const MAX_WIRE_COMPACT_DEPTH = 64;
export const MAX_WIRE_ID_TABLE_ENTRIES = 65_536;
export const MAX_WIRE_ID_ENTRY_BYTES = 4_096;
export const DEFAULT_MAX_WIRE_EXPANDED_BYTES = DEFAULT_STREAM_BUDGET_MAX_BYTES;

interface DepthCheckState {
  exceeded: boolean;
}

function countIdOccurrences(
  value: unknown,
  counts: Map<string, number>,
  depth: number,
  depthState: DepthCheckState,
): void {
  if (depth > MAX_WIRE_COMPACT_DEPTH) {
    depthState.exceeded = true;
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      countIdOccurrences(item, counts, depth + 1, depthState);
      if (depthState.exceeded) return;
    }
    return;
  }
  if (!isPlainRecord(value)) return;
  for (const [key, val] of Object.entries(value)) {
    if (isSingleIdKey(key) && typeof val === 'string' && val.length > 0) {
      counts.set(val, (counts.get(val) ?? 0) + 1);
    } else if (isMultiIdKey(key) && Array.isArray(val)) {
      for (const el of val) {
        if (typeof el === 'string' && el.length > 0) {
          counts.set(el, (counts.get(el) ?? 0) + 1);
        } else {
          countIdOccurrences(el, counts, depth + 2, depthState);
          if (depthState.exceeded) return;
        }
      }
    } else {
      countIdOccurrences(val, counts, depth + 1, depthState);
      if (depthState.exceeded) return;
    }
  }
}

function encodeInternedString(str: string, indexById: ReadonlyMap<string, number>): string {
  const idx = indexById.get(str);
  if (idx !== undefined) {
    return `$${idx}`;
  }
  // Escape literal strings starting with '$' so round-trip expansion is 100% lossless
  if (str.startsWith('$')) {
    return `$${str}`;
  }
  return str;
}

interface ExpandBudgetState {
  readonly maxExpandedBytes: number;
  totalExpandedBytes: number;
  addedBytes: number;
}

function decodeInternedString(
  str: string,
  table: readonly string[],
  tableByteLengths: readonly number[],
  budget: ExpandBudgetState,
): string {
  if (str.startsWith('$$')) {
    return str.slice(1);
  }
  const match = ID_REF_TOKEN_RE.exec(str);
  if (match) {
    const idx = Number.parseInt(match[1]!, 10);
    if (idx >= 0 && idx < table.length) {
      const entryBytes = tableByteLengths[idx]!;
      budget.totalExpandedBytes += entryBytes;
      if (budget.totalExpandedBytes > budget.maxExpandedBytes) {
        throw new Error(`Wire payload expanded size exceeds maximum limit (${budget.maxExpandedBytes} bytes)`);
      }
      const delta = entryBytes - str.length;
      if (delta > 0) {
        budget.addedBytes += delta;
      }
      return table[idx]!;
    }
  }
  return str;
}

function setOwnProperty(obj: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(obj, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    obj[key] = value;
  }
}

function compactNode(value: unknown, indexById: ReadonlyMap<string, number>, depth = 0): unknown {
  if (depth > MAX_WIRE_COMPACT_DEPTH) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => compactNode(item, indexById, depth + 1));
  }
  if (!isPlainRecord(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    if (isSingleIdKey(key) && typeof val === 'string') {
      setOwnProperty(out, key, encodeInternedString(val, indexById));
    } else if (isMultiIdKey(key) && Array.isArray(val)) {
      setOwnProperty(
        out,
        key,
        val.map((el) =>
          typeof el === 'string'
            ? encodeInternedString(el, indexById)
            : compactNode(el, indexById, depth + 2),
        ),
      );
    } else {
      setOwnProperty(out, key, compactNode(val, indexById, depth + 1));
    }
  }
  return out;
}

function expandNode(
  value: unknown,
  table: readonly string[],
  tableByteLengths: readonly number[],
  budget: ExpandBudgetState,
  depth = 0,
): unknown {
  if (depth > MAX_WIRE_COMPACT_DEPTH) {
    throw new Error(`Wire payload exceeds maximum nesting depth (${MAX_WIRE_COMPACT_DEPTH})`);
  }
  if (Array.isArray(value)) {
    return value.map((item) => expandNode(item, table, tableByteLengths, budget, depth + 1));
  }
  if (!isPlainRecord(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    if (isSingleIdKey(key) && typeof val === 'string') {
      setOwnProperty(out, key, decodeInternedString(val, table, tableByteLengths, budget));
    } else if (isMultiIdKey(key) && Array.isArray(val)) {
      setOwnProperty(
        out,
        key,
        val.map((el) =>
          typeof el === 'string'
            ? decodeInternedString(el, table, tableByteLengths, budget)
            : expandNode(el, table, tableByteLengths, budget, depth + 2),
        ),
      );
    } else {
      setOwnProperty(out, key, expandNode(val, table, tableByteLengths, budget, depth + 1));
    }
  }
  return out;
}

/**
 * Intern repeated `id` / `*Id` / `*Ids` string values inside a JSON-compatible object payload
 * into a top-level `$ids` lookup table with 100% lossless round-trip parity via `expandWireIds`.
 */
export function compactWireIds<T>(payload: T, options?: CompactWireIdsOptions): T & { readonly $ids?: readonly string[] } {
  if (!isPlainRecord(payload)) {
    return payload as T & { readonly $ids?: readonly string[] };
  }
  const minOccurrences = Math.max(2, Math.trunc(options?.minOccurrences ?? 2));
  const minLength = Math.max(1, Math.trunc(options?.minLength ?? 1));

  const counts = new Map<string, number>();
  const depthState: DepthCheckState = { exceeded: false };
  countIdOccurrences(payload, counts, 0, depthState);
  // Symmetric with `expandNode`: never attach `$ids` to payloads deeper than MAX_WIRE_COMPACT_DEPTH
  // so `expandWireIds(compactWireIds(x))` never drops or rejects valid deep payloads.
  if (depthState.exceeded) {
    return payload as T & { readonly $ids?: readonly string[] };
  }

  const hasDollarIdsKey = Object.keys(payload).some((k) => DOLLAR_IDS_KEY_RE.test(k));

  const table: string[] = [];
  const indexById = new Map<string, number>();
  for (const [id, count] of counts.entries()) {
    if (
      count >= minOccurrences
      && id.length >= minLength
      && table.length < MAX_WIRE_ID_TABLE_ENTRIES
      && textEncoder.encode(id).byteLength <= MAX_WIRE_ID_ENTRY_BYTES
    ) {
      indexById.set(id, table.length);
      table.push(id);
    }
  }

  if (table.length === 0 && !hasDollarIdsKey) {
    return payload as T & { readonly $ids?: readonly string[] };
  }

  const compactedRaw = compactNode(payload, indexById) as Record<string, unknown>;
  const compacted: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(compactedRaw)) {
    const outKey = DOLLAR_IDS_KEY_RE.test(key) ? `$${key}` : key;
    setOwnProperty(compacted, outKey, val);
  }
  compacted['$ids'] = table;
  return compacted as T & { readonly $ids?: readonly string[] };
}

/**
 * Losslessly expand a payload previously compacted by `compactWireIds`, enforcing table size,
 * entry byte length, and cumulative expanded-byte budgets to block decompression bombs,
 * while returning exact expansion byte delta for `StreamBudgetTracker` accounting.
 */
export function expandWireIdsWithStats<T>(payload: T, options?: ExpandWireIdsOptions): ExpandWireIdsResult<T> {
  if (!isPlainRecord(payload)) {
    return { value: payload, expanded: false, addedBytes: 0 };
  }
  if (!Object.prototype.hasOwnProperty.call(payload, '$ids')) {
    return { value: payload, expanded: false, addedBytes: 0 };
  }
  const rawTable = payload['$ids'];
  if (!Array.isArray(rawTable) || !rawTable.every((x): x is string => typeof x === 'string')) {
    return { value: payload, expanded: false, addedBytes: 0 };
  }
  const maxTableEntries = options?.maxTableEntries !== undefined && Number.isFinite(options.maxTableEntries) && options.maxTableEntries >= 0
    ? Math.trunc(options.maxTableEntries)
    : MAX_WIRE_ID_TABLE_ENTRIES;
  const maxEntryBytes = options?.maxEntryBytes !== undefined && Number.isFinite(options.maxEntryBytes) && options.maxEntryBytes >= 1
    ? Math.trunc(options.maxEntryBytes)
    : MAX_WIRE_ID_ENTRY_BYTES;
  const maxExpandedBytes = options?.maxExpandedBytes !== undefined && Number.isFinite(options.maxExpandedBytes) && options.maxExpandedBytes >= 1
    ? Math.trunc(options.maxExpandedBytes)
    : DEFAULT_MAX_WIRE_EXPANDED_BYTES;

  if (rawTable.length > maxTableEntries) {
    throw new Error(`Wire $ids table exceeds maximum entry count (${maxTableEntries})`);
  }
  const tableByteLengths: number[] = new Array<number>(rawTable.length);
  for (let i = 0; i < rawTable.length; i += 1) {
    const len = textEncoder.encode(rawTable[i]!).byteLength;
    if (len > maxEntryBytes) {
      throw new Error(`Wire $ids entry exceeds maximum byte length (${maxEntryBytes})`);
    }
    tableByteLengths[i] = len;
  }

  const budget: ExpandBudgetState = {
    maxExpandedBytes,
    totalExpandedBytes: 0,
    addedBytes: 0,
  };
  const rest: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(payload)) {
    if (key === '$ids') continue;
    setOwnProperty(rest, key, val);
  }
  const expandedRaw = expandNode(rest, rawTable, tableByteLengths, budget) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(expandedRaw)) {
    const outKey = key.startsWith('$$') && DOLLAR_IDS_KEY_RE.test(key) ? key.slice(1) : key;
    setOwnProperty(out, outKey, val);
  }
  return {
    value: out as T,
    expanded: true,
    addedBytes: budget.addedBytes,
  };
}

/**
 * Losslessly expand a payload previously compacted by `compactWireIds`,
 * resolving `$<index>` references from top-level `$ids` and stripping `$ids`.
 */
export function expandWireIds<T>(payload: T, options?: ExpandWireIdsOptions): T {
  return expandWireIdsWithStats(payload, options).value;
}
