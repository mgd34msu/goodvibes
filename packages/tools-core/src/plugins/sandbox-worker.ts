import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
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

const MAX_MARSHAL_DEPTH = 32;
const MAX_SAFE_DUMP_NODES = 4_096;
const MAX_SAFE_DUMP_KEYS = 512;
const MAX_SAFE_DUMP_PROMISE_DEPTH = 8;
const FORBIDDEN_DUMP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_GATEWAY_ACCESS = new Set(['public', 'authenticated', 'operator', 'internal']);
const VALID_GATEWAY_TRANSPORTS = new Set(['internal', 'http', 'ws', 'ipc']);

/**
 * Instantiate a fresh QuickJS WASM module per plugin execution so every
 * untrusted/limited plugin gets isolated linear memory.
 */
function createIsolatedQuickJsModule(): Promise<QuickJSWASMModule> {
  return newQuickJSWASMModuleFromVariant(variant);
}

function escapesRelativePath(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel);
}

function isConfinedWithin(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return rel === '' || !escapesRelativePath(rel);
}

function assertNoSymlinksAlongPath(rootReal: string, targetPath: string): string {
  const rel = relative(rootReal, targetPath);
  if (escapesRelativePath(rel)) {
    throw new Error(`Plugin file escapes plugin directory: "${targetPath}"`);
  }
  let cur = rootReal;
  for (const part of rel.split(sep).filter(Boolean)) {
    if (part.toLowerCase() === '.git') {
      throw new Error(`Refused ".git" path segment inside sandboxed plugin directory: "${rel}"`);
    }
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
  if (relFromRoot.some((seg) => seg === 'node_modules' || seg.toLowerCase() === '.git')) {
    throw new Error(`Sandboxed plugin import refused: forbidden path traversal in "${specifier}".`);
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
  const normEntry = entryRelativePath.replaceAll('\\', '/');
  if (
    normEntry.startsWith('/')
    || normEntry.includes('\0')
    || normEntry.split('/').some((seg) => seg === '..' || seg === 'node_modules' || seg.toLowerCase() === '.git')
  ) {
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

function assertQuickJsAllocated(ctx: QuickJSContext, handle: QuickJSHandle): QuickJSHandle {
  if (ctx.typeof(handle) === 'unknown') {
    try { handle.dispose(); } catch { /* ignore */ }
    throw new Error('QuickJS allocation failed (out of memory)');
  }
  return handle;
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
            ctx.setProp(arr, i, item);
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
          if (k === '__proto__') {
            ctx.defineProp(obj, k, { value: prop, enumerable: true, configurable: true });
          } else {
            ctx.setProp(obj, k, prop);
          }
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
}

function dumpVmHandleBounded(
  ctx: QuickJSContext,
  handle: QuickJSHandle,
  depth: number,
  ancestors: QuickJSHandle[],
  budget: { remaining: number },
  opts?: SafeDumpVmOptions,
): unknown {
  if (opts?.checkInterrupted?.()) {
    throw new Error('Plugin execution timed out');
  }
  if (!handle.alive) return undefined;
  if (budget.remaining <= 0) return '[MaxNodes]';
  budget.remaining -= 1;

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
    if (kind === 'string') return ctx.getString(current);
    if (kind === 'bigint') return ctx.getBigInt(current).toString();
    if (kind === 'function' || kind === 'symbol') return undefined;
    if (ctx.sameValue(current, ctx.null)) return null;
    if (depth >= MAX_MARSHAL_DEPTH) return '[MaxDepth]';

    for (const anc of ancestors) {
      if (ctx.sameValue(anc, current)) return '[Circular]';
    }

    ancestors.push(current);
    try {
      if (isQuickJsArray(ctx, current, opts?.intrinsicIsArray)) {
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
            if (budget.remaining <= 0) break;
            const keyStr = ctx.getString(keys[i]!);
            if (FORBIDDEN_DUMP_KEYS.has(keyStr)) continue;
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
              if (hasName) out['name'] = ctx.getString(nameH);
              if (hasMsg) out['message'] = ctx.getString(msgH);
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

function safeDumpVm(ctx: QuickJSContext, handle: QuickJSHandle, opts?: SafeDumpVmOptions): unknown {
  if (opts?.checkInterrupted?.()) {
    throw new Error('Plugin execution timed out');
  }
  try {
    const dumped = dumpVmHandleBounded(ctx, handle, 0, [], { remaining: MAX_SAFE_DUMP_NODES }, opts);
    if (opts?.checkInterrupted?.()) {
      throw new Error('Plugin execution timed out');
    }
    return dumped;
  } catch (err) {
    if (opts?.checkInterrupted?.()) {
      throw err instanceof Error ? err : new Error(String(err));
    }
    return `[Unserializable: ${err instanceof Error ? err.message : String(err)}]`;
  }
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

  const qjs = await createIsolatedQuickJsModule();
  const runtime = qjs.newRuntime();
  runtime.setMemoryLimit(options.memoryBytes ?? LIMITED_PLUGIN_MEMORY_BYTES);
  runtime.setMaxStackSize(LIMITED_PLUGIN_STACK_BYTES);

  const timeoutMs = options.timeoutMs ?? LIMITED_PLUGIN_TIMEOUT_MS;
  let disposed = false;
  let activeDeadline = 0;
  let deadlineTripped = false;

  const isInterrupted = (): boolean => {
    if (disposed) return true;
    if (deadlineTripped) return true;
    if (activeDeadline > 0 && Date.now() >= activeDeadline) {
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
  const pendingDeferreds = new Set<QuickJSDeferredPromise>();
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
    activeDeadline = Date.now() + timeoutMs;
    deadlineTripped = false;
    try {
      const lockRes = ctx.evalCode(
        `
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
      deadlineTripped = false;
      activeDeadline = Date.now() + timeoutMs;
    }
    try {
      for (let i = 0; i < 200; i += 1) {
        if (isInterrupted()) break;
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

  const unwrapVmHandle = async (valHandle: QuickJSHandle, deadline = Date.now() + timeoutMs): Promise<unknown> => {
    let pendingResolution: Promise<import('quickjs-emscripten-core').VmCallResult<QuickJSHandle>> | undefined;
    const prevDeadline = activeDeadline;
    if (prevDeadline === 0) {
      deadlineTripped = false;
    }
    activeDeadline = prevDeadline > 0 ? Math.min(prevDeadline, deadline) : deadline;
    try {
      if (isInterrupted()) {
        throw new Error(`Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`);
      }
      drainJobs();
      if (isInterrupted()) {
        throw new Error(`Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`);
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
        pendingResolution = ctx.resolvePromise(valHandle);
      } else {
        return dumpVm(valHandle);
      }
    } finally {
      // Dispose `valHandle` and restore deadline synchronously BEFORE any await so `dispose()` never sees a leaked handle
      if (!disposed) {
        try { valHandle.dispose(); } catch { /* already disposed */ }
      }
      activeDeadline = prevDeadline;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onDisposeReject: ((err: Error) => void) | undefined;
    const remainingMs = Math.max(1, deadline - Date.now());
    try {
      return await Promise.race([
        pendingResolution.then((settled) => {
          if (disposed) {
            throw new Error(`Plugin "${options.pluginId}" disposed while promise was pending`);
          }
          const prevAsyncDeadline = activeDeadline;
          if (prevAsyncDeadline === 0) {
            deadlineTripped = false;
          }
          activeDeadline = prevAsyncDeadline > 0 ? Math.min(prevAsyncDeadline, deadline) : deadline;
          try {
            if (isInterrupted()) {
              if (settled.error) settled.error.dispose();
              else settled.value.dispose();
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
                      : JSON.stringify(dumped);
              } finally {
                settled.error.dispose();
              }
              throw rethrowIfStamped(new Error(errMsg));
            }
            try {
              return dumpVm(settled.value);
            } finally {
              settled.value.dispose();
            }
          } finally {
            activeDeadline = prevAsyncDeadline;
          }
        }),
        new Promise<never>((_, reject) => {
          onDisposeReject = reject;
          disposeRejectors.add(reject);
          timer = setTimeout(
            () => reject(new Error(`Plugin "${options.pluginId}" callback timed out after ${timeoutMs}ms`)),
            remainingMs,
          );
          (timer as unknown as { unref?: () => void }).unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onDisposeReject) disposeRejectors.delete(onDisposeReject);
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
    if (disposed) throw new Error(`Plugin "${options.pluginId}" is disposed`);
    const prevDeadline = activeDeadline;
    if (prevDeadline === 0) {
      deadlineTripped = false;
    }
    const deadline = Date.now() + timeoutMs;
    activeDeadline = prevDeadline > 0 ? Math.min(prevDeadline, deadline) : deadline;
    const argHandles: QuickJSHandle[] = [];
    let valHandle: QuickJSHandle;
    try {
      for (const a of args) {
        argHandles.push(toQuickJsValue(ctx, a));
      }
      const res = ctx.callFunction(fnHandle, ctx.undefined, ...argHandles);
      if (res.error) {
        const trippedBeforeDump = isInterrupted();
        let dumped: unknown;
        try {
          dumped = trippedBeforeDump ? `Plugin "${options.pluginId}" timed out after ${timeoutMs}ms` : dumpVm(res.error);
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
    }
    return unwrapVmHandle(valHandle, deadline);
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
    try {
      ctx.setProp(target, name, fn);
    } finally {
      fn.dispose();
    }
  };

  attachFn(apiObj, 'log', (levelH, msgH) => {
    const level = levelH ? String(dumpVm(levelH)) : 'info';
    const msg = msgH ? String(dumpVm(msgH)) : '';
    options.host?.log?.(level, msg);
  });

  attachFn(apiObj, 'getConfig', (keyH) => {
    const key = keyH ? String(dumpVm(keyH)) : '';
    const val = options.host?.getConfig?.(key);
    return toQuickJsValue(ctx, val);
  });

  attachFn(apiObj, 'registerCommand', (nameH, descH, handlerH) => {
    const refused = requireCap('register.command', 'limited');
    if (refused) return { error: refused };
    const name = readTrimmedString(nameH);
    const rawDesc = descH ? dumpVm(descH) : '';
    const description = typeof rawDesc === 'string' ? rawDesc : '';
    if (!name || !handlerH || ctx.typeof(handlerH) !== 'function') {
      return { error: ctx.newError('registerCommand requires (name, description, handler)') };
    }
    const retained = retain(handlerH);
    const cmd: BridgedPluginCommand = {
      name,
      description,
      execute: async (args, print) => {
        if (disposed) throw new Error(`Plugin "${options.pluginId}" is disposed`);
        const prevDeadline = activeDeadline;
        if (prevDeadline === 0) {
          deadlineTripped = false;
        }
        const nextDeadline = Date.now() + timeoutMs;
        activeDeadline = prevDeadline > 0 ? Math.min(prevDeadline, nextDeadline) : nextDeadline;
        const argHandles: QuickJSHandle[] = [];
        let valHandle: QuickJSHandle;
        try {
          const argsHandle = assertQuickJsAllocated(ctx, ctx.newString(args));
          argHandles.push(argsHandle);
          const ctxArg = assertQuickJsAllocated(ctx, ctx.newObject());
          argHandles.push(ctxArg);
          // Expose a safe print callback inside a lightweight object via VM wrapper
          const printFn = assertQuickJsAllocated(
            ctx,
            ctx.newFunction('print', (lineH) => {
              print(lineH ? String(dumpVm(lineH)) : '');
            }),
          );
          try {
            ctx.setProp(ctxArg, 'print', printFn);
          } finally {
            printFn.dispose();
          }
          const res = ctx.callFunction(retained, ctx.undefined, argsHandle, ctxArg);
          if (res.error) {
            const trippedBeforeDump = isInterrupted();
            let dumped: unknown;
            try {
              dumped = trippedBeforeDump ? `Plugin "${options.pluginId}" timed out after ${timeoutMs}ms` : dumpVm(res.error);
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
        }
        return unwrapVmHandle(valHandle, nextDeadline);
      },
    };
    commands.push(cmd);
    options.host?.onCommandRegistered?.(cmd);
  });

  attachFn(apiObj, 'registerTool', (nameH, schemaH, handlerH) => {
    const refused = requireCap('register.tool', 'limited');
    if (refused) return { error: refused };
    const name = readTrimmedString(nameH);
    const rawSchema = isNonNullObject(schemaH) ? dumpVm(schemaH) : undefined;
    const schema = rawSchema && typeof rawSchema === 'object' && !Array.isArray(rawSchema)
      ? (rawSchema as Record<string, unknown>)
      : {};
    if (!name || !handlerH || ctx.typeof(handlerH) !== 'function') {
      return { error: ctx.newError('registerTool requires (name, schema, handler)') };
    }
    const retained = retain(handlerH);
    const tool: BridgedPluginTool = {
      name,
      schema,
      execute: (args) => callVmFunction(retained, [args]),
    };
    tools.push(tool);
    options.host?.onToolRegistered?.(tool);
  });

  attachFn(apiObj, 'registerProvider', (nameH, cfgH) => {
    const refused = requireCap('register.provider', 'limited');
    if (refused) return { error: refused };
    const name = readTrimmedString(nameH);
    if (!name || !isNonNullObject(cfgH)) {
      return { error: ctx.newError('registerProvider requires a name and configuration object') };
    }
    const rawCfg = dumpVm(cfgH);
    const cfg = rawCfg && typeof rawCfg === 'object' && !Array.isArray(rawCfg)
      ? (rawCfg as Record<string, unknown>)
      : undefined;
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
    if (!cfg || !validUrl || !Array.isArray(models) || models.length === 0) {
      return { error: ctx.newError('registerProvider requires a safe http/https baseURL and non-empty models array') };
    }
    options.host?.onProviderRegistered?.(name, cfg);
  });

  attachFn(apiObj, 'registerVirtualModel', (specH) => {
    const refused = requireCap('register.provider', 'limited');
    if (refused) return { error: refused };
    if (!isNonNullObject(specH)) {
      return { error: ctx.newError('registerVirtualModel requires an options object') };
    }
    let id: string;
    const idH = ctx.getProp(specH, 'id');
    try {
      id = readTrimmedString(idH);
    } finally {
      idH.dispose();
    }
    let meta: Record<string, unknown>;
    let retainedRoute: QuickJSHandle;
    const routeH = ctx.getProp(specH, 'route');
    try {
      if (!id || ctx.typeof(routeH) !== 'function') {
        return { error: ctx.newError('registerVirtualModel requires id and route(ctx) function') };
      }
      const rawMeta = dumpVm(specH);
      meta = rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)
        ? (rawMeta as Record<string, unknown>)
        : {};
      retainedRoute = retain(routeH);
    } finally {
      routeH.dispose();
    }
    try {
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
    } catch (err) {
      release(retainedRoute);
      throw err;
    }
  });

  attachFn(apiObj, 'registerGatewayMethod', (descH, handlerH) => {
    const refused = requireCap('register.gateway', 'limited');
    if (refused) return { error: refused };
    if (!isNonNullObject(descH) || !handlerH || ctx.typeof(handlerH) !== 'function') {
      return { error: ctx.newError('registerGatewayMethod requires (descriptor, handler)') };
    }
    const raw = dumpVm(descH);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { error: ctx.newError('registerGatewayMethod requires a descriptor object') };
    }
    const desc = raw as Record<string, unknown>;
    const rawId = typeof desc['id'] === 'string'
      ? desc['id'].trim()
      : typeof desc['method'] === 'string'
        ? desc['method'].trim()
        : '';
    if (!rawId || /[\s\0]/.test(rawId)) {
      return { error: ctx.newError('registerGatewayMethod descriptor.id must be a non-empty identifier without whitespace') };
    }
    let access = 'authenticated';
    if (desc['access'] !== undefined) {
      if (typeof desc['access'] !== 'string' || !VALID_GATEWAY_ACCESS.has(desc['access'])) {
        return { error: ctx.newError(`registerGatewayMethod descriptor.access "${String(desc['access'])}" is invalid`) };
      }
      access = desc['access'];
    }
    let transport: string[] = ['internal'];
    if (desc['transport'] !== undefined) {
      if (!Array.isArray(desc['transport'])) {
        return { error: ctx.newError('registerGatewayMethod descriptor.transport must be an array') };
      }
      const filtered: string[] = [];
      for (const item of desc['transport']) {
        if (typeof item !== 'string' || !VALID_GATEWAY_TRANSPORTS.has(item)) {
          return { error: ctx.newError(`registerGatewayMethod descriptor.transport entry "${String(item)}" is invalid`) };
        }
        filtered.push(item);
      }
      if (filtered.length > 0) transport = filtered;
    }
    const validatedDesc: Record<string, unknown> = {
      ...desc,
      id: rawId,
      method: typeof desc['method'] === 'string' && desc['method'].trim() ? desc['method'].trim() : rawId,
      access,
      transport,
    };
    const retained = retain(handlerH);
    options.host?.onGatewayMethodRegistered?.(validatedDesc, (args) => callVmFunction(retained, [args]));
  });

  attachFn(apiObj, 'registerChannelPlugin', (pluginH) => {
    const refused = requireCap('register.channel', 'limited');
    if (refused) return { error: refused };
    if (!isNonNullObject(pluginH)) {
      return { error: ctx.newError('registerChannelPlugin requires a channel plugin object') };
    }
    let id: string;
    const idH = ctx.getProp(pluginH, 'id');
    try {
      id = readTrimmedString(idH);
    } finally {
      idH.dispose();
    }
    let surface: string;
    const surfaceH = ctx.getProp(pluginH, 'surface');
    try {
      surface = readTrimmedString(surfaceH);
    } finally {
      surfaceH.dispose();
    }
    let webhookPath: string;
    const pathH = ctx.getProp(pluginH, 'webhookPath');
    try {
      webhookPath = readTrimmedString(pathH);
    } finally {
      pathH.dispose();
    }
    let retained: QuickJSHandle;
    const handlerH = ctx.getProp(pluginH, 'handleWebhook');
    try {
      if (!id || /[\s\0]/.test(id)) {
        return { error: ctx.newError('registerChannelPlugin requires a non-empty id without whitespace') };
      }
      if (!surface || /[\s\0]/.test(surface)) {
        return { error: ctx.newError('registerChannelPlugin requires a non-empty surface without whitespace') };
      }
      if (!webhookPath.startsWith('/') || webhookPath.includes('..') || webhookPath.includes('\0') || ctx.typeof(handlerH) !== 'function') {
        return { error: ctx.newError('registerChannelPlugin requires normalized leading-slash webhookPath and handleWebhook function') };
      }
      retained = retain(handlerH);
    } finally {
      handlerH.dispose();
    }
    try {
      options.host?.onChannelPluginRegistered?.({
        webhookPath,
        handleWebhook: async (body, headers) => {
          if (Buffer.byteLength(body, 'utf8') > MAX_CHANNEL_WEBHOOK_BODY_BYTES) {
            throw new Error(`Channel webhook body exceeded ${MAX_CHANNEL_WEBHOOK_BODY_BYTES} byte limit`);
          }
          return callVmFunction(retained, [body, headers]);
        },
      });
    } catch (err) {
      release(retained);
      throw err;
    }
  });

  attachFn(apiObj, 'registerHook', (patternH, defH) => {
    const refused = requireCap('register.hook', 'limited');
    if (refused) return { error: refused };
    const pattern = readTrimmedString(patternH);
    if (!pattern || !isNonNullObject(defH)) {
      return { error: ctx.newError('registerHook requires (pattern, definition)') };
    }
    let hookType: string;
    const typeH = ctx.getProp(defH, 'type');
    try {
      hookType = readTrimmedString(typeH);
    } finally {
      typeH.dispose();
    }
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
    let retained: QuickJSHandle;
    const cbH = ctx.getProp(defH, 'callback');
    try {
      if (ctx.typeof(cbH) !== 'function') {
        return { error: ctx.newError('Callback hook requires a callback function') };
      }
      retained = retain(cbH);
    } finally {
      cbH.dispose();
    }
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
    try {
      options.host?.onHookRegistered?.(hook);
      return ctx.newFunction('unregister', () => {
        hook.unregister();
      });
    } catch (err) {
      hook.unregister();
      throw err;
    }
  });

  attachFn(apiObj, 'registerPanel', (specH) => {
    const refused = requireCap('register.panel', 'untrusted');
    if (refused) return { error: refused };
    if (!isNonNullObject(specH)) {
      return { error: ctx.newError('registerPanel requires { id, title, render }') };
    }
    let id: string;
    const idH = ctx.getProp(specH, 'id');
    try {
      id = readTrimmedString(idH);
    } finally {
      idH.dispose();
    }
    let title: string;
    const titleH = ctx.getProp(specH, 'title');
    try {
      title = readTrimmedString(titleH);
    } finally {
      titleH.dispose();
    }
    let retained: QuickJSHandle;
    const renderH = ctx.getProp(specH, 'render');
    try {
      if (!id || !title || ctx.typeof(renderH) !== 'function') {
        return { error: ctx.newError('registerPanel requires id, title, and render(w, h) function') };
      }
      retained = retain(renderH);
    } finally {
      renderH.dispose();
    }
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
    try {
      options.host?.onPanelRegistered?.(panel);
      return ctx.newFunction('unregister', () => {
        panel.unregister();
      });
    } catch (err) {
      panel.unregister();
      throw err;
    }
  });

  attachFn(apiObj, 'onEvent', (nameH, handlerH) => {
    const eventName = readTrimmedString(nameH);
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
  try {
    attachFn(uiObj, 'notify', (msgH, lvlH) => {
      options.host?.ui?.notify?.(
        msgH ? String(dumpVm(msgH)) : '',
        lvlH ? String(dumpVm(lvlH)) : undefined,
      );
    });
    attachFn(uiObj, 'setStatus', (kH, tH) => {
      options.host?.ui?.setStatus?.(
        kH ? String(dumpVm(kH)) : '',
        tH ? String(dumpVm(tH)) : '',
      );
    });
    attachFn(uiObj, 'setWidget', (idH, contentH) => {
      options.host?.ui?.setWidget?.(
        idH ? String(dumpVm(idH)) : '',
        contentH ? String(dumpVm(contentH)) : '',
      );
    });
    const bridgeAsyncUi = (
      name: string,
      fn: (...fnArgs: QuickJSHandle[]) => Promise<unknown>,
    ): void => {
      attachFn(uiObj, name, (...fnArgs) => {
        const deferred = ctx.newPromise();
        pendingDeferreds.add(deferred);
        const settleReject = (err: unknown): void => {
          const msg = err instanceof Error ? err.message : String(err);
          try {
            const eh = ctx.newError(msg);
            try {
              deferred.reject(eh);
            } finally {
              eh.dispose();
            }
          } catch {
            try {
              deferred.reject(ctx.undefined);
            } catch {
              try { deferred.dispose(); } catch { /* disposed or OOM */ }
            }
          }
          try { drainJobs(); } catch { /* OOM or interrupted */ }
        };
        void fn(...fnArgs)
          .then((val) => {
            if (disposed || !pendingDeferreds.delete(deferred)) return;
            try {
              const h = toQuickJsValue(ctx, val);
              try {
                deferred.resolve(h);
              } finally {
                h.dispose();
              }
              drainJobs();
            } catch (err) {
              settleReject(err);
            }
          })
          .catch((err: unknown) => {
            if (disposed || !pendingDeferreds.delete(deferred)) return;
            settleReject(err);
          });
        return deferred.handle;
      });
    };
    bridgeAsyncUi('select', async (promptH, choicesH) => {
      const prompt = promptH ? String(dumpVm(promptH)) : '';
      const rawChoices = choicesH ? dumpVm(choicesH) : [];
      const choices = Array.isArray(rawChoices) ? rawChoices.map(String) : [];
      return options.host?.ui?.select ? options.host.ui.select(prompt, choices) : undefined;
    });
    bridgeAsyncUi('confirm', async (promptH) => {
      const prompt = promptH ? String(dumpVm(promptH)) : '';
      return options.host?.ui?.confirm ? options.host.ui.confirm(prompt) : false;
    });
    bridgeAsyncUi('input', async (promptH) => {
      const prompt = promptH ? String(dumpVm(promptH)) : '';
      return options.host?.ui?.input ? options.host.ui.input(prompt) : undefined;
    });
    ctx.setProp(apiObj, 'ui', uiObj);
  } finally {
    uiObj.dispose();
  }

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
    try { if (intrinsicIsArrayHandle?.alive) intrinsicIsArrayHandle.dispose(); } catch { /* ignore */ }
    try { if (intrinsicPromiseThenHandle?.alive) intrinsicPromiseThenHandle.dispose(); } catch { /* ignore */ }
    try { ctx.dispose(); } catch { /* ignore */ }
    try { runtime.dispose(); } catch { /* ignore */ }
  };

  try {
    const activationDeadline = Date.now() + timeoutMs;
    deadlineTripped = false;
    activeDeadline = activationDeadline;
    const evalRes = ctx.evalCode(wrappedCode, `${options.pluginId}.cjs`);
    if (evalRes.error) {
      const trippedBeforeDump = isInterrupted();
      let dumped: unknown;
      try {
        dumped = trippedBeforeDump ? `Plugin "${options.pluginId}" timed out after ${timeoutMs}ms` : dumpVm(evalRes.error);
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
        const callRes = ctx.callFunction(resolvedActivate, ctx.undefined, apiObj);
        if (callRes.error) {
          const trippedBeforeDump = isInterrupted();
          let dumped: unknown;
          try {
            dumped = trippedBeforeDump ? `Plugin "${options.pluginId}" timed out after ${timeoutMs}ms` : dumpVm(callRes.error);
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
    if (activationResultHandle) {
      await unwrapVmHandle(activationResultHandle, activationDeadline);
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
