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
import { PluginTierRefusalError, type PluginAPI, type PluginPanelDefinition, type PluginProviderConfig } from './api.js';
import type { HookDefinition, HookEvent, HookResult } from '../hooks/types.js';
import type { PluginEntryPoint } from './loader.js';
import type {
  VirtualModelDefinition,
  VirtualModelRouteContext,
  VirtualModelRouteDecision,
} from '../providers/virtual-models.js';
import type {
  GatewayMethodAccess,
  GatewayMethodDescriptor,
  GatewayMethodInvocation,
  GatewayMethodTransport,
} from '../control-plane/index.js';
import type {
  ChannelCapability,
  ChannelPlugin,
  ChannelSurface,
} from '../channels/index.js';
import type { ModelTier, TokenLimits } from '../providers/registry.js';
import { createSafeBunTranspiler } from '../utils/safe-bun-transpiler.js';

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

interface CachedPluginSource {
  readonly contents: string;
  readonly loader: 'js' | 'jsx' | 'json';
}

const TIER_REFUSAL_TOKEN_RE = /\[gv-tier-refusal:\d+\]/;
const DANGEROUS_OBJECT_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);
const MAX_CHANNEL_INBOUND_BODY_BYTES = 1024 * 1024;
const VALID_GATEWAY_ACCESS = new Set<GatewayMethodAccess>(['public', 'authenticated', 'admin', 'remote-peer']);
const VALID_GATEWAY_TRANSPORTS = new Set<GatewayMethodTransport>(['http', 'ws', 'internal']);
const VALID_REASONING_FORMATS = new Set<NonNullable<PluginProviderConfig['reasoningFormat']>>([
  'mercury',
  'openrouter',
  'llamacpp',
  'none',
]);
const VALID_MODEL_TIERS = new Set<ModelTier>(['free', 'standard', 'premium', 'subscription']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively sanitize a value dumped from QuickJS so prototype-polluting keys
 * (`__proto__`, `constructor`, `prototype`) are never copied onto host objects,
 * cycles are broken, and nesting depth is bounded.
 */
function sanitizeVmValue(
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
  if (depth >= MAX_MARSHAL_DEPTH) return undefined;
  const obj = value as object;
  if (seen.has(obj)) return undefined;
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const out: unknown[] = [];
      for (let i = 0; i < obj.length; i++) {
        out.push(sanitizeVmValue(obj[i], seen, depth + 1));
      }
      return out;
    }
    const clean: Record<string, unknown> = {};
    for (const key of Object.keys(obj)) {
      if (DANGEROUS_OBJECT_KEYS.has(key)) continue;
      const entry = (obj as Record<string, unknown>)[key];
      const sanitized = sanitizeVmValue(entry, seen, depth + 1);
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
 * Safely dump a QuickJS handle without tripping multi-layer rejected Promise
 * double-dispose bugs and strip prototype-polluting keys on host conversion.
 * Does NOT dispose the caller's `handle`.
 */
function safeDumpVm(ctx: QuickJSContext, handle: QuickJSHandle, maxPromiseDepth = 8): unknown {
  if (!ctx.alive || !handle.alive) return undefined;
  let current: QuickJSHandle = handle;
  let ownsCurrent = false;
  try {
    for (let depth = 0; depth < maxPromiseDepth; depth++) {
      const pState = ctx.getPromiseState(current);
      if ('notAPromise' in pState && pState.notAPromise) {
        return sanitizeVmValue(ctx.dump(current));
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
      return sanitizeVmValue(ctx.dump(current));
    }
    return '[Promise <nested>]';
  } finally {
    if (ownsCurrent && ctx.alive && current.alive) current.dispose();
  }
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.length > 0) out.push(item);
  }
  return out;
}

function validateProviderConfig(raw: unknown): PluginProviderConfig {
  if (!isPlainRecord(raw)) {
    throw new Error('registerProvider requires a config object');
  }
  const baseURL = typeof raw['baseURL'] === 'string' ? raw['baseURL'].trim() : '';
  if (!baseURL) {
    throw new Error('registerProvider config requires a non-empty baseURL');
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(baseURL);
  } catch {
    throw new Error('registerProvider config.baseURL must be a valid http or https URL');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`registerProvider config.baseURL protocol '${parsedUrl.protocol}' is not allowed (only http/https)`);
  }
  const models = readStringArray(raw['models']);
  if (!models || models.length === 0) {
    throw new Error('registerProvider config requires a non-empty models string array');
  }

  const rawCaps = isPlainRecord(raw['capabilities']) ? raw['capabilities'] : undefined;
  const capabilities: Partial<{ toolCalling: boolean; codeEditing: boolean; reasoning: boolean; multimodal: boolean }> | undefined = rawCaps
    ? {
        ...(typeof rawCaps['toolCalling'] === 'boolean' ? { toolCalling: rawCaps['toolCalling'] } : {}),
        ...(typeof rawCaps['codeEditing'] === 'boolean' ? { codeEditing: rawCaps['codeEditing'] } : {}),
        ...(typeof rawCaps['reasoning'] === 'boolean' ? { reasoning: rawCaps['reasoning'] } : {}),
        ...(typeof rawCaps['multimodal'] === 'boolean' ? { multimodal: rawCaps['multimodal'] } : {}),
      }
    : undefined;

  const rawLimits = isPlainRecord(raw['tokenLimits']) ? raw['tokenLimits'] : undefined;
  const tokenLimits: TokenLimits | undefined = rawLimits
    ? {
        ...(typeof rawLimits['maxInputTokens'] === 'number' && Number.isFinite(rawLimits['maxInputTokens'])
          ? { maxInputTokens: rawLimits['maxInputTokens'] }
          : {}),
        ...(typeof rawLimits['maxOutputTokens'] === 'number' && Number.isFinite(rawLimits['maxOutputTokens'])
          ? { maxOutputTokens: rawLimits['maxOutputTokens'] }
          : {}),
        ...(typeof rawLimits['maxReasoningTokens'] === 'number' && Number.isFinite(rawLimits['maxReasoningTokens'])
          ? { maxReasoningTokens: rawLimits['maxReasoningTokens'] }
          : {}),
      }
    : undefined;

  const rawReasoningFormat = raw['reasoningFormat'];
  const reasoningFormat = typeof rawReasoningFormat === 'string'
    && VALID_REASONING_FORMATS.has(rawReasoningFormat as NonNullable<PluginProviderConfig['reasoningFormat']>)
    ? (rawReasoningFormat as NonNullable<PluginProviderConfig['reasoningFormat']>)
    : undefined;

  const rawTier = raw['tier'];
  const tier = typeof rawTier === 'string' && VALID_MODEL_TIERS.has(rawTier as ModelTier)
    ? (rawTier as ModelTier)
    : undefined;

  const reasoningEffort = readStringArray(raw['reasoningEffort']);
  const authEnvVars = readStringArray(raw['authEnvVars']);
  const serviceNames = readStringArray(raw['serviceNames']);
  const suppressCatalogModelRegistryKeys = readStringArray(raw['suppressCatalogModelRegistryKeys']);

  return {
    baseURL,
    models,
    ...(typeof raw['apiKey'] === 'string' ? { apiKey: raw['apiKey'] } : {}),
    ...(typeof raw['displayName'] === 'string' ? { displayName: raw['displayName'] } : {}),
    ...(typeof raw['embeddingModel'] === 'string' ? { embeddingModel: raw['embeddingModel'] } : {}),
    ...(reasoningFormat !== undefined ? { reasoningFormat } : {}),
    ...(typeof raw['contextWindow'] === 'number' && Number.isFinite(raw['contextWindow']) && raw['contextWindow'] > 0
      ? { contextWindow: Math.floor(raw['contextWindow']) }
      : {}),
    ...(capabilities !== undefined && Object.keys(capabilities).length > 0 ? { capabilities } : {}),
    ...(reasoningEffort !== undefined && reasoningEffort.length > 0 ? { reasoningEffort } : {}),
    ...(tier !== undefined ? { tier } : {}),
    ...(tokenLimits !== undefined && Object.keys(tokenLimits).length > 0 ? { tokenLimits } : {}),
    ...(authEnvVars !== undefined ? { authEnvVars } : {}),
    ...(serviceNames !== undefined ? { serviceNames } : {}),
    ...(typeof raw['subscriptionProviderId'] === 'string'
      ? { subscriptionProviderId: raw['subscriptionProviderId'] }
      : {}),
    ...(suppressCatalogModelRegistryKeys !== undefined ? { suppressCatalogModelRegistryKeys } : {}),
  };
}

function validateVirtualModelDecision(raw: unknown): VirtualModelRouteDecision {
  if (!isPlainRecord(raw)) {
    throw new Error('Virtual model route() must return a decision object with provider and model');
  }
  const provider = typeof raw['provider'] === 'string' ? raw['provider'].trim() : '';
  const model = typeof raw['model'] === 'string' ? raw['model'].trim() : '';
  if (!provider || !model) {
    throw new Error('Virtual model route() decision requires non-empty provider and model strings');
  }
  const routeState = isPlainRecord(raw['routeState']) ? raw['routeState'] : undefined;
  return {
    provider,
    model,
    ...(typeof raw['reasoningEffort'] === 'string' ? { reasoningEffort: raw['reasoningEffort'] } : {}),
    ...(typeof raw['reason'] === 'string' ? { reason: raw['reason'] } : {}),
    ...(routeState !== undefined ? { routeState } : {}),
  };
}

function validateGatewayDescriptor(
  raw: unknown,
): Omit<GatewayMethodDescriptor, 'source' | 'pluginId'> {
  if (!isPlainRecord(raw)) {
    throw new Error('registerGatewayMethod requires a descriptor object');
  }
  const id = typeof raw['id'] === 'string' ? raw['id'].trim() : '';
  if (!id || /[\s\0]/.test(id)) {
    throw new Error('registerGatewayMethod descriptor.id must be a non-empty identifier without whitespace');
  }
  const title = typeof raw['title'] === 'string' && raw['title'].trim().length > 0 ? raw['title'] : id;
  const description = typeof raw['description'] === 'string' ? raw['description'] : '';
  const category = typeof raw['category'] === 'string' && raw['category'].trim().length > 0 ? raw['category'] : 'plugin';

  let access: GatewayMethodAccess = 'authenticated';
  if (raw['access'] !== undefined) {
    if (typeof raw['access'] !== 'string' || !VALID_GATEWAY_ACCESS.has(raw['access'] as GatewayMethodAccess)) {
      throw new Error(`registerGatewayMethod descriptor.access '${String(raw['access'])}' is invalid`);
    }
    access = raw['access'] as GatewayMethodAccess;
  }

  let transport: GatewayMethodTransport[] = ['internal'];
  if (raw['transport'] !== undefined) {
    if (!Array.isArray(raw['transport'])) {
      throw new Error('registerGatewayMethod descriptor.transport must be an array');
    }
    const filtered: GatewayMethodTransport[] = [];
    for (const item of raw['transport']) {
      if (typeof item !== 'string' || !VALID_GATEWAY_TRANSPORTS.has(item as GatewayMethodTransport)) {
        throw new Error(`registerGatewayMethod descriptor.transport entry '${String(item)}' is invalid`);
      }
      filtered.push(item as GatewayMethodTransport);
    }
    if (filtered.length > 0) transport = filtered;
  }

  const scopes = readStringArray(raw['scopes']) ?? [];

  return {
    id,
    title,
    description,
    category,
    access,
    transport,
    scopes,
    ...(isPlainRecord(raw['inputSchema']) ? { inputSchema: raw['inputSchema'] } : {}),
    ...(isPlainRecord(raw['outputSchema']) ? { outputSchema: raw['outputSchema'] } : {}),
    ...(typeof raw['ownerOnly'] === 'boolean' ? { ownerOnly: raw['ownerOnly'] } : {}),
    ...(typeof raw['modelRefused'] === 'boolean' ? { modelRefused: raw['modelRefused'] } : {}),
    ...(typeof raw['dangerous'] === 'boolean' ? { dangerous: raw['dangerous'] } : {}),
    ...(isPlainRecord(raw['metadata']) ? { metadata: raw['metadata'] } : {}),
  };
}

function sanitizeGatewayInvocationForVm(input: GatewayMethodInvocation): Record<string, unknown> {
  const ctxRecord = input.context;
  return {
    ...(input.body !== undefined ? { body: input.body } : {}),
    ...(input.query !== undefined ? { query: input.query } : {}),
    context: {
      ...(ctxRecord.principalId !== undefined ? { principalId: ctxRecord.principalId } : {}),
      ...(ctxRecord.principalKind !== undefined ? { principalKind: ctxRecord.principalKind } : {}),
      ...(ctxRecord.admin !== undefined ? { admin: ctxRecord.admin } : {}),
      ...(ctxRecord.scopes !== undefined ? { scopes: [...ctxRecord.scopes] } : {}),
      ...(ctxRecord.clientKind !== undefined ? { clientKind: ctxRecord.clientKind } : {}),
      ...(ctxRecord.credentialKind !== undefined ? { credentialKind: ctxRecord.credentialKind } : {}),
      ...(ctxRecord.transport !== undefined ? { transport: ctxRecord.transport } : {}),
      ...(ctxRecord.metadata !== undefined ? { metadata: ctxRecord.metadata } : {}),
    },
  };
}

async function readBoundedRequestText(
  req: Request,
  maxBytes: number,
): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false }> {
  const contentLengthHeader = req.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const trimmedLen = contentLengthHeader.trim();
    if (/^\d+$/.test(trimmedLen)) {
      const declaredBytes = Number(trimmedLen);
      if (!Number.isNaN(declaredBytes) && declaredBytes > maxBytes) {
        return { ok: false };
      }
    }
  }
  if (req.body === null) {
    return { ok: true, text: '' };
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel('Request body exceeds maximum allowed size');
        } catch {
          /* ignore cancellation errors */
        }
        return { ok: false };
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore if already released */
    }
  }
  if (totalBytes === 0) {
    return { ok: true, text: '' };
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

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
    const transpiler = createSafeBunTranspiler({ loader });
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
      const dumped = safeDumpVm(ctx, jobResult.error);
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
  getPendingJobError: () => Error | undefined,
  resolveVmError: (dumped: unknown) => Error,
): Promise<unknown> {
  while (true) {
    if (isDisposed()) {
      throw new Error('Isolated plugin runtime has been disposed.');
    }
    const existingJobErr = getPendingJobError();
    if (existingJobErr) {
      throw existingJobErr;
    }

    drainPendingJobs(ctx, runtime, runUnderActiveDeadline, (dumped) => {
      throw resolveVmError(dumped);
    });

    if (isDisposed()) {
      throw new Error('Isolated plugin runtime has been disposed.');
    }
    const postDrainJobErr = getPendingJobError();
    if (postDrainJobErr) {
      throw postDrainJobErr;
    }

    const state = ctx.getPromiseState(handle);
    if (state.type === 'fulfilled' && state.notAPromise) {
      return safeDumpVm(ctx, handle);
    }
    if (state.type === 'fulfilled') {
      try {
        return safeDumpVm(ctx, state.value);
      } finally {
        if (ctx.alive && state.value.alive) state.value.dispose();
      }
    }
    if (state.type === 'rejected') {
      let dumped: unknown;
      try {
        dumped = safeDumpVm(ctx, state.error);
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
): Promise<{
  readonly entry: PluginEntryPoint;
  readonly dispose: () => void;
  readonly getRetainedHandleCount: () => number;
}> {
  const bundled = await bundleLimitedPluginSource(entryPath, pluginDir);
  const quickJs = await loadQuickJsModule();
  const runtime: QuickJSRuntime = quickJs.newRuntime();
  runtime.setMemoryLimit(LIMITED_PLUGIN_MEMORY_BYTES);
  const ctx: QuickJSContext = runtime.newContext();

  interface ActiveInvocation {
    readonly deadlineMs: number;
    readonly pendingHostPromises: Set<Promise<void>>;
    pendingJobError?: Error | undefined;
  }

  let disposeRequested = false;
  let runtimeDisposed = false;
  let resolveDisposed: (() => void) | undefined;
  const disposedPromise = new Promise<void>((resolve) => {
    resolveDisposed = resolve;
  });
  let hookSeq = 0;
  let tierRefusalSeq = 0;
  const activeInvocations = new Set<ActiveInvocation>();
  const invocationStack: ActiveInvocation[] = [];
  const tierRefusals = new Map<string, PluginTierRefusalError>();
  const pendingHostPromises = new Set<Promise<void>>();
  const activeDeferreds = new Set<QuickJSDeferredPromise>();

  const isDisposed = (): boolean => disposeRequested || runtimeDisposed;

  const getEarliestDeadlineMs = (): number => {
    let earliest = Infinity;
    for (const inv of activeInvocations) {
      if (inv.deadlineMs < earliest) earliest = inv.deadlineMs;
    }
    return earliest;
  };

  runtime.setInterruptHandler(
    () => isDisposed() || (activeInvocations.size > 0 && Date.now() > getEarliestDeadlineMs()),
  );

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
    if (!disposeRequested || runtimeDisposed || activeInvocations.size > 0) return;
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

  const runUnderInvocation = <T>(inv: ActiveInvocation, fn: () => T): T => {
    assertNotDisposed();
    if (Date.now() > inv.deadlineMs) {
      throw new Error('Isolated plugin execution timed out.');
    }
    invocationStack.push(inv);
    try {
      return fn();
    } finally {
      invocationStack.pop();
    }
  };

  const withDeadline = <T>(fn: (inv: ActiveInvocation) => T): T => {
    assertNotDisposed();
    const inv: ActiveInvocation = {
      deadlineMs: Date.now() + LIMITED_PLUGIN_TIMEOUT_MS,
      pendingHostPromises: new Set<Promise<void>>(),
    };
    activeInvocations.add(inv);
    invocationStack.push(inv);
    try {
      return fn(inv);
    } finally {
      invocationStack.pop();
      activeInvocations.delete(inv);
      if (activeInvocations.size === 0 && pendingHostPromises.size === 0) {
        tierRefusals.clear();
      }
      maybeFinalizeDispose();
    }
  };

  const withAsyncDeadline = async <T>(fn: (inv: ActiveInvocation) => Promise<T>): Promise<T> => {
    assertNotDisposed();
    const inv: ActiveInvocation = {
      deadlineMs: Date.now() + LIMITED_PLUGIN_TIMEOUT_MS,
      pendingHostPromises: new Set<Promise<void>>(),
    };
    activeInvocations.add(inv);
    try {
      return await fn(inv);
    } finally {
      activeInvocations.delete(inv);
      if (activeInvocations.size === 0 && pendingHostPromises.size === 0) {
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
    const ownerInv = invocationStack[invocationStack.length - 1];
    const hostPromise = callHost(hostCall);
    if (isDisposed() || !ctx.alive) {
      Promise.resolve(hostPromise).catch(() => {});
      throw new Error('Isolated plugin runtime has been disposed.');
    }
    const deferred = ctx.newPromise();
    activeDeferreds.add(deferred);
    const flushOwnerJobs = (): void => {
      if (!ownerInv || isDisposed() || !ctx.alive || !activeInvocations.has(ownerInv)) return;
      try {
        drainPendingJobs(ctx, runtime, (fn) => runUnderInvocation(ownerInv, fn), (dumped) => {
          throw resolveVmError(dumped);
        });
      } catch (jobErr) {
        ownerInv.pendingJobError ??= jobErr instanceof Error ? jobErr : new Error(String(jobErr));
      }
    };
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
          flushOwnerJobs();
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
          flushOwnerJobs();
        },
      )
      .finally(() => {
        pendingHostPromises.delete(tracked);
        ownerInv?.pendingHostPromises.delete(tracked);
      });
    pendingHostPromises.add(tracked);
    ownerInv?.pendingHostPromises.add(tracked);
    return deferred.handle;
  };

  const awaitResult = (inv: ActiveInvocation, handle: QuickJSHandle): Promise<unknown> =>
    awaitQuickJsResult(
      ctx,
      runtime,
      handle,
      (fn) => runUnderInvocation(inv, fn),
      () => inv.deadlineMs - Date.now(),
      isDisposed,
      disposedPromise,
      inv.pendingHostPromises,
      () => inv.pendingJobError,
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

    const modHandle = withDeadline((inv) => {
      const evalResult = ctx.evalCode(wrapped, entryPath);
      if (evalResult.error) {
        const errObj = safeDumpVm(ctx, evalResult.error);
        safeDisposeHandle(evalResult.error);
        throw new Error(`Isolated plugin evaluation failed: ${formatVmErrorMessage(errObj)}`);
      }
      const handle = evalResult.value;
      retainedHandles.add(handle);
      drainPendingJobs(ctx, runtime, (fn) => runUnderInvocation(inv, fn), (dumped) => {
        throw new Error(`Isolated plugin evaluation failed: ${formatVmErrorMessage(dumped)}`);
      });
      return handle;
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

      const invokeVmFnAsync = async (
        fnHandle: QuickJSHandle,
        args: readonly unknown[],
      ): Promise<unknown> => {
        return withAsyncDeadline(async (inv) => {
          const argHandles: QuickJSHandle[] = [];
          try {
            for (const arg of args) {
              argHandles.push(toQuickJsValue(ctx, arg));
            }
            const call = runUnderInvocation(inv, () => ctx.callFunction(fnHandle, ctx.undefined, ...argHandles));
            if (call.error) {
              const dumped = safeDumpVm(ctx, call.error);
              safeDisposeHandle(call.error);
              throw resolveVmError(dumped);
            }
            try {
              return await awaitResult(inv, call.value);
            } finally {
              safeDisposeHandle(call.value);
            }
          } finally {
            for (const h of argHandles) {
              safeDisposeHandle(h);
            }
          }
        });
      };

      // log(level, message)
      const logFn = ctx.newFunction('log', (levelOrMsgH, maybeMsgH) => {
        if (maybeMsgH !== undefined) {
          const rawLvl = String(safeDumpVm(ctx, levelOrMsgH));
          const lvl = rawLvl === 'warn' || rawLvl === 'error' || rawLvl === 'debug' ? rawLvl : 'info';
          callHost(() => api.log(lvl, String(safeDumpVm(ctx, maybeMsgH))));
        } else {
          callHost(() => api.log('info', levelOrMsgH ? String(safeDumpVm(ctx, levelOrMsgH)) : ''));
        }
        return ctx.undefined;
      });
      ctx.setProp(apiObj, 'log', logFn);
      logFn.dispose();

      // getConfig(key)
      const getConfigFn = ctx.newFunction('getConfig', (keyHandle) => {
        const key = keyHandle ? String(safeDumpVm(ctx, keyHandle)) : '';
        return toQuickJsValue(ctx, callHost(() => api.getConfig(key)));
      });
      ctx.setProp(apiObj, 'getConfig', getConfigFn);
      getConfigFn.dispose();

      // registerCommand(name, description, handler)
      const registerCommandFn = ctx.newFunction('registerCommand', (nameH, descH, handlerH) => {
        const name = nameH ? String(safeDumpVm(ctx, nameH)) : '';
        const description = descH ? String(safeDumpVm(ctx, descH)) : '';
        if (!handlerH || ctx.typeof(handlerH) !== 'function') {
          throw new Error('registerCommand requires a handler function');
        }
        const pinned = handlerH.dup();
        try {
          callHost(() => api.registerCommand(name, description, async (args, commandContext): Promise<void> => {
            await withAsyncDeadline(async (inv) => {
              const argHandle = toQuickJsValue(ctx, args);
              let cmdCtxObj: QuickJSHandle | undefined;
              try {
                const cmdCtxHandle = ctx.newObject();
                cmdCtxObj = cmdCtxHandle;
                const printFn = ctx.newFunction('print', (textH) => {
                  commandContext.print(textH ? String(safeDumpVm(ctx, textH)) : '');
                  return ctx.undefined;
                });
                try {
                  ctx.setProp(cmdCtxHandle, 'print', printFn);
                } finally {
                  safeDisposeHandle(printFn);
                }
                const call = runUnderInvocation(inv, () => ctx.callFunction(pinned, ctx.undefined, argHandle, cmdCtxHandle));
                if (call.error) {
                  const dumped = safeDumpVm(ctx, call.error);
                  safeDisposeHandle(call.error);
                  throw resolveVmError(dumped);
                }
                try {
                  await awaitResult(inv, call.value);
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
        const name = nameH ? String(safeDumpVm(ctx, nameH)) : '';
        const schema = (schemaH ? safeDumpVm(ctx, schemaH) : { description: name, parameters: { type: 'object', properties: {} } }) as Parameters<PluginAPI['registerTool']>[1];
        if (!handlerH || ctx.typeof(handlerH) !== 'function') {
          throw new Error('registerTool requires a handler function');
        }
        const pinned = handlerH.dup();
        try {
          callHost(() => api.registerTool(name, schema, async (args) => {
            return withAsyncDeadline(async (inv) => {
              const argHandle = toQuickJsValue(ctx, args);
              try {
                const call = runUnderInvocation(inv, () => ctx.callFunction(pinned, ctx.undefined, argHandle));
                if (call.error) {
                  const dumped = safeDumpVm(ctx, call.error);
                  safeDisposeHandle(call.error);
                  return { success: false, error: resolveVmError(dumped).message };
                }
                try {
                  const out = await awaitResult(inv, call.value);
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

      // registerProvider(name, config) -> Promise<void>
      const registerProviderFn = ctx.newFunction('registerProvider', (nameH, configH) => {
        const name = nameH ? String(safeDumpVm(ctx, nameH) ?? '').trim() : '';
        if (!name || /[\s\0]/.test(name)) {
          throw new Error('registerProvider requires a non-empty provider name without whitespace');
        }
        const rawConfig = configH ? safeDumpVm(ctx, configH) : undefined;
        const validatedConfig = validateProviderConfig(rawConfig);
        return bridgeHostPromise(() => api.registerProvider(name, validatedConfig));
      });
      ctx.setProp(apiObj, 'registerProvider', registerProviderFn);
      registerProviderFn.dispose();

      // registerVirtualModel(definition) -> unregister()
      const registerVirtualModelFn = ctx.newFunction('registerVirtualModel', (defH) => {
        if (!defH || ctx.typeof(defH) !== 'object') {
          throw new Error('registerVirtualModel requires a virtual model definition object');
        }
        const rawDef = safeDumpVm(ctx, defH);
        if (!isPlainRecord(rawDef)) {
          throw new Error('registerVirtualModel requires a plain definition object');
        }
        const id = typeof rawDef['id'] === 'string' ? rawDef['id'].trim() : '';
        if (!id || /[\s\0]/.test(id)) {
          throw new Error('registerVirtualModel definition.id must be a non-empty identifier without whitespace');
        }
        const routeHandle = ctx.getProp(defH, 'route');
        if (ctx.typeof(routeHandle) !== 'function') {
          routeHandle.dispose();
          throw new Error('registerVirtualModel requires a route(context) function');
        }
        let unregistered = false;
        const virtualDef: VirtualModelDefinition = {
          id,
          ...(typeof rawDef['displayName'] === 'string' ? { displayName: rawDef['displayName'] } : {}),
          ...(typeof rawDef['description'] === 'string' ? { description: rawDef['description'] } : {}),
          ...(typeof rawDef['providerName'] === 'string' && rawDef['providerName'].trim().length > 0
            ? { providerName: rawDef['providerName'].trim() }
            : {}),
          route: async (routeCtx: VirtualModelRouteContext): Promise<VirtualModelRouteDecision> => {
            if (unregistered || isDisposed() || !routeHandle.alive) {
              throw new Error(`Virtual model '${id}' has been unregistered.`);
            }
            return withAsyncDeadline(async (inv) => {
              let routeCtxObj: QuickJSHandle | undefined;
              try {
                const routeCtxHandle = ctx.newObject();
                routeCtxObj = routeCtxHandle;
                const baseFields: Record<string, unknown> = {
                  virtualModelId: routeCtx.virtualModelId,
                  messages: routeCtx.messages,
                  turnNumber: routeCtx.turnNumber,
                  ...(routeCtx.sessionId !== undefined ? { sessionId: routeCtx.sessionId } : {}),
                  ...(routeCtx.turnId !== undefined ? { turnId: routeCtx.turnId } : {}),
                  routeState: routeCtx.routeState,
                };
                for (const [k, v] of Object.entries(baseFields)) {
                  const vh = toQuickJsValue(ctx, v);
                  try {
                    ctx.setProp(routeCtxHandle, k, vh);
                  } finally {
                    safeDisposeHandle(vh);
                  }
                }
                const setRouteStateFn = ctx.newFunction('setRouteState', (nextH) => {
                  const next = nextH ? safeDumpVm(ctx, nextH) : undefined;
                  if (!isPlainRecord(next)) {
                    throw new Error('setRouteState requires a plain object');
                  }
                  routeCtx.setRouteState(next);
                  return ctx.undefined;
                });
                try {
                  ctx.setProp(routeCtxHandle, 'setRouteState', setRouteStateFn);
                } finally {
                  safeDisposeHandle(setRouteStateFn);
                }
                const availableModelsFn = ctx.newFunction('availableModels', () => {
                  return toQuickJsValue(ctx, routeCtx.availableModels());
                });
                try {
                  ctx.setProp(routeCtxHandle, 'availableModels', availableModelsFn);
                } finally {
                  safeDisposeHandle(availableModelsFn);
                }
                const call = runUnderInvocation(inv, () => ctx.callFunction(routeHandle, ctx.undefined, routeCtxHandle));
                if (call.error) {
                  const dumped = safeDumpVm(ctx, call.error);
                  safeDisposeHandle(call.error);
                  throw resolveVmError(dumped);
                }
                try {
                  const out = await awaitResult(inv, call.value);
                  return validateVirtualModelDecision(out);
                } finally {
                  safeDisposeHandle(call.value);
                }
              } finally {
                safeDisposeHandle(routeCtxObj);
              }
            });
          },
        };
        let unregister: () => void;
        try {
          unregister = callHost(() => api.registerVirtualModel(virtualDef));
          retainedHandles.add(routeHandle);
        } catch (err) {
          routeHandle.dispose();
          throw err;
        }
        return ctx.newFunction('unregister', () => {
          if (unregistered) return ctx.undefined;
          unregistered = true;
          retainedHandles.delete(routeHandle);
          try {
            unregister();
          } finally {
            safeDisposeHandle(routeHandle);
          }
          return ctx.undefined;
        });
      });
      ctx.setProp(apiObj, 'registerVirtualModel', registerVirtualModelFn);
      registerVirtualModelFn.dispose();

      // registerGatewayMethod(descriptor, handler)
      const registerGatewayMethodFn = ctx.newFunction('registerGatewayMethod', (descH, handlerH) => {
        if (!descH || ctx.typeof(descH) !== 'object') {
          throw new Error('registerGatewayMethod requires a descriptor object');
        }
        if (!handlerH || ctx.typeof(handlerH) !== 'function') {
          throw new Error('registerGatewayMethod requires a handler function');
        }
        const descriptor = validateGatewayDescriptor(safeDumpVm(ctx, descH));
        const pinned = handlerH.dup();
        try {
          callHost(() => api.registerGatewayMethod(descriptor, async (invocation) => {
            const safeInvocation = sanitizeGatewayInvocationForVm(invocation);
            return invokeVmFnAsync(pinned, [safeInvocation]);
          }));
          retainedHandles.add(pinned);
        } catch (err) {
          pinned.dispose();
          throw err;
        }
        return ctx.undefined;
      });
      ctx.setProp(apiObj, 'registerGatewayMethod', registerGatewayMethodFn);
      registerGatewayMethodFn.dispose();

      // registerChannelPlugin(plugin)
      const registerChannelPluginFn = ctx.newFunction('registerChannelPlugin', (pluginH) => {
        if (!pluginH || ctx.typeof(pluginH) !== 'object') {
          throw new Error('registerChannelPlugin requires a channel plugin object');
        }
        const rawPlugin = safeDumpVm(ctx, pluginH);
        if (!isPlainRecord(rawPlugin)) {
          throw new Error('registerChannelPlugin requires a plain channel plugin object');
        }
        const id = typeof rawPlugin['id'] === 'string' ? rawPlugin['id'].trim() : '';
        if (!id || /[\s\0]/.test(id)) {
          throw new Error('registerChannelPlugin requires a non-empty id without whitespace');
        }
        const surface = typeof rawPlugin['surface'] === 'string' ? rawPlugin['surface'].trim() : '';
        if (!surface || /[\s\0]/.test(surface)) {
          throw new Error('registerChannelPlugin requires a non-empty surface without whitespace');
        }
        const displayName = typeof rawPlugin['displayName'] === 'string' && rawPlugin['displayName'].trim().length > 0
          ? rawPlugin['displayName']
          : id;
        const capabilities = (readStringArray(rawPlugin['capabilities']) ?? []) as readonly ChannelCapability[];
        const setupVersion = typeof rawPlugin['setupVersion'] === 'number' && Number.isFinite(rawPlugin['setupVersion'])
          ? rawPlugin['setupVersion']
          : undefined;
        let webhookPath: string | undefined;
        if (rawPlugin['webhookPath'] !== undefined) {
          if (typeof rawPlugin['webhookPath'] !== 'string' || !rawPlugin['webhookPath'].startsWith('/') || rawPlugin['webhookPath'].includes('..') || rawPlugin['webhookPath'].includes('\0')) {
            throw new Error('registerChannelPlugin webhookPath must be a normalized path starting with "/"');
          }
          webhookPath = rawPlugin['webhookPath'];
        }

        const pinnedMethodHandles: QuickJSHandle[] = [];
        const extractMethod = (methodName: string): QuickJSHandle | undefined => {
          const prop = ctx.getProp(pluginH, methodName);
          if (ctx.typeof(prop) === 'function') {
            pinnedMethodHandles.push(prop);
            return prop;
          }
          prop.dispose();
          return undefined;
        };

        try {
          const channelDef: Record<string, unknown> = {
            id,
            surface: surface as ChannelSurface,
            displayName,
            capabilities,
            ...(setupVersion !== undefined ? { setupVersion } : {}),
            ...(webhookPath !== undefined ? { webhookPath } : {}),
          };

          const inboundHandle = extractMethod('handleInbound');
          if (inboundHandle) {
            channelDef['handleInbound'] = async (req: Request): Promise<Response> => {
              const bodyRead = await readBoundedRequestText(req, MAX_CHANNEL_INBOUND_BODY_BYTES);
              if (!bodyRead.ok) {
                return new Response('Payload Too Large', { status: 413 });
              }
              const rawBody = bodyRead.text;
              const headersObj: Record<string, string> = {};
              req.headers.forEach((value, key) => {
                if (!DANGEROUS_OBJECT_KEYS.has(key)) headersObj[key] = value;
              });
              const vmResponse = await invokeVmFnAsync(inboundHandle, [{
                method: req.method,
                url: req.url,
                headers: headersObj,
                body: rawBody,
              }]);
              if (typeof vmResponse === 'string') {
                return new Response(vmResponse, { status: 200 });
              }
              if (isPlainRecord(vmResponse)) {
                const statusRaw = vmResponse['status'];
                const status = typeof statusRaw === 'number' && Number.isInteger(statusRaw) && statusRaw >= 200 && statusRaw <= 599
                  ? statusRaw
                  : 200;
                const respHeaders: Record<string, string> = {};
                if (isPlainRecord(vmResponse['headers'])) {
                  for (const [hk, hv] of Object.entries(vmResponse['headers'])) {
                    if (typeof hv === 'string') respHeaders[hk] = hv;
                  }
                }
                const bodyVal = vmResponse['body'];
                const bodyStr = bodyVal === undefined || bodyVal === null
                  ? ''
                  : typeof bodyVal === 'string'
                    ? bodyVal
                    : JSON.stringify(bodyVal);
                return new Response(bodyStr, { status, headers: respHeaders });
              }
              return new Response('', { status: 200 });
            };
          }

          const bridgedAsyncMethods = [
            'renderPolicy',
            'renderEvent',
            'deliverReply',
            'deliverProgress',
            'notifyApproval',
            'getSetupSchema',
            'doctor',
            'listRepairActions',
            'getLifecycleState',
            'resolveAllowlist',
            'editAllowlist',
            'getStatus',
            'listAccounts',
            'getAccount',
            'startAccount',
            'stopAccount',
            'loginAccount',
            'loginWithQrStart',
            'loginWithQrWait',
            'logoutAccount',
            'runAccountAction',
            'authorizeActorAction',
            'getActionAvailabilityState',
            'listCapabilities',
            'listTools',
            'runTool',
            'listOperatorActions',
            'runOperatorAction',
            'lookupDirectory',
            'queryDirectory',
            'listGroupMembers',
            'parseExplicitTarget',
            'inferTargetConversationKind',
            'resolveTarget',
            'resolveSessionTarget',
            'resolveParentConversationCandidates',
          ] as const;

          for (const methodName of bridgedAsyncMethods) {
            const fnH = extractMethod(methodName);
            if (!fnH) continue;
            channelDef[methodName] = async (...args: unknown[]): Promise<unknown> =>
              invokeVmFnAsync(fnH, args);
          }

          callHost(() => api.registerChannelPlugin(channelDef as unknown as ChannelPlugin));
          for (const h of pinnedMethodHandles) {
            retainedHandles.add(h);
          }
        } catch (err) {
          for (const h of pinnedMethodHandles) {
            safeDisposeHandle(h);
          }
          throw err;
        }
        return ctx.undefined;
      });
      ctx.setProp(apiObj, 'registerChannelPlugin', registerChannelPluginFn);
      registerChannelPluginFn.dispose();

      // registerHook(pattern, definition) -> unregister()
      const registerHookFn = ctx.newFunction('registerHook', (patternH, defH) => {
        const pattern = patternH ? String(safeDumpVm(ctx, patternH)) : '';
        if (!defH) throw new Error('registerHook requires a hook definition');
        const rawDef = (safeDumpVm(ctx, defH) ?? {}) as Record<string, unknown>;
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
        let unregistered = false;
        const hookDef: HookDefinition = {
          name: hookName,
          type: 'callback',
          ...(typeof rawDef['matcher'] === 'string' ? { matcher: rawDef['matcher'] } : {}),
          ...(typeof rawDef['once'] === 'boolean' ? { once: rawDef['once'] } : {}),
          ...(typeof rawDef['enabled'] === 'boolean' ? { enabled: rawDef['enabled'] } : {}),
          ...(typeof rawDef['timeout'] === 'number' && Number.isFinite(rawDef['timeout']) ? { timeout: rawDef['timeout'] } : {}),
          ...(typeof rawDef['description'] === 'string' ? { description: rawDef['description'] } : {}),
          handler: async (event: HookEvent): Promise<HookResult> => {
            if (unregistered || isDisposed() || !cbHandle.alive) {
              return { ok: true };
            }
            return withAsyncDeadline(async (inv) => {
              const evHandle = toQuickJsValue(ctx, event);
              try {
                const call = runUnderInvocation(inv, () => ctx.callFunction(cbHandle, ctx.undefined, evHandle));
                if (call.error) {
                  const dumped = safeDumpVm(ctx, call.error);
                  safeDisposeHandle(call.error);
                  return { ok: false, error: resolveVmError(dumped).message };
                }
                try {
                  const out = await awaitResult(inv, call.value);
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
          if (unregistered) return ctx.undefined;
          unregistered = true;
          retainedHandles.delete(cbHandle);
          try {
            unregister();
          } finally {
            safeDisposeHandle(cbHandle);
          }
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
        const rawPanel = (safeDumpVm(ctx, panelH) ?? {}) as Record<string, unknown>;
        const id = typeof rawPanel['id'] === 'string' ? rawPanel['id'] : '';
        const title = typeof rawPanel['title'] === 'string' ? rawPanel['title'] : id;
        const renderHandle = ctx.getProp(panelH, 'render');
        if (ctx.typeof(renderHandle) !== 'function') {
          renderHandle.dispose();
          throw new Error('registerPanel requires a render(width, height) function');
        }
        let unregistered = false;
        const panelDef: PluginPanelDefinition = {
          id,
          title,
          render: (width: number, height: number): readonly string[] | string => {
            if (unregistered || isDisposed() || !renderHandle.alive) return [];
            return withDeadline((inv) => {
              const widthH = ctx.newNumber(width);
              const heightH = ctx.newNumber(height);
              try {
                const call = ctx.callFunction(renderHandle, ctx.undefined, widthH, heightH);
                if (call.error) {
                  const dumped = safeDumpVm(ctx, call.error);
                  safeDisposeHandle(call.error);
                  throw resolveVmError(dumped);
                }
                try {
                  drainPendingJobs(ctx, runtime, (fn) => runUnderInvocation(inv, fn), (dumped) => { throw resolveVmError(dumped); });
                  const out = safeDumpVm(ctx, call.value);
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
          if (unregistered) return ctx.undefined;
          unregistered = true;
          retainedHandles.delete(renderHandle);
          try {
            unregister();
          } finally {
            safeDisposeHandle(renderHandle);
          }
          return ctx.undefined;
        });
      });
      ctx.setProp(apiObj, 'registerPanel', registerPanelFn);
      registerPanelFn.dispose();

      // onEvent(eventName, handler) -> unsubscribe()
      const onEventFn = ctx.newFunction('onEvent', (eventNameH, handlerH) => {
        const eventName = eventNameH ? String(safeDumpVm(ctx, eventNameH)) : '';
        if (!handlerH || ctx.typeof(handlerH) !== 'function') {
          throw new Error('onEvent requires a handler function');
        }
        const pinned = handlerH.dup();
        let unsubscribed = false;
        let unsubscribe: () => void;
        try {
          unsubscribe = callHost(() => api.onEvent(
            eventName as Parameters<PluginAPI['onEvent']>[0],
            async (payload): Promise<void> => {
              if (unsubscribed || isDisposed() || !pinned.alive) return;
              await withAsyncDeadline(async (inv) => {
                const payloadHandle = toQuickJsValue(ctx, payload);
                try {
                  const call = runUnderInvocation(inv, () => ctx.callFunction(pinned, ctx.undefined, payloadHandle));
                  if (call.error) {
                    const dumped = safeDumpVm(ctx, call.error);
                    safeDisposeHandle(call.error);
                    throw resolveVmError(dumped);
                  }
                  try {
                    await awaitResult(inv, call.value);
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
          if (unsubscribed) return ctx.undefined;
          unsubscribed = true;
          retainedHandles.delete(pinned);
          try {
            unsubscribe();
          } finally {
            safeDisposeHandle(pinned);
          }
          return ctx.undefined;
        });
      });
      ctx.setProp(apiObj, 'onEvent', onEventFn);
      onEventFn.dispose();

      // ui.{notify, setStatus, setWidget, select, confirm, input}
      const uiObj = ctx.newObject();
      const notifyFn = ctx.newFunction('notify', (msgH, lvlH) => {
        const msg = msgH ? String(safeDumpVm(ctx, msgH)) : '';
        const lvl = lvlH ? String(safeDumpVm(ctx, lvlH)) : 'info';
        callHost(() => api.ui.notify(msg, lvl === 'warning' || lvl === 'error' ? lvl : 'info'));
        return ctx.undefined;
      });
      ctx.setProp(uiObj, 'notify', notifyFn);
      notifyFn.dispose();

      const setStatusFn = ctx.newFunction('setStatus', (keyH, textH) => {
        const key = keyH ? String(safeDumpVm(ctx, keyH)) : '';
        const text = textH ? safeDumpVm(ctx, textH) : null;
        callHost(() => api.ui.setStatus(key, typeof text === 'string' ? text : null));
        return ctx.undefined;
      });
      ctx.setProp(uiObj, 'setStatus', setStatusFn);
      setStatusFn.dispose();

      const setWidgetFn = ctx.newFunction('setWidget', (idH, widgetH) => {
        const id = idH ? String(safeDumpVm(ctx, idH)) : '';
        const rawWidget = widgetH ? safeDumpVm(ctx, widgetH) : null;
        let validated: Parameters<PluginAPI['ui']['setWidget']>[1] = null;
        if (rawWidget !== null && typeof rawWidget === 'object' && !Array.isArray(rawWidget)) {
          const rec = rawWidget as Record<string, unknown>;
          if (Array.isArray(rec['lines'])) {
            const lines = rec['lines'].map((line) => String(line));
            const title = typeof rec['title'] === 'string' ? rec['title'] : undefined;
            const rawPlacement = rec['placement'];
            const rawPosition = rec['position'];
            const placement: 'above-editor' | 'below-editor' | 'footer' | undefined =
              rawPlacement === 'above-editor' || rawPlacement === 'below-editor' || rawPlacement === 'footer'
                ? rawPlacement
                : rawPosition === 'above'
                  ? 'above-editor'
                  : rawPosition === 'below'
                    ? 'below-editor'
                    : undefined;
            validated = {
              lines,
              ...(title !== undefined ? { title } : {}),
              ...(placement !== undefined ? { placement } : {}),
            };
          }
        }
        callHost(() => api.ui.setWidget(id, validated));
        return ctx.undefined;
      });
      ctx.setProp(uiObj, 'setWidget', setWidgetFn);
      setWidgetFn.dispose();

      const selectFn = ctx.newFunction('select', (promptH, choicesH) => {
        const prompt = promptH ? String(safeDumpVm(ctx, promptH)) : '';
        const rawChoices = choicesH ? safeDumpVm(ctx, choicesH) : [];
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
        const prompt = promptH ? String(safeDumpVm(ctx, promptH)) : '';
        return bridgeHostPromise(() => api.ui.confirm(prompt));
      });
      ctx.setProp(uiObj, 'confirm', confirmFn);
      confirmFn.dispose();

      const inputFn = ctx.newFunction('input', (promptH, optsH) => {
        const prompt = promptH ? String(safeDumpVm(ctx, promptH)) : '';
        const rawOpts = optsH ? safeDumpVm(ctx, optsH) : undefined;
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
        await withAsyncDeadline(async (inv) => {
          const apiHandle = buildVmApi(api);
          try {
            const res = runUnderInvocation(inv, () => ctx.callFunction(initHandle, modHandle, apiHandle));
            if (res.error) {
              const dumped = safeDumpVm(ctx, res.error);
              safeDisposeHandle(res.error);
              throw resolveVmError(dumped);
            }
            try {
              await awaitResult(inv, res.value);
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
              await withAsyncDeadline(async (inv) => {
                const res = runUnderInvocation(inv, () => ctx.callFunction(activateHandle, modHandle));
                if (res.error) {
                  const dumped = safeDumpVm(ctx, res.error);
                  safeDisposeHandle(res.error);
                  throw resolveVmError(dumped);
                }
                try {
                  await awaitResult(inv, res.value);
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
              await withAsyncDeadline(async (inv) => {
                const res = runUnderInvocation(inv, () => ctx.callFunction(deactivateHandle, modHandle));
                if (res.error) {
                  const dumped = safeDumpVm(ctx, res.error);
                  safeDisposeHandle(res.error);
                  throw resolveVmError(dumped);
                }
                try {
                  await awaitResult(inv, res.value);
                } finally {
                  safeDisposeHandle(res.value);
                }
              });
            },
          }
        : {}),
    };

    return { entry, dispose, getRetainedHandleCount: () => retainedHandles.size };
  } catch (err) {
    dispose();
    throw err;
  }
}
