/**
 * Strings that stand under `id`, `*Id` or `*Ids` more than once in a message go over the wire once, in a table `$ids`,
 * and come back as they were.
 */

const textEncoder = new TextEncoder();

export interface CompactWireIdsOptions {
  /** Minimum number of times an ID string must appear to be interned (default 2). */
  readonly minOccurrences?: number | undefined;
  /** Minimum string length for an ID to be eligible for interning (default 1). */
  readonly minLength?: number | undefined;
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
/** Apps up to 4.4.0 take no more entries than this, and none that is longer. */
const MAX_WIRE_ID_TABLE_ENTRIES = 65_536;
const MAX_WIRE_ID_ENTRY_BYTES = 4_096;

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

function decodeInternedString(str: string, table: readonly string[]): string {
  if (!str.startsWith('$')) return str;
  if (str.startsWith('$$')) return str.slice(1);
  const match = ID_REF_TOKEN_RE.exec(str);
  return (match && table[Number.parseInt(match[1]!, 10)]) ?? str;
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

function expandNode(value: unknown, table: readonly string[], depth = 0): unknown {
  if (depth > MAX_WIRE_COMPACT_DEPTH) {
    throw new Error(`Wire payload exceeds maximum nesting depth (${MAX_WIRE_COMPACT_DEPTH})`);
  }
  if (Array.isArray(value)) {
    return value.map((item) => expandNode(item, table, depth + 1));
  }
  if (!isPlainRecord(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    if (isSingleIdKey(key) && typeof val === 'string') {
      setOwnProperty(out, key, decodeInternedString(val, table));
    } else if (isMultiIdKey(key) && Array.isArray(val)) {
      setOwnProperty(out, key, val.map((el) => (typeof el === 'string' ? decodeInternedString(el, table) : expandNode(el, table, depth + 2))));
    } else {
      setOwnProperty(out, key, expandNode(val, table, depth + 1));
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
 * Losslessly expand a payload previously compacted by `compactWireIds`, resolving `$<index>` references
 * from its top-level `$ids` and leaving that out. However often an entry is meant, it is the one string of
 * the table, so what comes out takes no more memory for it.
 */
export function expandWireIds<T>(payload: T): T {
  if (!isPlainRecord(payload) || !Object.prototype.hasOwnProperty.call(payload, '$ids')) return payload;
  const table = payload['$ids'];
  if (!Array.isArray(table) || !table.every((x): x is string => typeof x === 'string')) return payload;
  const rest: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(payload)) {
    if (key !== '$ids') setOwnProperty(rest, key, val);
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(expandNode(rest, table) as Record<string, unknown>)) {
    const outKey = key.startsWith('$$') && DOLLAR_IDS_KEY_RE.test(key) ? key.slice(1) : key;
    setOwnProperty(out, outKey, val);
  }
  return out as T;
}
