import { newQuickJSWASMModuleFromVariant, type QuickJSContext, type QuickJSDeferredPromise, type QuickJSHandle } from 'quickjs-emscripten-core';
import RELEASE_SYNC from '@jitl/quickjs-wasmfile-release-sync';
import { unrefTimer } from '@goodvibes/contracts';

/**
 * Isolated QuickJS-WASM Worker for `codemode` execution,
 * lifted from `main@0793f5bee:platform/tools/codemode/sandbox-worker.ts`.
 *
 * Runs user code in a fresh QuickJS linear memory with:
 * - `SharedArrayBuffer` Atomics interrupt (`0=RUNNING`, `1=ABORTED`, `2=TIMEOUT`) + wall-clock deadline;
 * - Memory limit (16..1024 MiB) and 256 KiB stack cap;
 * - Tamper-resistant bootstrap locking `Promise.prototype.constructor` and `Promise[Symbol.species]`;
 * - Prototype-safe value marshaling (`safeDumpQuickJS`) stripping `__proto__`/`constructor`/`prototype`;
 * - Injected `tools.*` namespace proxies, BM25 `searchTools`, `describeTool`, `describeNamespace`,
 *   `console.*`, `text`, `image`, branch-scoped KV `store`/`load`/`listStoreKeys`, and `models.*`.
 */

export const CODEMODE_INTERRUPT_RUNNING = 0;
export const CODEMODE_INTERRUPT_ABORTED = 1;
export const CODEMODE_INTERRUPT_TIMEOUT = 2;

export const CODEMODE_MAX_CONSOLE_LINES = 2_000;
export const CODEMODE_MAX_TEXT_OUTPUTS = 500;
export const CODEMODE_MAX_BUFFERED_OUTPUT_CHARS = 4 * 1024 * 1024;
export const CODEMODE_MAX_IMAGES = 16;
export const CODEMODE_MAX_IMAGE_DATA_CHARS = 10 * 1024 * 1024;
export const CODEMODE_MAX_TOTAL_IMAGE_CHARS = 16 * 1024 * 1024;
export const CODEMODE_MAX_STORE_KEY_CHARS = 256;
export const CODEMODE_MAX_STORE_KEYS = 256;
export const CODEMODE_MAX_STORE_VALUE_BYTES = 512 * 1024;
export const CODEMODE_MAX_STORE_TOTAL_BYTES = 4 * 1024 * 1024;
export const CODEMODE_MAX_STORE_WRITES = 1_000;
export const CODEMODE_MAX_STORE_WRITTEN_BYTES = 8 * 1024 * 1024;
export const CODEMODE_MAX_ERROR_CHARS = 16_384;
export const CODEMODE_JOBS_PER_POLL = 50;
export const CODEMODE_MAX_CONCURRENT_TOOL_CALLS = 16;
export const CODEMODE_MAX_TOTAL_TOOL_CALLS = 256;

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const FORBIDDEN_DUMP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface CodemodeToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly schema: Record<string, unknown>;
  readonly exposure?: 'direct' | 'codemode' | undefined;
}

export interface CodemodeDeterministicOptions {
  readonly seed: number;
  readonly startTimeMs?: number | undefined;
}

export interface CodemodeImageOutput {
  readonly mimeType: string;
  readonly dataBase64: string;
}

export interface CodemodeExecutionResult {
  readonly ok: boolean;
  readonly returnValue?: unknown;
  readonly consoleLines: readonly string[];
  readonly textOutputs: readonly string[];
  readonly images: readonly CodemodeImageOutput[];
  readonly storeUpdates: Readonly<Record<string, unknown>>;
  readonly error?: string | undefined;
  readonly timedOut?: boolean | undefined;
  readonly aborted?: boolean | undefined;
}

export type CodemodeToolCaller = (name: string, args: Record<string, unknown>) => Promise<unknown>;

export interface CodemodeRunParams {
  readonly jsCode: string;
  readonly toolDescriptors: readonly CodemodeToolDescriptor[];
  readonly initialStore: Readonly<Record<string, unknown>>;
  readonly timeoutMs: number;
  readonly maxMemoryMb: number;
  readonly interruptBuf?: SharedArrayBuffer | undefined;
  readonly deterministic?: CodemodeDeterministicOptions | undefined;
  readonly callTool: CodemodeToolCaller;
}

const MAX_SAFE_DUMP_DEPTH = 32;
const MAX_SAFE_DUMP_NODES = 4_096;
const MAX_SAFE_DUMP_KEYS = 512;
const MAX_SAFE_DUMP_PROMISE_DEPTH = 8;
const MAX_SAFE_DUMP_STRING_CHARS = 2 * 1024 * 1024;
const MAX_SAFE_DUMP_TOTAL_CHARS = 4 * 1024 * 1024;
const MAX_SAFE_DUMP_KEY_CHARS = 4_096;

function formatDumpedError(dumped: unknown): string {
  if (dumped && typeof dumped === 'object' && typeof (dumped as Record<string, unknown>)['message'] === 'string') {
    return (dumped as Record<string, unknown>)['message'] as string;
  }
  if (typeof dumped === 'string') return dumped;
  if (dumped === undefined) return 'undefined';
  try {
    return JSON.stringify(dumped) ?? String(dumped);
  } catch {
    return String(dumped);
  }
}

function readQuickJsStringBounded(
  ctx: QuickJSContext,
  handle: QuickJSHandle,
  budget: { remaining: number; remainingChars: number },
  maxStringChars: number,
): string {
  const lenHandle = ctx.getProp(handle, 'length');
  let strLen = Number.NaN;
  try {
    if (ctx.typeof(lenHandle) === 'number') {
      strLen = ctx.getNumber(lenHandle);
    }
  } finally {
    lenHandle.dispose();
  }
  if (!Number.isFinite(strLen) || strLen < 0) {
    budget.remainingChars = Math.max(0, budget.remainingChars - 32);
    return '[UnserializableString]';
  }
  if (strLen > maxStringChars) {
    budget.remainingChars = Math.max(0, budget.remainingChars - 32);
    return `[StringTooLarge:${strLen}]`;
  }
  if (strLen > budget.remainingChars) {
    budget.remainingChars = 0;
    return '[MaxBytes]';
  }
  const raw = ctx.getString(handle);
  if (raw.length > maxStringChars) {
    budget.remainingChars = Math.max(0, budget.remainingChars - 32);
    return `[StringTooLarge:${raw.length}]`;
  }
  if (raw.length > budget.remainingChars) {
    budget.remainingChars = 0;
    return '[MaxBytes]';
  }
  budget.remainingChars -= raw.length;
  return raw;
}

function sanitizeValue(
  val: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
  budget = { remaining: MAX_SAFE_DUMP_NODES, remainingChars: MAX_SAFE_DUMP_TOTAL_CHARS },
): unknown {
  if (budget.remaining <= 0) return '[MaxNodes]';
  budget.remaining -= 1;
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') {
    if (val.length > budget.remainingChars) {
      budget.remainingChars = 0;
      return '[MaxBytes]';
    }
    budget.remainingChars -= val.length;
    return val;
  }
  if (typeof val === 'number' || typeof val === 'boolean') return val;
  if (typeof val === 'bigint') {
    const s = val.toString();
    if (s.length > budget.remainingChars) {
      budget.remainingChars = 0;
      return '[MaxBytes]';
    }
    budget.remainingChars -= s.length;
    return s;
  }
  if (typeof val !== 'object') return String(val);
  if (depth >= MAX_SAFE_DUMP_DEPTH) return '[MaxDepth]';
  if (seen.has(val)) return '[Circular]';
  seen.add(val);
  try {
    if (Array.isArray(val)) {
      const out: unknown[] = [];
      const len = Math.min(val.length, MAX_SAFE_DUMP_KEYS);
      for (let i = 0; i < len; i += 1) {
        if (budget.remaining <= 0) {
          out.push('[MaxNodes]');
          break;
        }
        out.push(sanitizeValue(val[i], depth + 1, seen, budget));
      }
      return out;
    }
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    let count = 0;
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (FORBIDDEN_DUMP_KEYS.has(k)) continue;
      if (count >= MAX_SAFE_DUMP_KEYS || budget.remaining <= 0) break;
      count += 1;
      out[k] = sanitizeValue(v, depth + 1, seen, budget);
    }
    return out;
  } finally {
    seen.delete(val);
  }
}

function ensureQuickJsUint32OutAttached(ctx: QuickJSContext): void {
  const rawOut: unknown = Reflect.get(ctx, 'uint32Out');
  const rawMod: unknown = Reflect.get(ctx, 'module');
  if (!rawOut || typeof rawOut !== 'object' || !rawMod || typeof rawMod !== 'object') return;
  if (Reflect.get(rawOut, 'alive') !== true) return;
  const rawVal: unknown = Reflect.get(rawOut, 'value');
  const rawHeap: unknown = Reflect.get(rawMod, 'HEAPU8');
  if (!rawVal || typeof rawVal !== 'object' || !(rawHeap instanceof Uint8Array)) return;
  const typedArray: unknown = Reflect.get(rawVal, 'typedArray');
  const ptr: unknown = Reflect.get(rawVal, 'ptr');
  if (!(typedArray instanceof Uint32Array) || typeof ptr !== 'number') return;
  if (typedArray.byteLength === 0 || typedArray.buffer !== rawHeap.buffer) {
    Reflect.set(rawVal, 'typedArray', new Uint32Array(rawHeap.buffer, ptr, 1));
  }
}

function isQuickJsArray(
  ctx: QuickJSContext,
  handle: QuickJSHandle,
  intrinsicIsArray?: QuickJSHandle,
): boolean {
  if (intrinsicIsArray && intrinsicIsArray.alive) {
    try {
      const call = ctx.callFunction(intrinsicIsArray, ctx.undefined, handle);
      if (call.error) {
        call.error.dispose();
        return false;
      }
      const result = ctx.sameValue(call.value, ctx.true);
      call.value.dispose();
      return result;
    } catch {
      return false;
    }
  }
  const arrCtor = ctx.getProp(ctx.global, 'Array');
  try {
    if (ctx.typeof(arrCtor) !== 'function') return false;
    const isArrayFn = ctx.getProp(arrCtor, 'isArray');
    try {
      if (ctx.typeof(isArrayFn) !== 'function') return false;
      const call = ctx.callFunction(isArrayFn, arrCtor, handle);
      if (call.error) {
        call.error.dispose();
        return false;
      }
      const result = ctx.sameValue(call.value, ctx.true);
      call.value.dispose();
      return result;
    } finally {
      isArrayFn.dispose();
    }
  } catch {
    return false;
  } finally {
    arrCtor.dispose();
  }
}

export interface SafeDumpQuickJSOptions {
  readonly intrinsicIsArray?: QuickJSHandle | undefined;
  readonly checkStopped?: (() => boolean) | undefined;
  readonly maxStringChars?: number | undefined;
  readonly maxTotalChars?: number | undefined;
}

function dumpHandleBounded(
  ctx: QuickJSContext,
  handle: QuickJSHandle,
  depth: number,
  ancestors: QuickJSHandle[],
  budget: { remaining: number; remainingChars: number },
  opts?: SafeDumpQuickJSOptions,
): unknown {
  if (opts?.checkStopped?.()) {
    throw new Error('codemode execution interrupted');
  }
  if (!handle.alive) return undefined;
  if (budget.remaining <= 0) return '[MaxNodes]';
  budget.remaining -= 1;
  const maxStringChars = opts?.maxStringChars ?? MAX_SAFE_DUMP_STRING_CHARS;

  // Unwrap settled/nested promises safely without tripping quickjs-emscripten-core double-dispose
  let current: QuickJSHandle = handle;
  let ownsCurrent = false;
  try {
    for (let pDepth = 0; pDepth < MAX_SAFE_DUMP_PROMISE_DEPTH; pDepth += 1) {
      if (opts?.checkStopped?.()) {
        throw new Error('codemode execution interrupted');
      }
      const pState = ctx.getPromiseState(current);
      if ('notAPromise' in pState && pState.notAPromise) break;
      if (pState.type === 'pending') return '[Promise <pending>]';
      if (pState.type === 'fulfilled') {
        if (ownsCurrent && current.alive) current.dispose();
        current = pState.value;
        ownsCurrent = true;
        continue;
      }
      if (pState.type === 'rejected') {
        if (ownsCurrent && current.alive) current.dispose();
        current = pState.error;
        ownsCurrent = true;
        continue;
      }
      break;
    }

    const kind = ctx.typeof(current);
    if (kind === 'unknown' || kind === 'undefined') return undefined;
    if (kind === 'boolean') return ctx.sameValue(current, ctx.true);
    if (kind === 'number') return ctx.getNumber(current);
    if (kind === 'string') return readQuickJsStringBounded(ctx, current, budget, maxStringChars);
    if (kind === 'bigint') {
      const s = ctx.getBigInt(current).toString();
      if (s.length > maxStringChars) return `[StringTooLarge:${s.length}]`;
      if (s.length > budget.remainingChars) {
        budget.remainingChars = 0;
        return '[MaxBytes]';
      }
      budget.remainingChars -= s.length;
      return s;
    }
    if (kind === 'function' || kind === 'symbol') return undefined;
    if (ctx.sameValue(current, ctx.null)) return null;
    if (depth >= MAX_MARSHAL_DEPTH_SAFE) return '[MaxDepth]';

    for (const anc of ancestors) {
      if (ctx.sameValue(anc, current)) return '[Circular]';
    }

    ancestors.push(current);
    try {
      if (isQuickJsArray(ctx, current, opts?.intrinsicIsArray)) {
        ensureQuickJsUint32OutAttached(ctx);
        const rawLen = ctx.getLength(current) ?? 0;
        const len = Math.min(rawLen, MAX_SAFE_DUMP_KEYS);
        const out: unknown[] = [];
        for (let i = 0; i < len; i += 1) {
          if (opts?.checkStopped?.()) {
            throw new Error('codemode execution interrupted');
          }
          if (budget.remaining <= 0) {
            out.push('[MaxNodes]');
            break;
          }
          const elem = ctx.getProp(current, i);
          try {
            out.push(dumpHandleBounded(ctx, elem, depth + 1, ancestors, budget, opts));
          } finally {
            elem.dispose();
          }
        }
        return out;
      }

      const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      ensureQuickJsUint32OutAttached(ctx);
      const namesRes = ctx.getOwnPropertyNames(current, { strings: true, numbersAsStrings: true, onlyEnumerable: true });
      let enumeratedCount = 0;
      if (namesRes.error) {
        namesRes.error.dispose();
        if (opts?.checkStopped?.()) {
          throw new Error('codemode execution interrupted');
        }
      } else {
        try {
          const keys = namesRes.value;
          const limit = Math.min(keys.length, MAX_SAFE_DUMP_KEYS);
          for (let i = 0; i < limit; i += 1) {
            if (opts?.checkStopped?.()) {
              throw new Error('codemode execution interrupted');
            }
            if (budget.remaining <= 0 || budget.remainingChars <= 0) break;
            const keyStr = readQuickJsStringBounded(ctx, keys[i]!, budget, Math.min(maxStringChars, MAX_SAFE_DUMP_KEY_CHARS));
            if (
              FORBIDDEN_DUMP_KEYS.has(keyStr)
              || keyStr.startsWith('[StringTooLarge:')
              || keyStr === '[MaxBytes]'
              || keyStr === '[UnserializableString]'
            ) continue;
            enumeratedCount += 1;
            const propVal = ctx.getProp(current, keyStr);
            try {
              out[keyStr] = dumpHandleBounded(ctx, propVal, depth + 1, ancestors, budget, opts);
            } finally {
              propVal.dispose();
            }
          }
        } finally {
          namesRes.dispose();
        }
      }

      // Preserve Error.name / Error.message (non-enumerable on JS Error instances)
      if (enumeratedCount === 0) {
        if (opts?.checkStopped?.()) {
          throw new Error('codemode execution interrupted');
        }
        const msgH = ctx.getProp(current, 'message');
        try {
          const nameH = ctx.getProp(current, 'name');
          try {
            const hasMsg = ctx.typeof(msgH) === 'string';
            const hasName = ctx.typeof(nameH) === 'string';
            if (hasMsg || hasName) {
              if (hasName) out['name'] = readQuickJsStringBounded(ctx, nameH, budget, Math.min(maxStringChars, 256));
              if (hasMsg) out['message'] = readQuickJsStringBounded(ctx, msgH, budget, Math.min(maxStringChars, CODEMODE_MAX_ERROR_CHARS));
            }
          } finally {
            nameH.dispose();
          }
        } finally {
          msgH.dispose();
        }
      }

      return out;
    } finally {
      ancestors.pop();
    }
  } finally {
    if (ownsCurrent && current.alive) current.dispose();
  }
}

const MAX_MARSHAL_DEPTH_SAFE = MAX_SAFE_DUMP_DEPTH;

export function safeDumpQuickJS(
  ctx: QuickJSContext,
  handle: QuickJSHandle,
  opts?: SafeDumpQuickJSOptions,
): unknown {
  if (opts?.checkStopped?.()) {
    return '[Interrupted]';
  }
  try {
    return dumpHandleBounded(
      ctx,
      handle,
      0,
      [],
      {
        remaining: MAX_SAFE_DUMP_NODES,
        remainingChars: opts?.maxTotalChars ?? MAX_SAFE_DUMP_TOTAL_CHARS,
      },
      opts,
    );
  } catch (err) {
    if (err instanceof WebAssembly.RuntimeError || (err instanceof Error && /out of bounds memory access/i.test(err.message))) {
      throw err;
    }
    return `[Unserializable: ${err instanceof Error ? err.message : String(err)}]`;
  }
}

function assertQuickJSAllocated(ctx: QuickJSContext, handle: QuickJSHandle): QuickJSHandle {
  if (ctx.typeof(handle) === 'unknown') {
    try { handle.dispose(); } catch { /* ignore */ }
    throw new Error('QuickJS allocation failed (out of memory)');
  }
  return handle;
}

export function toQuickJSValue(ctx: QuickJSContext, val: unknown, depth = 0, seen = new WeakSet<object>()): QuickJSHandle {
  if (val === undefined) return ctx.undefined;
  if (val === null) return ctx.null;
  if (typeof val === 'boolean') return val ? ctx.true : ctx.false;
  if (typeof val === 'number') return assertQuickJSAllocated(ctx, ctx.newNumber(Number.isFinite(val) ? val : 0));
  if (typeof val === 'string') return assertQuickJSAllocated(ctx, ctx.newString(val));
  if (typeof val === 'bigint') return assertQuickJSAllocated(ctx, ctx.newString(val.toString()));
  if (typeof val !== 'object' || depth >= 64) return assertQuickJSAllocated(ctx, ctx.newString(String(val)));
  if (seen.has(val)) return assertQuickJSAllocated(ctx, ctx.newString('[Circular]'));
  seen.add(val);
  try {
    if (Array.isArray(val)) {
      const arr = assertQuickJSAllocated(ctx, ctx.newArray());
      try {
        for (let i = 0; i < val.length; i += 1) {
          const elem = toQuickJSValue(ctx, val[i], depth + 1, seen);
          try {
            ctx.defineProp(arr, i, { value: elem, enumerable: true, configurable: true });
          } finally {
            elem.dispose();
          }
        }
        return arr;
      } catch (err) {
        arr.dispose();
        throw err;
      }
    }

    const obj = assertQuickJSAllocated(ctx, ctx.newObject());
    try {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        if (FORBIDDEN_DUMP_KEYS.has(k)) continue;
        const h = toQuickJSValue(ctx, v, depth + 1, seen);
        try {
          ctx.defineProp(obj, k, { value: h, enumerable: true, configurable: true });
        } finally {
          h.dispose();
        }
      }
      return obj;
    } catch (err) {
      obj.dispose();
      throw err;
    }
  } finally {
    seen.delete(val);
  }
}

const MAX_BM25_QUERY_CHARS = 2_048;
const MAX_BM25_TERMS = 32;
const CODEMODE_MAX_CONSOLE_ARGS = 64;

/**
 * BM25 (`k1=1.5`, `b=0.75`, `+3` substring boost) tool catalog search inside QuickJS codemode.
 */
export function bm25SearchTools(
  descriptors: readonly CodemodeToolDescriptor[],
  query: string,
  limit = 10,
  checkStopped?: () => boolean,
): CodemodeToolDescriptor[] {
  if (checkStopped?.()) return [];
  const maxLimit = Math.max(1, Math.min(50, Number.isFinite(limit) ? Math.floor(limit) : 10));
  const qLower = query.slice(0, MAX_BM25_QUERY_CHARS).trim().toLowerCase();
  if (!qLower) return descriptors.slice(0, maxLimit);
  const rawTerms = qLower.split(/[^a-z0-9_.-]+/).filter((t) => t.length > 0);
  const terms: string[] = [];
  const seenTerms = new Set<string>();
  for (const term of rawTerms) {
    if (seenTerms.has(term)) continue;
    seenTerms.add(term);
    terms.push(term);
    if (terms.length >= MAX_BM25_TERMS) break;
  }
  if (terms.length === 0) return descriptors.slice(0, maxLimit);

  const docs: Array<{
    readonly d: CodemodeToolDescriptor;
    readonly nameLower: string;
    readonly text: string;
    readonly len: number;
    readonly freq: Map<string, number>;
  }> = [];
  const dfByTerm = new Map<string, number>();
  let totalDocLen = 0;

  for (const d of descriptors) {
    if (checkStopped?.()) return [];
    const nameLower = d.name.toLowerCase();
    const text = `${nameLower} ${d.description} ${JSON.stringify(d.schema)}`.toLowerCase();
    const toks = text.split(/[^a-z0-9_.-]+/).filter((t) => t.length > 0);
    const freq = new Map<string, number>();
    for (const tok of toks) {
      if (seenTerms.has(tok)) {
        freq.set(tok, (freq.get(tok) ?? 0) + 1);
      }
    }
    for (const term of freq.keys()) {
      dfByTerm.set(term, (dfByTerm.get(term) ?? 0) + 1);
    }
    const len = Math.max(1, toks.length);
    totalDocLen += len;
    docs.push({ d, nameLower, text, len, freq });
  }

  const avgLen = totalDocLen / Math.max(1, docs.length);
  const N = docs.length;
  const k1 = 1.5;
  const b = 0.75;
  const idfByTerm = new Map<string, number>();
  for (const term of terms) {
    const df = dfByTerm.get(term) ?? 0;
    idfByTerm.set(term, Math.log((N - df + 0.5) / (df + 0.5) + 1));
  }

  const scored: Array<{ readonly d: CodemodeToolDescriptor; readonly score: number }> = [];
  for (const doc of docs) {
    if (checkStopped?.()) return [];
    let score = 0;
    for (const term of terms) {
      const idf = idfByTerm.get(term) ?? 0;
      const tf = doc.freq.get(term) ?? 0;
      if (tf > 0) {
        score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (doc.len / avgLen))));
      }
      if (doc.nameLower.includes(term) || doc.text.includes(term)) {
        score += 3;
      }
    }
    if (score > 0) {
      scored.push({ d: doc.d, score });
    }
  }

  scored.sort((a, b2) => b2.score - a.score);
  return scored.slice(0, maxLimit).map((s) => s.d);
}

/**
 * Instantiate a fresh QuickJS WASM module per script execution so every
 * untrusted execution gets isolated linear memory (preventing cross-execution
 * memory corruption or secret leakage if a guest triggers QuickJS OOM).
 */
async function createIsolatedQuickJSModule(): Promise<Awaited<ReturnType<typeof newQuickJSWASMModuleFromVariant>>> {
  return newQuickJSWASMModuleFromVariant(RELEASE_SYNC);
}

/**
 * Execute transpiled JS inside a fresh isolated QuickJS-WASM runtime with strict memory/stack/time caps.
 */
export async function executeCodemodeInQuickJS(params: CodemodeRunParams): Promise<CodemodeExecutionResult> {
  const quickjs = await createIsolatedQuickJSModule();
  const runtime = quickjs.newRuntime();
  const memMb = Math.max(16, Math.min(1024, Math.floor(params.maxMemoryMb || 256)));
  runtime.setMemoryLimit(memMb * 1024 * 1024);
  runtime.setMaxStackSize(256 * 1024);

  const interruptView = params.interruptBuf ? new Int32Array(params.interruptBuf) : undefined;
  const deadline = Date.now() + Math.max(50, params.timeoutMs);
  let timedOut = false;
  let aborted = false;
  let hostOom = false;
  let wasmFault = false;
  let disposed = false;

  const checkStopped = (): boolean => {
    if (hostOom) return true;
    if (interruptView) {
      const code = Atomics.load(interruptView, 0);
      if (code === CODEMODE_INTERRUPT_ABORTED) { aborted = true; return true; }
      if (code === CODEMODE_INTERRUPT_TIMEOUT) { timedOut = true; return true; }
    }
    if (Date.now() >= deadline) {
      timedOut = true;
      return true;
    }
    return false;
  };

  runtime.setInterruptHandler(checkStopped);

  const ctx = runtime.newContext();
  const consoleLines: string[] = [];
  const textOutputs: string[] = [];
  const images: CodemodeImageOutput[] = [];
  let bufferedChars = 0;
  let totalImageChars = 0;

  // Null-prototype branch-scoped KV store mirror with strict byte/count quotas
  const kvStore: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const storeUpdates: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  let storeTotalBytes = 0;
  let storeWrites = 0;
  let storeWrittenBytes = 0;
  for (const [k, v] of Object.entries(params.initialStore)) {
    if (FORBIDDEN_DUMP_KEYS.has(k)) continue;
    kvStore[k] = sanitizeValue(v);
    storeTotalBytes += Buffer.byteLength(JSON.stringify(kvStore[k]) ?? '', 'utf8');
  }

  const pendingHostPromises = new Set<Promise<void>>();
  const pendingDeferreds = new Set<QuickJSDeferredPromise>();
  let intrinsicIsArrayHandle: QuickJSHandle | undefined;
  let intrinsicPromiseThenHandle: QuickJSHandle | undefined;

  const dumpQjs = (handle: QuickJSHandle): unknown =>
    safeDumpQuickJS(ctx, handle, {
      intrinsicIsArray: intrinsicIsArrayHandle,
      checkStopped,
    });

  const makeStoppedResult = (): CodemodeExecutionResult => ({
    ok: false,
    consoleLines,
    textOutputs,
    images,
    storeUpdates: Object.create(null) as Record<string, unknown>,
    error: hostOom
      ? 'codemode execution failed: out of memory'
      : aborted
        ? 'codemode execution aborted'
        : `codemode execution timed out after ${params.timeoutMs}ms`,
    ...(timedOut && !hostOom ? { timedOut: true } : {}),
    ...(aborted && !hostOom ? { aborted: true } : {}),
  });

  /**
   * Allocate an Error inside QuickJS without triggering guest `Error.prototype.message`
   * accessors and without throwing across the C-to-host FFI boundary on OOM.
   */
  const newSafeError = (message: string): QuickJSHandle | null => {
    if (hostOom || disposed) return null;
    try {
      const errH = ctx.newError();
      if (ctx.typeof(errH) === 'unknown') {
        try { errH.dispose(); } catch { /* ignore */ }
        hostOom = true;
        return null;
      }
      const msgH = ctx.newString(message);
      if (ctx.typeof(msgH) === 'unknown') {
        try { msgH.dispose(); } catch { /* ignore */ }
        try { errH.dispose(); } catch { /* ignore */ }
        hostOom = true;
        return null;
      }
      try {
        ctx.defineProp(errH, 'message', {
          value: msgH,
          enumerable: false,
          configurable: true,
        });
      } finally {
        msgH.dispose();
      }
      return errH;
    } catch {
      hostOom = true;
      return null;
    }
  };

  const returnSafeError = (message: string): QuickJSHandle | { error: QuickJSHandle } => {
    const errH = newSafeError(message);
    if (!errH) return ctx.undefined;
    return { error: errH };
  };

  const toQuickJSValueNoThrow = (val: unknown): QuickJSHandle => {
    if (hostOom || disposed) return ctx.undefined;
    try {
      return toQuickJSValue(ctx, val);
    } catch {
      hostOom = true;
      return ctx.undefined;
    }
  };

  const newCheckedPromise = (): QuickJSDeferredPromise | null => {
    if (hostOom || disposed) return null;
    let deferred: QuickJSDeferredPromise;
    try {
      deferred = ctx.newPromise();
    } catch {
      hostOom = true;
      return null;
    }
    try {
      if (ctx.typeof(deferred.handle) === 'unknown') {
        // On OOM, QTS_NewPromiseCapability returns JS_EXCEPTION without initializing
        // resolveHandle/rejectHandle; only dispose the JS_EXCEPTION handle itself.
        try { if (deferred.handle.alive) deferred.handle.dispose(); } catch { /* ignore */ }
        hostOom = true;
        return null;
      }
      const rawResolve: unknown = Reflect.get(deferred, 'resolveHandle');
      const rawReject: unknown = Reflect.get(deferred, 'rejectHandle');
      if (
        !rawResolve || typeof rawResolve !== 'object'
        || !rawReject || typeof rawReject !== 'object'
        || ctx.typeof(rawResolve as QuickJSHandle) !== 'function'
        || ctx.typeof(rawReject as QuickJSHandle) !== 'function'
      ) {
        try { deferred.dispose(); } catch { /* ignore */ }
        hostOom = true;
        return null;
      }
      return deferred;
    } catch {
      hostOom = true;
      return null;
    }
  };

function safeCoerceToString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (typeof value === 'symbol') {
    return value.description ? `Symbol(${value.description})` : 'Symbol()';
  }
  try {
    return JSON.stringify(value) ?? '[object]';
  } catch {
    return '[object]';
  }
}

function safeCoerceToNumber(value: unknown, fallback: number): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return fallback;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

  try {
    let hostCallbacksLocked = false;
    if (checkStopped()) {
      return makeStoppedResult();
    }

    // 1. Tamper-resistant bootstrap: lock Promise intrinsics & capture genuine Array.isArray before guest runs
    const lockRes = ctx.evalCode(`
      Object.defineProperty(Promise.prototype, 'constructor', { value: Promise, writable: false, configurable: false });
      Object.defineProperty(Promise, Symbol.species, { value: Promise, writable: false, configurable: false });
      Object.defineProperty(Promise.prototype, 'then', { value: Promise.prototype.then, writable: false, configurable: false });
    `, '<bootstrap>');
    if (lockRes.error) {
      const stoppedBeforeDump = checkStopped() || timedOut || aborted;
      let msg = '';
      try {
        if (!stoppedBeforeDump) {
          msg = formatDumpedError(safeDumpQuickJS(ctx, lockRes.error));
        }
      } finally {
        lockRes.error.dispose();
      }
      if (stoppedBeforeDump || checkStopped() || timedOut || aborted) {
        return makeStoppedResult();
      }
      throw new Error(`Bootstrap lock failed: ${msg}`);
    }
    lockRes.value.dispose();
    if (checkStopped() || timedOut || aborted) {
      return makeStoppedResult();
    }

    const isArrRes = ctx.evalCode('Array.isArray', '<bootstrap-isArray>');
    if (isArrRes.error) {
      isArrRes.error.dispose();
      if (checkStopped() || timedOut || aborted) {
        return makeStoppedResult();
      }
      throw new Error('Bootstrap failed to capture intrinsic Array.isArray');
    }
    intrinsicIsArrayHandle = isArrRes.value;
    if (checkStopped() || timedOut || aborted) {
      return makeStoppedResult();
    }

    const thenRes = ctx.evalCode('Promise.prototype.then', '<bootstrap-promise-then>');
    if (thenRes.error) {
      thenRes.error.dispose();
      if (checkStopped() || timedOut || aborted) {
        return makeStoppedResult();
      }
      throw new Error('Bootstrap failed to capture intrinsic Promise.prototype.then');
    }
    intrinsicPromiseThenHandle = thenRes.value;
    if (checkStopped() || timedOut || aborted) {
      return makeStoppedResult();
    }

    // 1b. Optional deterministic execution mode (seeded mulberry32 PRNG, monotonic virtual clock, strip WeakRef/FinalizationRegistry)
    if (params.deterministic) {
      const seedUint32 = params.deterministic.seed >>> 0;
      const startTimeMs =
        params.deterministic.startTimeMs !== undefined && Number.isFinite(params.deterministic.startTimeMs)
          ? Math.trunc(params.deterministic.startTimeMs)
          : 0;
      const detRes = ctx.evalCode(
        `
        (() => {
          let __gv_prng_state = ${seedUint32} >>> 0;
          const __gv_mulberry32 = () => {
            __gv_prng_state = (__gv_prng_state + 0x6D2B79F5) | 0;
            let t = Math.imul(__gv_prng_state ^ (__gv_prng_state >>> 15), 1 | __gv_prng_state);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
          };
          Object.defineProperty(Math, 'random', {
            value: __gv_mulberry32,
            writable: false,
            enumerable: false,
            configurable: false,
          });

          const __OriginalDate = Date;
          let __gv_vclock = ${startTimeMs};
          const __gv_tick = () => {
            const current = __gv_vclock;
            __gv_vclock += 1;
            return current;
          };
          function DeterministicDate(...args) {
            if (!(this instanceof DeterministicDate)) {
              return new __OriginalDate(__gv_tick()).toUTCString();
            }
            if (args.length === 0) {
              return new __OriginalDate(__gv_tick());
            }
            if (args.length === 1) {
              return new __OriginalDate(args[0]);
            }
            return new __OriginalDate(
              args[0],
              args[1],
              args.length > 2 ? args[2] : 1,
              args.length > 3 ? args[3] : 0,
              args.length > 4 ? args[4] : 0,
              args.length > 5 ? args[5] : 0,
              args.length > 6 ? args[6] : 0,
            );
          }
          DeterministicDate.prototype = __OriginalDate.prototype;
          Object.setPrototypeOf(DeterministicDate, Function.prototype);
          Object.defineProperty(DeterministicDate, 'now', {
            value: __gv_tick,
            writable: false,
            enumerable: false,
            configurable: false,
          });
          Object.defineProperty(DeterministicDate, 'parse', {
            value: __OriginalDate.parse.bind(__OriginalDate),
            writable: false,
            enumerable: false,
            configurable: false,
          });
          Object.defineProperty(DeterministicDate, 'UTC', {
            value: __OriginalDate.UTC.bind(__OriginalDate),
            writable: false,
            enumerable: false,
            configurable: false,
          });
          Object.defineProperty(__OriginalDate.prototype, 'constructor', {
            value: DeterministicDate,
            writable: false,
            enumerable: false,
            configurable: false,
          });
          Object.defineProperty(globalThis, 'Date', {
            value: DeterministicDate,
            writable: false,
            enumerable: false,
            configurable: false,
          });

          try { delete globalThis.WeakRef; } catch {}
          try { delete globalThis.FinalizationRegistry; } catch {}
          if ('WeakRef' in globalThis) {
            try { Object.defineProperty(globalThis, 'WeakRef', { value: undefined, writable: false, configurable: false }); } catch {}
          }
          if ('FinalizationRegistry' in globalThis) {
            try { Object.defineProperty(globalThis, 'FinalizationRegistry', { value: undefined, writable: false, configurable: false }); } catch {}
          }
        })();
        `,
        '<bootstrap-deterministic>',
      );
      if (detRes.error) {
        const stoppedBeforeDump = checkStopped() || timedOut || aborted;
        let msg = '';
        try {
          if (!stoppedBeforeDump) {
            msg = formatDumpedError(safeDumpQuickJS(ctx, detRes.error));
          }
        } finally {
          detRes.error.dispose();
        }
        if (stoppedBeforeDump || checkStopped() || timedOut || aborted) {
          return makeStoppedResult();
        }
        throw new Error(`Deterministic bootstrap failed: ${msg}`);
      }
      detRes.value.dispose();
      if (checkStopped() || timedOut || aborted) {
        return makeStoppedResult();
      }
    }

    // 2. Host output functions (`console.*`, `text`, `image`)
    let consoleCalls = 0;
    let textCalls = 0;
    const makeConsoleFn = (level: string): QuickJSHandle =>
      ctx.newFunction(level, (...args) => {
        if (
          hostCallbacksLocked
          || checkStopped()
          || consoleLines.length >= CODEMODE_MAX_CONSOLE_LINES
          || consoleCalls >= CODEMODE_MAX_CONSOLE_LINES
          || bufferedChars >= CODEMODE_MAX_BUFFERED_OUTPUT_CHARS
        ) {
          return;
        }
        consoleCalls += 1;
        const prefix = level === 'log' ? '' : `[${level}] `;
        let remaining = CODEMODE_MAX_BUFFERED_OUTPUT_CHARS - bufferedChars - prefix.length;
        if (remaining <= 0) return;

        const argCount = Math.min(args.length, CODEMODE_MAX_CONSOLE_ARGS);
        const parts: string[] = [];
        for (let i = 0; i < argCount; i += 1) {
          if (checkStopped()) return;
          const sepCost = i > 0 ? 1 : 0;
          if (remaining <= sepCost) return;
          const argBudget = remaining - sepCost;
          const d = safeDumpQuickJS(ctx, args[i]!, {
            intrinsicIsArray: intrinsicIsArrayHandle,
            checkStopped,
            maxStringChars: Math.min(MAX_SAFE_DUMP_STRING_CHARS, argBudget),
            maxTotalChars: argBudget,
          });
          if (checkStopped()) return;
          const str = typeof d === 'string' ? d : (JSON.stringify(d) ?? 'undefined');
          if (str.length > argBudget) {
            return;
          }
          parts.push(str);
          remaining -= sepCost + str.length;
        }
        if (args.length > CODEMODE_MAX_CONSOLE_ARGS) {
          const suffix = ` [...+${args.length - CODEMODE_MAX_CONSOLE_ARGS} args]`;
          if (suffix.length <= remaining) {
            parts.push(suffix.trimStart());
          }
        }
        const line = `${prefix}${parts.join(' ')}`;
        if (bufferedChars + line.length <= CODEMODE_MAX_BUFFERED_OUTPUT_CHARS) {
          consoleLines.push(line);
          bufferedChars += line.length;
        }
      });
    const consoleObj = ctx.newObject();
    try {
      for (const lvl of ['log', 'info', 'warn', 'error']) {
        const fn = makeConsoleFn(lvl);
        try {
          ctx.setProp(consoleObj, lvl, fn);
        } finally {
          fn.dispose();
        }
      }
      ctx.setProp(ctx.global, 'console', consoleObj);
    } finally {
      consoleObj.dispose();
    }

    const textFn = ctx.newFunction('text', (valHandle) => {
      if (
        hostCallbacksLocked
        || checkStopped()
        || textOutputs.length >= CODEMODE_MAX_TEXT_OUTPUTS
        || textCalls >= CODEMODE_MAX_TEXT_OUTPUTS
        || bufferedChars >= CODEMODE_MAX_BUFFERED_OUTPUT_CHARS
      ) {
        return;
      }
      textCalls += 1;
      const remaining = CODEMODE_MAX_BUFFERED_OUTPUT_CHARS - bufferedChars;
      const d = safeDumpQuickJS(ctx, valHandle, {
        intrinsicIsArray: intrinsicIsArrayHandle,
        checkStopped,
        maxStringChars: Math.min(MAX_SAFE_DUMP_STRING_CHARS, remaining),
        maxTotalChars: remaining,
      });
      if (checkStopped()) return;
      const str = typeof d === 'string' ? d : (JSON.stringify(d, null, 2) ?? 'undefined');
      if (bufferedChars + str.length <= CODEMODE_MAX_BUFFERED_OUTPUT_CHARS) {
        textOutputs.push(str);
        bufferedChars += str.length;
      }
    });
    try {
      ctx.setProp(ctx.global, 'text', textFn);
    } finally {
      textFn.dispose();
    }

    const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
    const imageFn = ctx.newFunction('image', (dataHandle, mimeHandle) => {
      if (hostCallbacksLocked || checkStopped()) {
        return returnSafeError('codemode execution stopped');
      }
      if (images.length >= CODEMODE_MAX_IMAGES) {
        return returnSafeError(`codemode image cap exceeded (max ${CODEMODE_MAX_IMAGES})`);
      }
      if (!dataHandle || ctx.typeof(dataHandle) !== 'string') {
        return returnSafeError('image() requires a non-empty base64 string or data URL');
      }
      const dumpedData = safeDumpQuickJS(ctx, dataHandle, {
        intrinsicIsArray: intrinsicIsArrayHandle,
        checkStopped,
        maxStringChars: CODEMODE_MAX_IMAGE_DATA_CHARS + 64,
        maxTotalChars: CODEMODE_MAX_IMAGE_DATA_CHARS + 64,
      });
      if (typeof dumpedData !== 'string') {
        return returnSafeError('image() requires a valid base64 string or data URL');
      }
      const rawData = dumpedData.trim();
      let mime = '';
      if (mimeHandle && ctx.typeof(mimeHandle) !== 'undefined') {
        const dumpedMime = dumpQjs(mimeHandle);
        if (typeof dumpedMime === 'string') {
          mime = dumpedMime.trim().toLowerCase();
        } else if (dumpedMime !== null && dumpedMime !== undefined) {
          mime = safeCoerceToString(dumpedMime).trim().toLowerCase();
        }
      }
      let base64 = rawData;
      const dataUrlMatch = /^data:(image\/[a-z]+);base64,([\s\S]+)$/i.exec(rawData);
      if (dataUrlMatch) {
        mime = dataUrlMatch[1]!.toLowerCase();
        base64 = dataUrlMatch[2]!;
      } else if (!mime) {
        mime = 'image/png';
      }
      base64 = base64.replace(/\s+/g, '');
      if (!ALLOWED_IMAGE_MIMES.has(mime)) {
        return returnSafeError(`Unsupported image mimeType "${mime}" (allowed: png, jpeg, gif, webp)`);
      }
      if (base64.length === 0 || base64.length % 4 !== 0 || !BASE64_RE.test(base64)) {
        return returnSafeError('image() requires valid non-empty base64 image data');
      }
      if (base64.length > CODEMODE_MAX_IMAGE_DATA_CHARS || totalImageChars + base64.length > CODEMODE_MAX_TOTAL_IMAGE_CHARS) {
        return returnSafeError('codemode image payload exceeds byte budget');
      }
      images.push({ mimeType: mime, dataBase64: base64 });
      totalImageChars += base64.length;
      return ctx.undefined;
    });
    try {
      ctx.setProp(ctx.global, 'image', imageFn);
    } finally {
      imageFn.dispose();
    }

    // 3. Branch-scoped KV store (`store`, `load`, `listStoreKeys`)
    const storeFn = ctx.newFunction('store', (keyHandle, valHandle) => {
      if (hostCallbacksLocked || checkStopped()) {
        return returnSafeError('codemode execution stopped');
      }
      const key = safeCoerceToString(dumpQjs(keyHandle));
      if (!key || key.length > CODEMODE_MAX_STORE_KEY_CHARS || FORBIDDEN_DUMP_KEYS.has(key)) {
        return returnSafeError(`Invalid store key "${key.slice(0, 40)}"`);
      }
      if (storeWrites >= CODEMODE_MAX_STORE_WRITES) {
        return returnSafeError(`store write cap exceeded (${CODEMODE_MAX_STORE_WRITES})`);
      }
      const val = sanitizeValue(dumpQjs(valHandle));
      if (hostCallbacksLocked || checkStopped() || timedOut || aborted || hostOom) {
        return returnSafeError('codemode execution interrupted');
      }
      const encoded = JSON.stringify(val) ?? 'null';
      const bytes = Buffer.byteLength(encoded, 'utf8');
      if (bytes > CODEMODE_MAX_STORE_VALUE_BYTES) {
        return returnSafeError(`store value exceeds ${CODEMODE_MAX_STORE_VALUE_BYTES} bytes`);
      }
      const prevBytes = key in kvStore ? Buffer.byteLength(JSON.stringify(kvStore[key]) ?? '', 'utf8') : 0;
      const isNewKey = !(key in kvStore);
      if (isNewKey && Object.keys(kvStore).length >= CODEMODE_MAX_STORE_KEYS) {
        return returnSafeError(`store key count cap exceeded (${CODEMODE_MAX_STORE_KEYS})`);
      }
      if (storeTotalBytes - prevBytes + bytes > CODEMODE_MAX_STORE_TOTAL_BYTES) {
        return returnSafeError(`store total size cap exceeded (${CODEMODE_MAX_STORE_TOTAL_BYTES} bytes)`);
      }
      if (storeWrittenBytes + bytes > CODEMODE_MAX_STORE_WRITTEN_BYTES) {
        return returnSafeError(`store per-run write byte cap exceeded (${CODEMODE_MAX_STORE_WRITTEN_BYTES} bytes)`);
      }
      kvStore[key] = val;
      storeUpdates[key] = val;
      storeTotalBytes = storeTotalBytes - prevBytes + bytes;
      storeWrites += 1;
      storeWrittenBytes += bytes;
      return ctx.undefined;
    });
    try {
      ctx.setProp(ctx.global, 'store', storeFn);
    } finally {
      storeFn.dispose();
    }

    const loadFn = ctx.newFunction('load', (keyHandle) => {
      if (hostCallbacksLocked || checkStopped()) return ctx.undefined;
      const key = safeCoerceToString(dumpQjs(keyHandle));
      if (!key || FORBIDDEN_DUMP_KEYS.has(key) || !(key in kvStore)) return ctx.undefined;
      return toQuickJSValueNoThrow(kvStore[key]);
    });
    try {
      ctx.setProp(ctx.global, 'load', loadFn);
    } finally {
      loadFn.dispose();
    }

    const listKeysFn = ctx.newFunction('listStoreKeys', () => {
      if (hostCallbacksLocked || checkStopped()) return ctx.undefined;
      return toQuickJSValueNoThrow(Object.keys(kvStore));
    });
    try {
      ctx.setProp(ctx.global, 'listStoreKeys', listKeysFn);
    } finally {
      listKeysFn.dispose();
    }

    // 4. Discovery helpers (`ALL_TOOLS`, `searchTools`, `describeTool`, `describeNamespace`)
    const allToolsHandle = toQuickJSValueNoThrow(
      params.toolDescriptors.map((d) => ({ name: d.name, description: d.description })),
    );
    try {
      if (allToolsHandle !== ctx.undefined) {
        ctx.setProp(ctx.global, 'ALL_TOOLS', allToolsHandle);
      }
    } finally {
      if (allToolsHandle !== ctx.undefined) allToolsHandle.dispose();
    }
    if (checkStopped()) {
      return makeStoppedResult();
    }

    const searchToolsFn = ctx.newFunction('searchTools', (qHandle, limitHandle) => {
      if (hostCallbacksLocked || checkStopped()) return ctx.undefined;
      const dumpedQ = safeDumpQuickJS(ctx, qHandle, {
        intrinsicIsArray: intrinsicIsArrayHandle,
        checkStopped,
        maxStringChars: 32_768,
        maxTotalChars: 32_768,
      });
      if (hostCallbacksLocked || checkStopped()) return ctx.undefined;
      const q = typeof dumpedQ === 'string' && !dumpedQ.startsWith('[StringTooLarge:') && dumpedQ !== '[MaxBytes]' && dumpedQ !== '[UnserializableString]'
        ? dumpedQ
        : '';
      const lim = limitHandle ? safeCoerceToNumber(dumpQjs(limitHandle), 10) : 10;
      return toQuickJSValueNoThrow(bm25SearchTools(params.toolDescriptors, q, Number.isFinite(lim) ? lim : 10, checkStopped));
    });
    try {
      ctx.setProp(ctx.global, 'searchTools', searchToolsFn);
    } finally {
      searchToolsFn.dispose();
    }

    const describeToolFn = ctx.newFunction('describeTool', (nameHandle) => {
      if (hostCallbacksLocked || checkStopped()) return ctx.undefined;
      const name = safeCoerceToString(dumpQjs(nameHandle));
      const found = params.toolDescriptors.find((d) => d.name === name);
      return found ? toQuickJSValueNoThrow(found) : ctx.undefined;
    });
    try {
      ctx.setProp(ctx.global, 'describeTool', describeToolFn);
    } finally {
      describeToolFn.dispose();
    }

    const describeNsFn = ctx.newFunction('describeNamespace', (prefixHandle) => {
      if (hostCallbacksLocked || checkStopped()) return ctx.undefined;
      const prefix = safeCoerceToString(dumpQjs(prefixHandle));
      const matches = params.toolDescriptors.filter(
        (d) => d.name.startsWith(`${prefix}.`) || d.name.startsWith(`${prefix}:`) || d.name.startsWith(`${prefix}_`),
      );
      return toQuickJSValueNoThrow(matches);
    });
    try {
      ctx.setProp(ctx.global, 'describeNamespace', describeNsFn);
    } finally {
      describeNsFn.dispose();
    }

    // 5. Host tool bridge (`__gv_call_tool(name, args)`) + `tools.*` & `models.*` proxies
    let totalToolCalls = 0;
    const rejectDeferredImmediate = (message: string): QuickJSHandle => {
      const deferred = newCheckedPromise();
      if (!deferred) return ctx.undefined;
      const err = newSafeError(message);
      if (!err) {
        try { deferred.dispose(); } catch { /* ignore */ }
        return ctx.undefined;
      }
      try {
        deferred.reject(err);
      } catch {
        hostOom = true;
        try { deferred.dispose(); } catch { /* ignore */ }
        return ctx.undefined;
      } finally {
        err.dispose();
      }
      return deferred.handle;
    };
    const callToolHostFn = ctx.newFunction('__gv_call_tool', (nameHandle, argsHandle) => {
      if (hostCallbacksLocked || disposed || checkStopped() || timedOut || aborted || hostOom) {
        return rejectDeferredImmediate('codemode execution stopped');
      }
      const name = safeCoerceToString(dumpQjs(nameHandle));
      if (hostCallbacksLocked || disposed || checkStopped() || timedOut || aborted || hostOom) {
        return rejectDeferredImmediate('codemode execution stopped');
      }
      if (name === 'codemode') {
        return rejectDeferredImmediate('Recursive codemode invocation is forbidden.');
      }
      if (pendingHostPromises.size >= CODEMODE_MAX_CONCURRENT_TOOL_CALLS) {
        return rejectDeferredImmediate(`codemode concurrent tool call limit (${CODEMODE_MAX_CONCURRENT_TOOL_CALLS}) exceeded.`);
      }
      if (totalToolCalls >= CODEMODE_MAX_TOTAL_TOOL_CALLS) {
        return rejectDeferredImmediate(`codemode total tool call limit (${CODEMODE_MAX_TOTAL_TOOL_CALLS}) exceeded.`);
      }
      const rawArgs = argsHandle ? dumpQjs(argsHandle) : {};
      if (hostCallbacksLocked || disposed || checkStopped() || timedOut || aborted || hostOom) {
        return rejectDeferredImmediate('codemode execution stopped');
      }
      const argsObj: Record<string, unknown> =
        typeof rawArgs === 'object' && rawArgs !== null && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};
      // Allocate and validate the QuickJS deferred promise BEFORE incrementing counters or
      // dispatching side-effecting host tool calls so QuickJS OOM never fires host side effects.
      const deferred = newCheckedPromise();
      if (!deferred) {
        return ctx.undefined;
      }
      totalToolCalls += 1;
      pendingDeferreds.add(deferred);
      const settleReject = (err: unknown): void => {
        const msg = err instanceof Error ? err.message : String(err);
        const eh = newSafeError(msg.slice(0, CODEMODE_MAX_ERROR_CHARS));
        if (eh) {
          try {
            deferred.reject(eh);
          } catch {
            try { deferred.dispose(); } catch { /* disposed or OOM */ }
          } finally {
            eh.dispose();
          }
          return;
        }
        try {
          deferred.reject(ctx.undefined);
        } catch {
          try { deferred.dispose(); } catch { /* disposed or OOM */ }
        }
      };
      const p = Promise.resolve()
        .then(() => params.callTool(name, argsObj))
        .then((res) => {
          if (disposed || !pendingDeferreds.delete(deferred)) return;
          let unwrapped = res;
          if (typeof res === 'string') {
            const trimmed = res.trim();
            if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
              try { unwrapped = JSON.parse(trimmed); } catch { /* keep string */ }
            }
          }
          try {
            const h = toQuickJSValue(ctx, unwrapped);
            try {
              deferred.resolve(h);
            } finally {
              h.dispose();
            }
          } catch (err) {
            settleReject(err);
          }
        })
        .catch((err: unknown) => {
          if (disposed || !pendingDeferreds.delete(deferred)) return;
          settleReject(err);
        })
        .finally(() => {
          pendingHostPromises.delete(p);
        });
      pendingHostPromises.add(p);
      return deferred.handle;
    });
    try {
      ctx.setProp(ctx.global, '__gv_call_tool', callToolHostFn);
    } finally {
      callToolHostFn.dispose();
    }

    if (checkStopped() || timedOut || aborted) {
      return makeStoppedResult();
    }

    const toolNamesJson = JSON.stringify(params.toolDescriptors.map((d) => d.name));
    const proxyBootstrap = ctx.evalCode(`
      (() => {
        const knownNames = new Set(${toolNamesJson});
        const makeNsProxy = (prefix) => new Proxy(function() {}, {
          get(_t, prop) {
            if (typeof prop !== 'string') return undefined;
            const dotName = prefix ? prefix + '.' + prop : prop;
            const colonName = prefix ? prefix + ':' + prop : prop;
            if (knownNames.has(dotName)) {
              return (args) => __gv_call_tool(dotName, args || {});
            }
            if (knownNames.has(colonName)) {
              return (args) => __gv_call_tool(colonName, args || {});
            }
            const hasDotPrefix = [...knownNames].some((n) => n.startsWith(dotName + '.') || n.startsWith(dotName + ':'));
            if (hasDotPrefix) return makeNsProxy(dotName);
            const hasColonPrefix = [...knownNames].some((n) => n.startsWith(colonName + '.') || n.startsWith(colonName + ':'));
            if (hasColonPrefix) return makeNsProxy(colonName);
            return (args) => __gv_call_tool(dotName, args || {});
          },
          apply(_t, _thisArg, argList) {
            return __gv_call_tool(prefix, argList[0] || {});
          },
        });
        globalThis.tools = makeNsProxy('');
        globalThis.models = Object.freeze({
          classify: (prompt, labels) => __gv_call_tool('codemode_classify', { prompt, labels }),
          generateImages: (prompt, opts) => __gv_call_tool('codemode_generate_images', Object.assign({ prompt }, opts || {})),
        });
      })();
    `, '<tools-proxy>');
    if (proxyBootstrap.error) {
      const stoppedBeforeDump = checkStopped() || timedOut || aborted;
      let msg = '';
      try {
        if (!stoppedBeforeDump) {
          msg = formatDumpedError(safeDumpQuickJS(ctx, proxyBootstrap.error));
        }
      } finally {
        proxyBootstrap.error.dispose();
      }
      if (stoppedBeforeDump || checkStopped() || timedOut || aborted) {
        return makeStoppedResult();
      }
      throw new Error(`Proxy bootstrap failed: ${msg}`);
    }
    proxyBootstrap.value.dispose();
    if (checkStopped() || timedOut || aborted) {
      return makeStoppedResult();
    }

    // 6. Evaluate guest code and pump async microtasks / host tool promises until settled
    const evalRes = ctx.evalCode(params.jsCode, '<codemode>');
    if (evalRes.error) {
      hostCallbacksLocked = true;
      const stoppedBeforeDump = checkStopped() || timedOut || aborted;
      let dumped: unknown;
      try {
        if (!stoppedBeforeDump) {
          dumped = dumpQjs(evalRes.error);
        }
      } finally {
        evalRes.error.dispose();
      }
      if (stoppedBeforeDump || checkStopped() || timedOut || aborted) {
        return makeStoppedResult();
      }
      const errMsg = formatDumpedError(dumped);
      return {
        ok: false,
        consoleLines,
        textOutputs,
        images,
        storeUpdates: Object.create(null) as Record<string, unknown>,
        error: errMsg.slice(0, CODEMODE_MAX_ERROR_CHARS),
      };
    }

    const resultHandle = evalRes.value;
    const yieldToHostLoop = (): Promise<void> =>
      new Promise<void>((resolveYield) => {
        if (typeof setImmediate === 'function') {
          setImmediate(resolveYield);
        } else {
          const t = setTimeout(resolveYield, 0);
          unrefTimer(t);
        }
      });
    try {
      // Drain microtasks and await any bridged host tool calls with bounded step-by-step interrupt polling
      while (true) {
        while (runtime.hasPendingJob()) {
          if (checkStopped() || timedOut || aborted) break;
          let jobsInBatch = 0;
          while (jobsInBatch < CODEMODE_JOBS_PER_POLL && runtime.hasPendingJob()) {
            if (checkStopped() || timedOut || aborted) break;
            const job = runtime.executePendingJobs(1);
            if (job.error) {
              hostCallbacksLocked = true;
              const stoppedBeforeDump = checkStopped() || timedOut || aborted;
              let dumped: unknown;
              try {
                if (!stoppedBeforeDump) {
                  dumped = dumpQjs(job.error);
                }
              } finally {
                job.error.dispose();
              }
              if (stoppedBeforeDump || checkStopped() || timedOut || aborted) {
                return makeStoppedResult();
              }
              return {
                ok: false,
                consoleLines,
                textOutputs,
                images,
                storeUpdates: Object.create(null) as Record<string, unknown>,
                error: formatDumpedError(dumped).slice(0, CODEMODE_MAX_ERROR_CHARS),
              };
            }
            if (job.value === 0) break;
            jobsInBatch += 1;
          }
          if (checkStopped() || timedOut || aborted) break;
          if (runtime.hasPendingJob()) {
            await yieldToHostLoop();
            if (checkStopped() || timedOut || aborted) break;
          }
        }
        if (checkStopped() || timedOut || aborted) break;
        if (pendingHostPromises.size === 0) break;
        const remainingMs = Math.max(1, deadline - Date.now());
        let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
        let pollTimer: ReturnType<typeof setInterval> | undefined;
        try {
          await Promise.race([
            ...pendingHostPromises,
            new Promise<void>((resolveStop) => {
              deadlineTimer = setTimeout(() => {
                timedOut = true;
                resolveStop();
              }, remainingMs);
              unrefTimer(deadlineTimer);
              if (interruptView) {
                pollTimer = setInterval(() => {
                  if (checkStopped()) resolveStop();
                }, 15);
                unrefTimer(pollTimer);
              }
            }),
          ]);
        } finally {
          if (deadlineTimer) clearTimeout(deadlineTimer);
          if (pollTimer) clearInterval(pollTimer);
        }
        checkStopped();
      }

      if (hostOom || timedOut || aborted) {
        return makeStoppedResult();
      }

      const promiseState = ctx.getPromiseState(resultHandle);
      if (promiseState.type === 'pending') {
        return {
          ok: false,
          consoleLines,
          textOutputs,
          images,
          storeUpdates: Object.create(null) as Record<string, unknown>,
          error: 'codemode execution ended with an unresolved pending Promise',
        };
      }
      if (promiseState.type === 'rejected') {
        hostCallbacksLocked = true;
        const stoppedBeforeDump = checkStopped() || timedOut || aborted;
        let dumped: unknown;
        try {
          if (!stoppedBeforeDump) {
            dumped = dumpQjs(promiseState.error);
          }
        } finally {
          promiseState.error.dispose();
        }
        if (stoppedBeforeDump || checkStopped() || timedOut || aborted) {
          return makeStoppedResult();
        }
        const errMsg = formatDumpedError(dumped);
        return {
          ok: false,
          consoleLines,
          textOutputs,
          images,
          storeUpdates: Object.create(null) as Record<string, unknown>,
          error: errMsg.slice(0, CODEMODE_MAX_ERROR_CHARS),
        };
      }
      if (promiseState.type === 'fulfilled') {
        hostCallbacksLocked = true;
        const stoppedBeforeDump = checkStopped() || timedOut || aborted;
        let val: unknown;
        try {
          if (!stoppedBeforeDump) {
            val = dumpQjs(promiseState.value);
          }
        } finally {
          promiseState.value.dispose();
        }
        if (stoppedBeforeDump || checkStopped() || timedOut || aborted) {
          return makeStoppedResult();
        }
        return {
          ok: true,
          returnValue: val,
          consoleLines,
          textOutputs,
          images,
          storeUpdates,
        };
      }
      hostCallbacksLocked = true;
      const val = dumpQjs(resultHandle);
      if (checkStopped() || timedOut || aborted) {
        return makeStoppedResult();
      }
      return {
        ok: true,
        returnValue: val,
        consoleLines,
        textOutputs,
        images,
        storeUpdates,
      };
    } finally {
      if (!wasmFault) {
        try { resultHandle.dispose(); } catch { /* ignore */ }
      }
    }
  } catch (err) {
    wasmFault = true;
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      consoleLines,
      textOutputs,
      images,
      storeUpdates: Object.create(null) as Record<string, unknown>,
      error: hostOom || /out of bounds|memory/i.test(msg)
        ? 'codemode execution failed: out of memory'
        : msg.slice(0, CODEMODE_MAX_ERROR_CHARS),
    };
  } finally {
    disposed = true;
    if (!wasmFault) {
      for (const def of [...pendingDeferreds]) {
        try { def.dispose(); } catch { /* ignore */ }
      }
      pendingDeferreds.clear();
      try { if (intrinsicIsArrayHandle?.alive) intrinsicIsArrayHandle.dispose(); } catch { /* ignore */ }
      try { if (intrinsicPromiseThenHandle?.alive) intrinsicPromiseThenHandle.dispose(); } catch { /* ignore */ }
      try { ctx.dispose(); } catch { /* ignore */ }
      try { runtime.dispose(); } catch { /* ignore */ }
    } else {
      pendingDeferreds.clear();
    }
  }
}

// Worker thread message bridge (when spawned via `new Worker(new URL('./sandbox-worker.ts', import.meta.url))`)
const rawWorkerPostMessage: unknown = Reflect.get(globalThis, 'postMessage');
const workerPostMessage = typeof rawWorkerPostMessage === 'function'
  ? (rawWorkerPostMessage as (msg: unknown) => void).bind(globalThis)
  : undefined;
const isWorkerRuntime = typeof Bun !== 'undefined' && !Bun.isMainThread && workerPostMessage !== undefined;

if (isWorkerRuntime) {
  const pendingCalls = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let nextCallId = 1;

  Reflect.set(globalThis, 'onmessage', (ev: MessageEvent) => {
    const msg = ev.data as
      | {
          type: 'run';
          jsCode: string;
          toolDescriptors: CodemodeToolDescriptor[];
          initialStore: Record<string, unknown>;
          timeoutMs: number;
          maxMemoryMb: number;
          interruptBuf: SharedArrayBuffer;
          deterministic?: CodemodeDeterministicOptions | undefined;
        }
      | { type: 'tool-result'; callId: number; ok: boolean; value?: unknown; error?: string };

    if (msg.type === 'tool-result') {
      const p = pendingCalls.get(msg.callId);
      if (p) {
        pendingCalls.delete(msg.callId);
        if (msg.ok) p.resolve(msg.value);
        else p.reject(new Error(msg.error ?? 'Tool call failed'));
      }
      return;
    }

    if (msg.type === 'run') {
      void executeCodemodeInQuickJS({
        jsCode: msg.jsCode,
        toolDescriptors: msg.toolDescriptors,
        initialStore: msg.initialStore,
        timeoutMs: msg.timeoutMs,
        maxMemoryMb: msg.maxMemoryMb,
        interruptBuf: msg.interruptBuf,
        ...(msg.deterministic ? { deterministic: msg.deterministic } : {}),
        callTool: (name, args) =>
          new Promise<unknown>((resolve, reject) => {
            const callId = nextCallId++;
            pendingCalls.set(callId, { resolve, reject });
            workerPostMessage({ type: 'tool-call', callId, name, args });
          }),
      }).then(
        (result) => workerPostMessage({ type: 'done', result }),
        (err: unknown) =>
          workerPostMessage({
            type: 'done',
            result: {
              ok: false,
              consoleLines: [],
              textOutputs: [],
              images: [],
              storeUpdates: {},
              error: err instanceof Error ? err.message : String(err),
            } satisfies CodemodeExecutionResult,
          }),
      );
    }
  });
}
