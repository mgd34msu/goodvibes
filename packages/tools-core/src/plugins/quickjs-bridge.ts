import variant from '@jitl/quickjs-wasmfile-release-sync';
import { unrefTimer } from '@goodvibes/contracts';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSWASMModule,
  type VmCallResult,
} from 'quickjs-emscripten-core';
import { PluginTierRefusalError } from './trust.ts';
import {
  LIMITED_PLUGIN_MEMORY_BYTES,
  LIMITED_PLUGIN_STACK_BYTES,
  LIMITED_PLUGIN_TIMEOUT_MS,
  MAX_PLUGIN_HOST_EXEC_TIMEOUT_MS,
  MAX_REFUSAL_REGISTRY_ENTRIES,
  MAX_UI_PROMPT_WAIT_MS,
  type LoadLimitedPluginOptions,
} from './validators.ts';

const MAX_MARSHAL_DEPTH = 32;
const MAX_SAFE_DUMP_NODES = 4_096;
const MAX_SAFE_DUMP_KEYS = 512;
const MAX_SAFE_DUMP_PROMISE_DEPTH = 8;
const MAX_SAFE_DUMP_STRING_CHARS = 2 * 1024 * 1024;
const MAX_SAFE_DUMP_TOTAL_CHARS = 4 * 1024 * 1024;
const MAX_SAFE_DUMP_KEY_CHARS = 4_096;

export const FORBIDDEN_DUMP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Instantiate a fresh QuickJS WASM module per plugin execution so every
 * untrusted/limited plugin gets isolated linear memory.
 */
function createIsolatedQuickJsModule(): Promise<QuickJSWASMModule> {
  return newQuickJSWASMModuleFromVariant(variant);
}

export function assertQuickJsAllocated(ctx: QuickJSContext, handle: QuickJSHandle): QuickJSHandle {
  if (ctx.typeof(handle) === 'unknown') {
    try { handle.dispose(); } catch { /* ignore */ }
    throw new Error('QuickJS allocation failed (out of memory)');
  }
  return handle;
}

export function toQuickJsValue(
  ctx: QuickJSContext,
  value: unknown,
  seen = new WeakSet<object>(),
  depth = 0,
): QuickJSHandle {
  if (depth > MAX_MARSHAL_DEPTH) return ctx.undefined;
  if (value === undefined) return ctx.undefined;
  if (value === null) return ctx.null;
  if (typeof value === 'boolean') return value ? ctx.true : ctx.false;
  if (typeof value === 'number') return assertQuickJsAllocated(ctx, ctx.newNumber(value));
  if (typeof value === 'string') return assertQuickJsAllocated(ctx, ctx.newString(value));
  if (typeof value !== 'object') return assertQuickJsAllocated(ctx, ctx.newString(String(value)));
  if (seen.has(value)) return ctx.undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const arr = assertQuickJsAllocated(ctx, ctx.newArray());
      try {
        for (let i = 0; i < value.length; i += 1) {
          const item = toQuickJsValue(ctx, value[i], seen, depth + 1);
          try {
            ctx.defineProp(arr, i, { value: item, enumerable: true, configurable: true });
          } finally {
            item.dispose();
          }
        }
        return arr;
      } catch (err) {
        arr.dispose();
        throw err;
      }
    }

    const obj = assertQuickJsAllocated(ctx, ctx.newObject());
    try {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const prop = toQuickJsValue(ctx, v, seen, depth + 1);
        try {
          ctx.defineProp(obj, k, { value: prop, enumerable: true, configurable: true });
        } finally {
          prop.dispose();
        }
      }
      return obj;
    } catch (err) {
      obj.dispose();
      throw err;
    }
  } finally {
    seen.delete(value);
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

interface SafeDumpVmOptions {
  readonly intrinsicIsArray?: QuickJSHandle | undefined;
  readonly checkInterrupted?: (() => boolean) | undefined;
  readonly maxStringChars?: number | undefined;
  readonly maxTotalChars?: number | undefined;
}

export function readVmStringLength(ctx: QuickJSContext, handle: QuickJSHandle): number {
  const lenHandle = ctx.getProp(handle, 'length');
  try {
    if (ctx.typeof(lenHandle) === 'number') {
      return ctx.getNumber(lenHandle);
    }
    return -1;
  } finally {
    lenHandle.dispose();
  }
}

function readVmStringBounded(
  ctx: QuickJSContext,
  handle: QuickJSHandle,
  budget: { remaining: number; remainingChars: number },
  maxStringChars: number,
): string {
  const strLen = readVmStringLength(ctx, handle);
  if (!Number.isFinite(strLen) || strLen < 0) {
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
  budget.remainingChars -= strLen;
  return ctx.getString(handle);
}

function dumpVmHandleBounded(
  ctx: QuickJSContext,
  handle: QuickJSHandle,
  depth: number,
  ancestors: QuickJSHandle[],
  budget: { remaining: number; remainingChars: number },
  opts?: SafeDumpVmOptions,
): unknown {
  if (opts?.checkInterrupted?.()) {
    throw new Error('Plugin execution timed out');
  }
  if (!handle.alive) return undefined;
  if (budget.remaining <= 0) return '[MaxNodes]';
  budget.remaining -= 1;
  const maxStringChars = opts?.maxStringChars ?? MAX_SAFE_DUMP_STRING_CHARS;

  let current: QuickJSHandle = handle;
  let ownsCurrent = false;
  try {
    for (let pDepth = 0; pDepth < MAX_SAFE_DUMP_PROMISE_DEPTH; pDepth += 1) {
      if (opts?.checkInterrupted?.()) {
        throw new Error('Plugin execution timed out');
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
    if (kind === 'string') return readVmStringBounded(ctx, current, budget, maxStringChars);
    if (kind === 'bigint') {
      const s = ctx.getBigInt(current).toString();
      if (s.length > maxStringChars) {
        budget.remainingChars = Math.max(0, budget.remainingChars - 32);
        return `[StringTooLarge:${s.length}]`;
      }
      if (s.length > budget.remainingChars) {
        budget.remainingChars = 0;
        return '[MaxBytes]';
      }
      budget.remainingChars -= s.length;
      return s;
    }
    if (kind === 'function' || kind === 'symbol') return undefined;
    if (ctx.sameValue(current, ctx.null)) return null;
    if (depth >= MAX_MARSHAL_DEPTH) return '[MaxDepth]';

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
          if (opts?.checkInterrupted?.()) {
            throw new Error('Plugin execution timed out');
          }
          if (budget.remaining <= 0) {
            out.push('[MaxNodes]');
            break;
          }
          const elem = ctx.getProp(current, i);
          try {
            out.push(dumpVmHandleBounded(ctx, elem, depth + 1, ancestors, budget, opts));
          } finally {
            elem.dispose();
          }
        }
        return out;
      }

      const out: Record<string, unknown> = {};
      ensureQuickJsUint32OutAttached(ctx);
      const namesRes = ctx.getOwnPropertyNames(current, { strings: true, numbersAsStrings: true, onlyEnumerable: true });
      let enumeratedCount = 0;
      if (namesRes.error) {
        namesRes.error.dispose();
        if (opts?.checkInterrupted?.()) {
          throw new Error('Plugin execution timed out');
        }
      } else {
        try {
          const keys = namesRes.value;
          const limit = Math.min(keys.length, MAX_SAFE_DUMP_KEYS);
          for (let i = 0; i < limit; i += 1) {
            if (opts?.checkInterrupted?.()) {
              throw new Error('Plugin execution timed out');
            }
            if (budget.remaining <= 0 || budget.remainingChars <= 0) break;
            const keyStr = readVmStringBounded(ctx, keys[i]!, budget, Math.min(maxStringChars, MAX_SAFE_DUMP_KEY_CHARS));
            if (FORBIDDEN_DUMP_KEYS.has(keyStr) || keyStr.startsWith('[StringTooLarge:') || keyStr === '[MaxBytes]') continue;
            enumeratedCount += 1;
            const propVal = ctx.getProp(current, keyStr);
            try {
              const dumpedVal = dumpVmHandleBounded(ctx, propVal, depth + 1, ancestors, budget, opts);
              Object.defineProperty(out, keyStr, {
                value: dumpedVal,
                enumerable: true,
                writable: true,
                configurable: true,
              });
            } finally {
              propVal.dispose();
            }
          }
        } finally {
          namesRes.dispose();
        }
      }

      if (enumeratedCount === 0) {
        if (opts?.checkInterrupted?.()) {
          throw new Error('Plugin execution timed out');
        }
        const msgH = ctx.getProp(current, 'message');
        try {
          const nameH = ctx.getProp(current, 'name');
          try {
            const hasMsg = ctx.typeof(msgH) === 'string';
            const hasName = ctx.typeof(nameH) === 'string';
            if (hasMsg || hasName) {
              if (hasName) out['name'] = readVmStringBounded(ctx, nameH, budget, Math.min(maxStringChars, 256));
              if (hasMsg) out['message'] = readVmStringBounded(ctx, msgH, budget, Math.min(maxStringChars, 16_384));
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

export function safeDumpVm(ctx: QuickJSContext, handle: QuickJSHandle, opts?: SafeDumpVmOptions): unknown {
  if (opts?.checkInterrupted?.()) {
    throw new Error('Plugin execution timed out');
  }
  try {
    const dumped = dumpVmHandleBounded(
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
    if (opts?.checkInterrupted?.()) {
      throw new Error('Plugin execution timed out');
    }
    return dumped;
  } catch (err) {
    if (
      err instanceof WebAssembly.RuntimeError
      || (err instanceof Error && /out of bounds memory access/i.test(err.message))
      || opts?.checkInterrupted?.()
    ) {
      throw err instanceof Error ? err : new Error(String(err));
    }
    return `[Unserializable: ${err instanceof Error ? err.message : String(err)}]`;
  }
}

export interface QuickJsVmSession {
  readonly ctx: QuickJSContext;
  readonly isDisposed: () => boolean;
  readonly isCpuQuarantined: () => boolean;
  readonly isHostOom: () => boolean;
  readonly getCpuQuarantineReason: () => string | undefined;
  readonly getActiveUiPromptWaits: () => number;
  readonly beginUiPromptWait: () => () => void;
  readonly getActiveHostIoWaits: () => number;
  readonly beginHostIoWait: () => () => void;
  readonly registerPendingDeferred: (deferred: QuickJSDeferredPromise, releaseWait?: () => void) => void;
  readonly hasPendingDeferred: (deferred: QuickJSDeferredPromise) => boolean;
  readonly deletePendingDeferred: (deferred: QuickJSDeferredPromise) => boolean;
  readonly markHostOom: () => void;
  readonly dumpVm: (handle: QuickJSHandle) => unknown;
  readonly newSafeError: (message: string) => QuickJSHandle | null;
  readonly returnSafeError: (message: string) => QuickJSHandle | { error: QuickJSHandle };
  readonly toQuickJsValueNoThrow: (value: unknown) => QuickJSHandle;
  readonly newCheckedPromise: () => QuickJSDeferredPromise | null;
  readonly stampRefusal: (err: PluginTierRefusalError) => QuickJSHandle | null;
  readonly returnStampedRefusal: (err: PluginTierRefusalError) => QuickJSHandle | { error: QuickJSHandle };
  readonly rejectPromiseWithError: (err: unknown) => QuickJSHandle;
  readonly retain: (h: QuickJSHandle) => QuickJSHandle;
  readonly release: (h: QuickJSHandle) => void;
  readonly runSettledVmStep: (step: () => void) => void;
  readonly isNonNullObject: (h: QuickJSHandle | undefined) => h is QuickJSHandle;
  readonly readTrimmedString: (h: QuickJSHandle | undefined) => string;
  readonly callVmFunction: (fnHandle: QuickJSHandle, args: readonly unknown[]) => Promise<unknown>;
  readonly callVmCommand: (
    fnHandle: QuickJSHandle,
    args: string,
    print: (line: string) => void,
    cmdCtx?: Readonly<Record<string, unknown>>,
  ) => Promise<unknown>;
  readonly attachFn: (
    target: QuickJSHandle,
    name: string,
    impl: (...fnArgs: QuickJSHandle[]) => QuickJSHandle | { error: QuickJSHandle } | void,
  ) => void;
  readonly runActivation: (
    wrappedCode: string,
    filename: string,
    apiObj: QuickJSHandle,
  ) => Promise<QuickJSHandle | undefined>;
  readonly dispose: () => void;
}

export async function createQuickJsVmSession(
  options: LoadLimitedPluginOptions,
  onDispose: (wasmFault: boolean) => void,
): Promise<QuickJsVmSession> {
  const qjs = await createIsolatedQuickJsModule();
  const runtime = qjs.newRuntime();
  runtime.setMemoryLimit(options.memoryBytes ?? LIMITED_PLUGIN_MEMORY_BYTES);
  runtime.setMaxStackSize(LIMITED_PLUGIN_STACK_BYTES);

  const timeoutMs = Math.max(1, options.timeoutMs ?? LIMITED_PLUGIN_TIMEOUT_MS);
  const cpuWindowMs = Math.max(60_000, timeoutMs * 6);
  const pluginWindowCpuBudgetMs = timeoutMs * 2;
  const detachedWindowCpuBudgetMs = timeoutMs;
  const maxUiPromptWaitMs = Math.max(
    1,
    Math.floor(options.uiPromptWaitTimeoutMs ?? MAX_UI_PROMPT_WAIT_MS),
  );
  const maxHostIoWaitMs = Math.max(timeoutMs, MAX_PLUGIN_HOST_EXEC_TIMEOUT_MS + 5_000);
  let disposed = false;
  let cpuQuarantined = false;
  let cpuQuarantineReason: string | undefined;
  let activeDeadline = 0;
  let deadlineTripped = false;
  let activeUiPromptWaits = 0;
  let activeHostIoWaits = 0;
  const waitStateListeners = new Set<() => void>();

  interface ActiveCpuBudget {
    readonly getRemainingMs: () => number;
    readonly onBurn: (burnedMs: number, tripped: boolean) => void;
  }
  const activeCpuBudgets = new Set<ActiveCpuBudget>();

  interface CpuBurnSample {
    readonly at: number;
    readonly ms: number;
  }
  const windowCpuEntries: CpuBurnSample[] = [];
  const detachedCpuEntries: CpuBurnSample[] = [];
  let windowCpuTotalMs = 0;
  let detachedCpuTotalMs = 0;

  const pruneCpuWindow = (now: number): void => {
    const cutoff = now - cpuWindowMs;
    while (windowCpuEntries.length > 0 && windowCpuEntries[0]!.at <= cutoff) {
      windowCpuTotalMs = Math.max(0, windowCpuTotalMs - windowCpuEntries.shift()!.ms);
    }
    while (detachedCpuEntries.length > 0 && detachedCpuEntries[0]!.at <= cutoff) {
      detachedCpuTotalMs = Math.max(0, detachedCpuTotalMs - detachedCpuEntries.shift()!.ms);
    }
  };

  const getRemainingWindowCpuMs = (now: number): number => {
    pruneCpuWindow(now);
    return Math.max(0, pluginWindowCpuBudgetMs - windowCpuTotalMs);
  };

  const getRemainingDetachedCpuMs = (now: number): number => {
    pruneCpuWindow(now);
    return Math.max(
      0,
      Math.min(detachedWindowCpuBudgetMs - detachedCpuTotalMs, pluginWindowCpuBudgetMs - windowCpuTotalMs),
    );
  };

  const recordCpuBurn = (now: number, ms: number, isDetached: boolean): void => {
    if (ms <= 0) return;
    pruneCpuWindow(now);
    windowCpuEntries.push({ at: now, ms });
    windowCpuTotalMs += ms;
    if (isDetached) {
      detachedCpuEntries.push({ at: now, ms });
      detachedCpuTotalMs += ms;
    }
  };

  const notifyWaitStateChanged = (): void => {
    for (const fn of [...waitStateListeners]) {
      try { fn(); } catch { /* ignore */ }
    }
  };

  let hostOom = false;
  let wasmFault = false;
  const externalInterruptView = options.interruptBuf ? new Int32Array(options.interruptBuf) : undefined;

  const isInterrupted = (): boolean => {
    if (disposed || cpuQuarantined || hostOom) return true;
    if (externalInterruptView && Atomics.load(externalInterruptView, 0) !== 0) {
      deadlineTripped = true;
      return true;
    }
    if (deadlineTripped) return true;
    if (activeDeadline > 0 && performance.now() >= activeDeadline) {
      deadlineTripped = true;
      return true;
    }
    return false;
  };

  runtime.setInterruptHandler(isInterrupted);

  const ctx = runtime.newContext();
  let intrinsicIsArrayHandle: QuickJSHandle | undefined;
  let intrinsicPromiseThenHandle: QuickJSHandle | undefined;
  const retainedHandles = new Set<QuickJSHandle>();
  const pendingDeferreds = new Map<QuickJSDeferredPromise, (() => void) | undefined>();
  const disposeRejectors = new Set<(err: Error) => void>();
  const refusalRegistry = new Map<string, PluginTierRefusalError>();
  let refusalSeq = 0;

  const dumpVm = (handle: QuickJSHandle): unknown =>
    safeDumpVm(ctx, handle, {
      intrinsicIsArray: intrinsicIsArrayHandle,
      checkInterrupted: isInterrupted,
    });

  // Tamper-resistant bootstrap: lock Promise intrinsics and capture genuine Array.isArray / Promise.prototype.then before guest runs
  {
    const prevD = activeDeadline;
    activeDeadline = performance.now() + timeoutMs;
    deadlineTripped = false;
    try {
      const lockRes = ctx.evalCode(
        `
        Object.defineProperty(globalThis, 'Promise', { value: Promise, writable: false, configurable: false });
        Object.defineProperty(Promise, 'resolve', { value: Promise.resolve, writable: false, configurable: false });
        Object.defineProperty(Promise.prototype, 'constructor', { value: Promise, writable: false, configurable: false });
        Object.defineProperty(Promise, Symbol.species, { value: Promise, writable: false, configurable: false });
        Object.defineProperty(Promise.prototype, 'then', { value: Promise.prototype.then, writable: false, configurable: false });
        `,
        '<bootstrap-lock>',
      );
      if (lockRes.error) {
        const msg = String(safeDumpVm(ctx, lockRes.error));
        lockRes.error.dispose();
        throw new Error(`Plugin sandbox bootstrap lock failed: ${msg}`);
      }
      lockRes.value.dispose();

      const isArrRes = ctx.evalCode('Array.isArray', '<bootstrap-isArray>');
      if (isArrRes.error) {
        isArrRes.error.dispose();
        throw new Error('Plugin sandbox bootstrap failed to capture Array.isArray');
      }
      intrinsicIsArrayHandle = isArrRes.value;

      const thenRes = ctx.evalCode('Promise.prototype.then', '<bootstrap-promise-then>');
      if (thenRes.error) {
        thenRes.error.dispose();
        throw new Error('Plugin sandbox bootstrap failed to capture Promise.prototype.then');
      }
      intrinsicPromiseThenHandle = thenRes.value;
    } catch (err) {
      if (intrinsicIsArrayHandle?.alive) intrinsicIsArrayHandle.dispose();
      if (intrinsicPromiseThenHandle?.alive) intrinsicPromiseThenHandle.dispose();
      ctx.dispose();
      runtime.dispose();
      throw err;
    } finally {
      activeDeadline = prevD;
    }
  }

  /**
   * Allocate an Error inside QuickJS with an own data `message` property via `defineProp`
   * so guest `Error.prototype.message` accessors can never intercept or strip error text,
   * and check allocation handles so OOM never throws across the C-to-host FFI boundary.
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

  const toQuickJsValueNoThrow = (value: unknown): QuickJSHandle => {
    if (hostOom || disposed) return ctx.undefined;
    try {
      return toQuickJsValue(ctx, value);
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

  const stampRefusal = (err: PluginTierRefusalError): QuickJSHandle | null => {
    const token = `[gv-tier-refusal:${++refusalSeq}]`;
    const boundedMsg = err.message.length > 512 ? `${err.message.slice(0, 509)}...` : err.message;
    const boundedCap = err.capability.length > 128 ? err.capability.slice(0, 128) : err.capability;
    const boundedErr =
      boundedMsg === err.message && boundedCap === err.capability
        ? err
        : new PluginTierRefusalError(boundedMsg, boundedCap, err.requiredTier);
    while (refusalRegistry.size >= MAX_REFUSAL_REGISTRY_ENTRIES) {
      const oldest = refusalRegistry.keys().next().value;
      if (oldest === undefined) break;
      refusalRegistry.delete(oldest);
    }
    refusalRegistry.set(token, boundedErr);
    return newSafeError(`${token} ${boundedErr.message}`);
  };

  const returnStampedRefusal = (err: PluginTierRefusalError): QuickJSHandle | { error: QuickJSHandle } => {
    const eh = stampRefusal(err);
    return eh ? { error: eh } : ctx.undefined;
  };

  const rethrowIfStamped = (err: unknown): never => {
    const msg = err instanceof Error ? err.message : String(err);
    const m = /\[gv-tier-refusal:\d+\]/.exec(msg);
    if (m) {
      const orig = refusalRegistry.get(m[0]);
      if (orig) {
        refusalRegistry.delete(m[0]);
        throw orig;
      }
    }
    throw err instanceof Error ? err : new Error(msg);
  };

  const retain = (h: QuickJSHandle): QuickJSHandle => {
    const dup = h.dup();
    retainedHandles.add(dup);
    return dup;
  };

  const release = (h: QuickJSHandle): void => {
    if (retainedHandles.delete(h)) {
      try { h.dispose(); } catch { /* already disposed */ }
    }
  };

  const cancelPendingDeferreds = (): void => {
    for (const [def, releaseWait] of [...pendingDeferreds.entries()]) {
      pendingDeferreds.delete(def);
      try { releaseWait?.(); } catch { /* ignore */ }
      try { def.dispose(); } catch { /* disposed or OOM */ }
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    activeUiPromptWaits = 0;
    activeHostIoWaits = 0;
    waitStateListeners.clear();
    activeCpuBudgets.clear();
    const disposeErr = new Error(cpuQuarantineReason ?? `Plugin "${options.pluginId}" disposed`);
    for (const reject of [...disposeRejectors]) {
      try { reject(disposeErr); } catch { /* ignore */ }
    }
    disposeRejectors.clear();
    refusalRegistry.clear();
    if (!wasmFault) {
      cancelPendingDeferreds();
      for (const h of [...retainedHandles]) {
        try { h.dispose(); } catch { /* ignore */ }
      }
      retainedHandles.clear();
      try { onDispose(false); } catch { /* ignore */ }
      try { if (intrinsicIsArrayHandle?.alive) intrinsicIsArrayHandle.dispose(); } catch { /* ignore */ }
      try { if (intrinsicPromiseThenHandle?.alive) intrinsicPromiseThenHandle.dispose(); } catch { /* ignore */ }
      try { ctx.dispose(); } catch { /* ignore */ }
      try { runtime.dispose(); } catch { /* ignore */ }
    } else {
      pendingDeferreds.clear();
      retainedHandles.clear();
      try { onDispose(true); } catch { /* ignore */ }
    }
  };

  const quarantineOnCpuExhaustion = (reason: string): void => {
    if (cpuQuarantined && disposed) return;
    cpuQuarantined = true;
    cpuQuarantineReason = reason;
    deadlineTripped = true;
    options.host?.log?.('error', reason);
    const err = new Error(reason);
    for (const reject of [...disposeRejectors]) {
      try { reject(err); } catch { /* ignore */ }
    }
    disposeRejectors.clear();
    cancelPendingDeferreds();
    dispose();
    try {
      options.host?.onQuarantined?.(reason);
    } catch {
      /* ignore host quarantine callback errors */
    }
  };

  const drainJobs = (): void => {
    if (disposed || cpuQuarantined) return;
    const prevDeadline = activeDeadline;
    const prevTripped = deadlineTripped;
    const armedHere = activeDeadline === 0;
    const isDetached = armedHere && activeCpuBudgets.size === 0;
    const drainStart = performance.now();
    let trippedDuringDrain = false;
    let executedAnyJob = false;
    if (armedHere) {
      let drainBudgetMs: number;
      if (isDetached) {
        drainBudgetMs = getRemainingDetachedCpuMs(drainStart);
      } else {
        let minActiveRemaining = Infinity;
        for (const budget of activeCpuBudgets) {
          minActiveRemaining = Math.min(minActiveRemaining, budget.getRemainingMs());
        }
        drainBudgetMs = Math.min(minActiveRemaining, getRemainingWindowCpuMs(drainStart));
      }
      if (drainBudgetMs <= 0) {
        trippedDuringDrain = true;
      } else {
        deadlineTripped = false;
        activeDeadline = drainStart + drainBudgetMs;
      }
    }
    try {
      if (!trippedDuringDrain) {
        while (true) {
          if (isInterrupted()) {
            trippedDuringDrain = true;
            break;
          }
          const res = runtime.executePendingJobs(32);
          if (res.error) {
            executedAnyJob = true;
            if (isInterrupted()) trippedDuringDrain = true;
            res.error.dispose();
            break;
          }
          if (res.value === 0) break;
          executedAnyJob = true;
        }
      }
    } finally {
      const endNow = performance.now();
      const rawBurnedMs = Math.max(0, endNow - drainStart);
      const burnedMs = armedHere ? Math.max(executedAnyJob ? 0.05 : 0, rawBurnedMs) : 0;
      if (prevDeadline > 0 && prevTripped) {
        deadlineTripped = true;
      }
      activeDeadline = prevDeadline;
      if (armedHere) {
        recordCpuBurn(endNow, burnedMs, isDetached);
        if (activeCpuBudgets.size > 0) {
          for (const budget of [...activeCpuBudgets]) {
            try { budget.onBurn(burnedMs, trippedDuringDrain); } catch { /* ignore */ }
          }
        }
        if (isDetached) {
          if (trippedDuringDrain || getRemainingDetachedCpuMs(endNow) <= 0 || getRemainingWindowCpuMs(endNow) <= 0) {
            quarantineOnCpuExhaustion(
              `Plugin "${options.pluginId}" exceeded detached CPU execution budget (${timeoutMs}ms)`,
            );
          }
        } else if (trippedDuringDrain || getRemainingWindowCpuMs(endNow) <= 0) {
          quarantineOnCpuExhaustion(`Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`);
        }
      }
    }
  };

  /**
   * Arm the QuickJS interrupt deadline and CPU accounting around ANY async settlement step
   * (`toQuickJsValue`, `ctx.newError`/`stampRefusal`, `deferred.resolve`/`reject`, and `drainJobs`)
   * so guest prototype setters/getters/thenables can NEVER spin with an unarmed interrupt handler.
   */
  const runSettledVmStep = (step: () => void): void => {
    if (disposed || cpuQuarantined) return;
    const prevDeadline = activeDeadline;
    const prevTripped = deadlineTripped;
    const armedHere = activeDeadline === 0;
    const isDetached = armedHere && activeCpuBudgets.size === 0;
    const stepStart = performance.now();
    let tripped = false;
    if (armedHere) {
      let budgetMs: number;
      if (isDetached) {
        budgetMs = getRemainingDetachedCpuMs(stepStart);
      } else {
        let minActiveRemaining = Infinity;
        for (const budget of activeCpuBudgets) {
          minActiveRemaining = Math.min(minActiveRemaining, budget.getRemainingMs());
        }
        budgetMs = Math.min(minActiveRemaining, getRemainingWindowCpuMs(stepStart));
      }
      if (budgetMs <= 0) {
        tripped = true;
      } else {
        deadlineTripped = false;
        activeDeadline = stepStart + budgetMs;
      }
    }
    try {
      if (!tripped) {
        step();
        if (isInterrupted()) {
          tripped = true;
        } else {
          drainJobs();
          if (isInterrupted()) {
            tripped = true;
          }
        }
      }
    } catch {
      if (isInterrupted()) {
        tripped = true;
      }
    } finally {
      const endNow = performance.now();
      const burnedMs = armedHere ? Math.max(0.05, Math.max(0, endNow - stepStart)) : 0;
      if (prevDeadline > 0 && prevTripped) {
        deadlineTripped = true;
      }
      activeDeadline = prevDeadline;
      if (armedHere) {
        recordCpuBurn(endNow, burnedMs, isDetached);
        if (activeCpuBudgets.size > 0) {
          for (const budget of [...activeCpuBudgets]) {
            try { budget.onBurn(burnedMs, tripped); } catch { /* ignore */ }
          }
        }
        if (isDetached) {
          if (tripped || getRemainingDetachedCpuMs(endNow) <= 0 || getRemainingWindowCpuMs(endNow) <= 0) {
            quarantineOnCpuExhaustion(
              `Plugin "${options.pluginId}" exceeded detached CPU execution budget (${timeoutMs}ms)`,
            );
          }
        } else if (tripped || getRemainingWindowCpuMs(endNow) <= 0) {
          quarantineOnCpuExhaustion(`Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`);
        }
      }
    }
  };

  const attachIntrinsicPromiseResolution = (
    promiseHandle: QuickJSHandle,
    isCancelled: () => boolean,
  ): Promise<VmCallResult<QuickJSHandle>> => {
    if (!intrinsicPromiseThenHandle || !intrinsicPromiseThenHandle.alive) {
      throw new Error(`Plugin "${options.pluginId}" intrinsic Promise.prototype.then handle is unavailable`);
    }
    return new Promise((resolvePromise) => {
      let settled = false;
      let onFulfilled: QuickJSHandle | undefined;
      let onRejected: QuickJSHandle | undefined;
      try {
        onFulfilled = assertQuickJsAllocated(
          ctx,
          ctx.newFunction('__gv_on_fulfilled', (resHandle) => {
            if (settled || disposed || isCancelled()) {
              settled = true;
              return ctx.undefined;
            }
            settled = true;
            const safeVal = resHandle && resHandle.alive && resHandle !== ctx.undefined ? retain(resHandle) : ctx.undefined;
            resolvePromise({ value: safeVal });
            return ctx.undefined;
          }),
        );
        onRejected = assertQuickJsAllocated(
          ctx,
          ctx.newFunction('__gv_on_rejected', (errHandle) => {
            if (settled || disposed || isCancelled()) {
              settled = true;
              return ctx.undefined;
            }
            settled = true;
            const safeErr = errHandle && errHandle.alive && errHandle !== ctx.undefined ? retain(errHandle) : ctx.undefined;
            resolvePromise({ error: safeErr });
            return ctx.undefined;
          }),
        );
        const attachRes = ctx.callFunction(intrinsicPromiseThenHandle, promiseHandle, onFulfilled, onRejected);
        if (attachRes.error) {
          settled = true;
          if (attachRes.error !== ctx.undefined && attachRes.error.alive) {
            retainedHandles.add(attachRes.error);
          }
          resolvePromise({ error: attachRes.error });
        } else {
          attachRes.value.dispose();
        }
      } finally {
        if (onFulfilled?.alive) onFulfilled.dispose();
        if (onRejected?.alive) onRejected.dispose();
      }
    });
  };

  const unwrapVmHandle = async (
    valHandle: QuickJSHandle,
    deadline = performance.now() + timeoutMs,
  ): Promise<unknown> => {
    let pendingResolution: Promise<VmCallResult<QuickJSHandle>> | undefined;
    let settledOrRejected = false;
    const prevDeadline = activeDeadline;
    if (prevDeadline === 0) {
      deadlineTripped = false;
    }
    const syncStart = performance.now();
    activeDeadline = prevDeadline > 0 ? Math.min(prevDeadline, deadline) : deadline;
    let syncTimedOut = false;
    try {
      if (isInterrupted()) {
        syncTimedOut = true;
        throw new Error(
          hostOom
            ? `Plugin "${options.pluginId}" exceeded memory limit`
            : `Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`,
        );
      }
      drainJobs();
      if (isInterrupted()) {
        syncTimedOut = true;
        throw new Error(
          hostOom
            ? `Plugin "${options.pluginId}" exceeded memory limit`
            : `Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`,
        );
      }
      const promiseState = ctx.getPromiseState(valHandle);
      if (promiseState.type === 'fulfilled') {
        try {
          return dumpVm(promiseState.value);
        } finally {
          promiseState.value.dispose();
        }
      }
      if (promiseState.type === 'rejected') {
        let errMsg = 'Plugin promise rejected';
        try {
          const dumped = dumpVm(promiseState.error);
          errMsg =
            dumped && typeof dumped === 'object' && typeof (dumped as Record<string, unknown>)['message'] === 'string'
              ? ((dumped as Record<string, unknown>)['message'] as string)
              : String(dumped);
        } finally {
          promiseState.error.dispose();
        }
        throw rethrowIfStamped(new Error(errMsg));
      }
      if (promiseState.type === 'pending') {
        if (pendingDeferreds.size === 0) {
          throw new Error(`Plugin "${options.pluginId}" returned an unsettled Promise with no pending host operation`);
        }
        pendingResolution = attachIntrinsicPromiseResolution(valHandle, () => settledOrRejected || disposed);
      } else {
        return dumpVm(valHandle);
      }
    } catch (err) {
      if (isInterrupted()) syncTimedOut = true;
      throw err;
    } finally {
      if (isInterrupted()) syncTimedOut = true;
      // Dispose `valHandle` and restore deadline synchronously BEFORE any await so `dispose()` never sees a leaked handle
      if (!disposed) {
        try { valHandle.dispose(); } catch { /* already disposed */ }
      }
      activeDeadline = prevDeadline;
      if (prevDeadline === 0) {
        const syncEnd = performance.now();
        recordCpuBurn(syncEnd, Math.max(0, syncEnd - syncStart), false);
        if (hostOom) {
          quarantineOnCpuExhaustion(`Plugin "${options.pluginId}" exceeded memory limit`);
        } else if (syncTimedOut && (pendingDeferreds.size > 0 || runtime.hasPendingJob() || getRemainingWindowCpuMs(syncEnd) <= 0)) {
          quarantineOnCpuExhaustion(`Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`);
        }
      }
    }

    type WaitBucket = 'ui' | 'host_io' | 'cpu';
    const waitStartNow = performance.now();
    let remainingCpuMs = Math.max(
      0,
      Math.min(timeoutMs, deadline - waitStartNow, getRemainingWindowCpuMs(waitStartNow)),
    );
    if (remainingCpuMs <= 0) {
      const err = new Error(`Plugin "${options.pluginId}" callback timed out after ${timeoutMs}ms`);
      quarantineOnCpuExhaustion(err.message);
      throw err;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onDisposeReject: ((err: Error) => void) | undefined;
    let onWaitStateChanged: (() => void) | undefined;
    let cpuBudgetEntry: ActiveCpuBudget | undefined;
    try {
      return await Promise.race([
        pendingResolution.then((settled) => {
          const disposeSettledHandle = (): void => {
            if (disposed) return;
            if (settled.error) {
              if (retainedHandles.has(settled.error)) {
                release(settled.error);
              } else if (settled.error !== ctx.undefined && settled.error.alive) {
                try { settled.error.dispose(); } catch { /* ignore */ }
              }
            } else if (settled.value) {
              if (retainedHandles.has(settled.value)) {
                release(settled.value);
              } else if (settled.value !== ctx.undefined && settled.value.alive) {
                try { settled.value.dispose(); } catch { /* ignore */ }
              }
            }
          };
          if (settledOrRejected || disposed || cpuQuarantined) {
            disposeSettledHandle();
            throw new Error(cpuQuarantineReason ?? `Plugin "${options.pluginId}" disposed while promise was pending`);
          }
          settledOrRejected = true;
          const prevAsyncDeadline = activeDeadline;
          if (prevAsyncDeadline === 0) {
            deadlineTripped = false;
          }
          const resumeStart = performance.now();
          const resumeBudget = Math.min(remainingCpuMs, getRemainingWindowCpuMs(resumeStart));
          if (resumeBudget <= 0) {
            disposeSettledHandle();
            const err = new Error(`Plugin "${options.pluginId}" callback timed out after ${timeoutMs}ms`);
            if (prevAsyncDeadline === 0) quarantineOnCpuExhaustion(err.message);
            throw err;
          }
          // Resume JS execution with the remaining JS CPU budget (idle host UI/IO waits do NOT consume JS CPU deadline)
          const resumeDeadline = resumeStart + resumeBudget;
          activeDeadline = prevAsyncDeadline > 0 ? Math.min(prevAsyncDeadline, resumeDeadline) : resumeDeadline;
          let resumeTimedOut = false;
          try {
            if (isInterrupted()) {
              resumeTimedOut = true;
              disposeSettledHandle();
              throw new Error(`Plugin "${options.pluginId}" callback timed out after ${timeoutMs}ms`);
            }
            if (settled.error) {
              let errMsg = 'Plugin promise rejected';
              try {
                const dumped = dumpVm(settled.error);
                errMsg =
                  dumped && typeof dumped === 'object' && typeof (dumped as Record<string, unknown>)['message'] === 'string'
                    ? ((dumped as Record<string, unknown>)['message'] as string)
                    : typeof dumped === 'string'
                      ? dumped
                      : (JSON.stringify(dumped) ?? String(dumped));
              } finally {
                disposeSettledHandle();
              }
              throw rethrowIfStamped(new Error(errMsg));
            }
            try {
              return settled.value ? dumpVm(settled.value) : undefined;
            } finally {
              disposeSettledHandle();
            }
          } catch (err) {
            if (isInterrupted()) resumeTimedOut = true;
            throw err;
          } finally {
            if (isInterrupted()) resumeTimedOut = true;
            activeDeadline = prevAsyncDeadline;
            if (prevAsyncDeadline === 0) {
              const resumeEnd = performance.now();
              recordCpuBurn(resumeEnd, Math.max(0, resumeEnd - resumeStart), false);
              if (resumeTimedOut || getRemainingWindowCpuMs(resumeEnd) <= 0) {
                quarantineOnCpuExhaustion(`Plugin "${options.pluginId}" callback timed out after ${timeoutMs}ms`);
              }
            }
          }
        }),
        new Promise<never>((_, reject) => {
          const failWait = (err: Error): void => {
            if (settledOrRejected) return;
            settledOrRejected = true;
            if (timer) {
              clearTimeout(timer);
              timer = undefined;
            }
            reject(err);
          };
          onDisposeReject = failWait;
          disposeRejectors.add(failWait);

          const currentBucket = (): WaitBucket =>
            activeUiPromptWaits > 0 ? 'ui' : activeHostIoWaits > 0 ? 'host_io' : 'cpu';

          let activeBucket: WaitBucket = currentBucket();
          let bucketStartMs = performance.now();
          let uiWaitElapsedMs = 0;
          let hostIoWaitElapsedMs = 0;
          let cpuIdleElapsedMs = 0;

          const flushBucketElapsed = (now: number): void => {
            const delta = Math.max(0, now - bucketStartMs);
            bucketStartMs = now;
            if (activeBucket === 'ui') uiWaitElapsedMs += delta;
            else if (activeBucket === 'host_io') hostIoWaitElapsedMs += delta;
            else cpuIdleElapsedMs += delta;
          };

          const rescheduleTimer = (): void => {
            if (settledOrRejected) return;
            if (timer) {
              clearTimeout(timer);
              timer = undefined;
            }
            const now = performance.now();
            flushBucketElapsed(now);
            activeBucket = currentBucket();

            let waitMs: number;
            let timeoutError: string;
            if (activeBucket === 'ui') {
              waitMs = maxUiPromptWaitMs - uiWaitElapsedMs;
              timeoutError = `Plugin "${options.pluginId}" UI prompt wait timed out after ${maxUiPromptWaitMs}ms`;
            } else if (activeBucket === 'host_io') {
              waitMs = maxHostIoWaitMs - hostIoWaitElapsedMs;
              timeoutError = `Plugin "${options.pluginId}" host I/O wait timed out after ${maxHostIoWaitMs}ms`;
            } else {
              waitMs = remainingCpuMs - cpuIdleElapsedMs;
              timeoutError = `Plugin "${options.pluginId}" callback timed out after ${timeoutMs}ms`;
            }
            if (waitMs <= 0) {
              const err = new Error(timeoutError);
              failWait(err);
              if (activeBucket === 'cpu') {
                quarantineOnCpuExhaustion(timeoutError);
              } else if (activeCpuBudgets.size <= 1) {
                cancelPendingDeferreds();
              }
              return;
            }
            timer = setTimeout(() => {
              rescheduleTimer();
            }, Math.max(1, Math.ceil(waitMs)));
            unrefTimer(timer);
          };

          onWaitStateChanged = rescheduleTimer;
          waitStateListeners.add(rescheduleTimer);

          cpuBudgetEntry = {
            getRemainingMs: () => Math.max(0, remainingCpuMs - cpuIdleElapsedMs),
            onBurn: (burnedMs, tripped) => {
              if (settledOrRejected) return;
              remainingCpuMs = Math.max(0, remainingCpuMs - burnedMs);
              if (tripped || remainingCpuMs <= 0) {
                const err = new Error(`Plugin "${options.pluginId}" callback timed out after ${timeoutMs}ms`);
                failWait(err);
                quarantineOnCpuExhaustion(err.message);
                return;
              }
              rescheduleTimer();
            },
          };
          activeCpuBudgets.add(cpuBudgetEntry);

          rescheduleTimer();
        }),
      ]);
    } finally {
      settledOrRejected = true;
      if (timer) clearTimeout(timer);
      if (onDisposeReject) disposeRejectors.delete(onDisposeReject);
      if (onWaitStateChanged) waitStateListeners.delete(onWaitStateChanged);
      if (cpuBudgetEntry) activeCpuBudgets.delete(cpuBudgetEntry);
    }
  };

  const isNonNullObject = (h: QuickJSHandle | undefined): h is QuickJSHandle =>
    Boolean(h) && ctx.typeof(h!) === 'object' && !ctx.sameValue(h!, ctx.null);

  const readTrimmedString = (h: QuickJSHandle | undefined): string => {
    if (!h) return '';
    const v = dumpVm(h);
    return typeof v === 'string' ? v.trim() : '';
  };

  const callVmFunction = async (fnHandle: QuickJSHandle, args: readonly unknown[]): Promise<unknown> => {
    if (disposed || cpuQuarantined || hostOom) {
      throw new Error(cpuQuarantineReason ?? (hostOom ? `Plugin "${options.pluginId}" exceeded memory limit` : `Plugin "${options.pluginId}" is disposed`));
    }
    const prevDeadline = activeDeadline;
    const callStart = performance.now();
    let budgetMs = timeoutMs;
    if (prevDeadline === 0) {
      const windowRemaining = getRemainingWindowCpuMs(callStart);
      if (windowRemaining <= 0) {
        const msg = `Plugin "${options.pluginId}" exceeded cumulative CPU execution budget (${pluginWindowCpuBudgetMs}ms)`;
        quarantineOnCpuExhaustion(msg);
        throw new Error(msg);
      }
      budgetMs = Math.min(timeoutMs, windowRemaining);
      deadlineTripped = false;
    }
    const deadline = callStart + budgetMs;
    activeDeadline = prevDeadline > 0 ? Math.min(prevDeadline, deadline) : deadline;
    const argHandles: QuickJSHandle[] = [];
    let valHandle: QuickJSHandle;
    let timedOutSync = false;
    try {
      for (const a of args) {
        argHandles.push(toQuickJsValue(ctx, a));
      }
      const res = ctx.callFunction(fnHandle, ctx.undefined, ...argHandles);
      if (res.error) {
        const trippedBeforeDump = isInterrupted();
        if (trippedBeforeDump) timedOutSync = true;
        let dumped: unknown;
        try {
          dumped = hostOom
            ? `Plugin "${options.pluginId}" exceeded memory limit`
            : trippedBeforeDump
              ? `Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`
              : dumpVm(res.error);
        } finally {
          res.error.dispose();
        }
        const errMsg =
          dumped && typeof dumped === 'object' && typeof (dumped as Record<string, unknown>)['message'] === 'string'
            ? ((dumped as Record<string, unknown>)['message'] as string)
            : String(dumped);
        throw rethrowIfStamped(new Error(errMsg));
      }
      valHandle = res.value;
    } finally {
      // Dispose argument handles synchronously before any `await` and ALWAYS restore activeDeadline
      for (const h of argHandles) {
        try { h.dispose(); } catch { /* ignore */ }
      }
      activeDeadline = prevDeadline;
      if (prevDeadline === 0) {
        const callEnd = performance.now();
        recordCpuBurn(callEnd, Math.max(0, callEnd - callStart), false);
        if (hostOom) {
          quarantineOnCpuExhaustion(`Plugin "${options.pluginId}" exceeded memory limit`);
        } else if (timedOutSync && (pendingDeferreds.size > 0 || runtime.hasPendingJob() || getRemainingWindowCpuMs(callEnd) <= 0)) {
          quarantineOnCpuExhaustion(`Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`);
        }
      }
    }
    return unwrapVmHandle(valHandle, deadline);
  };

  const callVmCommand = async (
    fnHandle: QuickJSHandle,
    args: string,
    print: (line: string) => void,
    cmdCtx?: Readonly<Record<string, unknown>>,
  ): Promise<unknown> => {
    if (disposed || cpuQuarantined || hostOom) {
      throw new Error(cpuQuarantineReason ?? (hostOom ? `Plugin "${options.pluginId}" exceeded memory limit` : `Plugin "${options.pluginId}" is disposed`));
    }
    const prevDeadline = activeDeadline;
    const callStart = performance.now();
    let budgetMs = timeoutMs;
    if (prevDeadline === 0) {
      const windowRemaining = getRemainingWindowCpuMs(callStart);
      if (windowRemaining <= 0) {
        const msg = `Plugin "${options.pluginId}" exceeded cumulative CPU execution budget (${pluginWindowCpuBudgetMs}ms)`;
        quarantineOnCpuExhaustion(msg);
        throw new Error(msg);
      }
      budgetMs = Math.min(timeoutMs, windowRemaining);
      deadlineTripped = false;
    }
    const nextDeadline = callStart + budgetMs;
    activeDeadline = prevDeadline > 0 ? Math.min(prevDeadline, nextDeadline) : nextDeadline;
    const argHandles: QuickJSHandle[] = [];
    let valHandle: QuickJSHandle;
    let timedOutSync = false;
    try {
      const argsHandle = assertQuickJsAllocated(ctx, ctx.newString(args));
      argHandles.push(argsHandle);
      const ctxArg = assertQuickJsAllocated(ctx, ctx.newObject());
      argHandles.push(ctxArg);
      if (cmdCtx) {
        for (const [k, v] of Object.entries(cmdCtx)) {
          if (k === 'print' || FORBIDDEN_DUMP_KEYS.has(k)) continue;
          const propH = toQuickJsValue(ctx, v);
          try {
            ctx.defineProp(ctxArg, k, { value: propH, enumerable: true, configurable: true });
          } finally {
            propH.dispose();
          }
        }
      }
      // Expose a safe print callback inside a lightweight object via VM wrapper
      const printFn = assertQuickJsAllocated(
        ctx,
        ctx.newFunction('print', (lineH) => {
          print(lineH ? String(dumpVm(lineH)) : '');
        }),
      );
      try {
        ctx.defineProp(ctxArg, 'print', { value: printFn, enumerable: true, configurable: true });
      } finally {
        printFn.dispose();
      }
      const res = ctx.callFunction(fnHandle, ctx.undefined, argsHandle, ctxArg);
      if (res.error) {
        const trippedBeforeDump = isInterrupted();
        if (trippedBeforeDump) timedOutSync = true;
        let dumped: unknown;
        try {
          dumped = hostOom
            ? `Plugin "${options.pluginId}" exceeded memory limit`
            : trippedBeforeDump
              ? `Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`
              : dumpVm(res.error);
        } finally {
          res.error.dispose();
        }
        const msg =
          dumped && typeof dumped === 'object' && typeof (dumped as Record<string, unknown>)['message'] === 'string'
            ? ((dumped as Record<string, unknown>)['message'] as string)
            : String(dumped);
        throw rethrowIfStamped(new Error(msg));
      }
      valHandle = res.value;
    } finally {
      for (const h of argHandles) {
        try { h.dispose(); } catch { /* ignore */ }
      }
      activeDeadline = prevDeadline;
      if (prevDeadline === 0) {
        const callEnd = performance.now();
        recordCpuBurn(callEnd, Math.max(0, callEnd - callStart), false);
        if (hostOom) {
          quarantineOnCpuExhaustion(`Plugin "${options.pluginId}" exceeded memory limit`);
        } else if (timedOutSync && (pendingDeferreds.size > 0 || runtime.hasPendingJob() || getRemainingWindowCpuMs(callEnd) <= 0)) {
          quarantineOnCpuExhaustion(`Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`);
        }
      }
    }
    return unwrapVmHandle(valHandle, nextDeadline);
  };

  const attachFn = (
    target: QuickJSHandle,
    name: string,
    impl: (...fnArgs: QuickJSHandle[]) => QuickJSHandle | { error: QuickJSHandle } | void,
  ): void => {
    const fn = ctx.newFunction(name, (...fnArgs) => {
      try {
        const res = impl(...fnArgs);
        if (res && typeof res === 'object' && 'error' in res) {
          return res;
        }
        return res ?? ctx.undefined;
      } catch (err) {
        if (hostOom || disposed) return ctx.undefined;
        if (err instanceof PluginTierRefusalError) {
          return returnStampedRefusal(err);
        }
        return returnSafeError(err instanceof Error ? err.message : String(err));
      }
    });
    try {
      ctx.setProp(target, name, fn);
    } finally {
      fn.dispose();
    }
  };

  // Guarded rejected Promise helper (allocates error & checked deferred without throwing across FFI on OOM)
  const rejectPromiseWithError = (err: unknown): QuickJSHandle => {
    const deferred = newCheckedPromise();
    if (!deferred) return ctx.undefined;
    const eh = err instanceof PluginTierRefusalError
      ? stampRefusal(err)
      : newSafeError(err instanceof Error ? err.message : String(err));
    if (!eh) {
      try { deferred.dispose(); } catch { /* disposed or OOM */ }
      return ctx.undefined;
    }
    try {
      deferred.reject(eh);
    } catch {
      hostOom = true;
      try { deferred.dispose(); } catch { /* disposed or OOM */ }
      return ctx.undefined;
    } finally {
      eh.dispose();
    }
    return deferred.handle;
  };

  const runActivation = async (
    wrappedCode: string,
    filename: string,
    apiObj: QuickJSHandle,
  ): Promise<QuickJSHandle | undefined> => {
    let deactivateHandle: QuickJSHandle | undefined;
    try {
      const activationStart = performance.now();
      const activationDeadline = activationStart + timeoutMs;
      deadlineTripped = false;
      activeDeadline = activationDeadline;
      let evalRes: ReturnType<typeof ctx.evalCode>;
      try {
        evalRes = ctx.evalCode(wrappedCode, filename);
      } finally {
        recordCpuBurn(performance.now(), Math.max(0, performance.now() - activationStart), false);
      }
      if (evalRes.error) {
        const trippedBeforeDump = isInterrupted();
        let dumped: unknown;
        try {
          dumped = hostOom
            ? `Plugin "${options.pluginId}" exceeded memory limit`
            : trippedBeforeDump
              ? `Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`
              : dumpVm(evalRes.error);
        } finally {
          evalRes.error.dispose();
        }
        const errMsg =
          dumped && typeof dumped === 'object' && typeof (dumped as Record<string, unknown>)['message'] === 'string'
            ? ((dumped as Record<string, unknown>)['message'] as string)
            : String(dumped);
        throw rethrowIfStamped(new Error(errMsg));
      }
      const exportsHandle = evalRes.value;
      let activateH: QuickJSHandle | undefined;
      let defaultH: QuickJSHandle | undefined;
      let resolvedActivate: QuickJSHandle | undefined;
      let activationResultHandle: QuickJSHandle | undefined;
      try {
        if (isNonNullObject(exportsHandle) || ctx.typeof(exportsHandle) === 'function') {
          activateH = ctx.getProp(exportsHandle, 'activate');
          defaultH = ctx.getProp(exportsHandle, 'default');
          resolvedActivate =
            ctx.typeof(activateH) === 'function'
              ? activateH
              : isNonNullObject(defaultH)
                ? ctx.getProp(defaultH, 'activate')
                : ctx.typeof(defaultH) === 'function'
                  ? defaultH
                  : undefined;

          const deactH = ctx.getProp(exportsHandle, 'deactivate');
          try {
            if (ctx.typeof(deactH) === 'function') {
              deactivateHandle = retain(deactH);
            } else if (isNonNullObject(defaultH)) {
              const defaultDeactH = ctx.getProp(defaultH, 'deactivate');
              try {
                if (ctx.typeof(defaultDeactH) === 'function') {
                  deactivateHandle = retain(defaultDeactH);
                }
              } finally {
                defaultDeactH.dispose();
              }
            }
          } finally {
            deactH.dispose();
          }
        }

        if (resolvedActivate && ctx.typeof(resolvedActivate) === 'function') {
          const actCallStart = performance.now();
          const callRes = ctx.callFunction(resolvedActivate, ctx.undefined, apiObj);
          recordCpuBurn(performance.now(), Math.max(0, performance.now() - actCallStart), false);
          if (callRes.error) {
            const trippedBeforeDump = isInterrupted();
            let dumped: unknown;
            try {
              dumped = hostOom
                ? `Plugin "${options.pluginId}" exceeded memory limit`
                : trippedBeforeDump
                  ? `Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`
                  : dumpVm(callRes.error);
            } finally {
              callRes.error.dispose();
            }
            const errMsg =
              dumped && typeof dumped === 'object' && typeof (dumped as Record<string, unknown>)['message'] === 'string'
                ? ((dumped as Record<string, unknown>)['message'] as string)
                : String(dumped);
            throw rethrowIfStamped(new Error(errMsg));
          }
          activationResultHandle = callRes.value;
        }
      } finally {
        // Dispose ALL activation lookup handles & disarm deadline synchronously BEFORE awaiting any async promise
        if (resolvedActivate && resolvedActivate !== activateH && resolvedActivate !== defaultH) resolvedActivate.dispose();
        activateH?.dispose();
        defaultH?.dispose();
        exportsHandle.dispose();
        activeDeadline = 0;
      }
      if (hostOom) {
        if (activationResultHandle && activationResultHandle.alive) {
          try { activationResultHandle.dispose(); } catch { /* ignore */ }
        }
        throw new Error(`Plugin "${options.pluginId}" exceeded memory limit`);
      }
      if (activationResultHandle) {
        await unwrapVmHandle(activationResultHandle, activationDeadline);
      }
      if (hostOom) {
        throw new Error(`Plugin "${options.pluginId}" exceeded memory limit`);
      }
      return deactivateHandle;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (err instanceof WebAssembly.RuntimeError || /out of bounds memory access/i.test(errMsg)) {
        wasmFault = true;
      }
      dispose();
      throw err;
    }
  };

  return {
    ctx,
    isDisposed: () => disposed,
    isCpuQuarantined: () => cpuQuarantined,
    isHostOom: () => hostOom,
    getCpuQuarantineReason: () => cpuQuarantineReason,
    getActiveUiPromptWaits: () => activeUiPromptWaits,
    beginUiPromptWait: () => {
      let active = true;
      activeUiPromptWaits += 1;
      notifyWaitStateChanged();
      return () => {
        if (!active) return;
        active = false;
        activeUiPromptWaits = Math.max(0, activeUiPromptWaits - 1);
        notifyWaitStateChanged();
      };
    },
    getActiveHostIoWaits: () => activeHostIoWaits,
    beginHostIoWait: () => {
      let active = true;
      activeHostIoWaits += 1;
      notifyWaitStateChanged();
      return () => {
        if (!active) return;
        active = false;
        activeHostIoWaits = Math.max(0, activeHostIoWaits - 1);
        notifyWaitStateChanged();
      };
    },
    registerPendingDeferred: (deferred, releaseWait) => {
      pendingDeferreds.set(deferred, releaseWait);
    },
    hasPendingDeferred: (deferred) => pendingDeferreds.has(deferred),
    deletePendingDeferred: (deferred) => pendingDeferreds.delete(deferred),
    markHostOom: () => {
      hostOom = true;
    },
    dumpVm,
    newSafeError,
    returnSafeError,
    toQuickJsValueNoThrow,
    newCheckedPromise,
    stampRefusal,
    returnStampedRefusal,
    rejectPromiseWithError,
    retain,
    release,
    runSettledVmStep,
    isNonNullObject,
    readTrimmedString,
    callVmFunction,
    callVmCommand,
    attachFn,
    runActivation,
    dispose,
  };
}
