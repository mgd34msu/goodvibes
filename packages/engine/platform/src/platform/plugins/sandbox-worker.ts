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

import { readFileSync } from 'node:fs';
import { getQuickJS, type QuickJSContext, type QuickJSRuntime, type QuickJSHandle } from 'quickjs-emscripten';
import type { PluginAPI } from './api.js';
import type { HookEvent, HookResult } from '../hooks/types.js';
import type { PluginEntryPoint } from './loader.js';

const LIMITED_PLUGIN_MEMORY_BYTES = 64 * 1024 * 1024;
const LIMITED_PLUGIN_TIMEOUT_MS = 10_000;

let cachedQuickJs: Awaited<ReturnType<typeof getQuickJS>> | undefined;

async function loadQuickJsModule(): Promise<Awaited<ReturnType<typeof getQuickJS>>> {
  cachedQuickJs ??= await getQuickJS();
  return cachedQuickJs;
}

function toQuickJsValue(ctx: QuickJSContext, value: unknown): QuickJSHandle {
  if (value === undefined) return ctx.undefined;
  if (value === null) return ctx.null;
  if (typeof value === 'boolean') return value ? ctx.true : ctx.false;
  if (typeof value === 'number') return ctx.newNumber(value);
  if (typeof value === 'string') return ctx.newString(value);
  try {
    const json = JSON.stringify(value);
    if (json === undefined) return ctx.undefined;
    const parsed = ctx.evalCode(`(${json})`);
    if (parsed.error) {
      parsed.error.dispose();
      return ctx.undefined;
    }
    return parsed.value;
  } catch {
    return ctx.undefined;
  }
}

function transpilePluginSource(entryPath: string): string {
  const source = readFileSync(entryPath, 'utf-8');
  const transpiler = new Bun.Transpiler({ loader: entryPath.endsWith('.ts') ? 'ts' : 'js' });
  const js = transpiler.transformSync(source);
  // Rewrite simple ESM `export async function` / `export function` / `export default`
  // into CommonJS-style `exports.*` bindings so QuickJS evaluates cleanly without a host module loader.
  return js
    .replace(/\bexport\s+default\s+/g, 'module.exports = ')
    .replace(/\bexport\s+(async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/g, 'exports.$2 = $1function $2')
    .replace(/\bexport\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/g, 'exports.$1 =');
}

/**
 * Load and wrap a `limited`-tier plugin inside an isolated QuickJS-WASM runtime.
 * Returns a {@link PluginEntryPoint} whose `init`/`activate`/`deactivate` execute
 * inside the VM, plus a `dispose` cleanup hook that tears down the VM cleanly.
 */
export async function loadLimitedPluginInSandbox(
  entryPath: string,
): Promise<{ readonly entry: PluginEntryPoint; readonly dispose: () => void }> {
  const quickJs = await loadQuickJsModule();
  const runtime: QuickJSRuntime = quickJs.newRuntime();
  runtime.setMemoryLimit(LIMITED_PLUGIN_MEMORY_BYTES);
  const ctx: QuickJSContext = runtime.newContext();

  let disposed = false;
  let deadlineMs = Date.now() + LIMITED_PLUGIN_TIMEOUT_MS;
  runtime.setInterruptHandler(() => disposed || Date.now() > deadlineMs);

  const retainedHandles: QuickJSHandle[] = [];

  const withDeadline = <T>(fn: () => T): T => {
    if (disposed) throw new Error('Isolated plugin runtime has been disposed.');
    deadlineMs = Date.now() + LIMITED_PLUGIN_TIMEOUT_MS;
    return fn();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const handle of retainedHandles.splice(0)) {
      try { handle.dispose(); } catch { /* ignore */ }
    }
    try { ctx.dispose(); } catch { /* ignore */ }
    try { runtime.dispose(); } catch { /* ignore */ }
  };

  try {
    const transpiled = transpilePluginSource(entryPath);
    const wrapped = `(function() { const exports = {}; const module = { exports }; ${transpiled}\n; return Object.keys(exports).length ? exports : module.exports; })()`;
    const evalResult = withDeadline(() => ctx.evalCode(wrapped, entryPath));
    if (evalResult.error) {
      const errObj = ctx.dump(evalResult.error);
      evalResult.error.dispose();
      throw new Error(`Isolated plugin evaluation failed: ${typeof errObj === 'string' ? errObj : JSON.stringify(errObj)}`);
    }
    const modHandle = evalResult.value;
    retainedHandles.push(modHandle);

    const initHandle = ctx.getProp(modHandle, 'init');
    retainedHandles.push(initHandle);
    if (ctx.typeof(initHandle) !== 'function') {
      throw new Error('Isolated plugin entry file must export an init() function');
    }

    const activateHandle = ctx.getProp(modHandle, 'activate');
    retainedHandles.push(activateHandle);
    const hasActivate = ctx.typeof(activateHandle) === 'function';

    const deactivateHandle = ctx.getProp(modHandle, 'deactivate');
    retainedHandles.push(deactivateHandle);
    const hasDeactivate = ctx.typeof(deactivateHandle) === 'function';

    const buildVmApi = (api: PluginAPI): QuickJSHandle => {
      const apiObj = ctx.newObject();

      // log(level, message)
      const logFn = ctx.newFunction('log', (levelOrMsgH, maybeMsgH) => {
        if (maybeMsgH !== undefined) {
          const rawLvl = String(ctx.dump(levelOrMsgH));
          const lvl = rawLvl === 'warn' || rawLvl === 'error' || rawLvl === 'debug' ? rawLvl : 'info';
          api.log(lvl, String(ctx.dump(maybeMsgH)));
        } else {
          api.log('info', levelOrMsgH ? String(ctx.dump(levelOrMsgH)) : '');
        }
        return ctx.undefined;
      });
      ctx.setProp(apiObj, 'log', logFn);
      logFn.dispose();

      // getConfig(key)
      const getConfigFn = ctx.newFunction('getConfig', (keyHandle) => {
        const key = keyHandle ? String(ctx.dump(keyHandle)) : '';
        return toQuickJsValue(ctx, api.getConfig(key));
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
        retainedHandles.push(pinned);
        api.registerCommand(name, description, async (args): Promise<void> => {
          const argHandle = toQuickJsValue(ctx, args);
          try {
            const call = withDeadline(() => ctx.callFunction(pinned, ctx.undefined, argHandle));
            if (call.error) {
              const dumped = ctx.dump(call.error);
              call.error.dispose();
              throw new Error(typeof dumped === 'string' ? dumped : JSON.stringify(dumped));
            }
            call.value.dispose();
          } finally {
            argHandle.dispose();
          }
        });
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
        retainedHandles.push(pinned);
        api.registerTool(name, schema, async (args) => {
          const argHandle = toQuickJsValue(ctx, args);
          try {
            const call = withDeadline(() => ctx.callFunction(pinned, ctx.undefined, argHandle));
            if (call.error) {
              const dumped = ctx.dump(call.error);
              call.error.dispose();
              return { success: false, error: typeof dumped === 'string' ? dumped : JSON.stringify(dumped) };
            }
            const out = ctx.dump(call.value);
            call.value.dispose();
            if (out && typeof out === 'object' && 'success' in (out as Record<string, unknown>)) {
              return out as Awaited<ReturnType<Parameters<PluginAPI['registerTool']>[2]>>;
            }
            return { success: true, output: typeof out === 'string' ? out : JSON.stringify(out ?? null) };
          } finally {
            argHandle.dispose();
          }
        });
        return ctx.undefined;
      });
      ctx.setProp(apiObj, 'registerTool', registerToolFn);
      registerToolFn.dispose();

      // registerHook(pattern, definition)
      const registerHookFn = ctx.newFunction('registerHook', (patternH, defH) => {
        const pattern = patternH ? String(ctx.dump(patternH)) : '';
        if (!defH) throw new Error('registerHook requires a hook definition');
        const rawDef = ctx.dump(defH) as Record<string, unknown>;
        const handlerProp = ctx.getProp(defH, 'handler');
        const cbHandle = ctx.typeof(handlerProp) === 'function'
          ? handlerProp
          : (() => {
              handlerProp.dispose();
              return ctx.getProp(defH, 'callback');
            })();
        const hasCallback = ctx.typeof(cbHandle) === 'function';
        if (hasCallback) {
          retainedHandles.push(cbHandle);
          api.registerHook(pattern, {
            name: typeof rawDef['name'] === 'string' ? rawDef['name'] : 'sandbox-hook',
            type: 'callback',
            handler: (event: HookEvent): HookResult => {
              const evHandle = toQuickJsValue(ctx, event);
              try {
                const call = withDeadline(() => ctx.callFunction(cbHandle, ctx.undefined, evHandle));
                if (call.error) {
                  const dumped = ctx.dump(call.error);
                  call.error.dispose();
                  return { ok: false, error: typeof dumped === 'string' ? dumped : JSON.stringify(dumped) };
                }
                const dumped = ctx.dump(call.value) as HookResult | undefined;
                call.value.dispose();
                return dumped && typeof dumped === 'object' ? dumped : { ok: true };
              } finally {
                evHandle.dispose();
              }
            },
          });
        } else {
          cbHandle.dispose();
          throw new Error('Limited plugins may only register callback hooks (command/http hooks require trusted tier).');
        }
        return ctx.undefined;
      });
      ctx.setProp(apiObj, 'registerHook', registerHookFn);
      registerHookFn.dispose();

      // ui.{notify, setStatus, setWidget}
      const uiObj = ctx.newObject();
      const notifyFn = ctx.newFunction('notify', (msgH, lvlH) => {
        const msg = msgH ? String(ctx.dump(msgH)) : '';
        const lvl = lvlH ? String(ctx.dump(lvlH)) : 'info';
        api.ui.notify(msg, lvl === 'warning' || lvl === 'error' ? lvl : 'info');
        return ctx.undefined;
      });
      ctx.setProp(uiObj, 'notify', notifyFn);
      notifyFn.dispose();

      const setStatusFn = ctx.newFunction('setStatus', (keyH, textH) => {
        const key = keyH ? String(ctx.dump(keyH)) : '';
        const text = textH ? ctx.dump(textH) : null;
        api.ui.setStatus(key, typeof text === 'string' ? text : null);
        return ctx.undefined;
      });
      ctx.setProp(uiObj, 'setStatus', setStatusFn);
      setStatusFn.dispose();

      const setWidgetFn = ctx.newFunction('setWidget', (idH, widgetH) => {
        const id = idH ? String(ctx.dump(idH)) : '';
        const widget = widgetH ? ctx.dump(widgetH) : null;
        api.ui.setWidget(
          id,
          widget && typeof widget === 'object'
            ? (widget as Parameters<PluginAPI['ui']['setWidget']>[1])
            : null,
        );
        return ctx.undefined;
      });
      ctx.setProp(uiObj, 'setWidget', setWidgetFn);
      setWidgetFn.dispose();

      ctx.setProp(apiObj, 'ui', uiObj);
      uiObj.dispose();

      return apiObj;
    };

    const entry: PluginEntryPoint = {
      init(api) {
        const apiHandle = buildVmApi(api);
        try {
          const res = withDeadline(() => ctx.callFunction(initHandle, modHandle, apiHandle));
          if (res.error) {
            const dumped = ctx.dump(res.error);
            res.error.dispose();
            throw new Error(typeof dumped === 'string' ? dumped : JSON.stringify(dumped));
          }
          res.value.dispose();
        } finally {
          apiHandle.dispose();
        }
      },
      ...(hasActivate
        ? {
            activate() {
              const res = withDeadline(() => ctx.callFunction(activateHandle, modHandle));
              if (res.error) {
                const dumped = ctx.dump(res.error);
                res.error.dispose();
                throw new Error(typeof dumped === 'string' ? dumped : JSON.stringify(dumped));
              }
              res.value.dispose();
            },
          }
        : {}),
      ...(hasDeactivate
        ? {
            deactivate() {
              if (disposed) return;
              const res = withDeadline(() => ctx.callFunction(deactivateHandle, modHandle));
              if (res.error) {
                const dumped = ctx.dump(res.error);
                res.error.dispose();
                throw new Error(typeof dumped === 'string' ? dumped : JSON.stringify(dumped));
              }
              res.value.dispose();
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
