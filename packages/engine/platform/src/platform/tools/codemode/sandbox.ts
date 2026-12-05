import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSSyncVariant,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import RELEASE_SYNC from '@jitl/quickjs-wasmfile-release-sync';
import type { ToolExecuteOptions, ToolResult } from '../../types/tools.js';
import { codemodeDurationMs, codemodeRunsTotal, platformTracer } from '../../runtime/metrics.js';
import { SpanStatusCode } from '../../runtime/telemetry/types.js';
import { withActiveSpan } from '../../runtime/telemetry/trace-context.js';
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

export interface CodemodeSandboxHost {
  /** Catalog of tools visible inside the script (excludes codemode itself). */
  readonly catalog: readonly CodemodeToolCatalogEntry[];
  /** Execute a registered tool through the real permission gate and hooks. */
  invokeTool(toolName: string, args: Record<string, unknown>, options?: ToolExecuteOptions): Promise<ToolResult>;
  /** Branch-scoped persistent key/value storage. */
  storeValue(key: string, value: unknown): void;
  loadValue(key: string): unknown;
  listStoreKeys(): readonly string[];
  /** Classify a prompt against candidate labels via Jev. */
  classify?(prompt: string, labels: readonly string[], signal?: AbortSignal): Promise<{ readonly label: string | null; readonly confidence?: number | undefined }>;
  /** Generate images via configured media providers. */
  generateImages?(prompt: string, options?: Record<string, unknown>, signal?: AbortSignal): Promise<readonly { readonly mediaType: string; readonly data?: string | undefined; readonly path?: string | undefined; readonly url?: string | undefined }[]>;
}

export interface CodemodeExecutionOptions {
  readonly timeoutMs: number;
  readonly maxMemoryMb: number;
  readonly maxOutputTokens: number;
  readonly executeOptions?: ToolExecuteOptions | undefined;
  /** Optional directory for oversized output spill files (defaults to `os.tmpdir()`). */
  readonly spillDir?: string | undefined;
  /** Optional session/turn key tagging spill files for targeted teardown cleanup. */
  readonly spillSessionKey?: string | undefined;
  /** Optional TTL (ms) for reaping stale spill files (defaults to `CODEMODE_SPILL_TTL_MS`). */
  readonly spillTtlMs?: number | undefined;
}

export interface CodemodeExecutionResult {
  readonly success: boolean;
  readonly output: string;
  readonly error?: string | undefined;
  readonly images: readonly CodemodeImageOutput[];
  readonly toolCallsInvoked: number;
  readonly spilledToFile?: string | undefined;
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
 * Strip TypeScript syntax to plain ES2023 JavaScript using Bun's native transpiler
 * and wrap in an async IIFE so top-level `await` and `return` work naturally.
 */
export function transpileCodemodeTypeScript(source: string): string {
  const transpiler = new Bun.Transpiler({
    loader: 'ts',
    target: 'browser',
  });
  // Wrap inside an async function BEFORE transpiling so top-level `return` and `await`
  // are valid TypeScript syntax while preserving type annotations, interfaces, and enums.
  const wrappedTs = `async function __codemode_main__() {\n${source}\n}\n__codemode_main__();\n`;
  return transpiler.transformSync(wrappedTs);
}

const DANGEROUS_DUMP_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);
const MAX_DUMP_DEPTH = 64;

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
  if (kind === 'string' || kind === 'number' || kind === 'boolean' || kind === 'bigint' || kind === 'symbol') {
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

export const CODEMODE_MAX_CONSOLE_LINES = 2_000;
export const CODEMODE_MAX_TEXT_OUTPUTS = 500;
export const CODEMODE_MAX_BUFFERED_OUTPUT_CHARS = 4 * 1024 * 1024;
export const CODEMODE_MAX_IMAGES = 16;
export const CODEMODE_MAX_IMAGE_DATA_CHARS = 10 * 1024 * 1024;
export const CODEMODE_MAX_TOTAL_IMAGE_CHARS = 16 * 1024 * 1024;
export const CODEMODE_SPILL_TTL_MS = 60 * 60 * 1000;
export const CODEMODE_MAX_TRACKED_SPILL_FILES = 64;

const CODEMODE_SPILL_PREFIX = 'goodvibes-codemode-';
const CODEMODE_SPILL_SUFFIX = '.txt';
const SPILL_REAP_THROTTLE_MS = 60_000;

interface TrackedSpillEntry {
  readonly createdAtMs: number;
  readonly sessionKey?: string | undefined;
}

const trackedSpillFiles = new Map<string, TrackedSpillEntry>();
const lastReapByDir = new Map<string, number>();
let exitCleanupRegistered = false;

function tryUnlinkSpillFile(filePath: string): boolean {
  try {
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function ensureProcessExitSpillCleanup(): void {
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.once('exit', () => {
    for (const spillPath of [...trackedSpillFiles.keys()]) {
      trackedSpillFiles.delete(spillPath);
      tryUnlinkSpillFile(spillPath);
    }
  });
}

/**
 * Reap stale `goodvibes-codemode-*.txt` spill files older than `maxAgeMs`
 * (defaults to `CODEMODE_SPILL_TTL_MS`) from `dir` (defaults to `os.tmpdir()`).
 * Skips symlinks and never throws on missing/inaccessible files.
 */
export function reapStaleCodemodeSpillFiles(options: {
  readonly dir?: string | undefined;
  readonly maxAgeMs?: number | undefined;
  readonly nowMs?: number | undefined;
} = {}): number {
  const dir = options.dir ?? tmpdir();
  const maxAgeMs = options.maxAgeMs ?? CODEMODE_SPILL_TTL_MS;
  const nowMs = options.nowMs ?? Date.now();
  const cutoffMs = nowMs - Math.max(0, maxAgeMs);
  let reaped = 0;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!name.startsWith(CODEMODE_SPILL_PREFIX) || !name.endsWith(CODEMODE_SPILL_SUFFIX)) {
      continue;
    }
    const fullPath = join(dir, name);
    try {
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (st.mtimeMs <= cutoffMs) {
        if (tryUnlinkSpillFile(fullPath)) {
          trackedSpillFiles.delete(fullPath);
          reaped++;
        }
      }
    } catch {
      // ignore races with concurrent deletion
    }
  }
  lastReapByDir.set(dir, nowMs);
  return reaped;
}

/**
 * Delete a single codemode spill file and untrack it.
 */
export function cleanupCodemodeSpillFile(spillPath: string): boolean {
  trackedSpillFiles.delete(spillPath);
  return tryUnlinkSpillFile(spillPath);
}

/**
 * Delete tracked codemode spill files. When `sessionKey` is supplied, deletes
 * only spill files tagged with that session/turn key; otherwise deletes all
 * tracked spill files created by this process.
 */
export function cleanupCodemodeSpillFiles(sessionKey?: string): number {
  let removed = 0;
  for (const [spillPath, entry] of [...trackedSpillFiles.entries()]) {
    if (sessionKey !== undefined && entry.sessionKey !== sessionKey) continue;
    trackedSpillFiles.delete(spillPath);
    if (tryUnlinkSpillFile(spillPath)) {
      removed++;
    }
  }
  return removed;
}

/** Number of currently tracked in-process codemode spill files. */
export function getTrackedCodemodeSpillCount(sessionKey?: string): number {
  if (sessionKey === undefined) return trackedSpillFiles.size;
  let count = 0;
  for (const entry of trackedSpillFiles.values()) {
    if (entry.sessionKey === sessionKey) count++;
  }
  return count;
}

function recordTrackedSpillFile(spillPath: string, sessionKey?: string): void {
  ensureProcessExitSpillCleanup();
  trackedSpillFiles.set(spillPath, {
    createdAtMs: Date.now(),
    ...(sessionKey !== undefined ? { sessionKey } : {}),
  });
  while (trackedSpillFiles.size > CODEMODE_MAX_TRACKED_SPILL_FILES) {
    const oldest = trackedSpillFiles.keys().next().value;
    if (oldest === undefined) break;
    trackedSpillFiles.delete(oldest);
    tryUnlinkSpillFile(oldest);
  }
}

const MAX_ERROR_CHARS = 16_384;
const MAX_STORE_KEY_CHARS = 256;
const MAX_STORE_KEYS = 256;
const MAX_STORE_VALUE_BYTES = 512 * 1024;
const MAX_STORE_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_STORE_WRITES_PER_RUN = 1_000;
const MAX_STORE_WRITTEN_BYTES_PER_RUN = 8 * 1024 * 1024;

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

/**
 * Convert an arbitrary JSON-compatible host value into a QuickJS handle.
 * Uses the captured intrinsic `%JSON.parse%` over a quoted string literal so:
 * 1) QuickJS OOM sets `.error` cleanly (unlike `ctx.newString`),
 * 2) guest mutations to `globalThis.JSON` cannot hijack marshalling, and
 * 3) `__proto__` keys never mutate prototype chains like object-literal `evalCode`.
 */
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
    // Use a native BigInt literal rather than `BigInt(...)` so guest mutations to `globalThis.BigInt` cannot hijack marshaling.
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

/**
 * Construct a QuickJS Error handle safely using the pre-captured intrinsic
 * `%Error%` constructor (untamperable by guest mutations to `globalThis.Error`)
 * and without risking `ctx.newError` embedding `JS_EXCEPTION` under QuickJS OOM.
 */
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

function applyOutputBudget(
  fullOutput: string,
  maxOutputTokens: number,
  spillOptions: {
    readonly spillDir?: string | undefined;
    readonly spillSessionKey?: string | undefined;
    readonly spillTtlMs?: number | undefined;
  } = {},
): { readonly text: string; readonly spilledToFile?: string | undefined } {
  const safeMaxTokens = Number.isFinite(maxOutputTokens) ? maxOutputTokens : 16_000;
  const maxChars = Math.max(2000, safeMaxTokens * 4);
  if (fullOutput.length <= maxChars) {
    return { text: fullOutput };
  }
  const headChars = Math.floor(maxChars * 0.75);
  const tailChars = Math.floor(maxChars * 0.15);
  const omitted = fullOutput.length - headChars - tailChars;
  const dir = spillOptions.spillDir ?? tmpdir();
  const nowMs = Date.now();
  const lastReap = lastReapByDir.get(dir) ?? 0;
  if (spillOptions.spillTtlMs !== undefined || nowMs - lastReap >= SPILL_REAP_THROTTLE_MS) {
    reapStaleCodemodeSpillFiles({
      dir,
      maxAgeMs: spillOptions.spillTtlMs ?? CODEMODE_SPILL_TTL_MS,
      nowMs,
    });
  }
  const spillPath = join(dir, `${CODEMODE_SPILL_PREFIX}${randomUUID()}${CODEMODE_SPILL_SUFFIX}`);
  try {
    writeFileSync(spillPath, fullOutput, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
    recordTrackedSpillFile(spillPath, spillOptions.spillSessionKey);
    const preview =
      `${fullOutput.slice(0, headChars)}\n\n`
      + `... [codemode output truncated (${omitted} chars omitted; full ${fullOutput.length} chars written to ${spillPath})] ...\n\n`
      + `${fullOutput.slice(-tailChars)}`;
    return { text: preview, spilledToFile: spillPath };
  } catch {
    const preview =
      `${fullOutput.slice(0, headChars)}\n\n`
      + `... [codemode output truncated (${omitted} chars omitted; unable to spill full output to disk)] ...\n\n`
      + `${fullOutput.slice(-tailChars)}`;
    return { text: preview };
  }
}

/**
 * Execute TypeScript inside an isolated QuickJS-WASM VM with strict memory,
 * stack, timeout, and abort enforcement.
 */
export async function executeCodemodeScript(
  source: string,
  host: CodemodeSandboxHost,
  options: CodemodeExecutionOptions,
): Promise<CodemodeExecutionResult> {
  const startedAtMs = Date.now();
  const tracer = platformTracer();
  const span = tracer.enabled
    ? tracer.startSpan('codemode.execute', {
        attributes: {
          'codemode.timeout_ms': options.timeoutMs,
          'codemode.max_memory_mb': options.maxMemoryMb,
        },
      })
    : null;
  const runInner = (): Promise<CodemodeExecutionResult> => executeCodemodeScriptInner(source, host, options);
  try {
    const result = await (span ? withActiveSpan(span, runInner) : runInner());
    const outcome = result.success ? 'success' : 'error';
    const durationMs = Math.max(0, Date.now() - startedAtMs);
    codemodeRunsTotal.add(1, { outcome });
    codemodeDurationMs.record(durationMs, { outcome });
    if (span) {
      span.setAttribute('codemode.tool_calls', result.toolCallsInvoked);
      span.setAttribute('codemode.success', result.success);
      span.setStatus({
        code: result.success ? SpanStatusCode.OK : SpanStatusCode.ERROR,
        ...(result.success ? {} : { message: 'codemode_error' }),
      });
    }
    return result;
  } catch (err: unknown) {
    const durationMs = Math.max(0, Date.now() - startedAtMs);
    codemodeRunsTotal.add(1, { outcome: 'error' });
    codemodeDurationMs.record(durationMs, { outcome: 'error' });
    if (span) {
      span.setAttribute('codemode.success', false);
      span.setStatus({ code: SpanStatusCode.ERROR, message: 'codemode_exception' });
    }
    throw err;
  } finally {
    span?.end();
  }
}

async function executeCodemodeScriptInner(
  source: string,
  host: CodemodeSandboxHost,
  options: CodemodeExecutionOptions,
): Promise<CodemodeExecutionResult> {
  const signal = options.executeOptions?.signal;
  if (signal?.aborted) {
    return {
      success: false,
      output: '',
      error: 'Codemode execution aborted before start.',
      images: [],
      toolCallsInvoked: 0,
    };
  }

  let jsCode: string;
  try {
    jsCode = transpileCodemodeTypeScript(source);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      output: '',
      error: `TypeScript transpile error: ${message}`,
      images: [],
      toolCallsInvoked: 0,
    };
  }

  const module = await loadQuickJSModule();
  if (signal?.aborted) {
    return {
      success: false,
      output: '',
      error: 'Codemode execution aborted before start.',
      images: [],
      toolCallsInvoked: 0,
    };
  }
  const runtime = module.newRuntime();
  const safeMaxMemoryMb = Number.isFinite(options.maxMemoryMb) ? options.maxMemoryMb : 64;
  const memoryBytes = Math.max(16, Math.min(1024, Math.floor(safeMaxMemoryMb))) * 1024 * 1024;
  runtime.setMemoryLimit(memoryBytes);
  runtime.setMaxStackSize(1024 * 1024);

  const MAX_TIMER_MS = 2_147_483_647;
  const effectiveTimeoutMs = Math.min(
    MAX_TIMER_MS,
    Math.max(50, Number.isFinite(options.timeoutMs) ? options.timeoutMs : 30_000),
  );
  const deadline = Date.now() + effectiveTimeoutMs;
  let interruptedReason: string | null = null;
  let aborted = false;
  let disposed = false;

  runtime.setInterruptHandler(() => {
    if (aborted || signal?.aborted) {
      interruptedReason = 'Codemode execution aborted.';
      return true;
    }
    if (Date.now() > deadline) {
      interruptedReason = `Codemode execution exceeded timeout of ${effectiveTimeoutMs}ms.`;
      return true;
    }
    return false;
  });

  const ctx = runtime.newContext();
  const pendingDeferreds = new Set<ReturnType<typeof ctx.newPromise>>();
  const textOutputs: string[] = [];
  const consoleLines: string[] = [];
  const images: CodemodeImageOutput[] = [];
  let bufferedOutputChars = 0;
  let totalImageChars = 0;
  let outputCapped = false;
  const spillOptions = {
    ...(options.spillDir !== undefined ? { spillDir: options.spillDir } : {}),
    ...(options.spillSessionKey !== undefined ? { spillSessionKey: options.spillSessionKey } : {}),
    ...(options.spillTtlMs !== undefined ? { spillTtlMs: options.spillTtlMs } : {}),
  };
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
  let toolCallsInvoked = 0;
  const failureResult = (error: string): CodemodeExecutionResult => {
    const rawPartial = [...consoleLines, ...textOutputs].join('\n');
    const budgeted = rawPartial.length > 0
      ? applyOutputBudget(rawPartial, options.maxOutputTokens, spillOptions)
      : { text: '' };
    return {
      success: false,
      output: budgeted.text,
      error: capErrorText(error),
      images,
      toolCallsInvoked,
      ...(budgeted.spilledToFile ? { spilledToFile: budgeted.spilledToFile } : {}),
    };
  };

  const drainPendingJobs = (): void => {
    if (disposed || aborted) return;
    while (!disposed && !aborted) {
      const pending = runtime.executePendingJobs();
      if (pending.error) {
        pending.error.dispose();
        break;
      }
      if (pending.value === 0) break;
    }
  };

  // Child AbortController linked to outer signal AND local timeoutMs so hung host
  // tool/classify/image calls are cancelled immediately on codemode timeout or exit.
  const localAbort = new AbortController();
  const localSignal = localAbort.signal;
  const localExecuteOptions = options.executeOptions
    ? { ...options.executeOptions, signal: localSignal }
    : { signal: localSignal };
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => {
      aborted = true;
      interruptedReason = 'Codemode execution aborted.';
      reject(new Error(interruptedReason));
      if (!localAbort.signal.aborted) localAbort.abort(new Error(interruptedReason));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timeoutTimer = setTimeout(() => {
      aborted = true;
      interruptedReason = `Codemode execution exceeded timeout of ${effectiveTimeoutMs}ms.`;
      reject(new Error(interruptedReason));
      if (!localAbort.signal.aborted) localAbort.abort(new Error(interruptedReason));
    }, effectiveTimeoutMs);
    if (typeof (timeoutTimer as { unref?: () => void }).unref === 'function') {
      (timeoutTimer as { unref: () => void }).unref();
    }
  });
  // Prevent unhandledRejection if the script fails/returns early or signal aborts before Promise.race.
  abortPromise.catch(() => {});

  let unconsumedSettled: { readonly value?: QuickJSHandle; readonly error?: QuickJSHandle } | undefined;
  let intrinsicMakeError: QuickJSHandle | undefined;
  let intrinsicPromiseThen: QuickJSHandle | undefined;
  let intrinsicJsonParse: QuickJSHandle | undefined;
  let onOkHandle: QuickJSHandle | undefined;
  let onErrHandle: QuickJSHandle | undefined;
  try {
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

    // 3. Branch-scoped store/load/listStoreKeys (bounded in key length, count, value size, total bytes, and per-run write budget)
    const storeSizes = new Map<string, number>();
    let storeBytesInitialized = false;
    let totalStoreBytes = 0;
    let storeWritesThisRun = 0;
    let storeWrittenBytesThisRun = 0;
    const ensureStoreSizes = (): void => {
      if (storeBytesInitialized) return;
      storeBytesInitialized = true;
      for (const existingKey of host.listStoreKeys()) {
        if (DANGEROUS_DUMP_KEYS.has(existingKey)) continue;
        const size = Buffer.byteLength(safeJsonStringify(host.loadValue(existingKey)), 'utf8');
        storeSizes.set(existingKey, size);
        totalStoreBytes += size;
      }
    };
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
      ensureStoreSizes();
      const isNewKey = !storeSizes.has(key);
      if (isNewKey && storeSizes.size >= MAX_STORE_KEYS) {
        throw new Error(`store(key, value) limit of ${MAX_STORE_KEYS} keys reached`);
      }
      const rawVal = valHandle ? safeDumpQuickJS(ctx, valHandle) : undefined;
      if (typeof rawVal === 'symbol') {
        throw new Error('store(key, value) cannot store Symbol values');
      }
      // Normalize to JSON-safe data so SessionTree persistence (structuredClone + JSON.stringify)
      // can never crash on BigInt or non-cloneable values.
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
      const valBytes = Buffer.byteLength(serializedVal, 'utf8');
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
      host.storeValue(key, val);
      storeSizes.set(key, valBytes);
      totalStoreBytes = nextTotal;
      storeWritesThisRun += 1;
      storeWrittenBytesThisRun += valBytes;
      return ctx.undefined;
    });
    ctx.setProp(ctx.global, 'store', storeFn);
    storeFn.dispose();

    const loadFn = ctx.newFunction('load', (keyHandle) => {
      const key = keyHandle ? String(safeDumpQuickJS(ctx, keyHandle) ?? '') : '';
      if (!key || DANGEROUS_DUMP_KEYS.has(key)) {
        return ctx.undefined;
      }
      return hostValueToQuickJS(ctx, host.loadValue(key), intrinsicJsonParse);
    });
    ctx.setProp(ctx.global, 'load', loadFn);
    loadFn.dispose();

    const listKeysFn = ctx.newFunction('listStoreKeys', () => {
      const rawKeys = host.listStoreKeys();
      const safeKeys: string[] = [];
      for (let i = 0; i < rawKeys.length; i++) {
        if (!Object.hasOwn(rawKeys, i)) continue;
        const k = rawKeys[i];
        if (typeof k === 'string' && !DANGEROUS_DUMP_KEYS.has(k)) {
          safeKeys.push(k);
        }
      }
      return hostValueToQuickJS(ctx, safeKeys, intrinsicJsonParse);
    });
    ctx.setProp(ctx.global, 'listStoreKeys', listKeysFn);
    listKeysFn.dispose();

    // 4. Discovery helpers: ALL_TOOLS, searchTools, describeTool, describeNamespace
    const allToolsSummary = host.catalog.map(({ name, description, category }) => ({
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
      return hostValueToQuickJS(ctx, searchToolCatalog(host.catalog, query, limit), intrinsicJsonParse);
    });
    ctx.setProp(ctx.global, 'searchTools', searchFn);
    searchFn.dispose();

    const describeToolFn = ctx.newFunction('describeTool', (nameHandle) => {
      const name = nameHandle ? String(safeDumpQuickJS(ctx, nameHandle) ?? '') : '';
      return hostValueToQuickJS(ctx, describeToolSchema(host.catalog, name), intrinsicJsonParse);
    });
    ctx.setProp(ctx.global, 'describeTool', describeToolFn);
    describeToolFn.dispose();

    const describeNsFn = ctx.newFunction('describeNamespace', (prefixHandle) => {
      const prefix = prefixHandle ? String(safeDumpQuickJS(ctx, prefixHandle) ?? '') : '';
      return hostValueToQuickJS(ctx, describeToolNamespace(host.catalog, prefix), intrinsicJsonParse);
    });
    ctx.setProp(ctx.global, 'describeNamespace', describeNsFn);
    describeNsFn.dispose();

    // 5. Async host dispatcher for tools.<name>(args)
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
        // Under severe QuickJS OOM even a short Error allocation can fail; still reject the promise
        // so awaited guest code settles immediately instead of hanging until timeout.
        try { deferred.reject(ctx.undefined); settled = true; } catch { /* leave in pendingDeferreds for finally teardown */ }
      }
      if (settled) {
        pendingDeferreds.delete(deferred);
        try { drainPendingJobs(); } catch { /* handled on eval teardown */ }
      }
    };

    const callToolHostFn = ctx.newFunction('__invokeTool', (nameHandle, argsHandle) => {
      const toolName = nameHandle ? String(safeDumpQuickJS(ctx, nameHandle) ?? '') : '';
      const dumpedArgs = argsHandle ? safeDumpQuickJS(ctx, argsHandle) : {};
      const args: Record<string, unknown> =
        dumpedArgs && typeof dumpedArgs === 'object' && !Array.isArray(dumpedArgs)
          ? (dumpedArgs as Record<string, unknown>)
          : {};
      const deferred = ctx.newPromise();
      pendingDeferreds.add(deferred);
      toolCallsInvoked++;
      void host
        .invokeTool(toolName, args, localExecuteOptions)
        .then((toolResult) => {
          if (disposed || aborted) return;
          try {
            if (!toolResult.success) {
              rejectDeferredSafely(deferred, toolResult.error ?? `Tool "${toolName}" failed.`);
              return;
            }
            let payload: unknown = toolResult.output ?? '';
            if (typeof payload === 'string') {
              const trimmed = payload.trim();
              if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
                try { payload = JSON.parse(trimmed); } catch { /* Keep raw string */ }
              }
            }
            const valHandle = hostValueToQuickJS(ctx, payload, intrinsicJsonParse);
            try { deferred.resolve(valHandle); } finally { if (valHandle.alive) valHandle.dispose(); }
            pendingDeferreds.delete(deferred);
            drainPendingJobs();
          } catch (marshalErr) {
            rejectDeferredSafely(deferred, marshalErr);
          }
        })
        .catch((err) => {
          rejectDeferredSafely(deferred, err);
        });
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
      if (!host.classify) {
        pendingDeferreds.add(deferred);
        rejectDeferredSafely(deferred, 'models.classify is unavailable: no Jev judgment model is configured.');
        return deferred.handle;
      }
      pendingDeferreds.add(deferred);
      void host
        .classify(prompt, labels, localSignal)
        .then((res) => {
          if (disposed || aborted) return;
          try {
            const h = hostValueToQuickJS(ctx, res, intrinsicJsonParse);
            try { deferred.resolve(h); } finally { h.dispose(); }
            pendingDeferreds.delete(deferred);
            drainPendingJobs();
          } catch (marshalErr) {
            rejectDeferredSafely(deferred, marshalErr);
          }
        })
        .catch((err) => {
          rejectDeferredSafely(deferred, err);
        });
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
      if (!host.generateImages) {
        pendingDeferreds.add(deferred);
        rejectDeferredSafely(deferred, 'models.generateImages is unavailable: no image generation provider is configured.');
        return deferred.handle;
      }
      pendingDeferreds.add(deferred);
      void host
        .generateImages(prompt, optsObj, localSignal)
        .then((res) => {
          if (disposed || aborted) return;
          try {
            const h = hostValueToQuickJS(ctx, res, intrinsicJsonParse);
            try { deferred.resolve(h); } finally { h.dispose(); }
            pendingDeferreds.delete(deferred);
            drainPendingJobs();
          } catch (marshalErr) {
            rejectDeferredSafely(deferred, marshalErr);
          }
        })
        .catch((err) => {
          rejectDeferredSafely(deferred, err);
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
    const toolNamesJson = JSON.stringify(host.catalog.map((c) => c.name));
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

    // Pre-allocate top-level settlement callbacks before untrusted guest code runs
    // so guest heap exhaustion cannot cause ctx.newFunction to return JS_EXCEPTION.
    type SettledQuickJS = { readonly value?: QuickJSHandle; readonly error?: QuickJSHandle };
    let resolveTopPromise!: (res: SettledQuickJS) => void;
    let hostSettled = false;
    const promiseState = new Promise<SettledQuickJS>((resolve) => {
      resolveTopPromise = resolve;
    });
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
    if (signal?.aborted) {
      return failureResult(interruptedReason ?? 'Codemode execution aborted.');
    }
    const evalResult = ctx.evalCode(jsCode, 'codemode.ts');
    if (evalResult.error) {
      const errText = formatQuickJSError(safeDumpQuickJS(ctx, evalResult.error));
      if (evalResult.error.alive) evalResult.error.dispose();
      return failureResult(interruptedReason ?? errText);
    }

    try {
      // Check C-level promise state first (untamperable by guest JS); attach C-FFI reaction only if pending.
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

    const settled = await Promise.race([promiseState, abortPromise]);

    if (settled.error) {
      let errText: string;
      try {
        errText = formatQuickJSError(safeDumpQuickJS(ctx, settled.error));
      } finally {
        if (settled.error.alive) settled.error.dispose();
        unconsumedSettled = undefined;
      }
      return failureResult(interruptedReason ?? errText);
    }

    let returnVal: unknown;
    try {
      returnVal = settled.value ? safeDumpQuickJS(ctx, settled.value) : undefined;
    } finally {
      if (settled.value?.alive) settled.value.dispose();
      unconsumedSettled = undefined;
    }

    const sections: string[] = [];
    if (consoleLines.length > 0) sections.push(consoleLines.join('\n'));
    if (textOutputs.length > 0) sections.push(textOutputs.join('\n'));
    if (returnVal !== undefined) {
      const serializedReturn = typeof returnVal === 'string' ? returnVal : safeJsonStringify(returnVal, 2);
      sections.push(
        serializedReturn.length > CODEMODE_MAX_BUFFERED_OUTPUT_CHARS
          ? `${serializedReturn.slice(0, CODEMODE_MAX_BUFFERED_OUTPUT_CHARS)}\n[codemode return value truncated]`
          : serializedReturn,
      );
    }

    const rawOutput = sections.join('\n\n').trim() || '(codemode script completed with no output)';
    const budgeted = applyOutputBudget(rawOutput, options.maxOutputTokens, spillOptions);
    return {
      success: true,
      output: budgeted.text,
      images,
      toolCallsInvoked,
      ...(budgeted.spilledToFile ? { spilledToFile: budgeted.spilledToFile } : {}),
    };
  } catch (err) {
    return failureResult(interruptedReason ?? (err instanceof Error ? err.message : String(err)));
  } finally {
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
    aborted = true;
    if (!localAbort.signal.aborted) localAbort.abort(new Error('Codemode execution finished.'));
    disposed = true;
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
    try {
      ctx.dispose();
    } catch {
      // ignore teardown errors after interrupt
    }
    try {
      runtime.dispose();
    } catch {
      // ignore teardown errors after interrupt
    }
  }
}
