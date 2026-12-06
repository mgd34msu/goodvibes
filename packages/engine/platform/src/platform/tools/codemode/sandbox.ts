import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ToolExecuteOptions, ToolResult } from '../../types/tools.js';
import { codemodeDurationMs, codemodeRunsTotal, platformTracer } from '../../runtime/metrics.js';
import { SpanStatusCode } from '../../runtime/telemetry/types.js';
import { withActiveSpan } from '../../runtime/telemetry/trace-context.js';
import { createSafeBunTranspiler } from '../../utils/safe-bun-transpiler.js';
import type { CodemodeToolCatalogEntry } from './schema.js';
import type {
  CodemodeHostToWorkerMessage,
  CodemodeImageOutput,
  CodemodeRunChannel,
  CodemodeWorkerAbortMessage,
  CodemodeWorkerInitMessage,
  CodemodeWorkerResultMessage,
  CodemodeWorkerRpcMessage,
  CodemodeWorkerRpcResultMessage,
  CodemodeWorkerToHostMessage,
} from './sandbox-worker.js';

export type { CodemodeImageOutput };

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
 * Strip TypeScript syntax to plain ES2023 JavaScript using Bun's native transpiler
 * and wrap in an async IIFE so top-level `await` and `return` work naturally.
 */
export function transpileCodemodeTypeScript(source: string): string {
  const transpiler = createSafeBunTranspiler({
    loader: 'ts',
    target: 'browser',
  });
  // Wrap inside an async function BEFORE transpiling so top-level `return` and `await`
  // are valid TypeScript syntax while preserving type annotations, interfaces, and enums.
  const wrappedTs = `async function __codemode_main__() {\n${source}\n}\n__codemode_main__();\n`;
  // Reject any static/dynamic import or export statements (including macro imports
  // smuggled out of the wrapper function) before running the transpiler.
  const scanned = transpiler.scan(wrappedTs);
  if (scanned.imports.length > 0 || scanned.exports.length > 0) {
    throw new Error('Codemode scripts cannot contain import or export statements.');
  }
  return transpiler.transformSync(wrappedTs);
}

const DANGEROUS_DUMP_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);
const MAX_DUMP_DEPTH = 64;
const MAX_ERROR_CHARS = 16_384;
const WORKER_ABORT_GRACE_MS = 150;
const WORKER_BOOT_MIN_TIMEOUT_MS = 10_000;

const INTERRUPT_ABORTED = 1;
const INTERRUPT_TIMEOUT = 2;

function sanitizeHostValue(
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
        out.push(sanitizeHostValue(obj[i], seen, depth + 1));
      }
      return out;
    }
    const clean: Record<string, unknown> = {};
    for (const key of Object.keys(obj)) {
      if (DANGEROUS_DUMP_KEYS.has(key)) continue;
      const sanitized = sanitizeHostValue((obj as Record<string, unknown>)[key], seen, depth + 1);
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

function sanitizeHostRecord(value: unknown): Record<string, unknown> {
  const sanitized = sanitizeHostValue(value);
  return sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)
    ? (sanitized as Record<string, unknown>)
    : {};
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

function capErrorText(text: string): string {
  if (text.length <= MAX_ERROR_CHARS) return text;
  return `${text.slice(0, MAX_ERROR_CHARS)}... [error truncated (${text.length - MAX_ERROR_CHARS} chars omitted)]`;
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

function snapshotInitialStore(host: CodemodeSandboxHost): Array<readonly [string, unknown]> {
  const entries: Array<readonly [string, unknown]> = [];
  const rawKeys = host.listStoreKeys();
  for (let i = 0; i < rawKeys.length; i++) {
    if (!Object.hasOwn(rawKeys, i)) continue;
    const key = rawKeys[i];
    if (typeof key === 'string' && !DANGEROUS_DUMP_KEYS.has(key)) {
      entries.push([key, sanitizeHostValue(host.loadValue(key))]);
    }
  }
  return entries;
}

function createInterruptBuffer(): SharedArrayBuffer | ArrayBuffer {
  return typeof SharedArrayBuffer !== 'undefined'
    ? new SharedArrayBuffer(8)
    : new ArrayBuffer(8);
}

function writeInterruptFlag(ctrl: Int32Array, flag: number): void {
  if (typeof SharedArrayBuffer !== 'undefined' && ctrl.buffer instanceof SharedArrayBuffer) {
    Atomics.store(ctrl, 0, flag);
  } else {
    ctrl[0] = flag;
  }
}

function readInterruptFlag(ctrl: Int32Array): number {
  return typeof SharedArrayBuffer !== 'undefined' && ctrl.buffer instanceof SharedArrayBuffer
    ? Atomics.load(ctrl, 0)
    : (ctrl[0] ?? 0);
}

function resolveSandboxWorkerUrl(): URL {
  return import.meta.url.endsWith('.ts')
    ? new URL('./sandbox-worker.ts', import.meta.url)
    : new URL('./sandbox-worker.js', import.meta.url);
}

function canUseSandboxWorker(): boolean {
  if (typeof Worker === 'undefined' || typeof SharedArrayBuffer === 'undefined') return false;
  // Single-file `bun build --compile` binaries execute from `/$bunfs/` (Unix) or `/~BUN/` (Windows)
  // where sibling worker source files are not standalone entrypoints on disk.
  if (import.meta.url.includes('/$bunfs/') || import.meta.url.includes('/~BUN/')) return false;
  try {
    const workerUrl = resolveSandboxWorkerUrl();
    if (workerUrl.protocol !== 'file:') return false;
    return existsSync(fileURLToPath(workerUrl));
  } catch {
    return false;
  }
}

interface WorkerRunOutcome {
  readonly result: CodemodeWorkerResultMessage;
  readonly toolCallsInvoked: number;
  readonly fallbackNeeded?: boolean | undefined;
}

function dispatchHostRpc(
  msg: CodemodeWorkerRpcMessage,
  host: CodemodeSandboxHost,
  localExecuteOptions: ToolExecuteOptions,
  localSignal: AbortSignal,
  sendReply: (reply: CodemodeWorkerRpcResultMessage) => void,
  onToolCall: () => void,
): void {
  if (msg.kind === 'tool') {
    onToolCall();
    const args = sanitizeHostRecord(msg.args);
    void host
      .invokeTool(msg.toolName, args, localExecuteOptions)
      .then((toolResult) => {
        if (!toolResult.success) {
          sendReply({
            type: 'rpc_result',
            id: msg.id,
            ok: false,
            error: toolResult.error ?? `Tool "${msg.toolName}" failed.`,
          });
          return;
        }
        let payload: unknown = toolResult.output ?? '';
        if (typeof payload === 'string') {
          const trimmed = payload.trim();
          if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
            try { payload = JSON.parse(trimmed); } catch { /* Keep raw string */ }
          }
        }
        sendReply({ type: 'rpc_result', id: msg.id, ok: true, value: payload });
      })
      .catch((err) => {
        sendReply({
          type: 'rpc_result',
          id: msg.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return;
  }

  if (msg.kind === 'classify') {
    if (!host.classify) {
      sendReply({
        type: 'rpc_result',
        id: msg.id,
        ok: false,
        error: 'models.classify is unavailable: no Jev judgment model is configured.',
      });
      return;
    }
    void host
      .classify(msg.prompt, msg.labels, localSignal)
      .then((res) => {
        sendReply({ type: 'rpc_result', id: msg.id, ok: true, value: res });
      })
      .catch((err) => {
        sendReply({
          type: 'rpc_result',
          id: msg.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return;
  }

  if (!host.generateImages) {
    sendReply({
      type: 'rpc_result',
      id: msg.id,
      ok: false,
      error: 'models.generateImages is unavailable: no image generation provider is configured.',
    });
    return;
  }
  const optsObj = msg.options !== undefined ? sanitizeHostRecord(msg.options) : undefined;
  void host
    .generateImages(msg.prompt, optsObj, localSignal)
    .then((res) => {
      sendReply({ type: 'rpc_result', id: msg.id, ok: true, value: res });
    })
    .catch((err) => {
      sendReply({
        type: 'rpc_result',
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    });
}

async function runInWorkerThread(
  initMessage: CodemodeWorkerInitMessage,
  interruptCtrl: Int32Array,
  effectiveTimeoutMs: number,
  host: CodemodeSandboxHost,
  options: CodemodeExecutionOptions,
): Promise<WorkerRunOutcome> {
  const signal = options.executeOptions?.signal;
  if (signal?.aborted) {
    return {
      result: {
        type: 'result',
        ok: false,
        error: 'Codemode execution aborted.',
        consoleLines: [],
        textOutputs: [],
        images: [],
      },
      toolCallsInvoked: 0,
    };
  }
  const localAbort = new AbortController();
  const localSignal = localAbort.signal;
  const localExecuteOptions: ToolExecuteOptions = options.executeOptions
    ? { ...options.executeOptions, signal: localSignal }
    : { signal: localSignal };

  let worker: Worker;
  try {
    worker = new Worker(resolveSandboxWorkerUrl(), { type: 'module' });
  } catch {
    return {
      result: { type: 'result', ok: false, error: 'Unable to start codemode worker.', consoleLines: [], textOutputs: [], images: [] },
      toolCallsInvoked: 0,
      fallbackNeeded: true,
    };
  }

  let toolCallsInvoked = 0;
  let workerReady = false;
  let settled = false;
  let interruptedReason: string | null = null;
  let bootTimer: ReturnType<typeof setTimeout> | undefined;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let onClose: (() => void) | undefined;

  const postSafe = (msg: CodemodeHostToWorkerMessage): { readonly ok: true } | { readonly ok: false; readonly error: string } => {
    if (settled) return { ok: false, error: 'Codemode worker already settled.' };
    try {
      worker.postMessage(msg);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  try {
    return await new Promise<WorkerRunOutcome>((resolve) => {
      const finish = (outcome: WorkerRunOutcome): void => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };

      const beginInterrupt = (flag: number, reason: string): void => {
        writeInterruptFlag(interruptCtrl, flag);
        interruptedReason ??= reason;
        if (!localAbort.signal.aborted) {
          localAbort.abort(new Error(interruptedReason));
        }
        if (settled) return;
        if (!workerReady) {
          finish({
            result: {
              type: 'result',
              ok: false,
              error: interruptedReason,
              consoleLines: [],
              textOutputs: [],
              images: [],
            },
            toolCallsInvoked,
          });
          return;
        }
        postSafe({ type: 'abort', reason: interruptedReason });
        if (graceTimer === undefined) {
          graceTimer = setTimeout(() => {
            finish({
              result: {
                type: 'result',
                ok: false,
                error: interruptedReason ?? reason,
                consoleLines: [],
                textOutputs: [],
                images: [],
              },
              toolCallsInvoked,
            });
          }, WORKER_ABORT_GRACE_MS);
          if (typeof (graceTimer as { unref?: () => void }).unref === 'function') {
            (graceTimer as { unref: () => void }).unref();
          }
        }
      };

      onAbort = () => {
        beginInterrupt(INTERRUPT_ABORTED, 'Codemode execution aborted.');
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const bootTimeoutMs = Math.max(effectiveTimeoutMs, WORKER_BOOT_MIN_TIMEOUT_MS);
      bootTimer = setTimeout(() => {
        if (workerReady || settled) return;
        beginInterrupt(INTERRUPT_TIMEOUT, `Codemode worker failed to become ready within ${bootTimeoutMs}ms.`);
      }, bootTimeoutMs);
      if (typeof (bootTimer as { unref?: () => void }).unref === 'function') {
        (bootTimer as { unref: () => void }).unref();
      }

      worker.onmessage = (event: MessageEvent<CodemodeWorkerToHostMessage>): void => {
        if (settled) return;
        const msg = event.data;
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ready') {
          if (workerReady) return;
          if (bootTimer !== undefined) {
            clearTimeout(bootTimer);
            bootTimer = undefined;
          }
          workerReady = true;
          timeoutTimer = setTimeout(() => {
            beginInterrupt(INTERRUPT_TIMEOUT, `Codemode execution exceeded timeout of ${effectiveTimeoutMs}ms.`);
          }, effectiveTimeoutMs);
          if (typeof (timeoutTimer as { unref?: () => void }).unref === 'function') {
            (timeoutTimer as { unref: () => void }).unref();
          }
          const sent = postSafe(initMessage);
          if (!sent.ok) {
            finish({
              result: {
                type: 'result',
                ok: false,
                error: `Failed to serialize codemode init payload: ${sent.error}`,
                consoleLines: [],
                textOutputs: [],
                images: [],
              },
              toolCallsInvoked,
            });
          }
          return;
        }
        if (msg.type === 'store') {
          if (interruptedReason !== null) return;
          if (typeof msg.key === 'string' && msg.key.length > 0 && !DANGEROUS_DUMP_KEYS.has(msg.key)) {
            try {
              host.storeValue(msg.key, sanitizeHostValue(msg.value));
            } catch (err) {
              finish({
                result: {
                  type: 'result',
                  ok: false,
                  error: `Failed to persist codemode store value for "${msg.key}": ${err instanceof Error ? err.message : String(err)}`,
                  consoleLines: [],
                  textOutputs: [],
                  images: [],
                },
                toolCallsInvoked,
              });
            }
          }
          return;
        }
        if (msg.type === 'rpc') {
          if (interruptedReason !== null) return;
          dispatchHostRpc(
            msg,
            host,
            localExecuteOptions,
            localSignal,
            (reply) => {
              const sent = postSafe(reply);
              if (!sent.ok && !settled) {
                const fallbackSent = postSafe({
                  type: 'rpc_result',
                  id: msg.id,
                  ok: false,
                  error: 'Failed to serialize host RPC result.',
                });
                if (!fallbackSent.ok) {
                  finish({
                    result: {
                      type: 'result',
                      ok: false,
                      error: interruptedReason ?? `Failed to serialize host RPC result: ${sent.error}`,
                      consoleLines: [],
                      textOutputs: [],
                      images: [],
                    },
                    toolCallsInvoked,
                  });
                }
              }
            },
            () => { toolCallsInvoked++; },
          );
          return;
        }
        if (msg.type === 'result') {
          const finalResult: CodemodeWorkerResultMessage = interruptedReason !== null && !msg.ok
            ? { ...msg, error: interruptedReason }
            : interruptedReason !== null
              ? { ...msg, ok: false, error: interruptedReason }
              : msg;
          finish({ result: finalResult, toolCallsInvoked });
        }
      };

      worker.onerror = (event: ErrorEvent): void => {
        if (settled) return;
        if (!workerReady) {
          // Worker module failed to boot before any guest code executed (e.g. bundled binary without separate worker entry).
          finish({
            result: {
              type: 'result',
              ok: false,
              error: event.message || 'Codemode worker failed to start.',
              consoleLines: [],
              textOutputs: [],
              images: [],
            },
            toolCallsInvoked: 0,
            fallbackNeeded: true,
          });
          return;
        }
        finish({
          result: {
            type: 'result',
            ok: false,
            error: interruptedReason ?? (event.message || 'Codemode worker crashed unexpectedly.'),
            consoleLines: [],
            textOutputs: [],
            images: [],
          },
          toolCallsInvoked,
        });
      };

      worker.onmessageerror = (): void => {
        if (settled) return;
        finish({
          result: {
            type: 'result',
            ok: false,
            error: interruptedReason ?? 'Codemode worker message serialization error.',
            consoleLines: [],
            textOutputs: [],
            images: [],
          },
          toolCallsInvoked,
        });
      };

      onClose = (): void => {
        if (settled) return;
        if (!workerReady) {
          finish({
            result: {
              type: 'result',
              ok: false,
              error: interruptedReason ?? 'Codemode worker exited before ready.',
              consoleLines: [],
              textOutputs: [],
              images: [],
            },
            toolCallsInvoked: 0,
            fallbackNeeded: interruptedReason === null,
          });
          return;
        }
        finish({
          result: {
            type: 'result',
            ok: false,
            error: interruptedReason ?? 'Codemode worker exited unexpectedly.',
            consoleLines: [],
            textOutputs: [],
            images: [],
          },
          toolCallsInvoked,
        });
      };
      worker.addEventListener('close', onClose);
    });
  } finally {
    if (bootTimer !== undefined) clearTimeout(bootTimer);
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    if (graceTimer !== undefined) clearTimeout(graceTimer);
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
    if (readInterruptFlag(interruptCtrl) === 0) {
      writeInterruptFlag(interruptCtrl, INTERRUPT_ABORTED);
    }
    if (!localAbort.signal.aborted) {
      localAbort.abort(new Error('Codemode execution finished.'));
    }
    if (onClose) {
      worker.removeEventListener('close', onClose);
    }
    worker.onmessage = null;
    worker.onerror = null;
    worker.onmessageerror = null;
    try {
      worker.terminate();
    } catch {
      // ignore termination errors
    }
  }
}

async function runInCurrentThreadFallback(
  initMessage: CodemodeWorkerInitMessage,
  interruptCtrl: Int32Array,
  effectiveTimeoutMs: number,
  host: CodemodeSandboxHost,
  options: CodemodeExecutionOptions,
): Promise<WorkerRunOutcome> {
  const { executeCodemodeInQuickJS } = await import('./sandbox-worker.js');
  const signal = options.executeOptions?.signal;
  if (signal?.aborted) {
    return {
      result: {
        type: 'result',
        ok: false,
        error: 'Codemode execution aborted.',
        consoleLines: [],
        textOutputs: [],
        images: [],
      },
      toolCallsInvoked: 0,
    };
  }
  const localAbort = new AbortController();
  const localSignal = localAbort.signal;
  const localExecuteOptions: ToolExecuteOptions = options.executeOptions
    ? { ...options.executeOptions, signal: localSignal }
    : { signal: localSignal };

  let toolCallsInvoked = 0;
  let interruptedReason: string | null = null;
  let hostMessageHandler: ((msg: CodemodeWorkerRpcResultMessage | CodemodeWorkerAbortMessage) => void) | null = null;
  let capturedResult: CodemodeWorkerResultMessage | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  const channel: CodemodeRunChannel = {
    postToHost(msg: CodemodeWorkerToHostMessage): void {
      if (msg.type === 'store') {
        if (interruptedReason !== null) return;
        if (typeof msg.key === 'string' && msg.key.length > 0 && !DANGEROUS_DUMP_KEYS.has(msg.key)) {
          try {
            host.storeValue(msg.key, sanitizeHostValue(msg.value));
          } catch (err) {
            const reason = `Failed to persist codemode store value for "${msg.key}": ${err instanceof Error ? err.message : String(err)}`;
            interruptedReason ??= reason;
            writeInterruptFlag(interruptCtrl, INTERRUPT_ABORTED);
            if (!localAbort.signal.aborted) localAbort.abort(new Error(reason));
            hostMessageHandler?.({ type: 'abort', reason });
          }
        }
        return;
      }
      if (msg.type === 'rpc') {
        if (interruptedReason !== null) return;
        dispatchHostRpc(
          msg,
          host,
          localExecuteOptions,
          localSignal,
          (reply) => { hostMessageHandler?.(reply); },
          () => { toolCallsInvoked++; },
        );
        return;
      }
      if (msg.type === 'result') {
        capturedResult = msg;
      }
    },
    onHostMessage(handler): () => void {
      hostMessageHandler = handler;
      return () => {
        if (hostMessageHandler === handler) {
          hostMessageHandler = null;
        }
      };
    },
  };

  onAbort = () => {
    writeInterruptFlag(interruptCtrl, INTERRUPT_ABORTED);
    interruptedReason ??= 'Codemode execution aborted.';
    if (!localAbort.signal.aborted) localAbort.abort(new Error(interruptedReason));
    hostMessageHandler?.({ type: 'abort', reason: interruptedReason });
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }
  timeoutTimer = setTimeout(() => {
    writeInterruptFlag(interruptCtrl, INTERRUPT_TIMEOUT);
    interruptedReason ??= `Codemode execution exceeded timeout of ${effectiveTimeoutMs}ms.`;
    if (!localAbort.signal.aborted) localAbort.abort(new Error(interruptedReason));
    hostMessageHandler?.({ type: 'abort', reason: interruptedReason });
  }, effectiveTimeoutMs);
  if (typeof (timeoutTimer as { unref?: () => void }).unref === 'function') {
    (timeoutTimer as { unref: () => void }).unref();
  }

  try {
    await executeCodemodeInQuickJS(initMessage, channel);
    const result: CodemodeWorkerResultMessage = capturedResult ?? {
      type: 'result',
      ok: false,
      error: interruptedReason ?? 'Codemode execution did not produce a result.',
      consoleLines: [],
      textOutputs: [],
      images: [],
    };
    return {
      result: interruptedReason !== null
        ? { ...result, ok: false, error: interruptedReason }
        : result,
      toolCallsInvoked,
    };
  } finally {
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
    if (!localAbort.signal.aborted) {
      localAbort.abort(new Error('Codemode execution finished.'));
    }
  }
}

/**
 * Execute TypeScript inside an isolated QuickJS-WASM VM running on a dedicated
 * Worker thread with SharedArrayBuffer Atomics interrupt, memory, stack,
 * timeout, and abort enforcement.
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

  const MAX_TIMER_MS = 2_147_483_647;
  const effectiveTimeoutMs = Math.min(
    MAX_TIMER_MS,
    Math.max(50, Number.isFinite(options.timeoutMs) ? options.timeoutMs : 30_000),
  );
  const spillOptions = {
    ...(options.spillDir !== undefined ? { spillDir: options.spillDir } : {}),
    ...(options.spillSessionKey !== undefined ? { spillSessionKey: options.spillSessionKey } : {}),
    ...(options.spillTtlMs !== undefined ? { spillTtlMs: options.spillTtlMs } : {}),
  };

  const interruptBuffer = createInterruptBuffer();
  const interruptCtrl = new Int32Array(interruptBuffer);
  const initMessage: CodemodeWorkerInitMessage = {
    type: 'init',
    jsCode,
    catalog: host.catalog,
    initialStore: snapshotInitialStore(host),
    maxMemoryMb: options.maxMemoryMb,
    timeoutMs: effectiveTimeoutMs,
    hasClassify: typeof host.classify === 'function',
    hasGenerateImages: typeof host.generateImages === 'function',
    interruptBuffer,
  };

  let outcome: WorkerRunOutcome;
  if (canUseSandboxWorker()) {
    outcome = await runInWorkerThread(initMessage, interruptCtrl, effectiveTimeoutMs, host, options);
    if (outcome.fallbackNeeded) {
      const fallbackBuffer = createInterruptBuffer();
      const fallbackCtrl = new Int32Array(fallbackBuffer);
      outcome = await runInCurrentThreadFallback(
        { ...initMessage, interruptBuffer: fallbackBuffer },
        fallbackCtrl,
        effectiveTimeoutMs,
        host,
        options,
      );
    }
  } else {
    outcome = await runInCurrentThreadFallback(initMessage, interruptCtrl, effectiveTimeoutMs, host, options);
  }

  const { result, toolCallsInvoked } = outcome;
  if (!result.ok) {
    const rawPartial = [...result.consoleLines, ...result.textOutputs].join('\n');
    const budgeted = rawPartial.length > 0
      ? applyOutputBudget(rawPartial, options.maxOutputTokens, spillOptions)
      : { text: '' };
    return {
      success: false,
      output: budgeted.text,
      error: capErrorText(result.error ?? 'Codemode execution failed.'),
      images: result.images,
      toolCallsInvoked,
      ...(budgeted.spilledToFile ? { spilledToFile: budgeted.spilledToFile } : {}),
    };
  }

  const sections: string[] = [];
  if (result.consoleLines.length > 0) sections.push(result.consoleLines.join('\n'));
  if (result.textOutputs.length > 0) sections.push(result.textOutputs.join('\n'));
  if (result.serializedReturn !== undefined) sections.push(result.serializedReturn);

  const rawOutput = sections.join('\n\n').trim() || '(codemode script completed with no output)';
  const budgeted = applyOutputBudget(rawOutput, options.maxOutputTokens, spillOptions);
  return {
    success: true,
    output: budgeted.text,
    images: result.images,
    toolCallsInvoked,
    ...(budgeted.spilledToFile ? { spilledToFile: budgeted.spilledToFile } : {}),
  };
}
