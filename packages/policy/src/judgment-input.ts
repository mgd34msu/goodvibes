import { types as nodeTypes } from 'node:util';
import { JudgmentError, type EntryType, type JsonValue } from '@goodvibes/judgment';

/**
 * Judgment-input ownership & safety validation lifted from `main@0793f5bee:platform/gate/judgment-input.ts`.
 * Ensures every value sent to a System One / Jev decision model is a plain, bounded,
 * non-proxy, acyclic JSON value without hostile getters or prototype tricks.
 */

export const MAX_JUDGMENT_INPUT_DEPTH = 12;
export const MAX_JUDGMENT_INPUT_KEYS = 512;
export const MAX_JUDGMENT_INPUT_CHARS = 120_000;

export function judgmentInputProblem(
  value: unknown,
  options?: { readonly maxChars?: number | undefined; readonly maxDepth?: number | undefined },
): string | null {
  const maxDepth = options?.maxDepth ?? MAX_JUDGMENT_INPUT_DEPTH;
  const maxChars = options?.maxChars ?? MAX_JUDGMENT_INPUT_CHARS;
  const seen = new Set<object>();
  let totalKeys = 0;

  const inspect = (v: unknown, depth: number): string | null => {
    if (depth > maxDepth) return `Judgment input nesting exceeds depth limit (${maxDepth})`;
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return null;
    if (typeof v === 'number') {
      return Number.isFinite(v) ? null : 'Judgment input contains non-finite number';
    }
    if (typeof v === 'undefined' || typeof v === 'function' || typeof v === 'symbol' || typeof v === 'bigint') {
      return `Judgment input contains unsupported type (${typeof v})`;
    }
    if (typeof v !== 'object') return `Unsupported judgment input value`;
    if (nodeTypes.isProxy(v)) return 'Judgment input cannot contain a Proxy';
    if (seen.has(v)) return 'Judgment input contains circular reference';
    seen.add(v);
    try {
      if (Array.isArray(v)) {
        if (Object.getPrototypeOf(v) !== Array.prototype) {
          return 'Judgment input arrays must be plain Arrays';
        }
        const remaining = MAX_JUDGMENT_INPUT_KEYS - totalKeys;
        if (v.length > remaining) {
          return `Judgment input exceeds ${MAX_JUDGMENT_INPUT_KEYS} elements`;
        }
        const ownKeys = Reflect.ownKeys(v);
        if (ownKeys.length > remaining + 1) {
          return `Judgment input exceeds ${MAX_JUDGMENT_INPUT_KEYS} elements`;
        }
        for (const key of ownKeys) {
          if (typeof key !== 'string') {
            return 'Judgment input arrays cannot contain symbol keys';
          }
          if (key === 'length') continue;
          const idx = Number(key);
          if (!Number.isInteger(idx) || idx < 0 || idx >= v.length || String(idx) !== key) {
            return `Judgment input array contains non-index property "${key}"`;
          }
          const desc = Object.getOwnPropertyDescriptor(v, key);
          if (!desc || !('value' in desc) || desc.get !== undefined || desc.set !== undefined) {
            return `Judgment input array index "${key}" must be a data property (no getters)`;
          }
        }
        totalKeys += v.length;
        if (totalKeys > MAX_JUDGMENT_INPUT_KEYS) return `Judgment input exceeds ${MAX_JUDGMENT_INPUT_KEYS} elements`;
        for (let i = 0; i < v.length; i += 1) {
          const desc = Object.getOwnPropertyDescriptor(v, i);
          if (!desc) {
            return 'Judgment input arrays cannot contain sparse holes';
          }
          if (!('value' in desc) || desc.get !== undefined || desc.set !== undefined) {
            return `Judgment input array index "${i}" must be a data property (no getters)`;
          }
          const err = inspect(desc.value, depth + 1);
          if (err) return err;
        }
        return null;
      }

      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) {
        return 'Judgment input objects must be plain objects';
      }
      const remaining = MAX_JUDGMENT_INPUT_KEYS - totalKeys;
      const ownKeys = Reflect.ownKeys(v);
      if (ownKeys.length > remaining) {
        return `Judgment input exceeds ${MAX_JUDGMENT_INPUT_KEYS} keys`;
      }
      for (const key of ownKeys) {
        if (typeof key !== 'string') return 'Judgment input objects cannot contain symbol keys';
        const desc = Object.getOwnPropertyDescriptor(v, key);
        if (!desc || !('value' in desc) || desc.get !== undefined || desc.set !== undefined) {
          return `Judgment input property "${key}" must be a data property (no getters)`;
        }
        totalKeys += 1;
        if (totalKeys > MAX_JUDGMENT_INPUT_KEYS) return `Judgment input exceeds ${MAX_JUDGMENT_INPUT_KEYS} keys`;
        if (desc.value === undefined) continue;
        const err = inspect(desc.value, depth + 1);
        if (err) return err;
      }
      return null;
    } finally {
      seen.delete(v);
    }
  };

  const err = inspect(value, 0);
  if (err) return err;

  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return 'Judgment input could not be serialized to JSON';
  }
  if (serialized.length > maxChars) {
    return `Judgment input exceeds ${maxChars} character budget (${serialized.length} chars)`;
  }
  return null;
}

export function assertJudgmentInput(
  value: unknown,
  options?: { readonly maxChars?: number | undefined; readonly maxDepth?: number | undefined },
): void {
  const problem = judgmentInputProblem(value, options);
  if (problem) {
    throw new JudgmentError('invalid-request', problem);
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        deepFreeze(value[i]);
      }
    } else {
      for (const key of Object.keys(value as Record<string, unknown>)) {
        deepFreeze((value as Record<string, unknown>)[key]);
      }
    }
    Object.freeze(value);
  }
  return value;
}

/**
 * Snapshot a plain JSON value into an owned, frozen copy so callers cannot mutate it
 * asynchronously after judgment submission or approval grant.
 */
export function captureOwnedJson<T extends EntryType | JsonValue>(
  value: T,
  options?: { readonly maxChars?: number | undefined; readonly maxDepth?: number | undefined },
): T {
  assertJudgmentInput(value, options);
  return deepFreeze(JSON.parse(JSON.stringify(value)) as T);
}
