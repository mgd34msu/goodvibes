import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import variant from '@jitl/quickjs-wasmfile-release-sync';
import { assertSafeServiceBaseUrl, isCloudMetadataHost } from '@goodvibes/sandbox';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import {
  type PluginCapability,
  type PluginTrustTier,
  PluginTierRefusalError,
  resolveCapabilityManifest,
} from './trust.ts';

/**
 * QuickJS-WASM isolated plugin host for `untrusted` and `limited` plugins,
 * lifted from `main@0793f5bee:platform/plugins/sandbox-worker.ts`.
 *
 * Security invariants:
 * - Zero host `process`, `Bun`, `fs`, `child_process`, `fetch`, or `require` inside VM.
 * - Transitive source pre-validation with `Bun.Transpiler` permits ONLY relative `./`/`../`
 *   imports confined strictly inside `pluginDir` (no bare/node/bun specifiers, no symlink escape).
 * - Heap cap `64 MiB`, stack cap `256 KiB`, per-invocation interrupt deadline (`10s` default).
 * - Prototype-safe value marshaling + stamped `PluginTierRefusalError` sentinel propagation.
 */

export const MAX_LIMITED_PLUGIN_FILE_BYTES = 2 * 1024 * 1024;
export const LIMITED_PLUGIN_MEMORY_BYTES = 64 * 1024 * 1024;
export const LIMITED_PLUGIN_STACK_BYTES = 256 * 1024;
export const LIMITED_PLUGIN_TIMEOUT_MS = 10_000;
export const MAX_CHANNEL_WEBHOOK_BODY_BYTES = 1024 * 1024;

export const ALLOWED_PLUGIN_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json']);

const MAX_MARSHAL_DEPTH = 64;
const FORBIDDEN_DUMP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

let cachedModulePromise: Promise<QuickJSWASMModule> | undefined;
function getQuickJsModule(): Promise<QuickJSWASMModule> {
  if (!cachedModulePromise) {
    cachedModulePromise = newQuickJSWASMModuleFromVariant(variant);
  }
  return cachedModulePromise;
}

function isConfinedWithin(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep) && !rel.includes(`..${sep}`));
}

function assertNoSymlinksAlongPath(rootReal: string, targetPath: string): string {
  const rel = relative(rootReal, targetPath);
  if (rel.startsWith('..') || rel.startsWith(sep)) {
    throw new Error(`Plugin file escapes plugin directory: "${targetPath}"`);
  }
  let cur = rootReal;
  for (const part of rel.split(sep).filter(Boolean)) {
    cur = join(cur, part);
    const lst = lstatSync(cur);
    if (lst.isSymbolicLink()) {
      throw new Error(`Refused symlink inside sandboxed plugin directory: "${rel}"`);
    }
  }
  const resolved = realpathSync(targetPath);
  if (!isConfinedWithin(rootReal, resolved)) {
    throw new Error(`Plugin file escapes plugin directory after realpath: "${rel}"`);
  }
  return resolved;
}

function resolveRelativeImport(rootReal: string, importerReal: string, specifier: string): string {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    throw new Error(`Sandboxed plugin import refused: non-relative specifier "${specifier}" is not allowed.`);
  }
  if (specifier.includes('\0') || specifier.includes('?') || specifier.includes('#')) {
    throw new Error(`Sandboxed plugin import refused: illegal characters in specifier "${specifier}".`);
  }
  const base = resolve(dirname(importerReal), specifier);
  const relFromRoot = relative(rootReal, base).split(sep);
  if (relFromRoot.includes('node_modules')) {
    throw new Error(`Sandboxed plugin import refused: "node_modules" traversal is not allowed ("${specifier}").`);
  }
  const candidates: string[] = [];
  if (ALLOWED_PLUGIN_EXTENSIONS.has(extname(base).toLowerCase())) {
    candidates.push(base);
  } else {
    candidates.push(base);
    for (const ext of ALLOWED_PLUGIN_EXTENSIONS) {
      candidates.push(`${base}${ext}`);
    }
    for (const ext of ALLOWED_PLUGIN_EXTENSIONS) {
      candidates.push(join(base, `index${ext}`));
    }
  }
  for (const cand of candidates) {
    try {
      const st = statSync(cand);
      if (st.isFile()) {
        const ext = extname(cand).toLowerCase();
        if (!ALLOWED_PLUGIN_EXTENSIONS.has(ext)) {
          throw new Error(`Sandboxed plugin import refused: unsupported extension "${ext}"`);
        }
        return assertNoSymlinksAlongPath(rootReal, cand);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
  }
  throw new Error(`Sandboxed plugin import "${specifier}" could not be resolved inside plugin directory.`);
}

function loaderForExt(ext: string): 'js' | 'jsx' | 'ts' | 'tsx' {
  switch (ext) {
    case '.tsx':
      return 'tsx';
    case '.ts':
      return 'ts';
    case '.jsx':
      return 'jsx';
    default:
      return 'js';
  }
}

/**
 * Pre-validate entry and all transitive relative imports inside `pluginDir`, then bundle in-memory
 * to CommonJS (`target: 'browser'`, `env: 'disable'`) exclusively from the validated source cache.
 */
export async function bundleLimitedPluginSource(
  pluginDir: string,
  entryRelativePath = 'index.js',
): Promise<{ readonly code: string; readonly files: readonly string[] }> {
  const rootReal = realpathSync(resolve(pluginDir));
  if (entryRelativePath.startsWith('/') || entryRelativePath.includes('\0') || entryRelativePath.split('/').includes('..')) {
    throw new Error(`Unsafe plugin entry path: "${entryRelativePath}"`);
  }
  const entryAbs = resolve(rootReal, entryRelativePath);
  const entryReal = assertNoSymlinksAlongPath(rootReal, entryAbs);
  const entryExt = extname(entryReal).toLowerCase();
  if (!ALLOWED_PLUGIN_EXTENSIONS.has(entryExt)) {
    throw new Error(`Unsupported plugin entry extension "${entryExt}"`);
  }

  const sourceCache = new Map<string, string>();
  const queue: string[] = [entryReal];

  while (queue.length > 0) {
    const file = queue.shift()!;
    if (sourceCache.has(file)) continue;
    const st = statSync(file);
    if (st.size > MAX_LIMITED_PLUGIN_FILE_BYTES) {
      throw new Error(`Plugin file "${relative(rootReal, file)}" exceeds ${MAX_LIMITED_PLUGIN_FILE_BYTES} byte limit.`);
    }
    const source = readFileSync(file, 'utf8');
    sourceCache.set(file, source);
    const ext = extname(file).toLowerCase();
    if (ext === '.json') continue;

    const transpiler = new Bun.Transpiler({
      loader: loaderForExt(ext),
      target: 'browser',
      macro: {},
    });
    const imports = transpiler.scanImports(source);
    for (const imp of imports) {
      const target = resolveRelativeImport(rootReal, file, imp.path);
      if (!sourceCache.has(target)) queue.push(target);
    }
  }

  const built = await Bun.build({
    entrypoints: [entryReal],
    format: 'cjs',
    target: 'browser',
    env: 'disable',
    plugins: [
      {
        name: 'goodvibes-confined-plugin-cache',
        setup(build) {
          build.onResolve({ filter: /.*/ }, (args) => {
            if (args.path === entryReal) {
              return { path: entryReal, namespace: 'confined' };
            }
            const importer = args.importer || entryReal;
            const resolved = resolveRelativeImport(rootReal, importer, args.path);
            return { path: resolved, namespace: 'confined' };
          });
          build.onLoad({ filter: /.*/, namespace: 'confined' }, (args) => {
            const contents = sourceCache.get(args.path);
            if (contents === undefined) {
              throw new Error(`Unvalidated plugin source requested: "${args.path}"`);
            }
            const ext = extname(args.path).toLowerCase();
            return {
              contents,
              loader: ext === '.json' ? 'json' : loaderForExt(ext),
            };
          });
        },
      },
    ],
  });

  if (!built.success || built.outputs.length === 0) {
    const msgs = built.logs.map((l) => l.message).join('; ');
    throw new Error(`Failed to bundle sandboxed plugin: ${msgs || 'unknown build error'}`);
  }
  const code = await built.outputs[0]!.text();
  return { code, files: [...sourceCache.keys()].map((p) => relative(rootReal, p)) };
}

function toQuickJsValue(
  ctx: QuickJSContext,
  value: unknown,
  seen = new WeakSet<object>(),
  depth = 0,
): QuickJSHandle {
  if (depth > MAX_MARSHAL_DEPTH) return ctx.undefined;
  if (value === undefined) return ctx.undefined;
  if (value === null) return ctx.null;
  if (typeof value === 'boolean') return value ? ctx.true : ctx.false;
  if (typeof value === 'number') return ctx.newNumber(value);
  if (typeof value === 'string') return ctx.newString(value);
  if (typeof value !== 'object') return ctx.newString(String(value));
  if (seen.has(value)) return ctx.undefined;
  seen.add(value);

  if (Array.isArray(value)) {
    const arr = ctx.newArray();
    for (let i = 0; i < value.length; i += 1) {
      const item = toQuickJsValue(ctx, value[i], seen, depth + 1);
      ctx.setProp(arr, i, item);
      item.dispose();
    }
    return arr;
  }

  const obj = ctx.newObject();
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const prop = toQuickJsValue(ctx, v, seen, depth + 1);
    if (k === '__proto__') {
      ctx.defineProp(obj, k, { value: prop, enumerable: true, configurable: true });
    } else {
      ctx.setProp(obj, k, prop);
    }
    prop.dispose();
  }
  return obj;
}

function sanitizeDumped(value: unknown, depth = 0): unknown {
  if (depth > MAX_MARSHAL_DEPTH || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => sanitizeDumped(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_DUMP_KEYS.has(k)) continue;
    out[k] = sanitizeDumped(v, depth + 1);
  }
  return out;
}

function safeDumpVm(ctx: QuickJSContext, handle: QuickJSHandle): unknown {
  return sanitizeDumped(ctx.dump(handle));
}

export interface BridgedPluginCommand {
  readonly name: string;
  readonly description: string;
  execute(args: string, print: (line: string) => void): Promise<unknown>;
}

export interface BridgedPluginTool {
  readonly name: string;
  readonly schema: Record<string, unknown>;
  execute(args: Record<string, unknown>): Promise<unknown>;
}

export interface BridgedPluginHook {
  readonly pattern: string;
  readonly type: 'callback';
  invoke(payload: unknown): Promise<unknown>;
  unregister(): void;
}

export interface BridgedPluginPanel {
  readonly id: string;
  readonly title: string;
  render(width: number, height: number): Promise<string>;
  unregister(): void;
}

export interface BridgedPluginHostCallbacks {
  readonly log?: ((level: string, msg: string) => void) | undefined;
  readonly getConfig?: ((key: string) => unknown) | undefined;
  readonly onCommandRegistered?: ((cmd: BridgedPluginCommand) => void) | undefined;
  readonly onToolRegistered?: ((tool: BridgedPluginTool) => void) | undefined;
  readonly onProviderRegistered?: ((name: string, config: Record<string, unknown>) => void) | undefined;
  readonly onVirtualModelRegistered?: ((model: { readonly id: string; readonly displayName?: string; readonly description?: string; readonly providerName?: string; readonly route: (ctx: unknown) => Promise<unknown> }) => void) | undefined;
  readonly onGatewayMethodRegistered?: ((descriptor: Record<string, unknown>, handler: (args: unknown) => Promise<unknown>) => void) | undefined;
  readonly onChannelPluginRegistered?: ((plugin: { readonly webhookPath: string; readonly handleWebhook: (body: string, headers: Record<string, string>) => Promise<unknown> }) => void) | undefined;
  readonly onHookRegistered?: ((hook: BridgedPluginHook) => void) | undefined;
  readonly onPanelRegistered?: ((panel: BridgedPluginPanel) => void) | undefined;
  readonly ui?: {
    readonly notify?: ((message: string, level?: string) => void) | undefined;
    readonly setStatus?: ((key: string, text: string) => void) | undefined;
    readonly setWidget?: ((id: string, content: string) => void) | undefined;
    readonly select?: ((prompt: string, choices: readonly string[]) => Promise<string | undefined>) | undefined;
    readonly confirm?: ((prompt: string) => Promise<boolean>) | undefined;
    readonly input?: ((prompt: string) => Promise<string | undefined>) | undefined;
  } | undefined;
}

export interface LoadLimitedPluginOptions {
  readonly pluginId: string;
  readonly pluginDir: string;
  readonly entry?: string | undefined;
  readonly trustTier: Exclude<PluginTrustTier, 'trusted'>;
  readonly declaredCapabilities?: readonly PluginCapability[] | undefined;
  readonly timeoutMs?: number | undefined;
  readonly memoryBytes?: number | undefined;
  readonly host?: BridgedPluginHostCallbacks | undefined;
}

export interface SandboxedPluginInstance {
  readonly pluginId: string;
  readonly trustTier: Exclude<PluginTrustTier, 'trusted'>;
  readonly grantedCapabilities: readonly PluginCapability[];
  readonly commands: readonly BridgedPluginCommand[];
  readonly tools: readonly BridgedPluginTool[];
  readonly hooks: readonly BridgedPluginHook[];
  readonly panels: readonly BridgedPluginPanel[];
  emitEvent(eventName: string, payload: unknown): Promise<void>;
  deactivate(): Promise<void>;
  dispose(): void;
}

/**
 * Load and execute a `untrusted` or `limited` plugin inside an isolated QuickJS-WASM VM.
 */
export async function loadLimitedPluginInSandbox(
  options: LoadLimitedPluginOptions,
): Promise<SandboxedPluginInstance> {
  const capRes = resolveCapabilityManifest(options.declaredCapabilities, options.trustTier);
  if (!capRes.allowedToStart) {
    throw new PluginTierRefusalError(
      `Plugin "${options.pluginId}" declares high-risk capabilities (${capRes.highRiskWithheld.join(', ')}) unavailable at tier "${options.trustTier}".`,
      capRes.highRiskWithheld[0]!,
      'trusted',
    );
  }
  const grantedSet = new Set<PluginCapability>(capRes.granted);
  const { code } = await bundleLimitedPluginSource(options.pluginDir, options.entry ?? 'index.js');

  const qjs = await getQuickJsModule();
  const runtime = qjs.newRuntime();
  runtime.setMemoryLimit(options.memoryBytes ?? LIMITED_PLUGIN_MEMORY_BYTES);
  runtime.setMaxStackSize(LIMITED_PLUGIN_STACK_BYTES);

  const timeoutMs = options.timeoutMs ?? LIMITED_PLUGIN_TIMEOUT_MS;
  let disposed = false;
  let activeDeadline = 0;

  runtime.setInterruptHandler(() => {
    if (disposed) return true;
    return activeDeadline > 0 && Date.now() >= activeDeadline;
  });

  const ctx = runtime.newContext();
  const retainedHandles = new Set<QuickJSHandle>();
  const pendingDeferreds = new Set<QuickJSDeferredPromise>();
  const disposeRejectors = new Set<(err: Error) => void>();
  const refusalRegistry = new Map<string, PluginTierRefusalError>();
  let refusalSeq = 0;

  const stampRefusal = (err: PluginTierRefusalError): QuickJSHandle => {
    const token = `[gv-tier-refusal:${++refusalSeq}]`;
    refusalRegistry.set(token, err);
    return ctx.newError(`${token} ${err.message}`);
  };

  const rethrowIfStamped = (err: unknown): never => {
    const msg = err instanceof Error ? err.message : String(err);
    const m = /\[gv-tier-refusal:\d+\]/.exec(msg);
    if (m) {
      const orig = refusalRegistry.get(m[0]);
      if (orig) throw orig;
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

  const drainJobs = (): void => {
    if (disposed) return;
    const prevDeadline = activeDeadline;
    if (activeDeadline === 0) {
      activeDeadline = Date.now() + timeoutMs;
    }
    try {
      for (let i = 0; i < 200; i += 1) {
        const res = runtime.executePendingJobs(32);
        if (res.error) {
          res.error.dispose();
          break;
        }
        if (res.value === 0) break;
      }
    } finally {
      activeDeadline = prevDeadline;
    }
  };

  const unwrapVmHandle = async (valHandle: QuickJSHandle): Promise<unknown> => {
    let pendingResolution: Promise<import('quickjs-emscripten-core').VmCallResult<QuickJSHandle>> | undefined;
    try {
      drainJobs();
      const promiseState = ctx.getPromiseState(valHandle);
      if (promiseState.type === 'fulfilled') {
        try {
          return safeDumpVm(ctx, promiseState.value);
        } finally {
          promiseState.value.dispose();
        }
      }
      if (promiseState.type === 'rejected') {
        let errMsg = 'Plugin promise rejected';
        try {
          const dumped = safeDumpVm(ctx, promiseState.error);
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
        pendingResolution = ctx.resolvePromise(valHandle);
      } else {
        return safeDumpVm(ctx, valHandle);
      }
    } finally {
      // Dispose `valHandle` synchronously BEFORE any await so `dispose()` never sees a leaked handle
      if (!disposed) {
        try { valHandle.dispose(); } catch { /* already disposed */ }
      }
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onDisposeReject: ((err: Error) => void) | undefined;
    try {
      return await Promise.race([
        pendingResolution.then((settled) => {
          if (disposed) {
            throw new Error(`Plugin "${options.pluginId}" disposed while promise was pending`);
          }
          if (settled.error) {
            let errMsg = 'Plugin promise rejected';
            try {
              const dumped = safeDumpVm(ctx, settled.error);
              errMsg =
                dumped && typeof dumped === 'object' && typeof (dumped as Record<string, unknown>)['message'] === 'string'
                  ? ((dumped as Record<string, unknown>)['message'] as string)
                  : typeof dumped === 'string'
                    ? dumped
                    : JSON.stringify(dumped);
            } finally {
              settled.error.dispose();
            }
            throw rethrowIfStamped(new Error(errMsg));
          }
          try {
            return safeDumpVm(ctx, settled.value);
          } finally {
            settled.value.dispose();
          }
        }),
        new Promise<never>((_, reject) => {
          onDisposeReject = reject;
          disposeRejectors.add(reject);
          timer = setTimeout(
            () => reject(new Error(`Plugin "${options.pluginId}" callback timed out after ${timeoutMs}ms`)),
            timeoutMs,
          );
          (timer as unknown as { unref?: () => void }).unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onDisposeReject) disposeRejectors.delete(onDisposeReject);
    }
  };

  const callVmFunction = async (fnHandle: QuickJSHandle, args: readonly unknown[]): Promise<unknown> => {
    if (disposed) throw new Error(`Plugin "${options.pluginId}" is disposed`);
    const prevDeadline = activeDeadline;
    const deadline = Date.now() + timeoutMs;
    activeDeadline = prevDeadline > 0 ? Math.min(prevDeadline, deadline) : deadline;
    const argHandles = args.map((a) => toQuickJsValue(ctx, a));
    let valHandle: QuickJSHandle;
    try {
      const res = ctx.callFunction(fnHandle, ctx.undefined, ...argHandles);
      if (res.error) {
        const dumped = safeDumpVm(ctx, res.error);
        res.error.dispose();
        const errMsg =
          dumped && typeof dumped === 'object' && typeof (dumped as Record<string, unknown>)['message'] === 'string'
            ? ((dumped as Record<string, unknown>)['message'] as string)
            : String(dumped);
        throw rethrowIfStamped(new Error(errMsg));
      }
      valHandle = res.value;
    } finally {
      // Dispose argument handles synchronously before any `await`
      for (const h of argHandles) h.dispose();
      activeDeadline = prevDeadline;
    }
    return unwrapVmHandle(valHandle);
  };

  const commands: BridgedPluginCommand[] = [];
  const tools: BridgedPluginTool[] = [];
  const hooks: BridgedPluginHook[] = [];
  const panels: BridgedPluginPanel[] = [];
  const eventListeners = new Map<string, Set<QuickJSHandle>>();

  const requireCap = (cap: PluginCapability, requiredTier: PluginTrustTier = 'limited'): QuickJSHandle | undefined => {
    if (!grantedSet.has(cap)) {
      return stampRefusal(
        new PluginTierRefusalError(
          `Plugin "${options.pluginId}" lacks capability "${cap}" (tier: ${options.trustTier}).`,
          cap,
          requiredTier,
        ),
      );
    }
    return undefined;
  };

  // Build bridged PluginAPI object inside the VM
  const apiObj = ctx.newObject();

  const attachFn = (
    target: QuickJSHandle,
    name: string,
    impl: (...fnArgs: QuickJSHandle[]) => QuickJSHandle | { error: QuickJSHandle } | void,
  ): void => {
    const fn = ctx.newFunction(name, (...fnArgs) => {
      const res = impl(...fnArgs);
      if (res && typeof res === 'object' && 'error' in res) {
        return res;
      }
      return res ?? ctx.undefined;
    });
    ctx.setProp(target, name, fn);
    fn.dispose();
  };

  attachFn(apiObj, 'log', (levelH, msgH) => {
    const level = levelH ? String(safeDumpVm(ctx, levelH)) : 'info';
    const msg = msgH ? String(safeDumpVm(ctx, msgH)) : '';
    options.host?.log?.(level, msg);
  });

  attachFn(apiObj, 'getConfig', (keyH) => {
    const key = keyH ? String(safeDumpVm(ctx, keyH)) : '';
    const val = options.host?.getConfig?.(key);
    return toQuickJsValue(ctx, val);
  });

  attachFn(apiObj, 'registerCommand', (nameH, descH, handlerH) => {
    const name = nameH ? String(safeDumpVm(ctx, nameH)).trim() : '';
    const description = descH ? String(safeDumpVm(ctx, descH)) : '';
    if (!name || !handlerH || ctx.typeof(handlerH) !== 'function') {
      return { error: ctx.newError('registerCommand requires (name, description, handler)') };
    }
    const retained = retain(handlerH);
    const cmd: BridgedPluginCommand = {
      name,
      description,
      execute: async (args, print) => {
        if (disposed) throw new Error(`Plugin "${options.pluginId}" is disposed`);
        // Expose a safe print callback inside a lightweight object via VM wrapper
        const printFn = ctx.newFunction('print', (lineH) => {
          print(lineH ? String(safeDumpVm(ctx, lineH)) : '');
        });
        const ctxArg = ctx.newObject();
        ctx.setProp(ctxArg, 'print', printFn);
        printFn.dispose();
        const prevDeadline = activeDeadline;
        activeDeadline = Date.now() + timeoutMs;
        const argsHandle = ctx.newString(args);
        let valHandle: QuickJSHandle;
        try {
          const res = ctx.callFunction(retained, ctx.undefined, argsHandle, ctxArg);
          if (res.error) {
            const dumped = safeDumpVm(ctx, res.error);
            res.error.dispose();
            const msg =
              dumped && typeof dumped === 'object' && typeof (dumped as Record<string, unknown>)['message'] === 'string'
                ? ((dumped as Record<string, unknown>)['message'] as string)
                : String(dumped);
            throw rethrowIfStamped(new Error(msg));
          }
          valHandle = res.value;
        } finally {
          argsHandle.dispose();
          ctxArg.dispose();
          activeDeadline = prevDeadline;
        }
        return unwrapVmHandle(valHandle);
      },
    };
    commands.push(cmd);
    options.host?.onCommandRegistered?.(cmd);
  });

  attachFn(apiObj, 'registerTool', (nameH, schemaH, handlerH) => {
    const refused = requireCap('register.tool', 'limited');
    if (refused) return { error: refused };
    const name = nameH ? String(safeDumpVm(ctx, nameH)).trim() : '';
    const schema = schemaH ? (safeDumpVm(ctx, schemaH) as Record<string, unknown>) : {};
    if (!name || !handlerH || ctx.typeof(handlerH) !== 'function') {
      return { error: ctx.newError('registerTool requires (name, schema, handler)') };
    }
    const retained = retain(handlerH);
    const tool: BridgedPluginTool = {
      name,
      schema: schema && typeof schema === 'object' ? schema : {},
      execute: (args) => callVmFunction(retained, [args]),
    };
    tools.push(tool);
    options.host?.onToolRegistered?.(tool);
  });

  attachFn(apiObj, 'registerProvider', (nameH, cfgH) => {
    const refused = requireCap('register.provider', 'limited');
    if (refused) return { error: refused };
    const name = nameH ? String(safeDumpVm(ctx, nameH)).trim() : '';
    const cfg = cfgH ? (safeDumpVm(ctx, cfgH) as Record<string, unknown>) : {};
    const baseURL = typeof cfg?.['baseURL'] === 'string' ? cfg['baseURL'] : '';
    const models = cfg?.['models'];
    let validUrl = false;
    try {
      const safe = assertSafeServiceBaseUrl(baseURL, `plugin "${options.pluginId}" provider baseURL`);
      const u = new URL(safe);
      validUrl = (u.protocol === 'http:' || u.protocol === 'https:') && !isCloudMetadataHost(u.hostname);
    } catch {
      validUrl = false;
    }
    if (!name || !validUrl || !Array.isArray(models) || models.length === 0) {
      return { error: ctx.newError('registerProvider requires a safe http/https baseURL and non-empty models array') };
    }
    options.host?.onProviderRegistered?.(name, cfg);
  });

  attachFn(apiObj, 'registerVirtualModel', (specH) => {
    const refused = requireCap('register.provider', 'limited');
    if (refused) return { error: refused };
    if (!specH || ctx.typeof(specH) !== 'object') {
      return { error: ctx.newError('registerVirtualModel requires an options object') };
    }
    const idH = ctx.getProp(specH, 'id');
    const routeH = ctx.getProp(specH, 'route');
    const id = String(safeDumpVm(ctx, idH)).trim();
    idH.dispose();
    if (!id || ctx.typeof(routeH) !== 'function') {
      routeH.dispose();
      return { error: ctx.newError('registerVirtualModel requires id and route(ctx) function') };
    }
    const retainedRoute = retain(routeH);
    routeH.dispose();
    const meta = safeDumpVm(ctx, specH) as Record<string, unknown>;
    options.host?.onVirtualModelRegistered?.({
      id,
      ...(typeof meta['displayName'] === 'string' ? { displayName: meta['displayName'] } : {}),
      ...(typeof meta['description'] === 'string' ? { description: meta['description'] } : {}),
      ...(typeof meta['providerName'] === 'string' ? { providerName: meta['providerName'] } : {}),
      route: (routeCtx) => callVmFunction(retainedRoute, [routeCtx]),
    });
    return ctx.newFunction('unregister', () => {
      release(retainedRoute);
    });
  });

  attachFn(apiObj, 'registerGatewayMethod', (descH, handlerH) => {
    if (options.trustTier === 'untrusted') {
      return {
        error: stampRefusal(
          new PluginTierRefusalError('registerGatewayMethod requires at least limited trust tier.', 'register.gateway', 'limited'),
        ),
      };
    }
    const desc = descH ? (safeDumpVm(ctx, descH) as Record<string, unknown>) : {};
    if (!desc || typeof desc['method'] !== 'string' || !handlerH || ctx.typeof(handlerH) !== 'function') {
      return { error: ctx.newError('registerGatewayMethod requires (descriptor, handler)') };
    }
    const retained = retain(handlerH);
    options.host?.onGatewayMethodRegistered?.(desc, (args) => callVmFunction(retained, [args]));
  });

  attachFn(apiObj, 'registerChannelPlugin', (pluginH) => {
    if (options.trustTier === 'untrusted') {
      return {
        error: stampRefusal(
          new PluginTierRefusalError('registerChannelPlugin requires at least limited trust tier.', 'register.channel', 'limited'),
        ),
      };
    }
    if (!pluginH || ctx.typeof(pluginH) !== 'object') {
      return { error: ctx.newError('registerChannelPlugin requires an object with webhookPath and handleWebhook') };
    }
    const pathH = ctx.getProp(pluginH, 'webhookPath');
    const handlerH = ctx.getProp(pluginH, 'handleWebhook');
    const webhookPath = String(safeDumpVm(ctx, pathH)).trim();
    pathH.dispose();
    if (!webhookPath.startsWith('/') || ctx.typeof(handlerH) !== 'function') {
      handlerH.dispose();
      return { error: ctx.newError('registerChannelPlugin requires leading-slash webhookPath and handleWebhook function') };
    }
    const retained = retain(handlerH);
    handlerH.dispose();
    options.host?.onChannelPluginRegistered?.({
      webhookPath,
      handleWebhook: async (body, headers) => {
        if (Buffer.byteLength(body, 'utf8') > MAX_CHANNEL_WEBHOOK_BODY_BYTES) {
          throw new Error(`Channel webhook body exceeded ${MAX_CHANNEL_WEBHOOK_BODY_BYTES} byte limit`);
        }
        return callVmFunction(retained, [body, headers]);
      },
    });
  });

  attachFn(apiObj, 'registerHook', (patternH, defH) => {
    const refused = requireCap('register.hook', 'limited');
    if (refused) return { error: refused };
    const pattern = patternH ? String(safeDumpVm(ctx, patternH)).trim() : '';
    if (!pattern || !defH || ctx.typeof(defH) !== 'object') {
      return { error: ctx.newError('registerHook requires (pattern, definition)') };
    }
    const typeH = ctx.getProp(defH, 'type');
    const hookType = String(safeDumpVm(ctx, typeH));
    typeH.dispose();
    if (hookType !== 'callback') {
      return {
        error: stampRefusal(
          new PluginTierRefusalError(
            `Hook type "${hookType}" is refused in "${options.trustTier}" tier; only callback hooks are allowed.`,
            `register.hook:${hookType}`,
            'trusted',
          ),
        ),
      };
    }
    const cbH = ctx.getProp(defH, 'callback');
    if (ctx.typeof(cbH) !== 'function') {
      cbH.dispose();
      return { error: ctx.newError('Callback hook requires a callback function') };
    }
    const retained = retain(cbH);
    cbH.dispose();
    const hook: BridgedPluginHook = {
      pattern,
      type: 'callback',
      invoke: (payload) => callVmFunction(retained, [payload]),
      unregister: () => {
        release(retained);
        const idx = hooks.indexOf(hook);
        if (idx >= 0) hooks.splice(idx, 1);
      },
    };
    hooks.push(hook);
    options.host?.onHookRegistered?.(hook);
    return ctx.newFunction('unregister', () => {
      hook.unregister();
    });
  });

  attachFn(apiObj, 'registerPanel', (specH) => {
    const refused = requireCap('register.panel', 'untrusted');
    if (refused) return { error: refused };
    if (!specH || ctx.typeof(specH) !== 'object') {
      return { error: ctx.newError('registerPanel requires { id, title, render }') };
    }
    const idH = ctx.getProp(specH, 'id');
    const titleH = ctx.getProp(specH, 'title');
    const renderH = ctx.getProp(specH, 'render');
    const id = String(safeDumpVm(ctx, idH)).trim();
    const title = String(safeDumpVm(ctx, titleH)).trim();
    idH.dispose();
    titleH.dispose();
    if (!id || !title || ctx.typeof(renderH) !== 'function') {
      renderH.dispose();
      return { error: ctx.newError('registerPanel requires id, title, and render(w, h) function') };
    }
    const retained = retain(renderH);
    renderH.dispose();
    const panel: BridgedPluginPanel = {
      id,
      title,
      render: async (w, h) => String((await callVmFunction(retained, [w, h])) ?? ''),
      unregister: () => {
        release(retained);
        const idx = panels.indexOf(panel);
        if (idx >= 0) panels.splice(idx, 1);
      },
    };
    panels.push(panel);
    options.host?.onPanelRegistered?.(panel);
    return ctx.newFunction('unregister', () => {
      panel.unregister();
    });
  });

  attachFn(apiObj, 'onEvent', (nameH, handlerH) => {
    const eventName = nameH ? String(safeDumpVm(ctx, nameH)).trim() : '';
    if (!eventName || !handlerH || ctx.typeof(handlerH) !== 'function') {
      return { error: ctx.newError('onEvent requires (eventName, handler)') };
    }
    const retained = retain(handlerH);
    let set = eventListeners.get(eventName);
    if (!set) {
      set = new Set();
      eventListeners.set(eventName, set);
    }
    set.add(retained);
    return ctx.newFunction('unsubscribe', () => {
      set?.delete(retained);
      release(retained);
    });
  });

  const uiObj = ctx.newObject();
  attachFn(uiObj, 'notify', (msgH, lvlH) => {
    options.host?.ui?.notify?.(
      msgH ? String(safeDumpVm(ctx, msgH)) : '',
      lvlH ? String(safeDumpVm(ctx, lvlH)) : undefined,
    );
  });
  attachFn(uiObj, 'setStatus', (kH, tH) => {
    options.host?.ui?.setStatus?.(
      kH ? String(safeDumpVm(ctx, kH)) : '',
      tH ? String(safeDumpVm(ctx, tH)) : '',
    );
  });
  attachFn(uiObj, 'setWidget', (idH, contentH) => {
    options.host?.ui?.setWidget?.(
      idH ? String(safeDumpVm(ctx, idH)) : '',
      contentH ? String(safeDumpVm(ctx, contentH)) : '',
    );
  });
  const bridgeAsyncUi = (
    name: string,
    fn: (...fnArgs: QuickJSHandle[]) => Promise<unknown>,
  ): void => {
    attachFn(uiObj, name, (...fnArgs) => {
      const deferred = ctx.newPromise();
      pendingDeferreds.add(deferred);
      void fn(...fnArgs)
        .then((val) => {
          if (disposed || !pendingDeferreds.delete(deferred)) return;
          const h = toQuickJsValue(ctx, val);
          deferred.resolve(h);
          h.dispose();
          drainJobs();
        })
        .catch((err: unknown) => {
          if (disposed || !pendingDeferreds.delete(deferred)) return;
          const eh = ctx.newError(err instanceof Error ? err.message : String(err));
          deferred.reject(eh);
          eh.dispose();
          drainJobs();
        });
      return deferred.handle;
    });
  };
  bridgeAsyncUi('select', async (promptH, choicesH) => {
    const prompt = promptH ? String(safeDumpVm(ctx, promptH)) : '';
    const rawChoices = choicesH ? safeDumpVm(ctx, choicesH) : [];
    const choices = Array.isArray(rawChoices) ? rawChoices.map(String) : [];
    return options.host?.ui?.select ? options.host.ui.select(prompt, choices) : undefined;
  });
  bridgeAsyncUi('confirm', async (promptH) => {
    const prompt = promptH ? String(safeDumpVm(ctx, promptH)) : '';
    return options.host?.ui?.confirm ? options.host.ui.confirm(prompt) : false;
  });
  bridgeAsyncUi('input', async (promptH) => {
    const prompt = promptH ? String(safeDumpVm(ctx, promptH)) : '';
    return options.host?.ui?.input ? options.host.ui.input(prompt) : undefined;
  });
  ctx.setProp(apiObj, 'ui', uiObj);
  uiObj.dispose();

  // Evaluate bundled CJS plugin inside an isolated wrapper with NO host globals
  const wrappedCode = `(function() {
    var module = { exports: {} };
    var exports = module.exports;
    ${code}
    return module.exports;
  })()`;

  let deactivateHandle: QuickJSHandle | undefined;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    const disposeErr = new Error(`Plugin "${options.pluginId}" disposed`);
    for (const reject of [...disposeRejectors]) {
      try { reject(disposeErr); } catch { /* ignore */ }
    }
    disposeRejectors.clear();
    for (const def of [...pendingDeferreds]) {
      try { def.dispose(); } catch { /* ignore */ }
    }
    pendingDeferreds.clear();
    for (const h of [...retainedHandles]) {
      try { h.dispose(); } catch { /* ignore */ }
    }
    retainedHandles.clear();
    eventListeners.clear();
    try { apiObj.dispose(); } catch { /* ignore */ }
    try { ctx.dispose(); } catch { /* ignore */ }
    try { runtime.dispose(); } catch { /* ignore */ }
  };

  try {
    activeDeadline = Date.now() + timeoutMs;
    const evalRes = ctx.evalCode(wrappedCode, `${options.pluginId}.cjs`);
    if (evalRes.error) {
      const dumped = safeDumpVm(ctx, evalRes.error);
      evalRes.error.dispose();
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
    try {
      activateH = ctx.getProp(exportsHandle, 'activate');
      defaultH = ctx.typeof(activateH) === 'function' ? undefined : ctx.getProp(exportsHandle, 'default');
      resolvedActivate =
        ctx.typeof(activateH) === 'function'
          ? activateH
          : defaultH && ctx.typeof(defaultH) === 'object'
            ? ctx.getProp(defaultH, 'activate')
            : defaultH && ctx.typeof(defaultH) === 'function'
              ? defaultH
              : undefined;
      const deactH = ctx.getProp(exportsHandle, 'deactivate');
      if (ctx.typeof(deactH) === 'function') {
        deactivateHandle = retain(deactH);
      }
      deactH.dispose();

      if (resolvedActivate && ctx.typeof(resolvedActivate) === 'function') {
        const callRes = ctx.callFunction(resolvedActivate, ctx.undefined, apiObj);
        if (callRes.error) {
          const dumped = safeDumpVm(ctx, callRes.error);
          callRes.error.dispose();
          const errMsg =
            dumped && typeof dumped === 'object' && typeof (dumped as Record<string, unknown>)['message'] === 'string'
              ? ((dumped as Record<string, unknown>)['message'] as string)
              : String(dumped);
          throw rethrowIfStamped(new Error(errMsg));
        }
        await unwrapVmHandle(callRes.value);
      }
    } finally {
      if (resolvedActivate && resolvedActivate !== activateH && resolvedActivate !== defaultH) resolvedActivate.dispose();
      activateH?.dispose();
      defaultH?.dispose();
      exportsHandle.dispose();
      activeDeadline = 0;
    }
  } catch (err) {
    dispose();
    throw err;
  }

  return {
    pluginId: options.pluginId,
    trustTier: options.trustTier,
    grantedCapabilities: capRes.granted,
    commands,
    tools,
    hooks,
    panels,
    emitEvent: async (eventName, payload) => {
      const set = eventListeners.get(eventName);
      if (!set) return;
      for (const listener of [...set]) {
        await callVmFunction(listener, [payload]);
      }
    },
    deactivate: async () => {
      if (deactivateHandle && !disposed) {
        try {
          await callVmFunction(deactivateHandle, []);
        } finally {
          dispose();
        }
      } else {
        dispose();
      }
    },
    dispose,
  };
}
