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

import { realpathSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, resolve, sep } from 'node:path';
import { getQuickJS, type QuickJSContext, type QuickJSRuntime, type QuickJSHandle } from 'quickjs-emscripten';
import { PluginTierRefusalError, type PluginAPI, type PluginPanelDefinition } from './api.js';
import type { HookDefinition, HookEvent, HookResult } from '../hooks/types.js';
import type { PluginEntryPoint } from './loader.js';

const LIMITED_PLUGIN_MEMORY_BYTES = 64 * 1024 * 1024;
const LIMITED_PLUGIN_TIMEOUT_MS = 10_000;
const MAX_MARSHAL_DEPTH = 64;
const RESOLVE_EXTENSIONS = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json', '/index.ts', '/index.tsx', '/index.js', '/index.mjs'] as const;

let cachedQuickJs: Awaited<ReturnType<typeof getQuickJS>> | undefined;

async function loadQuickJsModule(): Promise<Awaited<ReturnType<typeof getQuickJS>>> {
  cachedQuickJs ??= await getQuickJS();
  return cachedQuickJs;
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
 * Uses `defineProp` for object keys so `__proto__` is defined as an own data property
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

    const obj = ctx.newObject();
    try {
      for (const [key, entryValue] of Object.entries(value)) {
        if (entryValue === undefined || typeof entryValue === 'function' || typeof entryValue === 'symbol') {
          continue;
        }
        const propHandle = toQuickJsValue(ctx, entryValue, seen, depth + 1);
        try {
          ctx.defineProp(obj, key, {
            value: propHandle,
            enumerable: true,
            configurable: true,
          });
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

/**
 * Compile and bundle a `limited` plugin entry (TS/TSX/ESM/CJS + local relative imports)
 * into a self-contained CommonJS string via `Bun.build`, while rejecting host Node/Bun
 * built-ins and any module resolution escaping the plugin directory.
 */
async function bundleLimitedPluginSource(entryPath: string, pluginDir?: string): Promise<string> {
  const realEntry = tryRealpath(entryPath) ?? resolve(entryPath);
  const rootDir = tryRealpath(pluginDir ?? dirname(realEntry)) ?? resolve(pluginDir ?? dirname(realEntry));
  if (!isWithinRoot(realEntry, rootDir)) {
    throw new Error(`Isolated plugin entry '${entryPath}' resolves outside the plugin directory`);
  }

  let rejection: Error | undefined;
  const reject = (message: string): never => {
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
      plugins: [
        {
          name: 'limited-plugin-isolation',
          setup(build) {
            build.onResolve({ filter: /.*/ }, (args) => {
              if (args.kind === 'entry-point-build' || args.kind === 'entry-point-run') return undefined;
              const specifier = args.path;
              if (
                specifier === 'bun'
                || specifier.startsWith('bun:')
                || specifier.startsWith('node:')
                || isBuiltin(specifier)
              ) {
                reject(`Limited plugins cannot import host module '${specifier}'`);
              }
              if (specifier.startsWith('.') || specifier.startsWith('/')) {
                const baseDir = args.resolveDir || dirname(realEntry);
                const candidate = resolve(baseDir, specifier);
                let resolvedTarget = candidate;
                for (const ext of RESOLVE_EXTENSIONS) {
                  const real = tryRealpath(`${candidate}${ext}`);
                  if (real !== null) {
                    resolvedTarget = real;
                    break;
                  }
                }
                if (!isWithinRoot(resolvedTarget, rootDir)) {
                  reject(`Limited plugin import '${specifier}' resolves outside the plugin directory`);
                }
              }
              return undefined;
            });

            build.onLoad({ filter: /.*/ }, (args) => {
              const realFile = tryRealpath(args.path) ?? resolve(args.path);
              if (!isWithinRoot(realFile, rootDir)) {
                reject(`Limited plugin module '${args.path}' resolves outside the plugin directory`);
              }
              return undefined;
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
      jobResult.error.dispose();
      onError(dumped);
    }
  }
}

async function awaitQuickJsResult(
  ctx: QuickJSContext,
  runtime: QuickJSRuntime,
  handle: QuickJSHandle,
  runUnderActiveDeadline: <T>(fn: () => T) => T,
  consumeCapturedRefusal: () => PluginTierRefusalError | undefined,
): Promise<unknown> {
  const rethrow = (dumped: unknown, captured?: PluginTierRefusalError): never => {
    const refusal = captured ?? consumeCapturedRefusal();
    if (refusal !== undefined) throw refusal;
    throw new Error(formatVmErrorMessage(dumped));
  };

  drainPendingJobs(ctx, runtime, runUnderActiveDeadline, (dumped) => rethrow(dumped));

  const state = ctx.getPromiseState(handle);
  if (state.type === 'fulfilled' && state.notAPromise) {
    return ctx.dump(handle);
  }
  if (state.type === 'fulfilled') {
    state.value.dispose();
  } else if (state.type === 'rejected') {
    state.error.dispose();
  }

  const resolvedPromise = runUnderActiveDeadline(() => ctx.resolvePromise(handle));
  drainPendingJobs(ctx, runtime, runUnderActiveDeadline, (dumped) => rethrow(dumped));

  const postState = ctx.getPromiseState(handle);
  if (postState.type === 'pending') {
    throw new Error('Isolated plugin returned an unsettled Promise');
  }
  if (postState.type === 'fulfilled' && !postState.notAPromise) {
    postState.value.dispose();
  } else if (postState.type === 'rejected') {
    postState.error.dispose();
  }

  // Snapshot any host tier refusal raised synchronously during execution before awaiting the host promise.
  const capturedBeforeAwait = consumeCapturedRefusal();
  const resolved = await resolvedPromise;
  if (resolved.error !== undefined) {
    const dumped = ctx.dump(resolved.error);
    resolved.error.dispose();
    throw capturedBeforeAwait ?? consumeCapturedRefusal() ?? new Error(formatVmErrorMessage(dumped));
  }
  const out = ctx.dump(resolved.value);
  resolved.value.dispose();
  return out;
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

  let disposed = false;
  let deadlineMs = Date.now() + LIMITED_PLUGIN_TIMEOUT_MS;
  let capturedTierRefusal: PluginTierRefusalError | undefined;
  let hookSeq = 0;

  runtime.setInterruptHandler(() => disposed || Date.now() > deadlineMs);

  const retainedHandles = new Set<QuickJSHandle>();

  const assertNotDisposed = (): void => {
    if (disposed) throw new Error('Isolated plugin runtime has been disposed.');
  };

  const refreshDeadline = (): void => {
    assertNotDisposed();
    deadlineMs = Date.now() + LIMITED_PLUGIN_TIMEOUT_MS;
  };

  const runUnderActiveDeadline = <T>(fn: () => T): T => {
    assertNotDisposed();
    if (Date.now() > deadlineMs) {
      throw new Error('Isolated plugin execution timed out.');
    }
    return fn();
  };

  const withDeadline = <T>(fn: () => T): T => {
    refreshDeadline();
    capturedTierRefusal = undefined;
    return fn();
  };

  const withAsyncDeadline = async <T>(fn: () => Promise<T>): Promise<T> => {
    refreshDeadline();
    capturedTierRefusal = undefined;
    return fn();
  };

  const consumeCapturedRefusal = (): PluginTierRefusalError | undefined => {
    const refusal = capturedTierRefusal;
    capturedTierRefusal = undefined;
    return refusal;
  };

  const createCapturedOrVmError = (dumped: unknown): Error => {
    const refusal = consumeCapturedRefusal();
    if (refusal !== undefined) return refusal;
    return new Error(formatVmErrorMessage(dumped));
  };

  const callHost = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (err) {
      if (err instanceof PluginTierRefusalError) {
        capturedTierRefusal = err;
      }
      throw err;
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const handle of [...retainedHandles]) {
      retainedHandles.delete(handle);
      try { handle.dispose(); } catch { /* ignore */ }
    }
    try { ctx.dispose(); } catch { /* ignore */ }
    try { runtime.dispose(); } catch { /* ignore */ }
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
      evalResult.error.dispose();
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
              const cmdCtxObj = ctx.newObject();
              const printFn = ctx.newFunction('print', (textH) => {
                commandContext.print(textH ? String(ctx.dump(textH)) : '');
                return ctx.undefined;
              });
              ctx.setProp(cmdCtxObj, 'print', printFn);
              printFn.dispose();
              try {
                const call = ctx.callFunction(pinned, ctx.undefined, argHandle, cmdCtxObj);
                if (call.error) {
                  const dumped = ctx.dump(call.error);
                  call.error.dispose();
                  throw createCapturedOrVmError(dumped);
                }
                try {
                  await awaitQuickJsResult(ctx, runtime, call.value, runUnderActiveDeadline, consumeCapturedRefusal);
                } finally {
                  call.value.dispose();
                }
              } finally {
                cmdCtxObj.dispose();
                argHandle.dispose();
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
                  call.error.dispose();
                  const refusal = consumeCapturedRefusal();
                  return { success: false, error: refusal ? refusal.message : formatVmErrorMessage(dumped) };
                }
                try {
                  const out = await awaitQuickJsResult(ctx, runtime, call.value, runUnderActiveDeadline, consumeCapturedRefusal);
                  if (out && typeof out === 'object' && 'success' in (out as Record<string, unknown>)) {
                    return out as Awaited<ReturnType<Parameters<PluginAPI['registerTool']>[2]>>;
                  }
                  return { success: true, output: typeof out === 'string' ? out : JSON.stringify(out ?? null) };
                } catch (err) {
                  return { success: false, error: err instanceof Error ? err.message : String(err) };
                } finally {
                  call.value.dispose();
                }
              } finally {
                argHandle.dispose();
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
            const refusal = new PluginTierRefusalError(
              'Limited plugins may only register callback hooks (command/http hooks require trusted tier).',
            );
            capturedTierRefusal = refusal;
            throw refusal;
          }
          throw new Error('registerHook requires a callback handler function');
        }
        if (rawType !== undefined && rawType !== 'callback') {
          cbHandle.dispose();
          const refusal = new PluginTierRefusalError(
            'Limited plugins may only register callback hooks (command/http hooks require trusted tier).',
          );
          capturedTierRefusal = refusal;
          throw refusal;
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
                  call.error.dispose();
                  const refusal = consumeCapturedRefusal();
                  return { ok: false, error: refusal ? refusal.message : formatVmErrorMessage(dumped) };
                }
                try {
                  const out = await awaitQuickJsResult(ctx, runtime, call.value, runUnderActiveDeadline, consumeCapturedRefusal);
                  return out && typeof out === 'object' ? (out as HookResult) : { ok: true };
                } catch (err) {
                  return { ok: false, error: err instanceof Error ? err.message : String(err) };
                } finally {
                  call.value.dispose();
                }
              } finally {
                evHandle.dispose();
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
            if (disposed) return [];
            return withDeadline(() => {
              const widthH = ctx.newNumber(width);
              const heightH = ctx.newNumber(height);
              try {
                const call = ctx.callFunction(renderHandle, ctx.undefined, widthH, heightH);
                if (call.error) {
                  const dumped = ctx.dump(call.error);
                  call.error.dispose();
                  throw createCapturedOrVmError(dumped);
                }
                try {
                  drainPendingJobs(ctx, runtime, runUnderActiveDeadline, (dumped) => { throw createCapturedOrVmError(dumped); });
                  const out = ctx.dump(call.value);
                  if (Array.isArray(out)) return out.map((line) => String(line));
                  if (typeof out === 'string') return out;
                  return '';
                } finally {
                  call.value.dispose();
                }
              } finally {
                widthH.dispose();
                heightH.dispose();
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
              if (disposed) return;
              await withAsyncDeadline(async () => {
                const payloadHandle = toQuickJsValue(ctx, payload);
                try {
                  const call = ctx.callFunction(pinned, ctx.undefined, payloadHandle);
                  if (call.error) {
                    const dumped = ctx.dump(call.error);
                    call.error.dispose();
                    throw createCapturedOrVmError(dumped);
                  }
                  try {
                    await awaitQuickJsResult(ctx, runtime, call.value, runUnderActiveDeadline, consumeCapturedRefusal);
                  } finally {
                    call.value.dispose();
                  }
                } finally {
                  payloadHandle.dispose();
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

      // ui.{notify, setStatus, setWidget}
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
              res.error.dispose();
              throw createCapturedOrVmError(dumped);
            }
            try {
              await awaitQuickJsResult(ctx, runtime, res.value, runUnderActiveDeadline, consumeCapturedRefusal);
            } finally {
              res.value.dispose();
            }
          } finally {
            apiHandle.dispose();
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
                  res.error.dispose();
                  throw createCapturedOrVmError(dumped);
                }
                try {
                  await awaitQuickJsResult(ctx, runtime, res.value, runUnderActiveDeadline, consumeCapturedRefusal);
                } finally {
                  res.value.dispose();
                }
              });
            },
          }
        : {}),
      ...(hasDeactivate
        ? {
            async deactivate() {
              if (disposed) return;
              await withAsyncDeadline(async () => {
                const res = ctx.callFunction(deactivateHandle, modHandle);
                if (res.error) {
                  const dumped = ctx.dump(res.error);
                  res.error.dispose();
                  throw createCapturedOrVmError(dumped);
                }
                try {
                  await awaitQuickJsResult(ctx, runtime, res.value, runUnderActiveDeadline, consumeCapturedRefusal);
                } finally {
                  res.value.dispose();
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
