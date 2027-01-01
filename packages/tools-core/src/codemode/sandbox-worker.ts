import type { QuickJSContext, QuickJSDeferredPromise, QuickJSHandle } from 'quickjs-emscripten-core';
import { firstChars, unrefTimer } from '@goodvibes/contracts';
import { fromScriptValue, parseJsonExactly, toScriptValue } from '@goodvibes/redaction';
import { createIsolatedQuickJsModule } from '../quickjs-module.ts';
import {
  captureQuickJsIntrinsics,
  FORBIDDEN_DUMP_KEYS,
  readQuickJsValue,
  toQuickJsValue,
  type QuickJsIntrinsics,
  type QuickJsReadOptions,
} from '../quickjs-values.ts';
import { textOfThrown } from '../script-texts.ts';
import { nameForModels, ownToolName } from '../tool-names.ts';
import { PrintedOutput } from './printed-output.ts';
import { WATCH_PROMISES } from './unnoticed-failures.ts';

/**
 * Isolated QuickJS-WASM Worker for `codemode` execution.
 *
 * Runs user code in a fresh QuickJS linear memory with:
 * - `SharedArrayBuffer` Atomics interrupt (`0=RUNNING`, `1=ABORTED`, `2=TIMEOUT`) + a deadline that waits for tool calls;
 * - Memory limit (16..1024 MiB) and 256 KiB stack cap;
 * - Tamper-resistant bootstrap locking `Promise.prototype.constructor` and `Promise[Symbol.species]`;
 * - Prototype-safe copies of values (`quickjs-values.ts`) without `__proto__`/`constructor`/`prototype`;
 * - Injected `tools.*` namespace proxies, BM25 `searchTools`, `describeTool`, `describeNamespace`,
 *   `console.*`, `text`, `image`, branch-scoped KV `store`/`load`/`listStoreKeys`, and `models.*`.
 */

export const CODEMODE_INTERRUPT_RUNNING = 0;
export const CODEMODE_INTERRUPT_ABORTED = 1;
export const CODEMODE_INTERRUPT_TIMEOUT = 2;

export const CODEMODE_MAX_IMAGES = 16;
export const CODEMODE_MAX_IMAGE_DATA_CHARS = 10 * 1024 * 1024;
export const CODEMODE_MAX_TOTAL_IMAGE_CHARS = 16 * 1024 * 1024;
export const CODEMODE_MAX_STORE_KEY_CHARS = 256;
export const CODEMODE_MAX_STORE_KEYS = 256;
export const CODEMODE_MAX_STORE_VALUE_BYTES = 512 * 1024;
export const CODEMODE_MAX_STORE_TOTAL_BYTES = 4 * 1024 * 1024;
export const CODEMODE_MAX_STORE_WRITES = 1_000;
export const CODEMODE_MAX_STORE_WRITTEN_BYTES = 8 * 1024 * 1024;
export const CODEMODE_JOBS_PER_POLL = 50;
/**
 * What `interruptBuf` has room for: how the script has to stop, what it printed and what its calls take that is still in memory,
 * and for how many milliseconds more it may run after its time seemed to be up.
 */
export const CODEMODE_INTERRUPT_BYTES = 16;
/** When the calls that aren't over yet take so much memory, in characters, the script makes the next one later. */
const MOST_IN_CALLS_CHARS = 64 * 1024 * 1024;
/** What a call takes besides its arguments. */
const CALL_CHARS = 1_000;

const IMAGE_KINDS = ['png', 'jpeg', 'gif', 'webp', 'bmp', 'tiff', 'heic', 'heif', 'avif', 'x-icon'] as const;
const ALLOWED_IMAGE_MIMES: ReadonlySet<string> = new Set(IMAGE_KINDS.map((kind) => `image/${kind}`));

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
  readonly images: readonly CodemodeImageOutput[];
  readonly storeUpdates: Readonly<Record<string, unknown>>;
  /** The script stored something and then failed, so that is not kept. */
  readonly hasStoreLost?: boolean | undefined;
  /** What of the printed or returned output isn't in it. */
  readonly missingOutput?: readonly string[] | undefined;
  /** Sentences that tell which entries were left out because of their names, of what is printed, returned, passed to a tool or stored. */
  readonly leftOut?: readonly string[] | undefined;
  /** What failed without the script noticing, such as a call that it didn't await: the first ones, and how many there are. */
  readonly unnoticed?: { readonly said: readonly string[]; readonly count: number } | undefined;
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
  /**
   * `ranMs` is how long the script has run when it makes the call, `size` how much memory the call takes, in characters.
   * The script gets the answers in the order in which these promises are settled, and does all it does with one before the next.
   */
  readonly callTool: (name: string, args: Record<string, unknown>, ranMs: number, size: number) => Promise<unknown>;
  /** Everything the script needs is there, and its time begins. */
  readonly onBegun?: (() => void) | undefined;
  /**
   * The script has run for as long as it may, by a clock that goes on while the computer sleeps. This stops it or gives it more
   * time, both through `interruptBuf`, and the script goes on until then. Without this it ends at once.
   */
  readonly onTimeUp?: ((ranMs: number) => void) | undefined;
  /** The script has done all it can with the answers it has got so far, and waits for the next one. */
  readonly onWaiting?: ((answersTaken: number) => void) | undefined;
  /** Gets what the script prints, in order and while it runs. */
  readonly onPrinted?: ((text: string) => void) | undefined;
  /** The thread with the script waits as long as `interruptBuf` counts too much that was printed and isn't stored yet. */
  readonly waitsForStorage?: boolean | undefined;
  /** It also waits as long as too much is counted for calls that aren't over yet. */
  readonly waitsForCalls?: boolean | undefined;
}

/** What a script can store, print, return or pass to a tool in one go. A small value that contains others many times can become very long. */
const WHOLE_VALUE_LIMITS = { maxStringChars: 10 * 1024 * 1024, maxTotalChars: 20 * 1024 * 1024, maxValues: 500_000 };
/** A text by itself is never longer than the memory the script may use. */
const ANY_LENGTH = { maxStringChars: Infinity, maxTotalChars: Infinity };
const MAX_MISSING_NOTES = 10;
const PRINTED = 'What was printed';
const RETURNED = 'The returned value';
const MAX_UNNOTICED_NOTES = 10;
const MAX_UNNOTICED_CHARS = 500;
const MAX_CALL_NAME_CHARS = 100;

interface SafeDumpQuickJSOptions extends Omit<QuickJsReadOptions, 'checkRunning'> {
  readonly checkStopped?: (() => boolean) | undefined;
}

function safeDumpQuickJS(ctx: QuickJSContext, handle: QuickJSHandle, opts: SafeDumpQuickJSOptions = {}): unknown {
  const { checkStopped, ...read } = opts;
  if (checkStopped?.()) return '[Interrupted]';
  try {
    return readQuickJsValue(ctx, handle, {
      ...read,
      checkRunning: () => {
        if (checkStopped?.()) throw new Error('codemode execution interrupted');
      },
    });
  } catch (err) {
    if (err instanceof WebAssembly.RuntimeError || (err instanceof Error && /out of bounds memory access/i.test(err.message))) {
      throw err;
    }
    opts.onMissing?.('a value that could not be read');
    return `[Unserializable: ${err instanceof Error ? err.message : String(err)}]`;
  }
}

const MAX_BM25_QUERY_CHARS = 2_048;
const MAX_BM25_TERMS = 32;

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

export async function executeCodemodeInQuickJS(params: CodemodeRunParams): Promise<CodemodeExecutionResult> {
  const quickjs = await createIsolatedQuickJsModule();
  const runtime = quickjs.newRuntime();
  const memMb = Math.max(16, Math.min(1024, Math.floor(params.maxMemoryMb || 256)));
  runtime.setMemoryLimit(memMb * 1024 * 1024);
  runtime.setMaxStackSize(256 * 1024);

  const interruptView = params.interruptBuf ? new Int32Array(params.interruptBuf) : undefined;
  let mayRunMs = Math.max(50, params.timeoutMs);
  let ranBeforeMs = 0;
  /** Since when the script runs, if it doesn't wait for something. Not by `Date.now`, which jumps when the computer's clock is set. */
  let runsSince: number | undefined;
  let hasAsked = false;
  const ranMs = (): number => ranBeforeMs + (runsSince === undefined ? 0 : performance.now() - runsSince);
  const isTimeUp = (): boolean => {
    if (runsSince === undefined || ranMs() < mayRunMs) return false;
    if (!interruptView || !params.onTimeUp) return true;
    if (!hasAsked) {
      hasAsked = true;
      params.onTimeUp(ranMs());
    }
    const moreMs = Atomics.exchange(interruptView, 3, 0);
    if (moreMs > 0) {
      hasAsked = false;
      mayRunMs = ranMs() + moreMs;
    }
    return false;
  };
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
    if (isTimeUp()) {
      timedOut = true;
      return true;
    }
    return false;
  };

  const printed = new PrintedOutput((text) => params.onPrinted?.(text), checkStopped, params.waitsForStorage ? interruptView : undefined);
  runtime.setInterruptHandler(() => {
    printed.sendDue();
    return checkStopped();
  });

  const ctx = runtime.newContext();
  const images: CodemodeImageOutput[] = [];
  let totalImageChars = 0;

  // Null-prototype branch-scoped KV store mirror with strict byte/count quotas
  const kvStore: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const storeUpdates: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  let storeTotalBytes = 0;
  let storeWrites = 0;
  let storeWrittenBytes = 0;
  for (const [k, v] of Object.entries(params.initialStore)) {
    if (FORBIDDEN_DUMP_KEYS.has(k)) continue;
    kvStore[k] = v;
    storeTotalBytes += Buffer.byteLength(JSON.stringify(kvStore[k]) ?? '', 'utf8');
  }

  /** For the calls whose answers the script hasn't got yet. */
  const pendingDeferreds = new Set<QuickJSDeferredPromise>();
  /** Each gives the script one that has arrived. */
  const answers: (() => void)[] = [];
  let answersTaken = 0;
  let onAnswer: (() => void) | undefined;
  let intrinsics: QuickJsIntrinsics | undefined;
  let unnoticedFailures: QuickJSHandle | undefined;

  const dumpQjs = (handle: QuickJSHandle): unknown => safeDumpQuickJS(ctx, handle, { intrinsics, checkStopped });
  const textOfError = (handle: QuickJSHandle): string => textOfThrown(ctx, handle, (part) => (
    ctx.typeof(part) === 'string' ? safeDumpQuickJS(ctx, part, { ...ANY_LENGTH, intrinsics, checkStopped }) : dumpQjs(part)
  ));

  /** The names of the entries that were left out because of them, by where they were. */
  const leftOut = new Map<string, Set<string>>();
  const noteLeftOut = (where: string) => (name: string): void => {
    const at = leftOut.has(where) || leftOut.size < MAX_MISSING_NOTES ? where : 'More that was passed on';
    leftOut.set(at, (leftOut.get(at) ?? new Set()).add(name));
  };

  /** A value to save or pass on, or what makes it impossible to take all of it. */
  const takeWhole = (handle: QuickJSHandle, where: string): { readonly value: unknown; readonly size: number; readonly missing?: string | undefined } => {
    let missing: string | undefined;
    let size = 0;
    const value = safeDumpQuickJS(ctx, handle, {
      ...WHOLE_VALUE_LIMITS,
      intrinsics,
      checkStopped,
      onMissing: (what) => { missing ??= what; },
      onLeftOut: noteLeftOut(where),
      onRead: (chars) => { size = chars; },
    });
    return { value, size, missing };
  };

  /** What the script waits for doesn't count as its time. */
  const pauseTime = (): (() => void) => {
    ranBeforeMs = ranMs();
    runsSince = undefined;
    return () => { runsSince = performance.now(); };
  };

  const waitForCalls = (inCalls: Int32Array): void => {
    let chars = Atomics.load(inCalls, 2);
    if (chars <= MOST_IN_CALLS_CHARS) return;
    printed.send();
    const goOn = pauseTime();
    for (; chars > MOST_IN_CALLS_CHARS && !checkStopped(); chars = Atomics.load(inCalls, 2)) Atomics.wait(inCalls, 2, chars, 50);
    goOn();
  };

  const toScript = (val: unknown): QuickJSHandle => {
    if (!intrinsics) throw new Error('codemode sandbox is not ready');
    return toQuickJsValue(ctx, val, intrinsics);
  };

  const missingOutput = new Set<string>();
  let missingWithoutNote = 0;
  let unnoticed: CodemodeExecutionResult['unnoticed'];
  const output = (): Pick<CodemodeExecutionResult, 'images' | 'missingOutput' | 'leftOut' | 'unnoticed'> => {
    const notes = [...missingOutput, ...(missingWithoutNote > 0 ? [`${missingWithoutNote} more values were not complete`] : [])];
    const names = [...leftOut].map(([where, all]) => (
      `${where} had entries that are left out because of their names: ${[...all].map((name) => `"${name}"`).join(', ')}.${where === PRINTED || where === RETURNED ? ' JSON.stringify shows them.' : ''}`
    ));
    return { images, ...(notes.length > 0 ? { missingOutput: notes } : {}), ...(names.length > 0 ? { leftOut: names } : {}), ...(unnoticed ? { unnoticed } : {}) };
  };

  const lookForUnnoticed = (): void => {
    const all = unnoticedFailures && ctx.callFunction(unnoticedFailures, ctx.undefined);
    if (!all) return;
    if (all.error) {
      all.error.dispose();
      return;
    }
    const part = <T>(of: QuickJSHandle, name: string | number, read: (handle: QuickJSHandle) => T): T => {
      const handle = ctx.getProp(of, name);
      try {
        return read(handle);
      } finally {
        handle.dispose();
      }
    };
    try {
      const count = part(all.value, 'length', (length) => ctx.getNumber(length));
      if (count === 0) return;
      const said = Array.from({ length: Math.min(count, MAX_UNNOTICED_NOTES) }, (_, i) => part(all.value, i, (one) => {
        const call = part(one, 'call', dumpQjs);
        const why = firstChars(part(one, 'error', textOfError), MAX_UNNOTICED_CHARS);
        return typeof call === 'string' ? `${firstChars(call, MAX_CALL_NAME_CHARS)}: ${why}` : why;
      }));
      unnoticed = { said, count };
    } finally {
      all.value.dispose();
    }
  };

  /** Something that is printed or returned. */
  const readOutput = (handle: QuickJSHandle, where: string): unknown =>
    safeDumpQuickJS(ctx, handle, {
      ...(ctx.typeof(handle) === 'string' ? ANY_LENGTH : WHOLE_VALUE_LIMITS),
      intrinsics,
      checkStopped,
      onMissing: (what) => {
        const note = `${where} contains ${what}`;
        if (missingOutput.has(note)) return;
        if (missingOutput.size < MAX_MISSING_NOTES) missingOutput.add(note);
        else missingWithoutNote += 1;
      },
      onLeftOut: noteLeftOut(where),
    });
  const readReturned = (handle: QuickJSHandle): unknown => readOutput(handle, RETURNED);

  const withoutStore = (): Pick<CodemodeExecutionResult, 'storeUpdates' | 'hasStoreLost'> => ({
    storeUpdates: Object.create(null) as Record<string, unknown>,
    ...(storeWrites > 0 ? { hasStoreLost: true } : {}),
  });

  const makeFailedResult = (error: string): CodemodeExecutionResult => ({
    ok: false,
    ...output(),
    ...withoutStore(),
    error,
  });

  const makeStoppedResult = (): CodemodeExecutionResult => ({
    ok: false,
    ...output(),
    ...withoutStore(),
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
      const msgH = ctx.newString(message.replaceAll('\0', '\ufffd'));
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
      return toScript(val);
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
    const lockRes = ctx.evalCode(WATCH_PROMISES, '<bootstrap>');
    if (lockRes.error) {
      const stoppedBeforeDump = checkStopped() || timedOut || aborted;
      let msg = '';
      try {
        if (!stoppedBeforeDump) {
          msg = textOfError(lockRes.error);
        }
      } finally {
        lockRes.error.dispose();
      }
      if (stoppedBeforeDump || checkStopped() || timedOut || aborted) {
        return makeStoppedResult();
      }
      throw new Error(`Bootstrap lock failed: ${msg}`);
    }
    unnoticedFailures = lockRes.value;
    if (checkStopped() || timedOut || aborted) {
      return makeStoppedResult();
    }

    try {
      intrinsics = captureQuickJsIntrinsics(ctx);
    } catch (err) {
      if (!checkStopped()) throw err;
    }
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
            msg = textOfError(detRes.error);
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
    const makeConsoleFn = (level: string): QuickJSHandle =>
      ctx.newFunction(level, (...args) => {
        if (hostCallbacksLocked || checkStopped()) return;
        if (level !== 'log') printed.print(`[${level}] `);
        for (const [i, arg] of args.entries()) {
          const value = readOutput(arg, PRINTED);
          if (checkStopped()) break;
          if (i > 0) printed.print(' ');
          printed.print(typeof value === 'string' ? value : (JSON.stringify(value) ?? 'undefined'));
        }
        printed.print('\n');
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

    const textFn = ctx.newFunction('text', (valHandle = ctx.undefined) => {
      if (hostCallbacksLocked || checkStopped()) return;
      const value = readOutput(valHandle, PRINTED);
      if (checkStopped()) return;
      printed.print(typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? 'undefined'));
      printed.print('\n');
    });
    try {
      ctx.setProp(ctx.global, 'text', textFn);
    } finally {
      textFn.dispose();
    }

    // With the length asked for beside it. A pattern of groups of four gives up on large pictures.
    const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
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
        intrinsics,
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
      const dataUrlMatch = /^data:(image\/[a-z-]+);base64,([\s\S]+)$/i.exec(rawData);
      if (dataUrlMatch) {
        mime = dataUrlMatch[1]!.toLowerCase();
        base64 = dataUrlMatch[2]!;
      } else if (!mime) {
        mime = 'image/png';
      }
      base64 = base64.replace(/\s+/g, '');
      if (!ALLOWED_IMAGE_MIMES.has(mime)) {
        return returnSafeError(`Unsupported image mimeType "${mime}" (allowed: ${IMAGE_KINDS.join(', ')})`);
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
      const { value: val, missing } = valHandle ? takeWhole(valHandle, 'What was stored') : { value: undefined };
      if (hostCallbacksLocked || checkStopped() || timedOut || aborted || hostOom) {
        return returnSafeError('codemode execution interrupted');
      }
      if (missing !== undefined) {
        return returnSafeError(`store("${key.slice(0, 40)}") saved nothing: the value contains ${missing}`);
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
        intrinsics,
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

    const ownNames = new Set(params.toolDescriptors.map((d) => d.name));
    /** The tool a script names, by its own name or the one the model has for it. */
    const namedTool = (name: string): string => (ownNames.has(name) ? name : ownToolName(name, ownNames));
    const describeToolFn = ctx.newFunction('describeTool', (nameHandle) => {
      if (hostCallbacksLocked || checkStopped()) return ctx.undefined;
      const name = namedTool(safeCoerceToString(dumpQjs(nameHandle)));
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
      const matches = params.toolDescriptors.filter((d) => [d.name, nameForModels(d.name)].some(
        (name) => name.startsWith(`${prefix}.`) || name.startsWith(`${prefix}:`) || name.startsWith(`${prefix}_`),
      ));
      return toQuickJSValueNoThrow(matches);
    });
    try {
      ctx.setProp(ctx.global, 'describeNamespace', describeNsFn);
    } finally {
      describeNsFn.dispose();
    }

    // 5. Host tool bridge (`__gv_call_tool(name, args)`) + `tools.*` & `models.*` proxies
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
    const callToolHostFn = ctx.newFunction('__gv_call_tool', (nameHandle, argsHandle, isTextHandle) => {
      if (hostCallbacksLocked || disposed || checkStopped() || timedOut || aborted || hostOom) {
        return rejectDeferredImmediate('codemode execution stopped');
      }
      const name = namedTool(safeCoerceToString(dumpQjs(nameHandle)));
      if (hostCallbacksLocked || disposed || checkStopped() || timedOut || aborted || hostOom) {
        return rejectDeferredImmediate('codemode execution stopped');
      }
      if (name === 'codemode') {
        return rejectDeferredImmediate('Recursive codemode invocation is forbidden.');
      }
      const { value: rawArgs, size: argsChars, missing } = argsHandle ? takeWhole(argsHandle, `What was passed to ${firstChars(name, MAX_CALL_NAME_CHARS)}`) : { value: {}, size: 0 };
      if (hostCallbacksLocked || disposed || checkStopped() || timedOut || aborted || hostOom) {
        return rejectDeferredImmediate('codemode execution stopped');
      }
      if (missing !== undefined) {
        return rejectDeferredImmediate(`${name.slice(0, 80)} was not called: its arguments contain ${missing}`);
      }
      const staysText = isTextHandle !== undefined && dumpQjs(isTextHandle) === true;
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
      pendingDeferreds.add(deferred);
      const settleReject = (err: unknown): void => {
        const msg = err instanceof Error ? err.message : String(err);
        const eh = newSafeError(msg);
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
      const settleResolve = (res: unknown): void => {
        let unwrapped = res;
        if (typeof res === 'string' && !staysText) {
          const trimmed = res.trim();
          if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
            try { unwrapped = parseJsonExactly(trimmed); } catch { /* keep string */ }
          }
        }
        try {
          const h = toScript(unwrapped);
          try {
            deferred.resolve(h);
          } finally {
            h.dispose();
          }
        } catch (err) {
          settleReject(err);
        }
      };
      const arrived = (give: () => void): void => {
        answers.push(() => {
          pendingDeferreds.delete(deferred);
          give();
        });
        onAnswer?.();
      };
      const size = CALL_CHARS + argsChars;
      const inCalls = params.waitsForCalls ? interruptView : undefined;
      if (inCalls) Atomics.add(inCalls, 2, size);
      const call = async (): Promise<unknown> => params.callTool(name, argsObj, ranMs(), size);
      void call().then(
        (res) => arrived(() => settleResolve(res)),
        (err: unknown) => arrived(() => settleReject(err)),
      );
      if (inCalls) waitForCalls(inCalls);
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
        const call = (name, args, isText) => {
          const answer = __gv_call_tool(name, args, isText);
          try {
            const first = Object.values(args).find((value) => typeof value === 'string' && value !== '');
            return __gv_own(answer, first === undefined ? name : name + ' ' + first.slice(0, 200));
          } catch {
            // No memory is left for it. The call is made all the same.
            return answer;
          }
        };
        const callerOf = (name) => Object.assign((args) => call(name, args || {}, false), { text: (args) => call(name, args || {}, true) });
        // A script that takes what a tool answered for text gets it as it is, when it is an object already.
        const { parse, stringify } = JSON;
        const isParsed = (given) => Array.isArray(given) || (typeof given === 'object' && given !== null && Object.getPrototypeOf(given) === Object.prototype);
        JSON.parse = (text, reviver) => (isParsed(text) ? (reviver ? parse(stringify(text), reviver) : text) : parse(text, reviver));
        const makeNsProxy = (prefix) => new Proxy(function() {}, {
          get(_t, prop) {
            if (typeof prop !== 'string') return undefined;
            const dotName = prefix ? prefix + '.' + prop : prop;
            const colonName = prefix ? prefix + ':' + prop : prop;
            if (knownNames.has(dotName)) {
              return callerOf(dotName);
            }
            if (knownNames.has(colonName)) {
              return callerOf(colonName);
            }
            const hasDotPrefix = [...knownNames].some((n) => n.startsWith(dotName + '.') || n.startsWith(dotName + ':'));
            if (hasDotPrefix) return makeNsProxy(dotName);
            const hasColonPrefix = [...knownNames].some((n) => n.startsWith(colonName + '.') || n.startsWith(colonName + ':'));
            if (hasColonPrefix) return makeNsProxy(colonName);
            return callerOf(dotName);
          },
          apply(_t, _thisArg, argList) {
            return call(prefix, argList[0] || {}, false);
          },
        });
        globalThis.tools = makeNsProxy('');
        globalThis.models = Object.freeze({
          classify: (prompt, labels) => call('codemode_classify', { prompt, labels }, false),
          generateImages: (prompt, opts) => call('codemode_generate_images', Object.assign({ prompt }, opts || {}), false),
        });
      })();
    `, '<tools-proxy>');
    if (proxyBootstrap.error) {
      const stoppedBeforeDump = checkStopped() || timedOut || aborted;
      let msg = '';
      try {
        if (!stoppedBeforeDump) {
          msg = textOfError(proxyBootstrap.error);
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

    // 6. Evaluate guest code and pump async microtasks / host tool promises until settled.
    // Its time begins only here: on a busy computer, what is loaded and set up for it can take longer than the script may.
    runsSince = performance.now();
    params.onBegun?.();
    const evalRes = ctx.evalCode(params.jsCode, '<codemode>');
    if (evalRes.error) {
      hostCallbacksLocked = true;
      const stoppedBeforeDump = checkStopped() || timedOut || aborted;
      let msg = '';
      try {
        if (!stoppedBeforeDump) {
          msg = textOfError(evalRes.error);
        }
      } finally {
        evalRes.error.dispose();
      }
      if (stoppedBeforeDump || checkStopped() || timedOut || aborted) {
        return makeStoppedResult();
      }
      return makeFailedResult(msg);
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
              let msg = '';
              try {
                if (!stoppedBeforeDump) {
                  msg = textOfError(job.error);
                }
              } finally {
                job.error.dispose();
              }
              if (stoppedBeforeDump || checkStopped() || timedOut || aborted) {
                return makeStoppedResult();
              }
              return makeFailedResult(msg);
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
        const give = answers.shift();
        if (give) {
          answersTaken += 1;
          give();
          continue;
        }
        if (pendingDeferreds.size === 0) break;
        printed.send();
        params.onWaiting?.(answersTaken);
        const goOn = pauseTime();
        let pollTimer: ReturnType<typeof setInterval> | undefined;
        try {
          await new Promise<void>((resolve) => {
            onAnswer = resolve;
            if (interruptView) {
              pollTimer = setInterval(() => {
                if (checkStopped()) resolve();
              }, 15);
              unrefTimer(pollTimer);
            }
          });
        } finally {
          onAnswer = undefined;
          if (pollTimer) clearInterval(pollTimer);
          goOn();
        }
        checkStopped();
      }

      if (hostOom || timedOut || aborted) {
        return makeStoppedResult();
      }
      lookForUnnoticed();

      const promiseState = ctx.getPromiseState(resultHandle);
      if (promiseState.type === 'pending') {
        return makeFailedResult('codemode execution ended with an unresolved pending Promise');
      }
      if (promiseState.type === 'rejected') {
        hostCallbacksLocked = true;
        const stoppedBeforeDump = checkStopped() || timedOut || aborted;
        let msg = '';
        try {
          if (!stoppedBeforeDump) {
            msg = textOfError(promiseState.error);
          }
        } finally {
          promiseState.error.dispose();
        }
        if (stoppedBeforeDump || checkStopped() || timedOut || aborted) {
          return makeStoppedResult();
        }
        return makeFailedResult(msg);
      }
      if (promiseState.type === 'fulfilled') {
        hostCallbacksLocked = true;
        const stoppedBeforeDump = checkStopped() || timedOut || aborted;
        let val: unknown;
        try {
          if (!stoppedBeforeDump) {
            val = readReturned(promiseState.value);
          }
        } finally {
          promiseState.value.dispose();
        }
        if (stoppedBeforeDump || checkStopped() || timedOut || aborted) {
          return makeStoppedResult();
        }
        return { ok: true, returnValue: val, ...output(), storeUpdates };
      }
      hostCallbacksLocked = true;
      const val = readReturned(resultHandle);
      if (checkStopped() || timedOut || aborted) {
        return makeStoppedResult();
      }
      return { ok: true, returnValue: val, ...output(), storeUpdates };
    } finally {
      if (!wasmFault) {
        try { resultHandle.dispose(); } catch { /* ignore */ }
      }
    }
  } catch (err) {
    wasmFault = true;
    const msg = err instanceof Error ? err.message : String(err);
    return makeFailedResult(hostOom || /out of bounds|memory/i.test(msg) ? 'codemode execution failed: out of memory' : msg);
  } finally {
    printed.send();
    disposed = true;
    // The sandbox has its memory to itself, which goes with it. When it ran out, QuickJS can't free what is in it one by one.
    if (!wasmFault && !hostOom) {
      for (const def of [...pendingDeferreds]) {
        try { def.dispose(); } catch { /* ignore */ }
      }
      pendingDeferreds.clear();
      try { intrinsics?.dispose(); } catch { /* ignore */ }
      try { unnoticedFailures?.dispose(); } catch { /* ignore */ }
      try { ctx.dispose(); } catch { /* ignore */ }
      try { runtime.dispose(); } catch { /* ignore */ }
    } else {
      pendingDeferreds.clear();
    }
  }
}

// Worker thread message bridge (when spawned via `new Worker(new URL('./sandbox-worker.ts', import.meta.url))`)
const rawWorkerPostMessage: unknown = Reflect.get(globalThis, 'postMessage');
const postToMain = typeof rawWorkerPostMessage === 'function'
  ? (rawWorkerPostMessage as (msg: unknown) => void).bind(globalThis)
  : undefined;
const workerPostMessage = postToMain && ((msg: unknown): void => postToMain(toScriptValue(msg)));
const isWorkerRuntime = typeof Bun !== 'undefined' && !Bun.isMainThread && workerPostMessage !== undefined;

if (isWorkerRuntime) {
  const pendingCalls = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let nextCallId = 1;

  Reflect.set(globalThis, 'onmessage', (ev: MessageEvent) => {
    const msg = fromScriptValue(ev.data) as
      | {
          type: 'run';
          jsCode: string;
          toolDescriptors: CodemodeToolDescriptor[];
          initialStore: Record<string, unknown>;
          timeoutMs: number;
          maxMemoryMb: number;
          interruptBuf: SharedArrayBuffer;
          isReplay: boolean;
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
        callTool: (name, args, ranMs, size) =>
          new Promise<unknown>((resolve, reject) => {
            const callId = nextCallId++;
            pendingCalls.set(callId, { resolve, reject });
            workerPostMessage({ type: 'tool-call', callId, name, args, ranMs, size });
          }),
        onBegun: () => workerPostMessage({ type: 'begun' }),
        onTimeUp: (ranMs) => workerPostMessage({ type: 'time-up', ranMs }),
        onPrinted: (text) => workerPostMessage({ type: 'printed', text }),
        waitsForStorage: true,
        // In a replay, a call can wait for one that the script makes later.
        ...(msg.isReplay
          ? { onWaiting: (answersTaken: number) => workerPostMessage({ type: 'waiting', answersTaken }) }
          : { waitsForCalls: true }),
      }).then(
        (result) => workerPostMessage({ type: 'done', result }),
        (err: unknown) =>
          workerPostMessage({
            type: 'done',
            result: {
              ok: false,
              images: [],
              storeUpdates: {},
              error: err instanceof Error ? err.message : String(err),
            } satisfies CodemodeExecutionResult,
          }),
      );
    }
  });
}
