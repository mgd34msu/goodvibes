import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSSyncVariant,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import RELEASE_SYNC from '@jitl/quickjs-wasmfile-release-sync';
import {
  describeToolNamespace,
  describeToolSchema,
  searchToolCatalog,
  type CodemodeToolCatalogEntry,
} from './schema.js';

export interface CodemodeImageOutput {
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  readonly data: string;
}

export const CODEMODE_MAX_CONSOLE_LINES = 2_000;
export const CODEMODE_MAX_TEXT_OUTPUTS = 500;
export const CODEMODE_MAX_BUFFERED_OUTPUT_CHARS = 4 * 1024 * 1024;
export const CODEMODE_MAX_IMAGES = 16;
export const CODEMODE_MAX_IMAGE_DATA_CHARS = 10 * 1024 * 1024;
export const CODEMODE_MAX_TOTAL_IMAGE_CHARS = 16 * 1024 * 1024;

export const CODEMODE_INTERRUPT_RUNNING = 0;
export const CODEMODE_INTERRUPT_ABORTED = 1;
export const CODEMODE_INTERRUPT_TIMEOUT = 2;

const CODEMODE_WORKER_MAX_STACK_BYTES = 256 * 1024;
const DANGEROUS_DUMP_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);
const MAX_DUMP_DEPTH = 64;
const MAX_ERROR_CHARS = 16_384;
const MAX_STORE_KEY_CHARS = 256;
const MAX_STORE_KEYS = 256;
const MAX_STORE_VALUE_BYTES = 512 * 1024;
const MAX_STORE_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_STORE_WRITES_PER_RUN = 1_000;
const MAX_STORE_WRITTEN_BYTES_PER_RUN = 8 * 1024 * 1024;

const utf8Encoder = new TextEncoder();

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

export interface CodemodeWorkerInitMessage {
  readonly type: 'init';
  readonly jsCode: string;
  readonly catalog: readonly CodemodeToolCatalogEntry[];
  readonly initialStore: readonly (readonly [string, unknown])[];
  readonly maxMemoryMb: number;
  readonly timeoutMs: number;
  readonly hasClassify: boolean;
  readonly hasGenerateImages: boolean;
  readonly interruptBuffer: SharedArrayBuffer | ArrayBuffer;
}

export interface CodemodeWorkerRpcResultMessage {
  readonly type: 'rpc_result';
  readonly id: number;
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: string | undefined;
}

export interface CodemodeWorkerAbortMessage {
  readonly type: 'abort';
  readonly reason: string;
}

export type CodemodeHostToWorkerMessage =
  | CodemodeWorkerInitMessage
  | CodemodeWorkerRpcResultMessage
  | CodemodeWorkerAbortMessage;

export interface CodemodeWorkerReadyMessage {
  readonly type: 'ready';
}

export interface CodemodeWorkerStoreMessage {
  readonly type: 'store';
  readonly key: string;
  readonly value: unknown;
}

export type CodemodeWorkerRpcMessage =
  | {
      readonly type: 'rpc';
      readonly id: number;
      readonly kind: 'tool';
      readonly toolName: string;
      readonly args: Record<string, unknown>;
    }
  | {
      readonly type: 'rpc';
      readonly id: number;
      readonly kind: 'classify';
      readonly prompt: string;
      readonly labels: readonly string[];
    }
  | {
      readonly type: 'rpc';
      readonly id: number;
      readonly kind: 'generateImages';
      readonly prompt: string;
      readonly options?: Record<string, unknown> | undefined;
    };

export interface CodemodeWorkerResultMessage {
  readonly type: 'result';
  readonly ok: boolean;
  readonly error?: string | undefined;
  readonly consoleLines: readonly string[];
  readonly textOutputs: readonly string[];
  readonly serializedReturn?: string | undefined;
  readonly images: readonly CodemodeImageOutput[];
}

export type CodemodeWorkerToHostMessage =
  | CodemodeWorkerReadyMessage
  | CodemodeWorkerStoreMessage
  | CodemodeWorkerRpcMessage
  | CodemodeWorkerResultMessage;

export interface CodemodeRunChannel {
  postToHost(message: CodemodeWorkerToHostMessage): void;
  onHostMessage(handler: (message: CodemodeWorkerRpcResultMessage | CodemodeWorkerAbortMessage) => void): () => void;
}

/**
 * Instantiate a fresh QuickJS WASM module per script execution so every
 * untrusted execution gets isolated linear memory (preventing cross-execution
 * memory corruption or secret leakage if a guest triggers QuickJS OOM).
 */
function loadQuickJSModule(): Promise<QuickJSWASMModule> {
  const variant = ('default' in (RELEASE_SYNC as object)
    ? (RELEASE_SYNC as unknown as { default: QuickJSSyncVariant }).default
    : (RELEASE_SYNC as unknown as QuickJSSyncVariant));
  return newQuickJSWASMModuleFromVariant(variant);
}

/**
 * Recursively sanitize a value dumped from QuickJS so prototype-polluting keys
 * (`__proto__`, `constructor`, `prototype`) are stripped, cycles are broken,
 * and every returned plain object has a clean `Object.prototype`.
 */
function sanitizeQuickJSDump(
  value: unknown,
  seen: WeakSet<object> = new WeakSet<object>(),
  depth = 0,
): unknown {
  if (value === null || value === undefined) return value;
  const kind = typeof value;
  if (kind === 'string' || kind === 'number' || kind === 'boolean' || kind === 'bigint') {
    return value;
  }
  if (kind !== 'object') return undefined;
  if (depth >= MAX_DUMP_DEPTH) return undefined;
  const obj = value as object;
  if (seen.has(obj)) return undefined;
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const out: unknown[] = [];
      for (let i = 0; i < obj.length; i++) {
        out.push(sanitizeQuickJSDump(obj[i], seen, depth + 1));
      }
      return out;
    }
    const clean: Record<string, unknown> = {};
    for (const key of Object.keys(obj)) {
      if (DANGEROUS_DUMP_KEYS.has(key)) continue;
      const sanitized = sanitizeQuickJSDump((obj as Record<string, unknown>)[key], seen, depth + 1);
      if (sanitized !== undefined) {
        Object.defineProperty(clean, key, {
          value: sanitized,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return clean;
  } finally {
    seen.delete(obj);
  }
}

/**
 * Safely dump a QuickJS handle without tripping quickjs-emscripten-core's
 * double-dispose bug on multi-layer rejected Promises (Promise rejected with
 * another Promise) and strip prototype-polluting keys (`__proto__`, `constructor`,
 * `prototype`) before the value reaches any host callback.
 * Does NOT dispose the caller's `handle`.
 */
function safeDumpQuickJS(ctx: QuickJSContext, handle: QuickJSHandle, maxDepth = 8): unknown {
  if (!handle.alive) return undefined;
  let current: QuickJSHandle = handle;
  let ownsCurrent = false;
  try {
    for (let depth = 0; depth < maxDepth; depth++) {
      const pState = ctx.getPromiseState(current);
      if ('notAPromise' in pState && pState.notAPromise) {
        return sanitizeQuickJSDump(ctx.dump(current));
      }
      if (pState.type === 'pending') {
        return '[Promise <pending>]';
      }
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
      return sanitizeQuickJSDump(ctx.dump(current));
    }
    return '[Promise <nested>]';
  } finally {
    if (ownsCurrent && current.alive) current.dispose();
  }
}

function capErrorText(text: string): string {
  if (text.length <= MAX_ERROR_CHARS) return text;
  return `${text.slice(0, MAX_ERROR_CHARS)}... [error truncated (${text.length - MAX_ERROR_CHARS} chars omitted)]`;
}

function safeJsonStringify(value: unknown, space?: number): string {
  try {
    const out = JSON.stringify(
      value,
      (_key, v: unknown) => {
        if (typeof v === 'bigint') return `${v.toString()}n`;
        if (typeof v === 'symbol') return v.toString();
        return v;
      },
      space,
    );
    return out === undefined ? String(value) : out;
  } catch {
    try { return String(value); } catch { return '[Unserializable]'; }
  }
}

function hostValueToQuickJS(
  ctx: QuickJSContext,
  value: unknown,
  intrinsicJsonParse?: QuickJSHandle,
): QuickJSHandle {
  if (value === undefined) return ctx.undefined;
  if (value === null) return ctx.null;
  if (typeof value === 'boolean') return value ? ctx.true : ctx.false;
  if (typeof value === 'number') return ctx.newNumber(value);
  if (typeof value === 'bigint') {
    const parsedBig = ctx.evalCode(`(${value.toString()}n)`);
    if (parsedBig.error) {
      const errVal = safeDumpQuickJS(ctx, parsedBig.error);
      if (parsedBig.error.alive) parsedBig.error.dispose();
      throw new Error(`Failed to marshal BigInt into QuickJS: ${String(errVal)}`);
    }
    return parsedBig.value;
  }
  if (typeof value === 'symbol') return ctx.undefined;
  if (typeof value === 'string') {
    const strRes = ctx.evalCode(`(${JSON.stringify(value)})`);
    if (strRes.error) {
      const errVal = safeDumpQuickJS(ctx, strRes.error);
      if (strRes.error.alive) strRes.error.dispose();
      throw new Error(`Failed to marshal string into QuickJS: ${String(errVal)}`);
    }
    return strRes.value;
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? `${v.toString()}n` : v));
  } catch {
    serialized = JSON.stringify(safeJsonStringify(value));
  }
  if (serialized === undefined) return ctx.undefined;
  if (intrinsicJsonParse && intrinsicJsonParse.alive) {
    const jsonStrHandle = ctx.evalCode(`(${JSON.stringify(serialized)})`);
    if (jsonStrHandle.error) {
      const errVal = safeDumpQuickJS(ctx, jsonStrHandle.error);
      if (jsonStrHandle.error.alive) jsonStrHandle.error.dispose();
      throw new Error(`Failed to marshal value into QuickJS: ${String(errVal)}`);
    }
    try {
      const parsed = ctx.callFunction(intrinsicJsonParse, ctx.undefined, jsonStrHandle.value);
      if (parsed.error) {
        const errVal = safeDumpQuickJS(ctx, parsed.error);
        if (parsed.error.alive) parsed.error.dispose();
        throw new Error(`Failed to marshal value into QuickJS: ${String(errVal)}`);
      }
      return parsed.value;
    } finally {
      if (jsonStrHandle.value.alive) jsonStrHandle.value.dispose();
    }
  }
  const parsed = ctx.evalCode(`JSON.parse(${JSON.stringify(serialized)})`);
  if (parsed.error) {
    const errVal = safeDumpQuickJS(ctx, parsed.error);
    if (parsed.error.alive) parsed.error.dispose();
    throw new Error(`Failed to marshal value into QuickJS: ${String(errVal)}`);
  }
  return parsed.value;
}

function newSafeQuickJSError(
  ctx: QuickJSContext,
  makeErrorFn: QuickJSHandle | undefined,
  message: string,
): QuickJSHandle {
  const candidates = [
    message,
    message.length > 512 ? `${message.slice(0, 512)}…` : undefined,
    'Host operation failed (sandbox memory limit).',
  ];
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    const strRes = ctx.evalCode(`(${JSON.stringify(candidate)})`);
    if (strRes.error) {
      if (strRes.error.alive) strRes.error.dispose();
      continue;
    }
    try {
      if (makeErrorFn && makeErrorFn.alive) {
        const callRes = ctx.callFunction(makeErrorFn, ctx.undefined, strRes.value);
        if (!callRes.error) return callRes.value;
        if (callRes.error.alive) callRes.error.dispose();
      } else {
        const res = ctx.evalCode(`new Error(${JSON.stringify(candidate)})`);
        if (!res.error) return res.value;
        if (res.error.alive) res.error.dispose();
      }
    } finally {
      if (strRes.value.alive) strRes.value.dispose();
    }
  }
  throw new Error('QuickJS OOM while allocating Error handle.');
}

function normalizeImageInput(raw: string, explicitMime?: string): CodemodeImageOutput | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const dataUrlMatch = /^data:(image\/(?:png|jpeg|gif|webp));base64,(.+)$/s.exec(trimmed);
  if (dataUrlMatch) {
    return {
      mediaType: dataUrlMatch[1] as CodemodeImageOutput['mediaType'],
      data: dataUrlMatch[2]!,
    };
  }
  const mime = (explicitMime ?? 'image/png').toLowerCase();
  const validMime: CodemodeImageOutput['mediaType'] =
    mime === 'image/jpeg' || mime === 'image/gif' || mime === 'image/webp' ? mime : 'image/png';
  return { mediaType: validMime, data: trimmed };
}

function formatQuickJSError(dumped: unknown): string {
  if (typeof dumped === 'string') return capErrorText(dumped);
  if (dumped && typeof dumped === 'object') {
    const rec = dumped as Record<string, unknown>;
    const name = typeof rec['name'] === 'string' ? rec['name'] : 'Error';
    const message = typeof rec['message'] === 'string' ? rec['message'] : safeJsonStringify(dumped);
    const stack = typeof rec['stack'] === 'string' ? `\n${rec['stack']}` : '';
    return capErrorText(`${name}: ${message}${stack}`);
  }
  return capErrorText(String(dumped));
}

/**
 * Execute a transpiled codemode script inside a fresh QuickJS-WASM runtime,
 * communicating with the host over `channel` and polling `interruptBuffer` via
 * `Atomics.load` inside QuickJS's interrupt handler.
 *
 * Used both as the dedicated Worker thread entrypoint and as a safe fallback
 * when a single-file compiled binary cannot resolve a separate worker file.
 */
export async function executeCodemodeInQuickJS(
  init: CodemodeWorkerInitMessage,
  channel: CodemodeRunChannel,
): Promise<void> {
  const interruptCtrl = new Int32Array(init.interruptBuffer);
  const effectiveTimeoutMs = Math.max(50, Number.isFinite(init.timeoutMs) ? init.timeoutMs : 30_000);
  const deadline = Date.now() + effectiveTimeoutMs;

  const consoleLines: string[] = [];
  const textOutputs: string[] = [];
  const images: CodemodeImageOutput[] = [];
  let bufferedOutputChars = 0;
  let totalImageChars = 0;
  let outputCapped = false;
  let interruptedReason: string | null = null;
  let aborted = false;
  let disposed = false;
  let postedResult = false;

  const isSharedBuffer = typeof SharedArrayBuffer !== 'undefined' && init.interruptBuffer instanceof SharedArrayBuffer;
  const readInterruptFlag = (): number => (isSharedBuffer ? Atomics.load(interruptCtrl, 0) : (interruptCtrl[0] ?? 0));

  const readInterruptReason = (): string | null => {
    const flag = readInterruptFlag();
    if (flag === CODEMODE_INTERRUPT_ABORTED) {
      return interruptedReason ?? 'Codemode execution aborted.';
    }
    if (flag === CODEMODE_INTERRUPT_TIMEOUT) {
      return interruptedReason ?? `Codemode execution exceeded timeout of ${effectiveTimeoutMs}ms.`;
    }
    if (Date.now() > deadline) {
      return interruptedReason ?? `Codemode execution exceeded timeout of ${effectiveTimeoutMs}ms.`;
    }
    return null;
  };

  const emitResult = (payload: Omit<CodemodeWorkerResultMessage, 'type' | 'consoleLines' | 'textOutputs' | 'images'>): void => {
    if (postedResult) return;
    postedResult = true;
    channel.postToHost({
      type: 'result',
      ...payload,
      consoleLines,
      textOutputs,
      images,
    });
  };

  type SettledQuickJS = {
    readonly value?: QuickJSHandle;
    readonly error?: QuickJSHandle;
    readonly interrupted?: string;
  };
  let resolveTopPromise!: (res: SettledQuickJS) => void;
  let hostSettled = false;
  const promiseState = new Promise<SettledQuickJS>((resolve) => {
    resolveTopPromise = resolve;
  });

  const settleInterrupted = (reason: string): void => {
    aborted = true;
    interruptedReason ??= reason;
    if (!hostSettled) {
      hostSettled = true;
      resolveTopPromise({ interrupted: interruptedReason });
    }
  };

  let runtimeRef: QuickJSRuntime | null = null;
  let ctxRef: QuickJSContext | null = null;
  const pendingDeferreds = new Set<ReturnType<QuickJSContext['newPromise']>>();
  const pendingRpcs = new Map<number, ReturnType<QuickJSContext['newPromise']>>();
  let nextRpcId = 1;
  let unconsumedSettled: { readonly value?: QuickJSHandle; readonly error?: QuickJSHandle } | undefined;
  let intrinsicMakeError: QuickJSHandle | undefined;
  let intrinsicPromiseThen: QuickJSHandle | undefined;
  let intrinsicJsonParse: QuickJSHandle | undefined;
  let onOkHandle: QuickJSHandle | undefined;
  let onErrHandle: QuickJSHandle | undefined;
  let unsubscribeHostMessages: (() => void) | undefined;

  const pushCappedLine = (target: string[], maxItems: number, text: string): void => {
    if (outputCapped || target.length >= maxItems || bufferedOutputChars + text.length > CODEMODE_MAX_BUFFERED_OUTPUT_CHARS) {
      if (!outputCapped) {
        outputCapped = true;
        target.push('[codemode output buffer limit reached; additional output dropped]');
      }
      return;
    }
    target.push(text);
    bufferedOutputChars += text.length;
  };

  const drainPendingJobs = (): void => {
    if (disposed || aborted || !runtimeRef) return;
    while (!disposed && !aborted) {
      const reason = readInterruptReason();
      if (reason !== null) {
        settleInterrupted(reason);
        break;
      }
      const pending = runtimeRef.executePendingJobs();
      if (pending.error) {
        const reasonAfter = readInterruptReason();
        if (reasonAfter !== null) {
          if (pending.error.alive) pending.error.dispose();
          settleInterrupted(reasonAfter);
        } else if (!hostSettled) {
          hostSettled = true;
          const settledResult: SettledQuickJS = { error: pending.error };
          unconsumedSettled = settledResult;
          resolveTopPromise(settledResult);
        } else {
          if (pending.error.alive) pending.error.dispose();
        }
        break;
      }
      if (pending.value === 0) break;
    }
  };

  try {
    const preInterrupt = readInterruptReason();
    if (preInterrupt !== null) {
      emitResult({ ok: false, error: capErrorText(preInterrupt) });
      return;
    }

    const module = await loadQuickJSModule();
    const postLoadInterrupt = readInterruptReason();
    if (postLoadInterrupt !== null) {
      emitResult({ ok: false, error: capErrorText(postLoadInterrupt) });
      return;
    }

    const runtime = module.newRuntime();
    runtimeRef = runtime;
    const safeMaxMemoryMb = Number.isFinite(init.maxMemoryMb) ? init.maxMemoryMb : 64;
    const memoryBytes = Math.max(16, Math.min(1024, Math.floor(safeMaxMemoryMb))) * 1024 * 1024;
    runtime.setMemoryLimit(memoryBytes);
    runtime.setMaxStackSize(CODEMODE_WORKER_MAX_STACK_BYTES);

    runtime.setInterruptHandler(() => {
      if (aborted) {
        interruptedReason ??= 'Codemode execution aborted.';
        return true;
      }
      const flag = readInterruptFlag();
      if (flag === CODEMODE_INTERRUPT_ABORTED) {
        interruptedReason = 'Codemode execution aborted.';
        aborted = true;
        return true;
      }
      if (flag === CODEMODE_INTERRUPT_TIMEOUT) {
        interruptedReason = `Codemode execution exceeded timeout of ${effectiveTimeoutMs}ms.`;
        aborted = true;
        return true;
      }
      if (Date.now() > deadline) {
        interruptedReason = `Codemode execution exceeded timeout of ${effectiveTimeoutMs}ms.`;
        aborted = true;
        return true;
      }
      return false;
    });

    const ctx = runtime.newContext();
    ctxRef = ctx;
    // 1. console.{log,info,warn,error}
    const consoleObj = ctx.newObject();
    for (const level of ['log', 'info', 'warn', 'error'] as const) {
      const fn = ctx.newFunction(level, (...argHandles) => {
        if (outputCapped || consoleLines.length >= CODEMODE_MAX_CONSOLE_LINES) {
          pushCappedLine(consoleLines, CODEMODE_MAX_CONSOLE_LINES, '');
          return ctx.undefined;
        }
        const parts = argHandles.map((h) => {
          const val = safeDumpQuickJS(ctx, h);
          return typeof val === 'string' ? val : safeJsonStringify(val);
        });
        const prefix = level === 'log' || level === 'info' ? '' : `[${level}] `;
        pushCappedLine(consoleLines, CODEMODE_MAX_CONSOLE_LINES, `${prefix}${parts.join(' ')}`);
        return ctx.undefined;
      });
      ctx.setProp(consoleObj, level, fn);
      fn.dispose();
    }
    ctx.setProp(ctx.global, 'console', consoleObj);
    consoleObj.dispose();

    // 2. text(value) and image(data, mimeType?)
    const textFn = ctx.newFunction('text', (valHandle) => {
      if (outputCapped || textOutputs.length >= CODEMODE_MAX_TEXT_OUTPUTS) {
        pushCappedLine(textOutputs, CODEMODE_MAX_TEXT_OUTPUTS, '');
        return ctx.undefined;
      }
      const val = valHandle ? safeDumpQuickJS(ctx, valHandle) : '';
      pushCappedLine(textOutputs, CODEMODE_MAX_TEXT_OUTPUTS, typeof val === 'string' ? val : safeJsonStringify(val, 2));
      return ctx.undefined;
    });
    ctx.setProp(ctx.global, 'text', textFn);
    textFn.dispose();

    const imageFn = ctx.newFunction('image', (dataHandle, mimeHandle) => {
      if (images.length >= CODEMODE_MAX_IMAGES || totalImageChars >= CODEMODE_MAX_TOTAL_IMAGE_CHARS) {
        return ctx.undefined;
      }
      const raw = dataHandle ? String(safeDumpQuickJS(ctx, dataHandle) ?? '') : '';
      if (raw.length > CODEMODE_MAX_IMAGE_DATA_CHARS) return ctx.undefined;
      const mime = mimeHandle ? String(safeDumpQuickJS(ctx, mimeHandle) ?? '') : undefined;
      const normalized = normalizeImageInput(raw, mime);
      if (normalized && totalImageChars + normalized.data.length <= CODEMODE_MAX_TOTAL_IMAGE_CHARS) {
        images.push(normalized);
        totalImageChars += normalized.data.length;
      }
      return ctx.undefined;
    });
    ctx.setProp(ctx.global, 'image', imageFn);
    imageFn.dispose();

    // 3. Branch-scoped store/load/listStoreKeys backed by a null-prototype mirror;
    //    writes mutate the mirror synchronously and post `{ type: 'store' }` immediately
    //    so FIFO message ordering applies them to the host before any subsequent RPC or result.
    const storeMirror = Object.create(null) as Record<string, unknown>;
    const storeSizes = new Map<string, number>();
    let totalStoreBytes = 0;
    let storeWritesThisRun = 0;
    let storeWrittenBytesThisRun = 0;
    for (const [existingKey, existingValue] of init.initialStore) {
      if (typeof existingKey !== 'string' || DANGEROUS_DUMP_KEYS.has(existingKey)) continue;
      storeMirror[existingKey] = existingValue;
      const size = utf8ByteLength(safeJsonStringify(existingValue));
      storeSizes.set(existingKey, size);
      totalStoreBytes += size;
    }

    const storeFn = ctx.newFunction('store', (keyHandle, valHandle) => {
      const key = keyHandle ? String(safeDumpQuickJS(ctx, keyHandle) ?? '') : '';
      if (!key) throw new Error('store(key, value) requires a non-empty key');
      if (DANGEROUS_DUMP_KEYS.has(key)) {
        throw new Error(`store(key, value) key "${key}" is not allowed`);
      }
      if (key.length > MAX_STORE_KEY_CHARS) {
        throw new Error(`store(key, value) key exceeds ${MAX_STORE_KEY_CHARS} characters`);
      }
      if (storeWritesThisRun >= MAX_STORE_WRITES_PER_RUN) {
        throw new Error(`store(key, value) per-run write limit of ${MAX_STORE_WRITES_PER_RUN} reached`);
      }
      const isNewKey = !storeSizes.has(key);
      if (isNewKey && storeSizes.size >= MAX_STORE_KEYS) {
        throw new Error(`store(key, value) limit of ${MAX_STORE_KEYS} keys reached`);
      }
      if (valHandle && ctx.typeof(valHandle) === 'symbol') {
        throw new Error('store(key, value) cannot store Symbol values');
      }
      const rawVal = valHandle ? safeDumpQuickJS(ctx, valHandle) : undefined;
      let val: unknown;
      let serializedVal: string;
      if (rawVal === undefined) {
        val = undefined;
        serializedVal = 'null';
      } else {
        serializedVal = safeJsonStringify(rawVal);
        try {
          val = JSON.parse(serializedVal);
        } catch {
          val = serializedVal;
        }
      }
      const valBytes = utf8ByteLength(serializedVal);
      if (valBytes > MAX_STORE_VALUE_BYTES) {
        throw new Error(`store(key, value) value exceeds ${MAX_STORE_VALUE_BYTES} bytes`);
      }
      if (storeWrittenBytesThisRun + valBytes > MAX_STORE_WRITTEN_BYTES_PER_RUN) {
        throw new Error(`store(key, value) per-run written byte limit of ${MAX_STORE_WRITTEN_BYTES_PER_RUN} bytes reached`);
      }
      const prevBytes = storeSizes.get(key) ?? 0;
      const nextTotal = totalStoreBytes - prevBytes + valBytes;
      if (nextTotal > MAX_STORE_TOTAL_BYTES) {
        throw new Error(`store(key, value) total storage limit of ${MAX_STORE_TOTAL_BYTES} bytes reached`);
      }
      storeMirror[key] = val;
      storeSizes.set(key, valBytes);
      totalStoreBytes = nextTotal;
      storeWritesThisRun += 1;
      storeWrittenBytesThisRun += valBytes;
      channel.postToHost({ type: 'store', key, value: val });
      return ctx.undefined;
    });
    ctx.setProp(ctx.global, 'store', storeFn);
    storeFn.dispose();

    const loadFn = ctx.newFunction('load', (keyHandle) => {
      const key = keyHandle ? String(safeDumpQuickJS(ctx, keyHandle) ?? '') : '';
      if (!key || DANGEROUS_DUMP_KEYS.has(key)) {
        return ctx.undefined;
      }
      const val = Object.hasOwn(storeMirror, key) ? storeMirror[key] : undefined;
      return hostValueToQuickJS(ctx, val, intrinsicJsonParse);
    });
    ctx.setProp(ctx.global, 'load', loadFn);
    loadFn.dispose();

    const listKeysFn = ctx.newFunction('listStoreKeys', () => {
      const safeKeys = Object.keys(storeMirror).filter((k) => !DANGEROUS_DUMP_KEYS.has(k));
      return hostValueToQuickJS(ctx, safeKeys, intrinsicJsonParse);
    });
    ctx.setProp(ctx.global, 'listStoreKeys', listKeysFn);
    listKeysFn.dispose();

    // 4. Discovery helpers: ALL_TOOLS, searchTools, describeTool, describeNamespace
    const allToolsSummary = init.catalog.map(({ name, description, category }) => ({
      name,
      description,
      category,
    }));
    const allToolsHandle = hostValueToQuickJS(ctx, allToolsSummary, intrinsicJsonParse);
    ctx.setProp(ctx.global, 'ALL_TOOLS', allToolsHandle);
    allToolsHandle.dispose();

    const searchFn = ctx.newFunction('searchTools', (queryHandle, limitHandle) => {
      const query = queryHandle ? String(safeDumpQuickJS(ctx, queryHandle) ?? '') : '';
      const limitRaw = limitHandle ? Number(safeDumpQuickJS(ctx, limitHandle)) : 10;
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(50, Math.floor(limitRaw)) : 10;
      return hostValueToQuickJS(ctx, searchToolCatalog(init.catalog, query, limit), intrinsicJsonParse);
    });
    ctx.setProp(ctx.global, 'searchTools', searchFn);
    searchFn.dispose();

    const describeToolFn = ctx.newFunction('describeTool', (nameHandle) => {
      const name = nameHandle ? String(safeDumpQuickJS(ctx, nameHandle) ?? '') : '';
      return hostValueToQuickJS(ctx, describeToolSchema(init.catalog, name), intrinsicJsonParse);
    });
    ctx.setProp(ctx.global, 'describeTool', describeToolFn);
    describeToolFn.dispose();

    const describeNsFn = ctx.newFunction('describeNamespace', (prefixHandle) => {
      const prefix = prefixHandle ? String(safeDumpQuickJS(ctx, prefixHandle) ?? '') : '';
      return hostValueToQuickJS(ctx, describeToolNamespace(init.catalog, prefix), intrinsicJsonParse);
    });
    ctx.setProp(ctx.global, 'describeNamespace', describeNsFn);
    describeNsFn.dispose();

    // 5. Async RPC dispatcher (__invokeTool, models.classify, models.generateImages)
    const rejectDeferredSafely = (
      deferred: ReturnType<QuickJSContext['newPromise']>,
      reason: unknown,
    ): void => {
      if (disposed || aborted) return;
      const msg = reason instanceof Error ? reason.message : String(reason);
      let settled = false;
      try {
        const errHandle = newSafeQuickJSError(ctx, intrinsicMakeError, msg);
        try { deferred.reject(errHandle); settled = true; } finally { if (errHandle.alive) errHandle.dispose(); }
      } catch {
        try { deferred.reject(ctx.undefined); settled = true; } catch { /* leave in pendingDeferreds for finally teardown */ }
      }
      if (settled) {
        pendingDeferreds.delete(deferred);
        try { drainPendingJobs(); } catch { /* handled on eval teardown */ }
      }
    };

    unsubscribeHostMessages = channel.onHostMessage((msg) => {
      if (msg.type === 'abort') {
        settleInterrupted(msg.reason);
        return;
      }
      const deferred = pendingRpcs.get(msg.id);
      if (!deferred) return;
      pendingRpcs.delete(msg.id);
      if (disposed || aborted) return;
      if (!msg.ok) {
        rejectDeferredSafely(deferred, msg.error ?? 'Host RPC failed.');
        return;
      }
      try {
        const valHandle = hostValueToQuickJS(ctx, msg.value, intrinsicJsonParse);
        try { deferred.resolve(valHandle); } finally { if (valHandle.alive) valHandle.dispose(); }
        pendingDeferreds.delete(deferred);
        drainPendingJobs();
      } catch (marshalErr) {
        rejectDeferredSafely(deferred, marshalErr);
      }
    });

    const callToolHostFn = ctx.newFunction('__invokeTool', (nameHandle, argsHandle) => {
      const toolName = nameHandle ? String(safeDumpQuickJS(ctx, nameHandle) ?? '') : '';
      const dumpedArgs = argsHandle ? safeDumpQuickJS(ctx, argsHandle) : {};
      const args: Record<string, unknown> =
        dumpedArgs && typeof dumpedArgs === 'object' && !Array.isArray(dumpedArgs)
          ? (dumpedArgs as Record<string, unknown>)
          : {};
      const deferred = ctx.newPromise();
      pendingDeferreds.add(deferred);
      const id = nextRpcId++;
      pendingRpcs.set(id, deferred);
      channel.postToHost({ type: 'rpc', id, kind: 'tool', toolName, args });
      return deferred.handle;
    });
    ctx.setProp(ctx.global, '__invokeTool', callToolHostFn);
    callToolHostFn.dispose();

    // 6. models.classify & models.generateImages
    const modelsObj = ctx.newObject();
    const classifyFn = ctx.newFunction('classify', (promptHandle, labelsHandle) => {
      const prompt = promptHandle ? String(safeDumpQuickJS(ctx, promptHandle) ?? '') : '';
      const rawLabels = labelsHandle ? safeDumpQuickJS(ctx, labelsHandle) : [];
      const labels = Array.isArray(rawLabels) ? rawLabels.map((item) => String(item)) : [];
      const deferred = ctx.newPromise();
      pendingDeferreds.add(deferred);
      if (!init.hasClassify) {
        rejectDeferredSafely(deferred, 'models.classify is unavailable: no Jev judgment model is configured.');
        return deferred.handle;
      }
      const id = nextRpcId++;
      pendingRpcs.set(id, deferred);
      channel.postToHost({ type: 'rpc', id, kind: 'classify', prompt, labels });
      return deferred.handle;
    });
    ctx.setProp(modelsObj, 'classify', classifyFn);
    classifyFn.dispose();

    const generateImagesFn = ctx.newFunction('generateImages', (promptHandle, optsHandle) => {
      const prompt = promptHandle ? String(safeDumpQuickJS(ctx, promptHandle) ?? '') : '';
      const dumpedOpts = optsHandle ? safeDumpQuickJS(ctx, optsHandle) : undefined;
      const optsObj =
        dumpedOpts && typeof dumpedOpts === 'object' && !Array.isArray(dumpedOpts)
          ? (dumpedOpts as Record<string, unknown>)
          : undefined;
      const deferred = ctx.newPromise();
      pendingDeferreds.add(deferred);
      if (!init.hasGenerateImages) {
        rejectDeferredSafely(deferred, 'models.generateImages is unavailable: no image generation provider is configured.');
        return deferred.handle;
      }
      const id = nextRpcId++;
      pendingRpcs.set(id, deferred);
      channel.postToHost({
        type: 'rpc',
        id,
        kind: 'generateImages',
        prompt,
        ...(optsObj !== undefined ? { options: optsObj } : {}),
      });
      return deferred.handle;
    });
    ctx.setProp(modelsObj, 'generateImages', generateImagesFn);
    generateImagesFn.dispose();
    ctx.setProp(ctx.global, 'models', modelsObj);
    modelsObj.dispose();

    // 7. Capture untamperable %Error%, %JSON.parse%, and %Promise.prototype.then% intrinsics before guest code runs,
    //    lock Promise species/constructor so guest mutations cannot hijack top-level settlement,
    //    and build ergonomic `tools` object with flat calls + nested namespace proxies.
    const toolNamesJson = JSON.stringify(init.catalog.map((c) => c.name));
    const bootstrapResult = ctx.evalCode(`
      (() => {
        const IntrinsicError = Error;
        const IntrinsicPromise = Promise;
        const intrinsicPromiseThen = IntrinsicPromise.prototype.then;
        const intrinsicJsonParse = JSON.parse;
        Object.defineProperty(IntrinsicPromise.prototype, 'constructor', {
          value: IntrinsicPromise,
          writable: false,
          configurable: false,
        });
        Object.defineProperty(IntrinsicPromise, Symbol.species, {
          get() { return IntrinsicPromise; },
          configurable: false,
        });
        const names = ${toolNamesJson};
        const nameSet = new Set(names);
        const invoke = (name, args) => __invokeTool(name, args === undefined ? {} : args);
        const root = Object.create(null);
        for (const name of names) {
          root[name] = (args) => invoke(name, args);
          const sepMatch = /^([a-zA-Z0-9_-]+)[.:](.+)$/.exec(name);
          if (sepMatch) {
            const ns = sepMatch[1];
            const member = sepMatch[2];
            if (!root[ns] || typeof root[ns] === 'function') {
              root[ns] = Object.create(null);
            }
            root[ns][member] = (args) => invoke(name, args);
          }
        }
        globalThis.tools = new Proxy(root, {
          get(target, prop) {
            if (typeof prop !== 'string') return undefined;
            if (prop in target) return target[prop];
            if (nameSet.has(prop)) return (args) => invoke(prop, args);
            throw new IntrinsicError('Unknown tool "' + prop + '". Use searchTools() or ALL_TOOLS to discover available tools.');
          }
        });
        return {
          makeError: (msg) => new IntrinsicError(msg),
          promiseThen: intrinsicPromiseThen,
          jsonParse: intrinsicJsonParse,
        };
      })();
    `);
    if (bootstrapResult.error) {
      const errText = formatQuickJSError(safeDumpQuickJS(ctx, bootstrapResult.error));
      if (bootstrapResult.error.alive) bootstrapResult.error.dispose();
      throw new Error(`Codemode bootstrap failed: ${errText}`);
    }
    try {
      intrinsicMakeError = ctx.getProp(bootstrapResult.value, 'makeError');
      intrinsicPromiseThen = ctx.getProp(bootstrapResult.value, 'promiseThen');
      intrinsicJsonParse = ctx.getProp(bootstrapResult.value, 'jsonParse');
    } finally {
      if (bootstrapResult.value.alive) bootstrapResult.value.dispose();
    }

    onOkHandle = ctx.newFunction('__gvAwaitOk', (valHandle) => {
      if (hostSettled || disposed) return;
      hostSettled = true;
      const dup = (valHandle ?? ctx.undefined).dup();
      const settledResult: SettledQuickJS = { value: dup };
      unconsumedSettled = settledResult;
      resolveTopPromise(settledResult);
    });
    onErrHandle = ctx.newFunction('__gvAwaitErr', (errHandle) => {
      if (hostSettled || disposed) return;
      hostSettled = true;
      const dup = (errHandle ?? ctx.undefined).dup();
      const settledResult: SettledQuickJS = { error: dup };
      unconsumedSettled = settledResult;
      resolveTopPromise(settledResult);
    });
    if (ctx.typeof(onOkHandle) !== 'function' || ctx.typeof(onErrHandle) !== 'function') {
      throw new Error('Codemode bootstrap failed: unable to allocate settlement callbacks.');
    }

    // 8. Evaluate transpiled script and await top-level promise via C-FFI + captured %Promise.prototype.then%
    const beforeEvalInterrupt = readInterruptReason();
    if (beforeEvalInterrupt !== null) {
      emitResult({ ok: false, error: capErrorText(beforeEvalInterrupt) });
      return;
    }

    const evalResult = ctx.evalCode(init.jsCode, 'codemode.ts');
    if (evalResult.error) {
      const errText = formatQuickJSError(safeDumpQuickJS(ctx, evalResult.error));
      if (evalResult.error.alive) evalResult.error.dispose();
      const reason = interruptedReason ?? readInterruptReason() ?? errText;
      emitResult({ ok: false, error: capErrorText(reason) });
      return;
    }

    try {
      const immediateState = ctx.getPromiseState(evalResult.value);
      if ('notAPromise' in immediateState && immediateState.notAPromise) {
        hostSettled = true;
        const settledResult: SettledQuickJS = { value: evalResult.value.dup() };
        unconsumedSettled = settledResult;
        resolveTopPromise(settledResult);
      } else if (immediateState.type === 'fulfilled') {
        hostSettled = true;
        const settledResult: SettledQuickJS = { value: immediateState.value };
        unconsumedSettled = settledResult;
        resolveTopPromise(settledResult);
      } else if (immediateState.type === 'rejected') {
        hostSettled = true;
        const settledResult: SettledQuickJS = { error: immediateState.error };
        unconsumedSettled = settledResult;
        resolveTopPromise(settledResult);
      } else if (immediateState.type === 'pending') {
        const attachRes = ctx.callFunction(intrinsicPromiseThen, evalResult.value, onOkHandle, onErrHandle);
        if (attachRes.error) {
          const errText = formatQuickJSError(safeDumpQuickJS(ctx, attachRes.error));
          if (attachRes.error.alive) attachRes.error.dispose();
          throw new Error(errText);
        }
        if (attachRes.value.alive) attachRes.value.dispose();
      }
    } finally {
      if (evalResult.value.alive) evalResult.value.dispose();
    }
    drainPendingJobs();

    const settled = await promiseState;

    if (settled.interrupted !== undefined) {
      emitResult({ ok: false, error: capErrorText(settled.interrupted) });
      return;
    }

    if (settled.error) {
      let errText: string;
      try {
        errText = formatQuickJSError(safeDumpQuickJS(ctx, settled.error));
      } finally {
        if (settled.error.alive) settled.error.dispose();
        unconsumedSettled = undefined;
      }
      const reason = interruptedReason ?? readInterruptReason() ?? errText;
      emitResult({ ok: false, error: capErrorText(reason) });
      return;
    }

    let returnVal: unknown;
    try {
      returnVal = settled.value ? safeDumpQuickJS(ctx, settled.value) : undefined;
    } finally {
      if (settled.value?.alive) settled.value.dispose();
      unconsumedSettled = undefined;
    }

    let serializedReturn: string | undefined;
    if (returnVal !== undefined) {
      const rawReturn = typeof returnVal === 'string' ? returnVal : safeJsonStringify(returnVal, 2);
      serializedReturn = rawReturn.length > CODEMODE_MAX_BUFFERED_OUTPUT_CHARS
        ? `${rawReturn.slice(0, CODEMODE_MAX_BUFFERED_OUTPUT_CHARS)}\n[codemode return value truncated]`
        : rawReturn;
    }

    emitResult({
      ok: true,
      ...(serializedReturn !== undefined ? { serializedReturn } : {}),
    });
  } catch (err) {
    const reason = interruptedReason ?? readInterruptReason() ?? (err instanceof Error ? err.message : String(err));
    emitResult({ ok: false, error: capErrorText(reason) });
  } finally {
    unsubscribeHostMessages?.();
    aborted = true;
    disposed = true;
    pendingRpcs.clear();
    if (unconsumedSettled) {
      try {
        if (unconsumedSettled.error?.alive) unconsumedSettled.error.dispose();
        if (unconsumedSettled.value?.alive) unconsumedSettled.value.dispose();
      } catch {
        // ignore settled handle cleanup errors
      }
      unconsumedSettled = undefined;
    }
    if (intrinsicMakeError) {
      try { if (intrinsicMakeError.alive) intrinsicMakeError.dispose(); } catch { /* ignore */ }
      intrinsicMakeError = undefined;
    }
    if (intrinsicPromiseThen) {
      try { if (intrinsicPromiseThen.alive) intrinsicPromiseThen.dispose(); } catch { /* ignore */ }
      intrinsicPromiseThen = undefined;
    }
    if (intrinsicJsonParse) {
      try { if (intrinsicJsonParse.alive) intrinsicJsonParse.dispose(); } catch { /* ignore */ }
      intrinsicJsonParse = undefined;
    }
    if (onOkHandle) {
      try { if (onOkHandle.alive) onOkHandle.dispose(); } catch { /* ignore */ }
      onOkHandle = undefined;
    }
    if (onErrHandle) {
      try { if (onErrHandle.alive) onErrHandle.dispose(); } catch { /* ignore */ }
      onErrHandle = undefined;
    }
    for (const deferred of pendingDeferreds) {
      try {
        deferred.dispose();
      } catch {
        // ignore deferred cleanup errors
      }
    }
    pendingDeferreds.clear();
    if (ctxRef) {
      try {
        ctxRef.dispose();
      } catch {
        // ignore teardown errors after interrupt
      }
      ctxRef = null;
    }
    if (runtimeRef) {
      try {
        runtimeRef.dispose();
      } catch {
        // ignore teardown errors after interrupt
      }
      runtimeRef = null;
    }
  }
}

interface WorkerThreadScope {
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  postMessage(message: unknown): void;
}

const isWorkerThread =
  typeof Bun !== 'undefined'
    ? !Bun.isMainThread
    : typeof (globalThis as { importScripts?: unknown }).importScripts === 'function';

if (isWorkerThread && typeof self !== 'undefined') {
  const workerSelf = self as unknown as WorkerThreadScope;
  let started = false;
  let activeMessageHandler: ((msg: CodemodeWorkerRpcResultMessage | CodemodeWorkerAbortMessage) => void) | null = null;

  workerSelf.onmessage = (event: { readonly data: unknown }): void => {
    const data = event.data as CodemodeHostToWorkerMessage | null | undefined;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'init') {
      if (started) return;
      started = true;
      const channel: CodemodeRunChannel = {
        postToHost(message: CodemodeWorkerToHostMessage): void {
          workerSelf.postMessage(message);
        },
        onHostMessage(handler): () => void {
          activeMessageHandler = handler;
          return () => {
            if (activeMessageHandler === handler) {
              activeMessageHandler = null;
            }
          };
        },
      };
      void executeCodemodeInQuickJS(data, channel).catch((err: unknown) => {
        try {
          workerSelf.postMessage({
            type: 'result',
            ok: false,
            error: capErrorText(err instanceof Error ? err.message : String(err)),
            consoleLines: [],
            textOutputs: [],
            images: [],
          } satisfies CodemodeWorkerResultMessage);
        } catch {
          // Host channel already closed.
        }
      });
      return;
    }
    if (data.type === 'rpc_result' || data.type === 'abort') {
      activeMessageHandler?.(data);
    }
  };

  workerSelf.postMessage({ type: 'ready' } satisfies CodemodeWorkerReadyMessage);
}
