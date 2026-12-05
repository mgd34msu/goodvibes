/**
 * QuickJS-WASM isolated execution host for `limited` (non-`trusted`) plugins.
 *
 * Unlike `trusted` plugins — which require explicit owner confirmation and run
 * in-process with full runtime access — `limited` plugins execute inside a
 * fresh QuickJS-WASM VM with:
 * - Zero access to host `process`, `Bun`, `fs`, `child_process`, `fetch`, or `require`.
 * - Bounded heap (64 MB) and per-invocation interrupt timeout (10 s).
 * - Only the capability-checked `PluginAPI` host bridge methods exposed.
 */

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, resolve, sep } from 'node:path';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSSyncVariant,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import RELEASE_SYNC from '@jitl/quickjs-wasmfile-release-sync';
import { PluginTierRefusalError, type PluginAPI, type PluginPanelDefinition } from './api.js';
import type { HookDefinition, HookEvent, HookResult } from '../hooks/types.js';
import type { PluginEntryPoint } from './loader.js';

const LIMITED_PLUGIN_MEMORY_BYTES = 64 * 1024 * 1024;
const LIMITED_PLUGIN_TIMEOUT_MS = 10_000;
const MAX_MARSHAL_DEPTH = 64;
const MAX_LIMITED_PLUGIN_FILE_BYTES = 2 * 1024 * 1024;
const ALLOWED_PLUGIN_EXTENSIONS = new Set<string>(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json']);
const RESOLVE_EXTENSIONS = [
  '',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '/index.ts',
  '/index.tsx',
  '/index.js',
  '/index.mjs',
  '/index.cjs',
] as const;

type StrictTranspilerOptions = Omit<Bun.TranspilerOptions, 'macro'> & {
  readonly macro?: Bun.TranspilerOptions['macro'] | false;
};

interface CachedPluginSource {
  readonly contents: string;
  readonly loader: 'js' | 'jsx' | 'json';
}

const TIER_REFUSAL_TOKEN_RE = /\[gv-tier-refusal:\d+\]/;

/**
 * Instantiate a fresh QuickJS WASM module per plugin so each untrusted plugin
 * gets isolated linear memory, using the workspace's declared core + wasmfile deps.
 */
function loadQuickJsModule(): Promise<QuickJSWASMModule> {
  const variant = ('default' in (RELEASE_SYNC as object)
    ? (RELEASE_SYNC as unknown as { default: QuickJSSyncVariant }).default
    : (RELEASE_SYNC as unknown as QuickJSSyncVariant));
  return newQuickJSWASMModuleFromVariant(variant);
}

function isWithinRoot(candidatePath: string, rootDir: string): boolean {
  return candidatePath === rootDir || candidatePath.startsWith(rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`);
}

function tryRealpath(target: string): string | null {
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
}

function formatVmErrorMessage(dumped: unknown): string {
  if (typeof dumped === 'string') return dumped;
  if (dumped && typeof dumped === 'object') {
    const record = dumped as Record<string, unknown>;
    const msg = record['message'];
    const name = record['name'];
    if (typeof msg === 'string') {
      if (typeof name === 'string' && name.length > 0 && name !== 'Error') {
        return `${name}: ${msg}`;
      }
      return msg;
    }
  }
  try {
    return JSON.stringify(dumped) ?? String(dumped);
  } catch {
    return String(dumped);
  }
}

/**
 * Recursively convert a host value into QuickJS handles without calling `evalCode`.
 * Uses `setProp` for normal keys (keeping properties writable in strict mode) and
 * `defineProp` exclusively for `__proto__` so it is defined as an own data property
 * rather than mutating the object's prototype chain.
 */
function toQuickJsValue(
  ctx: QuickJSContext,
  value: unknown,
  seen: WeakSet<object> = new WeakSet<object>(),
  depth = 0,
): QuickJSHandle {
  if (value === undefined) return ctx.undefined;
  if (value === null) return ctx.null;
  if (typeof value === 'boolean') return value ? ctx.true : ctx.false;
  if (typeof value === 'number') return ctx.newNumber(value);
  if (typeof value === 'string') return ctx.newString(value);
  if (typeof value === 'bigint') return ctx.newString(value.toString());
  if (typeof value !== 'object') return ctx.undefined;
  if (depth >= MAX_MARSHAL_DEPTH) return ctx.undefined;
  if (value instanceof Date) return ctx.newString(value.toISOString());
  if (seen.has(value)) return ctx.undefined;

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const arr = ctx.newArray();
      try {
        for (let i = 0; i < value.length; i++) {
          const itemHandle = toQuickJsValue(ctx, value[i], seen, depth + 1);
          try {
            ctx.setProp(arr, i, itemHandle);
          } finally {
            itemHandle.dispose();
          }
        }
        return arr;
      } catch (err) {
        arr.dispose();
        throw err;
      }
    }

    if (ArrayBuffer.isView(value)) {
      const arr = ctx.newArray();
      try {
        if (
          value instanceof Int8Array
          || value instanceof Uint8Array
          || value instanceof Uint8ClampedArray
          || value instanceof Int16Array
          || value instanceof Uint16Array
          || value instanceof Int32Array
          || value instanceof Uint32Array
          || value instanceof Float32Array
          || value instanceof Float64Array
        ) {
          for (let i = 0; i < value.length; i++) {
            const itemHandle = ctx.newNumber(value[i]!);
            try {
              ctx.setProp(arr, i, itemHandle);
            } finally {
              itemHandle.dispose();
            }
          }
        } else if (value instanceof BigInt64Array || value instanceof BigUint64Array) {
          for (let i = 0; i < value.length; i++) {
            const itemHandle = ctx.newString(value[i]!.toString());
            try {
              ctx.setProp(arr, i, itemHandle);
            } finally {
              itemHandle.dispose();
            }
          }
        } else {
          const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
          for (let i = 0; i < bytes.length; i++) {
            const itemHandle = ctx.newNumber(bytes[i]!);
            try {
              ctx.setProp(arr, i, itemHandle);
            } finally {
              itemHandle.dispose();
            }
          }
        }
        return arr;
      } catch (err) {
        arr.dispose();
        throw err;
      }
    }

    const obj = ctx.newObject();
    try {
      for (const [key, entryValue] of Object.entries(value)) {
        if (entryValue === undefined || typeof entryValue === 'function' || typeof entryValue === 'symbol') {
          continue;
        }
        const propHandle = toQuickJsValue(ctx, entryValue, seen, depth + 1);
        try {
          if (key === '__proto__') {
            ctx.defineProp(obj, key, {
              value: propHandle,
              enumerable: true,
              configurable: true,
            });
          } else {
            ctx.setProp(obj, key, propHandle);
          }
        } finally {
          propHandle.dispose();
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

function transpilerLoaderForExtension(ext: string): 'ts' | 'tsx' | 'js' | 'jsx' {
  if (ext === '.ts') return 'ts';
  if (ext === '.tsx') return 'tsx';
  if (ext === '.jsx') return 'jsx';
  return 'js';
}

function resolveRelativePluginModule(baseDir: string, specifier: string, realRoot: string): string {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    throw new Error(`Limited plugins cannot import host or external module '${specifier}'`);
  }
  if (specifier.includes('\0') || specifier.includes('?') || specifier.includes('#')) {
    throw new Error(`Limited plugin import '${specifier}' contains disallowed specifier characters`);
  }
  const candidate = resolve(baseDir, specifier);
  let escapedRoot = false;
  let disallowedExt: string | undefined;
  for (const ext of RESOLVE_EXTENSIONS) {
    const real = tryRealpath(`${candidate}${ext}`);
    if (real === null) continue;
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(real);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    if (!isWithinRoot(real, realRoot)) {
      escapedRoot = true;
      continue;
    }
    const resolvedExt = extname(real).toLowerCase();
    if (!ALLOWED_PLUGIN_EXTENSIONS.has(resolvedExt)) {
      disallowedExt = resolvedExt || '(none)';
      continue;
    }
    return real;
  }
  const candidateReal = tryRealpath(candidate);
  if (escapedRoot || (candidateReal !== null && !isWithinRoot(candidateReal, realRoot)) || !isWithinRoot(candidate, realRoot)) {
    throw new Error(`Limited plugin import '${specifier}' resolves outside the plugin directory`);
  }
  if (disallowedExt !== undefined) {
    throw new Error(`Limited plugin import '${specifier}' targets disallowed file extension '${disallowedExt}'`);
  }
  throw new Error(`Limited plugin import '${specifier}' could not be resolved inside the plugin directory`);
}

/**
 * Compile and bundle a `limited` plugin entry (TS/TSX/ESM/CJS + local relative imports)
 * into a self-contained CommonJS string via pre-flight AST validation (`Bun.Transpiler`
 * with `macro: false` and `allowBunRuntime: false`) followed by an in-memory `Bun.build`
 * served strictly from the validated source cache.
 */
async function bundleLimitedPluginSource(entryPath: string, pluginDir?: string): Promise<string> {
  const realEntry = tryRealpath(entryPath);
  if (realEntry === null) {
    throw new Error(`Isolated plugin entry '${entryPath}' does not exist`);
  }
  const realRoot = tryRealpath(pluginDir ?? dirname(realEntry)) ?? resolve(pluginDir ?? dirname(realEntry));
  if (!isWithinRoot(realEntry, realRoot)) {
    throw new Error(`Isolated plugin entry '${entryPath}' resolves outside the plugin directory`);
  }

  const visited = new Set<string>();
  const sourceCache = new Map<string, CachedPluginSource>();
  const resolvedImports = new Map<string, Map<string, string>>();

  const validateAndCacheFile = (realPath: string): void => {
    if (visited.has(realPath)) return;
    if (!isWithinRoot(realPath, realRoot)) {
      throw new Error(`Limited plugin module '${realPath}' resolves outside the plugin directory`);
    }
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(realPath);
    } catch {
      throw new Error(`Isolated plugin module '${realPath}' cannot be read`);
    }
    if (!st.isFile()) {
      throw new Error(`Isolated plugin module '${realPath}' is not a regular file`);
    }
    if (st.size > MAX_LIMITED_PLUGIN_FILE_BYTES) {
      throw new Error(`Isolated plugin module '${realPath}' exceeds maximum allowed size (${MAX_LIMITED_PLUGIN_FILE_BYTES} bytes)`);
    }
    const ext = extname(realPath).toLowerCase();
    if (!ALLOWED_PLUGIN_EXTENSIONS.has(ext)) {
      throw new Error(`Isolated plugin module '${realPath}' has disallowed extension '${ext || '(none)'}'`);
    }

    visited.add(realPath);
    const raw = readFileSync(realPath, 'utf-8');

    if (ext === '.json') {
      try {
        JSON.parse(raw);
      } catch (err) {
        throw new Error(`Isolated plugin JSON module '${realPath}' is invalid: ${err instanceof Error ? err.message : String(err)}`);
      }
      sourceCache.set(realPath, { contents: raw, loader: 'json' });
      return;
    }

    const loader = transpilerLoaderForExtension(ext);
    const transpilerOptions: StrictTranspilerOptions = {
      loader,
      allowBunRuntime: false,
      macro: false,
    };
    const transpiler = new Bun.Transpiler(transpilerOptions as Bun.TranspilerOptions);
    const imports = transpiler.scanImports(raw);
    const transpiled = transpiler.transformSync(raw);

    sourceCache.set(realPath, {
      contents: transpiled,
      loader: loader === 'tsx' || loader === 'jsx' ? 'jsx' : 'js',
    });

    const importMap = new Map<string, string>();
    resolvedImports.set(realPath, importMap);
    const baseDir = dirname(realPath);
    for (const imp of imports) {
      const targetPath = resolveRelativePluginModule(baseDir, imp.path, realRoot);
      importMap.set(imp.path, targetPath);
      validateAndCacheFile(targetPath);
    }
  };

  validateAndCacheFile(realEntry);

  let rejection: Error | undefined;
  const reject: (message: string) => never = (message) => {
    const err = new Error(message);
    rejection ??= err;
    throw err;
  };

  let buildResult: Awaited<ReturnType<typeof Bun.build>>;
  try {
    buildResult = await Bun.build({
      entrypoints: [realEntry],
      format: 'cjs',
      target: 'browser',
      env: 'disable',
      throw: false,
      plugins: [
        {
          name: 'limited-plugin-isolation',
          setup(build) {
            build.onResolve({ filter: /.*/ }, (args) => {
              if (
                (args.kind === 'entry-point-build' || args.kind === 'entry-point-run')
                && args.path === realEntry
                && sourceCache.has(realEntry)
              ) {
                return { path: realEntry };
              }
              const importerMap = args.importer ? resolvedImports.get(args.importer) : undefined;
              const mapped = importerMap?.get(args.path);
              if (mapped !== undefined && sourceCache.has(mapped)) {
                return { path: mapped };
              }
              if (args.path.startsWith('./') || args.path.startsWith('../')) {
                const baseDir = args.resolveDir || dirname(args.importer || realEntry);
                const candidate = resolve(baseDir, args.path);
                for (const ext of RESOLVE_EXTENSIONS) {
                  const direct = `${candidate}${ext}`;
                  if (sourceCache.has(direct)) {
                    return { path: direct };
                  }
                }
              }
              reject(`Limited plugins cannot import module '${args.path}'`);
            });

            build.onLoad({ filter: /.*/ }, (args) => {
              const cached = sourceCache.get(args.path);
              if (!cached) {
                reject(`Limited plugin module '${args.path}' was not pre-validated`);
              }
              return { contents: cached.contents, loader: cached.loader };
            });
          },
        },
      ],
    });
  } catch (err) {
    if (rejection) throw rejection;
    throw err;
  }

  if (rejection) throw rejection;
  if (!buildResult.success || buildResult.outputs.length === 0) {
    const details = buildResult.logs.map((entry) => entry.message).filter(Boolean).join('; ');
    throw new Error(`Isolated plugin bundle failed${details ? `: ${details}` : ''}`);
  }
  return buildResult.outputs[0]!.text();
}

function drainPendingJobs(
  ctx: QuickJSContext,
  runtime: QuickJSRuntime,
  runUnderActiveDeadline: <T>(fn: () => T) => T,
  onError: (dumped: unknown) => never,
): void {
  while (runtime.hasPendingJob()) {
    const jobResult = runUnderActiveDeadline(() => runtime.executePendingJobs());
    if (jobResult.error) {
      const dumped = ctx.dump(jobResult.error);
      if (ctx.alive && jobResult.error.alive) jobResult.error.dispose();
      onError(dumped);
    }
  }
}

async function awaitQuickJsResult(
  ctx: QuickJSContext,
  runtime: QuickJSRuntime,
  handle: QuickJSHandle,
  runUnderActiveDeadline: <T>(fn: () => T) => T,
  getRemainingDeadlineMs: () => number,
  isDisposed: () => boolean,
  disposedPromise: Promise<void>,
  pendingHostPromises: ReadonlySet<Promise<void>>,
  resolveVmError: (dumped: unknown) => Error,
): Promise<unknown> {
  while (true) {
    if (isDisposed()) {
      throw new Error('Isolated plugin runtime has been disposed.');
    }

    drainPendingJobs(ctx, runtime, runUnderActiveDeadline, (dumped) => {
      throw resolveVmError(dumped);
    });

    if (isDisposed()) {
      throw new Error('Isolated plugin runtime has been disposed.');
    }

    const state = ctx.getPromiseState(handle);
    if (state.type === 'fulfilled' && state.notAPromise) {
      return ctx.dump(handle);
    }
    if (state.type === 'fulfilled') {
      try {
        return ctx.dump(state.value);
      } finally {
        if (ctx.alive && state.value.alive) state.value.dispose();
      }
    }
    if (state.type === 'rejected') {
      let dumped: unknown;
      try {
        dumped = ctx.dump(state.error);
      } finally {
        if (ctx.alive && state.error.alive) state.error.dispose();
      }
      throw resolveVmError(dumped);
    }

    if (isDisposed()) {
      throw new Error('Isolated plugin runtime has been disposed.');
    }
    if (pendingHostPromises.size === 0) {
      throw new Error('Isolated plugin returned an unsettled Promise');
    }
    const remainingMs = getRemainingDeadlineMs();
    if (remainingMs <= 0) {
      throw new Error('Isolated plugin execution timed out.');
    }

    const timedOut = Symbol('timeout');
    let timerId: ReturnType<typeof setTimeout> | undefined;
    const deadlineTimeoutPromise = new Promise<typeof timedOut>((resolveTimeout) => {
      timerId = setTimeout(() => resolveTimeout(timedOut), remainingMs);
      timerId.unref?.();
    });
    try {
      const winner = await Promise.race([...pendingHostPromises, deadlineTimeoutPromise, disposedPromise]);
      if (isDisposed()) {
        throw new Error('Isolated plugin runtime has been disposed.');
      }
      if (winner === timedOut) {
        throw new Error('Isolated plugin execution timed out.');
      }
    } finally {
      if (timerId !== undefined) clearTimeout(timerId);
    }
    if (isDisposed()) {
      throw new Error('Isolated plugin runtime has been disposed.');
    }
  }
}

/**
 * Load and wrap a `limited`-tier plugin inside an isolated QuickJS-WASM runtime.
 * Returns a {@link PluginEntryPoint} whose `init`/`activate`/`deactivate` execute
 * inside the VM, plus a `dispose` cleanup hook that tears down the VM cleanly.
 */
export async function loadLimitedPluginInSandbox(
  entryPath: string,
  pluginDir?: string,
): Promise<{ readonly entry: PluginEntryPoint; readonly dispose: () => void }> {
  const bundled = await bundleLimitedPluginSource(entryPath, pluginDir);
  const quickJs = await loadQuickJsModule();
  const runtime: QuickJSRuntime = quickJs.newRuntime();
  runtime.setMemoryLimit(LIMITED_PLUGIN_MEMORY_BYTES);
  const ctx: QuickJSContext = runtime.newContext();

  let disposeRequested = false;
  let runtimeDisposed = false;
  let resolveDisposed: (() => void) | undefined;
  const disposedPromise = new Promise<void>((resolve) => {
    resolveDisposed = resolve;
  });
  let deadlineMs = Date.now() + LIMITED_PLUGIN_TIMEOUT_MS;
  let hookSeq = 0;
  let tierRefusalSeq = 0;
  let activeInvocations = 0;
  const tierRefusals = new Map<string, PluginTierRefusalError>();
  const pendingHostPromises = new Set<Promise<void>>();
  const activeDeferreds = new Set<QuickJSDeferredPromise>();

  const isDisposed = (): boolean => disposeRequested || runtimeDisposed;

  runtime.setInterruptHandler(() => isDisposed() || Date.now() > deadlineMs);

  const retainedHandles = new Set<QuickJSHandle>();

  const safeDisposeHandle = (handle: QuickJSHandle | undefined): void => {
    if (!handle || runtimeDisposed || !ctx.alive || !handle.alive) return;
    try {
      handle.dispose();
    } catch {
      /* ignore handle already freed during teardown */
    }
  };

  const maybeFinalizeDispose = (): void => {
    if (!disposeRequested || runtimeDisposed || activeInvocations > 0) return;
    runtimeDisposed = true;
    tierRefusals.clear();
    for (const deferred of [...activeDeferreds]) {
      activeDeferreds.delete(deferred);
      if (ctx.alive && deferred.alive) {
        try { deferred.dispose(); } catch { /* ignore */ }
      }
    }
    for (const handle of [...retainedHandles]) {
      retainedHandles.delete(handle);
      if (ctx.alive && handle.alive) {
        try { handle.dispose(); } catch { /* ignore */ }
      }
    }
    if (ctx.alive) {
      try { ctx.dispose(); } catch { /* ignore */ }
    }
    if (runtime.alive) {
      try { runtime.dispose(); } catch { /* ignore */ }
    }
  };

  const assertNotDisposed = (): void => {
    if (isDisposed()) throw new Error('Isolated plugin runtime has been disposed.');
  };

  const refreshDeadline = (): void => {
    assertNotDisposed();
    deadlineMs = Date.now() + LIMITED_PLUGIN_TIMEOUT_MS;
  };

  const getRemainingDeadlineMs = (): number => deadlineMs - Date.now();

  const runUnderActiveDeadline = <T>(fn: () => T): T => {
    assertNotDisposed();
    if (Date.now() > deadlineMs) {
      throw new Error('Isolated plugin execution timed out.');
    }
    return fn();
  };

  const withDeadline = <T>(fn: () => T): T => {
    refreshDeadline();
    activeInvocations += 1;
    try {
      return fn();
    } finally {
      activeInvocations -= 1;
      if (activeInvocations === 0 && pendingHostPromises.size === 0) {
        tierRefusals.clear();
      }
      maybeFinalizeDispose();
    }
  };

  const withAsyncDeadline = async <T>(fn: () => Promise<T>): Promise<T> => {
    refreshDeadline();
    activeInvocations += 1;
    try {
      return await fn();
    } finally {
      activeInvocations -= 1;
      if (activeInvocations === 0 && pendingHostPromises.size === 0) {
        tierRefusals.clear();
      }
      maybeFinalizeDispose();
    }
  };

  const stampTierRefusal = (refusal: PluginTierRefusalError): Error => {
    const token = `[gv-tier-refusal:${++tierRefusalSeq}]`;
    tierRefusals.set(token, refusal);
    return new Error(`${token} ${refusal.message}`);
  };

  const formatHostErrorForVm = (err: unknown): string => {
    if (err instanceof PluginTierRefusalError) {
      return stampTierRefusal(err).message;
    }
    return err instanceof Error ? err.message : String(err);
  };

  const resolveVmError = (dumped: unknown): Error => {
    const msg = formatVmErrorMessage(dumped);
    const match = TIER_REFUSAL_TOKEN_RE.exec(msg);
    if (match) {
      const token = match[0];
      const refusal = tierRefusals.get(token);
      if (refusal !== undefined) {
        tierRefusals.delete(token);
        return refusal;
      }
    }
    return new Error(msg);
  };

  const callHost = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (err) {
      if (err instanceof PluginTierRefusalError) {
        throw stampTierRefusal(err);
      }
      throw err;
    }
  };

  const bridgeHostPromise = <T>(hostCall: () => Promise<T>): QuickJSHandle => {
    const hostPromise = callHost(hostCall);
    if (isDisposed() || !ctx.alive) {
      Promise.resolve(hostPromise).catch(() => {});
      throw new Error('Isolated plugin runtime has been disposed.');
    }
    const deferred = ctx.newPromise();
    activeDeferreds.add(deferred);
    const tracked: Promise<void> = Promise.resolve(hostPromise)
      .then(
        (value) => {
          activeDeferreds.delete(deferred);
          if (isDisposed() || !ctx.alive || !deferred.alive) return;
          let valueHandle: QuickJSHandle | undefined;
          try {
            valueHandle = toQuickJsValue(ctx, value);
            deferred.resolve(valueHandle);
          } catch (marshalErr) {
            if (!runtimeDisposed && ctx.alive && deferred.alive) {
              const errHandle = ctx.newError(formatHostErrorForVm(marshalErr));
              try {
                deferred.reject(errHandle);
              } finally {
                safeDisposeHandle(errHandle);
              }
            }
          } finally {
            safeDisposeHandle(valueHandle);
          }
        },
        (err: unknown) => {
          activeDeferreds.delete(deferred);
          if (isDisposed() || !ctx.alive || !deferred.alive) return;
          const errHandle = ctx.newError(formatHostErrorForVm(err));
          try {
            deferred.reject(errHandle);
          } finally {
            safeDisposeHandle(errHandle);
          }
        },
      )
      .finally(() => {
        pendingHostPromises.delete(tracked);
      });
    pendingHostPromises.add(tracked);
    return deferred.handle;
  };

  const awaitResult = (handle: QuickJSHandle): Promise<unknown> =>
    awaitQuickJsResult(
      ctx,
      runtime,
      handle,
      runUnderActiveDeadline,
      getRemainingDeadlineMs,
      isDisposed,
      disposedPromise,
      pendingHostPromises,
      resolveVmError,
    );

  const dispose = (): void => {
    if (disposeRequested) return;
    disposeRequested = true;
    tierRefusals.clear();
    for (const deferred of [...activeDeferreds]) {
      activeDeferreds.delete(deferred);
      if (!runtimeDisposed && ctx.alive && deferred.alive) {
        let errHandle: QuickJSHandle | undefined;
        try {
          errHandle = ctx.newError('Isolated plugin runtime has been disposed.');
          deferred.reject(errHandle);
        } catch {
          /* ignore */
        } finally {
          safeDisposeHandle(errHandle);
        }
        try {
          if (deferred.alive) deferred.dispose();
        } catch {
          /* ignore */
        }
      }
    }
    resolveDisposed?.();
    maybeFinalizeDispose();
  };

  try {
    const wrapped = [
      '(function() {',
      '  const exports = {};',
      '  const module = { exports };',
      '  const require = (id) => { throw new Error("Limited plugins cannot require host module: " + String(id)); };',
      bundled,
      '  const exported = module.exports !== exports ? module.exports : exports;',
      '  if (exported && typeof exported === "object" && typeof exported.init !== "function" && exported.default && typeof exported.default === "object") {',
      '    return exported.default;',
      '  }',
      '  return exported;',
      '})()',
    ].join('\n');

    const evalResult = withDeadline(() => ctx.evalCode(wrapped, entryPath));
    if (evalResult.error) {
      const errObj = ctx.dump(evalResult.error);
      safeDisposeHandle(evalResult.error);
      throw new Error(`Isolated plugin evaluation failed: ${formatVmErrorMessage(errObj)}`);
    }
    const modHandle = evalResult.value;
    retainedHandles.add(modHandle);
    drainPendingJobs(ctx, runtime, runUnderActiveDeadline, (dumped) => {
      throw new Error(`Isolated plugin evaluation failed: ${formatVmErrorMessage(dumped)}`);
    });

    const initHandle = ctx.getProp(modHandle, 'init');
    retainedHandles.add(initHandle);
    if (ctx.typeof(initHandle) !== 'function') {
      throw new Error('Isolated plugin entry file must export an init() function');
    }

    const activateHandle = ctx.getProp(modHandle, 'activate');
    retainedHandles.add(activateHandle);
    const hasActivate = ctx.typeof(activateHandle) === 'function';

    const deactivateHandle = ctx.getProp(modHandle, 'deactivate');
    retainedHandles.add(deactivateHandle);
    const hasDeactivate = ctx.typeof(deactivateHandle) === 'function';

    const buildVmApi = (api: PluginAPI): QuickJSHandle => {
      const apiObj = ctx.newObject();

      // log(level, message)
      const logFn = ctx.newFunction('log', (levelOrMsgH, maybeMsgH) => {
        if (maybeMsgH !== undefined) {
          const rawLvl = String(ctx.dump(levelOrMsgH));
          const lvl = rawLvl === 'warn' || rawLvl === 'error' || rawLvl === 'debug' ? rawLvl : 'info';
          callHost(() => api.log(lvl, String(ctx.dump(maybeMsgH))));
        } else {
          callHost(() => api.log('info', levelOrMsgH ? String(ctx.dump(levelOrMsgH)) : ''));
        }
        return ctx.undefined;
      });
      ctx.setProp(apiObj, 'log', logFn);
      logFn.dispose();

      // getConfig(key)
      const getConfigFn = ctx.newFunction('getConfig', (keyHandle) => {
        const key = keyHandle ? String(ctx.dump(keyHandle)) : '';
        return toQuickJsValue(ctx, callHost(() => api.getConfig(key)));
      });
      ctx.setProp(apiObj, 'getConfig', getConfigFn);
      getConfigFn.dispose();

      // registerCommand(name, description, handler)
      const registerCommandFn = ctx.newFunction('registerCommand', (nameH, descH, handlerH) => {
        const name = nameH ? String(ctx.dump(nameH)) : '';
        const description = descH ? String(ctx.dump(descH)) : '';
        if (!handlerH || ctx.typeof(handlerH) !== 'function') {
          throw new Error('registerCommand requires a handler function');
        }
        const pinned = handlerH.dup();
        try {
          callHost(() => api.registerCommand(name, description, async (args, commandContext): Promise<void> => {
            await withAsyncDeadline(async () => {
              const argHandle = toQuickJsValue(ctx, args);
              let cmdCtxObj: QuickJSHandle | undefined;
              try {
                cmdCtxObj = ctx.newObject();
                const printFn = ctx.newFunction('print', (textH) => {
                  commandContext.print(textH ? String(ctx.dump(textH)) : '');
                  return ctx.undefined;
                });
                try {
                  ctx.setProp(cmdCtxObj, 'print', printFn);
                } finally {
                  safeDisposeHandle(printFn);
                }
                const call = ctx.callFunction(pinned, ctx.undefined, argHandle, cmdCtxObj);
                if (call.error) {
                  const dumped = ctx.dump(call.error);
                  safeDisposeHandle(call.error);
                  throw resolveVmError(dumped);
                }
                try {
                  await awaitResult(call.value);
                } finally {
                  safeDisposeHandle(call.value);
                }
              } finally {
                safeDisposeHandle(cmdCtxObj);
                safeDisposeHandle(argHandle);
              }
            });
          }));
          retainedHandles.add(pinned);
        } catch (err) {
          pinned.dispose();
          throw err;
        }
        return ctx.undefined;
      });
      ctx.setProp(apiObj, 'registerCommand', registerCommandFn);
      registerCommandFn.dispose();

      // registerTool(name, schema, handler)
      const registerToolFn = ctx.newFunction('registerTool', (nameH, schemaH, handlerH) => {
        const name = nameH ? String(ctx.dump(nameH)) : '';
        const schema = (schemaH ? ctx.dump(schemaH) : { description: name, parameters: { type: 'object', properties: {} } }) as Parameters<PluginAPI['registerTool']>[1];
        if (!handlerH || ctx.typeof(handlerH) !== 'function') {
          throw new Error('registerTool requires a handler function');
        }
        const pinned = handlerH.dup();
        try {
          callHost(() => api.registerTool(name, schema, async (args) => {
            return withAsyncDeadline(async () => {
              const argHandle = toQuickJsValue(ctx, args);
              try {
                const call = ctx.callFunction(pinned, ctx.undefined, argHandle);
                if (call.error) {
                  const dumped = ctx.dump(call.error);
                  safeDisposeHandle(call.error);
                  return { success: false, error: resolveVmError(dumped).message };
                }
                try {
                  const out = await awaitResult(call.value);
                  if (out && typeof out === 'object' && 'success' in (out as Record<string, unknown>)) {
                    return out as Awaited<ReturnType<Parameters<PluginAPI['registerTool']>[2]>>;
                  }
                  return { success: true, output: typeof out === 'string' ? out : JSON.stringify(out ?? null) };
                } catch (err) {
                  return { success: false, error: err instanceof Error ? err.message : String(err) };
                } finally {
                  safeDisposeHandle(call.value);
                }
              } finally {
                safeDisposeHandle(argHandle);
              }
            });
          }));
          retainedHandles.add(pinned);
        } catch (err) {
          pinned.dispose();
          throw err;
        }
        return ctx.undefined;
      });
      ctx.setProp(apiObj, 'registerTool', registerToolFn);
      registerToolFn.dispose();

      // registerHook(pattern, definition) -> unregister()
      const registerHookFn = ctx.newFunction('registerHook', (patternH, defH) => {
        const pattern = patternH ? String(ctx.dump(patternH)) : '';
        if (!defH) throw new Error('registerHook requires a hook definition');
        const rawDef = (ctx.dump(defH) ?? {}) as Record<string, unknown>;
        const rawType = rawDef['type'];
        const handlerProp = ctx.getProp(defH, 'handler');
        const cbHandle = ctx.typeof(handlerProp) === 'function'
          ? handlerProp
          : (() => {
              handlerProp.dispose();
              return ctx.getProp(defH, 'callback');
            })();
        const hasCallback = ctx.typeof(cbHandle) === 'function';
        if (!hasCallback) {
          cbHandle.dispose();
          if (rawType !== undefined && rawType !== 'callback') {
            throw stampTierRefusal(
              new PluginTierRefusalError(
                'Limited plugins may only register callback hooks (command/http hooks require trusted tier).',
              ),
            );
          }
          throw new Error('registerHook requires a callback handler function');
        }
        if (rawType !== undefined && rawType !== 'callback') {
          cbHandle.dispose();
          throw stampTierRefusal(
            new PluginTierRefusalError(
              'Limited plugins may only register callback hooks (command/http hooks require trusted tier).',
            ),
          );
        }

        const hookName = typeof rawDef['name'] === 'string' && rawDef['name'].trim().length > 0
          ? rawDef['name']
          : `sandbox-hook-${++hookSeq}`;
        const hookDef: HookDefinition = {
          name: hookName,
          type: 'callback',
          ...(typeof rawDef['matcher'] === 'string' ? { matcher: rawDef['matcher'] } : {}),
          ...(typeof rawDef['once'] === 'boolean' ? { once: rawDef['once'] } : {}),
          ...(typeof rawDef['enabled'] === 'boolean' ? { enabled: rawDef['enabled'] } : {}),
          ...(typeof rawDef['timeout'] === 'number' && Number.isFinite(rawDef['timeout']) ? { timeout: rawDef['timeout'] } : {}),
          ...(typeof rawDef['description'] === 'string' ? { description: rawDef['description'] } : {}),
          handler: async (event: HookEvent): Promise<HookResult> => {
            return withAsyncDeadline(async () => {
              const evHandle = toQuickJsValue(ctx, event);
              try {
                const call = ctx.callFunction(cbHandle, ctx.undefined, evHandle);
                if (call.error) {
                  const dumped = ctx.dump(call.error);
                  safeDisposeHandle(call.error);
                  return { ok: false, error: resolveVmError(dumped).message };
                }
                try {
                  const out = await awaitResult(call.value);
                  return out && typeof out === 'object' ? (out as HookResult) : { ok: true };
                } catch (err) {
                  return { ok: false, error: err instanceof Error ? err.message : String(err) };
                } finally {
                  safeDisposeHandle(call.value);
                }
              } finally {
                safeDisposeHandle(evHandle);
              }
            });
          },
        };

        let unregister: () => void;
        try {
          unregister = callHost(() => api.registerHook(pattern, hookDef));
          retainedHandles.add(cbHandle);
        } catch (err) {
          cbHandle.dispose();
          throw err;
        }
        return ctx.newFunction('unregister', () => {
          unregister();
          return ctx.undefined;
        });
      });
      ctx.setProp(apiObj, 'registerHook', registerHookFn);
      registerHookFn.dispose();

      // registerPanel(panel) -> unregister()
      const registerPanelFn = ctx.newFunction('registerPanel', (panelH) => {
        if (!panelH || ctx.typeof(panelH) !== 'object') {
          throw new Error('registerPanel requires a panel definition object');
        }
        const rawPanel = (ctx.dump(panelH) ?? {}) as Record<string, unknown>;
        const id = typeof rawPanel['id'] === 'string' ? rawPanel['id'] : '';
        const title = typeof rawPanel['title'] === 'string' ? rawPanel['title'] : id;
        const renderHandle = ctx.getProp(panelH, 'render');
        if (ctx.typeof(renderHandle) !== 'function') {
          renderHandle.dispose();
          throw new Error('registerPanel requires a render(width, height) function');
        }
        const panelDef: PluginPanelDefinition = {
          id,
          title,
          render: (width: number, height: number): readonly string[] | string => {
            if (isDisposed()) return [];
            return withDeadline(() => {
              const widthH = ctx.newNumber(width);
              const heightH = ctx.newNumber(height);
              try {
                const call = ctx.callFunction(renderHandle, ctx.undefined, widthH, heightH);
                if (call.error) {
                  const dumped = ctx.dump(call.error);
                  safeDisposeHandle(call.error);
                  throw resolveVmError(dumped);
                }
                try {
                  drainPendingJobs(ctx, runtime, runUnderActiveDeadline, (dumped) => { throw resolveVmError(dumped); });
                  const out = ctx.dump(call.value);
                  if (Array.isArray(out)) return out.map((line) => String(line));
                  if (typeof out === 'string') return out;
                  return '';
                } finally {
                  safeDisposeHandle(call.value);
                }
              } finally {
                safeDisposeHandle(widthH);
                safeDisposeHandle(heightH);
              }
            });
          },
        };
        let unregister: () => void;
        try {
          unregister = callHost(() => api.registerPanel(panelDef));
          retainedHandles.add(renderHandle);
        } catch (err) {
          renderHandle.dispose();
          throw err;
        }
        return ctx.newFunction('unregister', () => {
          unregister();
          return ctx.undefined;
        });
      });
      ctx.setProp(apiObj, 'registerPanel', registerPanelFn);
      registerPanelFn.dispose();

      // onEvent(eventName, handler) -> unsubscribe()
      const onEventFn = ctx.newFunction('onEvent', (eventNameH, handlerH) => {
        const eventName = eventNameH ? String(ctx.dump(eventNameH)) : '';
        if (!handlerH || ctx.typeof(handlerH) !== 'function') {
          throw new Error('onEvent requires a handler function');
        }
        const pinned = handlerH.dup();
        let unsubscribe: () => void;
        try {
          unsubscribe = callHost(() => api.onEvent(
            eventName as Parameters<PluginAPI['onEvent']>[0],
            async (payload): Promise<void> => {
              if (isDisposed()) return;
              await withAsyncDeadline(async () => {
                const payloadHandle = toQuickJsValue(ctx, payload);
                try {
                  const call = ctx.callFunction(pinned, ctx.undefined, payloadHandle);
                  if (call.error) {
                    const dumped = ctx.dump(call.error);
                    safeDisposeHandle(call.error);
                    throw resolveVmError(dumped);
                  }
                  try {
                    await awaitResult(call.value);
                  } finally {
                    safeDisposeHandle(call.value);
                  }
                } finally {
                  safeDisposeHandle(payloadHandle);
                }
              });
            },
          ));
          retainedHandles.add(pinned);
        } catch (err) {
          pinned.dispose();
          throw err;
        }
        return ctx.newFunction('unsubscribe', () => {
          unsubscribe();
          return ctx.undefined;
        });
      });
      ctx.setProp(apiObj, 'onEvent', onEventFn);
      onEventFn.dispose();

      // ui.{notify, setStatus, setWidget, select, confirm, input}
      const uiObj = ctx.newObject();
      const notifyFn = ctx.newFunction('notify', (msgH, lvlH) => {
        const msg = msgH ? String(ctx.dump(msgH)) : '';
        const lvl = lvlH ? String(ctx.dump(lvlH)) : 'info';
        callHost(() => api.ui.notify(msg, lvl === 'warning' || lvl === 'error' ? lvl : 'info'));
        return ctx.undefined;
      });
      ctx.setProp(uiObj, 'notify', notifyFn);
      notifyFn.dispose();

      const setStatusFn = ctx.newFunction('setStatus', (keyH, textH) => {
        const key = keyH ? String(ctx.dump(keyH)) : '';
        const text = textH ? ctx.dump(textH) : null;
        callHost(() => api.ui.setStatus(key, typeof text === 'string' ? text : null));
        return ctx.undefined;
      });
      ctx.setProp(uiObj, 'setStatus', setStatusFn);
      setStatusFn.dispose();

      const setWidgetFn = ctx.newFunction('setWidget', (idH, widgetH) => {
        const id = idH ? String(ctx.dump(idH)) : '';
        const widget = widgetH ? ctx.dump(widgetH) : null;
        callHost(() => api.ui.setWidget(
          id,
          widget && typeof widget === 'object'
            ? (widget as Parameters<PluginAPI['ui']['setWidget']>[1])
            : null,
        ));
        return ctx.undefined;
      });
      ctx.setProp(uiObj, 'setWidget', setWidgetFn);
      setWidgetFn.dispose();

      const selectFn = ctx.newFunction('select', (promptH, choicesH) => {
        const prompt = promptH ? String(ctx.dump(promptH)) : '';
        const rawChoices = choicesH ? ctx.dump(choicesH) : [];
        const choices: Array<{ readonly value: string; readonly label: string }> = Array.isArray(rawChoices)
          ? rawChoices
              .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object')
              .map((item) => ({
                value: typeof item['value'] === 'string' ? item['value'] : String(item['value'] ?? ''),
                label: typeof item['label'] === 'string' ? item['label'] : String(item['label'] ?? item['value'] ?? ''),
              }))
          : [];
        return bridgeHostPromise(() => api.ui.select(prompt, choices));
      });
      ctx.setProp(uiObj, 'select', selectFn);
      selectFn.dispose();

      const confirmFn = ctx.newFunction('confirm', (promptH) => {
        const prompt = promptH ? String(ctx.dump(promptH)) : '';
        return bridgeHostPromise(() => api.ui.confirm(prompt));
      });
      ctx.setProp(uiObj, 'confirm', confirmFn);
      confirmFn.dispose();

      const inputFn = ctx.newFunction('input', (promptH, optsH) => {
        const prompt = promptH ? String(ctx.dump(promptH)) : '';
        const rawOpts = optsH ? ctx.dump(optsH) : undefined;
        const rawOptsRecord = rawOpts && typeof rawOpts === 'object' ? (rawOpts as Record<string, unknown>) : undefined;
        const opts = rawOptsRecord
          ? {
              ...(typeof rawOptsRecord['placeholder'] === 'string'
                ? { placeholder: rawOptsRecord['placeholder'] }
                : {}),
              ...(typeof rawOptsRecord['defaultValue'] === 'string'
                ? { defaultValue: rawOptsRecord['defaultValue'] }
                : {}),
              ...(typeof rawOptsRecord['secret'] === 'boolean'
                ? { secret: rawOptsRecord['secret'] }
                : {}),
            }
          : undefined;
        return bridgeHostPromise(() => api.ui.input(prompt, opts));
      });
      ctx.setProp(uiObj, 'input', inputFn);
      inputFn.dispose();

      ctx.setProp(apiObj, 'ui', uiObj);
      uiObj.dispose();

      return apiObj;
    };

    const entry: PluginEntryPoint = {
      async init(api) {
        await withAsyncDeadline(async () => {
          const apiHandle = buildVmApi(api);
          try {
            const res = ctx.callFunction(initHandle, modHandle, apiHandle);
            if (res.error) {
              const dumped = ctx.dump(res.error);
              safeDisposeHandle(res.error);
              throw resolveVmError(dumped);
            }
            try {
              await awaitResult(res.value);
            } finally {
              safeDisposeHandle(res.value);
            }
          } finally {
            safeDisposeHandle(apiHandle);
          }
        });
      },
      ...(hasActivate
        ? {
            async activate() {
              await withAsyncDeadline(async () => {
                const res = ctx.callFunction(activateHandle, modHandle);
                if (res.error) {
                  const dumped = ctx.dump(res.error);
                  safeDisposeHandle(res.error);
                  throw resolveVmError(dumped);
                }
                try {
                  await awaitResult(res.value);
                } finally {
                  safeDisposeHandle(res.value);
                }
              });
            },
          }
        : {}),
      ...(hasDeactivate
        ? {
            async deactivate() {
              if (isDisposed()) return;
              await withAsyncDeadline(async () => {
                const res = ctx.callFunction(deactivateHandle, modHandle);
                if (res.error) {
                  const dumped = ctx.dump(res.error);
                  safeDisposeHandle(res.error);
                  throw resolveVmError(dumped);
                }
                try {
                  await awaitResult(res.value);
                } finally {
                  safeDisposeHandle(res.value);
                }
              });
            },
          }
        : {}),
    };

    return { entry, dispose };
  } catch (err) {
    dispose();
    throw err;
  }
}
