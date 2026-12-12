import { newQuickJSWASMModuleFromVariant, type QuickJSContext, type QuickJSDeferredPromise, type QuickJSHandle } from 'quickjs-emscripten-core';
import RELEASE_SYNC from '@jitl/quickjs-wasmfile-release-sync';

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

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const FORBIDDEN_DUMP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface CodemodeToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly schema: Record<string, unknown>;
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
  readonly callTool: CodemodeToolCaller;
}

function sanitizeValue(val: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (val === null || val === undefined) return val;
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') return val;
  if (typeof val === 'bigint') return val.toString();
  if (typeof val !== 'object') return String(val);
  if (depth >= 64) return '[MaxDepth]';
  if (seen.has(val)) return '[Circular]';
  seen.add(val);
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeValue(item, depth + 1, seen));
  }
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (FORBIDDEN_DUMP_KEYS.has(k)) continue;
    out[k] = sanitizeValue(v, depth + 1, seen);
  }
  return out;
}

export function safeDumpQuickJS(ctx: QuickJSContext, handle: QuickJSHandle): unknown {
  try {
    return sanitizeValue(ctx.dump(handle));
  } catch (err) {
    return `[Unserializable: ${err instanceof Error ? err.message : String(err)}]`;
  }
}

export function toQuickJSValue(ctx: QuickJSContext, val: unknown, depth = 0, seen = new WeakSet<object>()): QuickJSHandle {
  if (val === undefined) return ctx.undefined;
  if (val === null) return ctx.null;
  if (typeof val === 'boolean') return val ? ctx.true : ctx.false;
  if (typeof val === 'number') return ctx.newNumber(Number.isFinite(val) ? val : 0);
  if (typeof val === 'string') return ctx.newString(val);
  if (typeof val === 'bigint') return ctx.newString(val.toString());
  if (typeof val !== 'object' || depth >= 64) return ctx.newString(String(val));
  if (seen.has(val)) return ctx.newString('[Circular]');
  seen.add(val);

  if (Array.isArray(val)) {
    const arr = ctx.newArray();
    for (let i = 0; i < val.length; i += 1) {
      const elem = toQuickJSValue(ctx, val[i], depth + 1, seen);
      ctx.setProp(arr, i, elem);
      elem.dispose();
    }
    return arr;
  }

  const obj = ctx.newObject();
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (FORBIDDEN_DUMP_KEYS.has(k)) continue;
    const h = toQuickJSValue(ctx, v, depth + 1, seen);
    ctx.setProp(obj, k, h);
    h.dispose();
  }
  return obj;
}

/**
 * BM25 (`k1=1.5`, `b=0.75`, `+3` substring boost) tool catalog search inside QuickJS codemode.
 */
export function bm25SearchTools(
  descriptors: readonly CodemodeToolDescriptor[],
  query: string,
  limit = 10,
): CodemodeToolDescriptor[] {
  const maxLimit = Math.max(1, Math.min(50, Math.floor(limit)));
  const qLower = query.trim().toLowerCase();
  if (!qLower) return descriptors.slice(0, maxLimit);
  const terms = qLower.split(/[^a-z0-9_.-]+/).filter((t) => t.length > 0);
  if (terms.length === 0) return descriptors.slice(0, maxLimit);

  const docs = descriptors.map((d) => {
    const text = `${d.name} ${d.description} ${JSON.stringify(d.schema)}`.toLowerCase();
    const toks = text.split(/[^a-z0-9_.-]+/).filter((t) => t.length > 0);
    const freq = new Map<string, number>();
    for (const tok of toks) freq.set(tok, (freq.get(tok) ?? 0) + 1);
    return { d, text, len: Math.max(1, toks.length), freq };
  });
  const avgLen = docs.reduce((s, doc) => s + doc.len, 0) / Math.max(1, docs.length);
  const N = docs.length;
  const k1 = 1.5;
  const b = 0.75;

  const scored = docs
    .map((doc) => {
      let score = 0;
      for (const term of terms) {
        const df = docs.filter((other) => other.freq.has(term)).length;
        const idf = Math.log((N - df + 0.5) / (df + 0.5) + 1);
        const tf = doc.freq.get(term) ?? 0;
        if (tf > 0) {
          score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (doc.len / avgLen))));
        }
        if (doc.d.name.toLowerCase().includes(term) || doc.text.includes(term)) {
          score += 3;
        }
      }
      return { d: doc.d, score };
    })
    .filter((entry) => entry.score > 0);

  scored.sort((a, b2) => b2.score - a.score);
  return scored.slice(0, maxLimit).map((s) => s.d);
}

let cachedQuickJS: Awaited<ReturnType<typeof newQuickJSWASMModuleFromVariant>> | undefined;

async function getQuickJSModule(): Promise<Awaited<ReturnType<typeof newQuickJSWASMModuleFromVariant>>> {
  if (!cachedQuickJS) {
    cachedQuickJS = await newQuickJSWASMModuleFromVariant(RELEASE_SYNC);
  }
  return cachedQuickJS;
}

/**
 * Execute transpiled JS inside a fresh isolated QuickJS-WASM runtime with strict memory/stack/time caps.
 */
export async function executeCodemodeInQuickJS(params: CodemodeRunParams): Promise<CodemodeExecutionResult> {
  const quickjs = await getQuickJSModule();
  const runtime = quickjs.newRuntime();
  const memMb = Math.max(16, Math.min(1024, Math.floor(params.maxMemoryMb || 256)));
  runtime.setMemoryLimit(memMb * 1024 * 1024);
  runtime.setMaxStackSize(256 * 1024);

  const interruptView = params.interruptBuf ? new Int32Array(params.interruptBuf) : undefined;
  const deadline = Date.now() + Math.max(50, params.timeoutMs);
  let timedOut = false;
  let aborted = false;
  let disposed = false;

  const checkStopped = (): boolean => {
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

  try {
    // 1. Tamper-resistant bootstrap: lock Promise constructor & Symbol.species before guest runs
    const lockRes = ctx.evalCode(`
      Object.defineProperty(Promise.prototype, 'constructor', { value: Promise, writable: false, configurable: false });
      Object.defineProperty(Promise, Symbol.species, { value: Promise, writable: false, configurable: false });
    `, '<bootstrap>');
    if (lockRes.error) {
      const msg = String(safeDumpQuickJS(ctx, lockRes.error));
      lockRes.error.dispose();
      throw new Error(`Bootstrap lock failed: ${msg}`);
    }
    lockRes.value.dispose();

    // 2. Host output functions (`console.*`, `text`, `image`)
    const makeConsoleFn = (level: string): QuickJSHandle =>
      ctx.newFunction(level, (...args) => {
        if (consoleLines.length >= CODEMODE_MAX_CONSOLE_LINES) return;
        const parts = args.map((a) => {
          const d = safeDumpQuickJS(ctx, a);
          return typeof d === 'string' ? d : JSON.stringify(d);
        });
        const line = level === 'log' ? parts.join(' ') : `[${level}] ${parts.join(' ')}`;
        if (bufferedChars + line.length <= CODEMODE_MAX_BUFFERED_OUTPUT_CHARS) {
          consoleLines.push(line);
          bufferedChars += line.length;
        }
      });
    const consoleObj = ctx.newObject();
    for (const lvl of ['log', 'info', 'warn', 'error']) {
      const fn = makeConsoleFn(lvl);
      ctx.setProp(consoleObj, lvl, fn);
      fn.dispose();
    }
    ctx.setProp(ctx.global, 'console', consoleObj);
    consoleObj.dispose();

    const textFn = ctx.newFunction('text', (valHandle) => {
      if (textOutputs.length >= CODEMODE_MAX_TEXT_OUTPUTS) return;
      const d = safeDumpQuickJS(ctx, valHandle);
      const str = typeof d === 'string' ? d : JSON.stringify(d, null, 2);
      if (bufferedChars + str.length <= CODEMODE_MAX_BUFFERED_OUTPUT_CHARS) {
        textOutputs.push(str);
        bufferedChars += str.length;
      }
    });
    ctx.setProp(ctx.global, 'text', textFn);
    textFn.dispose();

    const imageFn = ctx.newFunction('image', (dataHandle, mimeHandle) => {
      if (images.length >= CODEMODE_MAX_IMAGES) {
        return { error: ctx.newError(`codemode image cap exceeded (max ${CODEMODE_MAX_IMAGES})`) };
      }
      const rawData = String(safeDumpQuickJS(ctx, dataHandle) ?? '');
      let mime = mimeHandle ? String(safeDumpQuickJS(ctx, mimeHandle) ?? '') : '';
      let base64 = rawData;
      const dataUrlMatch = /^data:(image\/[a-z]+);base64,(.+)$/i.exec(rawData);
      if (dataUrlMatch) {
        mime = dataUrlMatch[1]!.toLowerCase();
        base64 = dataUrlMatch[2]!;
      } else if (!mime) {
        mime = 'image/png';
      }
      if (!ALLOWED_IMAGE_MIMES.has(mime)) {
        return { error: ctx.newError(`Unsupported image mimeType "${mime}" (allowed: png, jpeg, gif, webp)`) };
      }
      if (base64.length > CODEMODE_MAX_IMAGE_DATA_CHARS || totalImageChars + base64.length > CODEMODE_MAX_TOTAL_IMAGE_CHARS) {
        return { error: ctx.newError('codemode image payload exceeds byte budget') };
      }
      images.push({ mimeType: mime, dataBase64: base64 });
      totalImageChars += base64.length;
      return ctx.undefined;
    });
    ctx.setProp(ctx.global, 'image', imageFn);
    imageFn.dispose();

    // 3. Branch-scoped KV store (`store`, `load`, `listStoreKeys`)
    const storeFn = ctx.newFunction('store', (keyHandle, valHandle) => {
      const key = String(safeDumpQuickJS(ctx, keyHandle) ?? '');
      if (!key || key.length > CODEMODE_MAX_STORE_KEY_CHARS || FORBIDDEN_DUMP_KEYS.has(key)) {
        return { error: ctx.newError(`Invalid store key "${key.slice(0, 40)}"`) };
      }
      if (storeWrites >= CODEMODE_MAX_STORE_WRITES) {
        return { error: ctx.newError(`store write cap exceeded (${CODEMODE_MAX_STORE_WRITES})`) };
      }
      const val = sanitizeValue(safeDumpQuickJS(ctx, valHandle));
      const encoded = JSON.stringify(val) ?? 'null';
      const bytes = Buffer.byteLength(encoded, 'utf8');
      if (bytes > CODEMODE_MAX_STORE_VALUE_BYTES) {
        return { error: ctx.newError(`store value exceeds ${CODEMODE_MAX_STORE_VALUE_BYTES} bytes`) };
      }
      const prevBytes = key in kvStore ? Buffer.byteLength(JSON.stringify(kvStore[key]) ?? '', 'utf8') : 0;
      const isNewKey = !(key in kvStore);
      if (isNewKey && Object.keys(kvStore).length >= CODEMODE_MAX_STORE_KEYS) {
        return { error: ctx.newError(`store key count cap exceeded (${CODEMODE_MAX_STORE_KEYS})`) };
      }
      if (storeTotalBytes - prevBytes + bytes > CODEMODE_MAX_STORE_TOTAL_BYTES) {
        return { error: ctx.newError(`store total size cap exceeded (${CODEMODE_MAX_STORE_TOTAL_BYTES} bytes)`) };
      }
      if (storeWrittenBytes + bytes > CODEMODE_MAX_STORE_WRITTEN_BYTES) {
        return { error: ctx.newError(`store per-run write byte cap exceeded (${CODEMODE_MAX_STORE_WRITTEN_BYTES} bytes)`) };
      }
      kvStore[key] = val;
      storeUpdates[key] = val;
      storeTotalBytes = storeTotalBytes - prevBytes + bytes;
      storeWrites += 1;
      storeWrittenBytes += bytes;
      return ctx.undefined;
    });
    ctx.setProp(ctx.global, 'store', storeFn);
    storeFn.dispose();

    const loadFn = ctx.newFunction('load', (keyHandle) => {
      const key = String(safeDumpQuickJS(ctx, keyHandle) ?? '');
      if (!key || FORBIDDEN_DUMP_KEYS.has(key) || !(key in kvStore)) return ctx.undefined;
      return toQuickJSValue(ctx, kvStore[key]);
    });
    ctx.setProp(ctx.global, 'load', loadFn);
    loadFn.dispose();

    const listKeysFn = ctx.newFunction('listStoreKeys', () => toQuickJSValue(ctx, Object.keys(kvStore)));
    ctx.setProp(ctx.global, 'listStoreKeys', listKeysFn);
    listKeysFn.dispose();

    // 4. Discovery helpers (`ALL_TOOLS`, `searchTools`, `describeTool`, `describeNamespace`)
    const allToolsHandle = toQuickJSValue(
      ctx,
      params.toolDescriptors.map((d) => ({ name: d.name, description: d.description })),
    );
    ctx.setProp(ctx.global, 'ALL_TOOLS', allToolsHandle);
    allToolsHandle.dispose();

    const searchToolsFn = ctx.newFunction('searchTools', (qHandle, limitHandle) => {
      const q = String(safeDumpQuickJS(ctx, qHandle) ?? '');
      const lim = limitHandle ? Number(safeDumpQuickJS(ctx, limitHandle)) : 10;
      return toQuickJSValue(ctx, bm25SearchTools(params.toolDescriptors, q, Number.isFinite(lim) ? lim : 10));
    });
    ctx.setProp(ctx.global, 'searchTools', searchToolsFn);
    searchToolsFn.dispose();

    const describeToolFn = ctx.newFunction('describeTool', (nameHandle) => {
      const name = String(safeDumpQuickJS(ctx, nameHandle) ?? '');
      const found = params.toolDescriptors.find((d) => d.name === name);
      return found ? toQuickJSValue(ctx, found) : ctx.undefined;
    });
    ctx.setProp(ctx.global, 'describeTool', describeToolFn);
    describeToolFn.dispose();

    const describeNsFn = ctx.newFunction('describeNamespace', (prefixHandle) => {
      const prefix = String(safeDumpQuickJS(ctx, prefixHandle) ?? '');
      const matches = params.toolDescriptors.filter(
        (d) => d.name.startsWith(`${prefix}.`) || d.name.startsWith(`${prefix}:`) || d.name.startsWith(`${prefix}_`),
      );
      return toQuickJSValue(ctx, matches);
    });
    ctx.setProp(ctx.global, 'describeNamespace', describeNsFn);
    describeNsFn.dispose();

    // 5. Host tool bridge (`__gv_call_tool(name, args)`) + `tools.*` & `models.*` proxies
    const callToolHostFn = ctx.newFunction('__gv_call_tool', (nameHandle, argsHandle) => {
      const name = String(safeDumpQuickJS(ctx, nameHandle) ?? '');
      const rawArgs = argsHandle ? safeDumpQuickJS(ctx, argsHandle) : {};
      const argsObj: Record<string, unknown> =
        typeof rawArgs === 'object' && rawArgs !== null && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};
      const deferred = ctx.newPromise();
      if (name === 'codemode') {
        const err = ctx.newError('Recursive codemode invocation is forbidden.');
        deferred.reject(err);
        err.dispose();
        return deferred.handle;
      }
      pendingDeferreds.add(deferred);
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
          const h = toQuickJSValue(ctx, unwrapped);
          deferred.resolve(h);
          h.dispose();
        })
        .catch((err: unknown) => {
          if (disposed || !pendingDeferreds.delete(deferred)) return;
          const msg = err instanceof Error ? err.message : String(err);
          const eh = ctx.newError(msg.slice(0, CODEMODE_MAX_ERROR_CHARS));
          deferred.reject(eh);
          eh.dispose();
        })
        .finally(() => {
          pendingHostPromises.delete(p);
        });
      pendingHostPromises.add(p);
      return deferred.handle;
    });
    ctx.setProp(ctx.global, '__gv_call_tool', callToolHostFn);
    callToolHostFn.dispose();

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
      const msg = String(safeDumpQuickJS(ctx, proxyBootstrap.error));
      proxyBootstrap.error.dispose();
      throw new Error(`Proxy bootstrap failed: ${msg}`);
    }
    proxyBootstrap.value.dispose();

    // 6. Evaluate guest code and pump async microtasks / host tool promises until settled
    const evalRes = ctx.evalCode(params.jsCode, '<codemode>');
    if (evalRes.error) {
      const dumped = safeDumpQuickJS(ctx, evalRes.error);
      evalRes.error.dispose();
      const errMsg = typeof dumped === 'string' ? dumped : JSON.stringify(dumped);
      return {
        ok: false,
        consoleLines,
        textOutputs,
        images,
        storeUpdates,
        error: errMsg.slice(0, CODEMODE_MAX_ERROR_CHARS),
        ...(timedOut ? { timedOut: true } : {}),
        ...(aborted ? { aborted: true } : {}),
      };
    }

    const resultHandle = evalRes.value;
    try {
      // Drain microtasks and await any bridged host tool calls
      while (true) {
        while (runtime.hasPendingJob()) {
          const job = runtime.executePendingJobs(64);
          if (job.error) {
            const dumped = safeDumpQuickJS(ctx, job.error);
            job.error.dispose();
            return {
              ok: false,
              consoleLines,
              textOutputs,
              images,
              storeUpdates,
              error: (typeof dumped === 'string' ? dumped : JSON.stringify(dumped)).slice(0, CODEMODE_MAX_ERROR_CHARS),
              ...(timedOut ? { timedOut: true } : {}),
              ...(aborted ? { aborted: true } : {}),
            };
          }
          if (timedOut || aborted) break;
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
              (deadlineTimer as unknown as { unref?: () => void }).unref?.();
              if (interruptView) {
                pollTimer = setInterval(() => {
                  if (checkStopped()) resolveStop();
                }, 15);
                (pollTimer as unknown as { unref?: () => void }).unref?.();
              }
            }),
          ]);
        } finally {
          if (deadlineTimer) clearTimeout(deadlineTimer);
          if (pollTimer) clearInterval(pollTimer);
        }
        checkStopped();
      }

      if (timedOut || aborted) {
        return {
          ok: false,
          consoleLines,
          textOutputs,
          images,
          storeUpdates,
          error: aborted ? 'codemode execution aborted' : `codemode execution timed out after ${params.timeoutMs}ms`,
          ...(timedOut ? { timedOut: true } : {}),
          ...(aborted ? { aborted: true } : {}),
        };
      }

      const promiseState = ctx.getPromiseState(resultHandle);
      if (promiseState.type === 'rejected') {
        const dumped = safeDumpQuickJS(ctx, promiseState.error);
        promiseState.error.dispose();
        return {
          ok: false,
          consoleLines,
          textOutputs,
          images,
          storeUpdates,
          error: (typeof dumped === 'string' ? dumped : JSON.stringify(dumped)).slice(0, CODEMODE_MAX_ERROR_CHARS),
        };
      }
      if (promiseState.type === 'fulfilled') {
        const val = safeDumpQuickJS(ctx, promiseState.value);
        promiseState.value.dispose();
        return {
          ok: true,
          returnValue: val,
          consoleLines,
          textOutputs,
          images,
          storeUpdates,
        };
      }
      return {
        ok: true,
        returnValue: safeDumpQuickJS(ctx, resultHandle),
        consoleLines,
        textOutputs,
        images,
        storeUpdates,
      };
    } finally {
      resultHandle.dispose();
    }
  } finally {
    disposed = true;
    for (const def of [...pendingDeferreds]) {
      try { def.dispose(); } catch { /* ignore */ }
    }
    pendingDeferreds.clear();
    ctx.dispose();
    runtime.dispose();
  }
}

// Worker thread message bridge (when spawned via `new Worker(new URL('./sandbox-worker.ts', import.meta.url))`)
const workerScope = globalThis as unknown as {
  postMessage?: (msg: unknown) => void;
  onmessage?: ((ev: MessageEvent) => void) | null;
};
const isWorkerRuntime = typeof Bun !== 'undefined' && !Bun.isMainThread && typeof workerScope.postMessage === 'function';

if (isWorkerRuntime) {
  const pendingCalls = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let nextCallId = 1;

  workerScope.onmessage = (ev: MessageEvent) => {
    const msg = ev.data as
      | { type: 'run'; jsCode: string; toolDescriptors: CodemodeToolDescriptor[]; initialStore: Record<string, unknown>; timeoutMs: number; maxMemoryMb: number; interruptBuf: SharedArrayBuffer }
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
        callTool: (name, args) =>
          new Promise<unknown>((resolve, reject) => {
            const callId = nextCallId++;
            pendingCalls.set(callId, { resolve, reject });
            workerScope.postMessage?.({ type: 'tool-call', callId, name, args });
          }),
      }).then(
        (result) => workerScope.postMessage?.({ type: 'done', result }),
        (err: unknown) =>
          workerScope.postMessage?.({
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
  };
}
