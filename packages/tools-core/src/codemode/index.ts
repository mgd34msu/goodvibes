import { randomUUID } from 'node:crypto';
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import { codemodeClassifyBattery, DEFAULT_TOOLS_BATTERY_TIMEOUT_MS, withBatteryAbortSignal } from '../batteries.ts';
import { toolFailureText } from '../exec-format.ts';
import type { CoreToolDefinition, ToolExecutionContext, ToolRegistry } from '../index.ts';
import { getToolJsonSchema } from '../index.ts';
import { assertNoPluginImportMacros } from '../plugins/sandbox-worker.ts';
import { assertNoUnconsumedSecretRefs } from '../secret-ref-store.ts';
import {
  canonicalJsonStringify,
  CodemodeReplayDivergenceError,
  createCodemodeReplayController,
  hashCodemodeArgs,
  hashCodemodeScript,
  InMemoryCodemodeJournal,
  type AppendCodemodeJournalEntryInput,
  type CodemodeJournalPort,
  type CodemodeReplayController,
  type CodemodeReplayControllerOptions,
  type CodemodeReplayDivergenceKind,
  type CreateCodemodeRunInput,
} from './replay-journal.ts';
import {
  CODEMODE_INTERRUPT_ABORTED,
  CODEMODE_INTERRUPT_RUNNING,
  CODEMODE_INTERRUPT_TIMEOUT,
  CODEMODE_JOBS_PER_POLL,
  CODEMODE_MAX_CONCURRENT_TOOL_CALLS,
  CODEMODE_MAX_STORE_KEYS,
  CODEMODE_MAX_STORE_TOTAL_BYTES,
  CODEMODE_MAX_TOTAL_TOOL_CALLS,
  executeCodemodeInQuickJS,
  type CodemodeDeterministicOptions,
  type CodemodeExecutionResult,
  type CodemodeToolCaller,
  type CodemodeToolDescriptor,
} from './sandbox-worker.ts';

export {
  canonicalJsonStringify,
  CODEMODE_JOBS_PER_POLL,
  CodemodeReplayDivergenceError,
  createCodemodeReplayController,
  hashCodemodeArgs,
  hashCodemodeScript,
  InMemoryCodemodeJournal,
  type AppendCodemodeJournalEntryInput,
  type CodemodeDeterministicOptions,
  type CodemodeJournalPort,
  type CodemodeReplayController,
  type CodemodeReplayControllerOptions,
  type CodemodeReplayDivergenceKind,
  type CreateCodemodeRunInput,
};

/**
 * QuickJS-WASM `codemode` tool + nested `codemode_classify` / `codemode_generate_images` tools,
 * lifted from `main@0793f5bee:platform/tools/codemode/**`.
 */

export interface CodemodeSettings {
  readonly enabled?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxMemoryMb?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly deterministic?: CodemodeDeterministicOptions | undefined;
}

const DEFAULT_CODEMODE_TIMEOUT_MS = 120_000;
const DEFAULT_CODEMODE_MAX_MEMORY_MB = 256;
const DEFAULT_CODEMODE_MAX_OUTPUT_TOKENS = 8_000;
const MAX_CODEMODE_SCRIPT_BYTES = 256 * 1024;
const MAX_CLASSIFY_PROMPT_CHARS = 16_384;
const MAX_CLASSIFY_LABEL_CHARS = 256;
const MAX_SPILL_FILES = 64;

const BUNDLED_CODEMODE_WORKER_PATH = '/$bunfs/root/packages/tools-core/src/codemode/sandbox-worker.js';

function resolveCodemodeWorkerSpecifier(): string | undefined {
  const inBunfs = import.meta.url.includes('/$bunfs/') || import.meta.url.includes('/~BUN/');
  if (inBunfs) {
    return existsSync(BUNDLED_CODEMODE_WORKER_PATH) ? BUNDLED_CODEMODE_WORKER_PATH : undefined;
  }
  return new URL('./sandbox-worker.ts', import.meta.url).href;
}
const SPILL_TTL_MS = 60 * 60 * 1_000;

const spillRegistry: Array<{ readonly path: string; readonly createdAt: number }> = [];
let spillCleanupRegistered = false;

function registerSpillCleanup(): void {
  if (spillCleanupRegistered) return;
  spillCleanupRegistered = true;
  process.once('exit', () => {
    for (const entry of spillRegistry) {
      try { unlinkSync(entry.path); } catch { /* ignore */ }
    }
    spillRegistry.length = 0;
  });
}

function spillOverflowOutput(fullText: string, maxChars: number): { readonly text: string; readonly spillPath?: string | undefined } {
  if (fullText.length <= maxChars) return { text: fullText };
  registerSpillCleanup();
  const now = Date.now();
  while (spillRegistry.length > 0 && (spillRegistry.length >= MAX_SPILL_FILES || now - spillRegistry[0]!.createdAt > SPILL_TTL_MS)) {
    const oldest = spillRegistry.shift()!;
    try { unlinkSync(oldest.path); } catch { /* ignore */ }
  }
  const spillPath = join(tmpdir(), `goodvibes-codemode-${randomUUID()}.txt`);
  try {
    writeFileSync(spillPath, fullText, { mode: 0o600, flag: 'wx' });
    spillRegistry.push({ path: spillPath, createdAt: now });
  } catch {
    // Fall back to head/tail truncation without spill file if tmpdir write fails
    const headLen = Math.floor(maxChars * 0.75);
    const tailLen = Math.floor(maxChars * 0.15);
    return {
      text: `${fullText.slice(0, headLen)}\n\n... [${fullText.length - headLen - tailLen} chars truncated] ...\n\n${fullText.slice(fullText.length - tailLen)}`,
    };
  }
  const headLen = Math.floor(maxChars * 0.75);
  const tailLen = Math.floor(maxChars * 0.15);
  return {
    text: `${fullText.slice(0, headLen)}\n\n... [${fullText.length - headLen - tailLen} chars omitted; full output saved to ${spillPath}] ...\n\n${fullText.slice(fullText.length - tailLen)}`,
    spillPath,
  };
}

/**
 * Transpile TypeScript codemode source into an async IIFE while rejecting any `import`, `export`,
 * or Bun import attribute macro declarations BEFORE `Bun.Transpiler` ever parses the code.
 */
export function transpileCodemodeTypeScript(source: string): string {
  if (Buffer.byteLength(source, 'utf8') > MAX_CODEMODE_SCRIPT_BYTES) {
    throw new Error(`Codemode script exceeds maximum size (${MAX_CODEMODE_SCRIPT_BYTES} bytes).`);
  }
  const wrapped = `async function __codemode_main__() {\n${source}\n}\n__codemode_main__();\n`;
  // Triple-parser validation (TypeScript ECMA-262 AST + Bun.Transpiler.scanImports + tree-sitter)
  // MUST run before Bun.Transpiler.scan()/transformSync(), which otherwise evaluates Bun
  // `with { type: "macro" }` / `assert { type: "macro" }` imports directly in the host process.
  assertNoPluginImportMacros(wrapped, '.ts', 'codemode.ts', { forbidAllImportsAndExports: true });
  const transpiler = new Bun.Transpiler({ loader: 'ts', target: 'browser', macro: {} });
  const scanned = transpiler.scan(wrapped);
  if (scanned.imports.length > 0 || scanned.exports.length > 0) {
    throw new Error('Codemode scripts cannot contain import or export declarations.');
  }
  return transpiler.transformSync(wrapped);
}

export interface CodemodeOptions {
  readonly code: string;
  readonly toolDescriptors: readonly CodemodeToolDescriptor[];
  readonly initialStore?: Readonly<Record<string, unknown>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxMemoryMb?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly callTool: CodemodeToolCaller;
  readonly useWorker?: boolean | undefined;
  readonly deterministic?: CodemodeDeterministicOptions | undefined;
  /** Optional replay journal port for crash-resumable deterministic replay. */
  readonly journal?: CodemodeJournalPort | undefined;
  readonly sessionId?: string | undefined;
  readonly turnId?: string | undefined;
  readonly runId?: string | undefined;
  readonly replayRunId?: string | undefined;
  readonly strictScriptHash?: boolean | undefined;
  readonly exposure?: ExposureTracker | undefined;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
}

export interface CodemodeSandboxResult extends CodemodeExecutionResult {
  readonly runId?: string | undefined;
  readonly replayedSteps?: number | undefined;
  readonly liveSteps?: number | undefined;
  readonly diverged?: boolean | undefined;
}

/**
 * Run transpiled JS in an isolated Worker thread backed by `SharedArrayBuffer` Atomics interrupt
 * (falling back cleanly to current-thread QuickJS-WASM when running inside compiled `/$bunfs/` binaries).
 * When `journal` is provided, records redacted tool calls and supports deterministic crash replay.
 */
export async function runCodemodeSandbox(options: CodemodeOptions): Promise<CodemodeSandboxResult> {
  const jsCode = transpileCodemodeTypeScript(options.code);
  const timeoutMs = Math.max(50, options.timeoutMs ?? DEFAULT_CODEMODE_TIMEOUT_MS);
  const maxMemoryMb = options.maxMemoryMb ?? DEFAULT_CODEMODE_MAX_MEMORY_MB;
  const initialStore = options.initialStore ?? {};

  if (options.signal?.aborted) {
    return {
      ok: false,
      consoleLines: [],
      textOutputs: [],
      images: [],
      storeUpdates: {},
      error: 'codemode execution aborted',
      aborted: true,
    };
  }

  let replayController: CodemodeReplayController | undefined;
  if (options.journal) {
    replayController = await createCodemodeReplayController({
      journal: options.journal,
      sessionId: options.sessionId ?? 'codemode-default',
      turnId: options.turnId,
      code: options.code,
      runId: options.runId,
      replayRunId: options.replayRunId,
      strictScriptHash: options.strictScriptHash,
      exposure: options.exposure,
      taintLedger: options.taintLedger,
      secretValuesProvider: options.secretValuesProvider,
      liveCallTool: options.callTool,
    });
  }
  const effectiveCallTool: CodemodeToolCaller = replayController ? replayController.callTool : options.callTool;

  const finalizeWithJournal = async (rawResult: CodemodeExecutionResult): Promise<CodemodeSandboxResult> => {
    if (!replayController) return rawResult;
    const divergence = replayController.getDivergenceError();
    if (divergence) {
      await replayController.complete('failed');
      return {
        ...rawResult,
        ok: false,
        error: divergence.message,
        runId: replayController.runId,
        replayedSteps: replayController.getReplayedSteps(),
        liveSteps: replayController.getLiveSteps(),
        diverged: true,
      };
    }
    const finalStatus = rawResult.ok
      ? 'completed'
      : rawResult.aborted
        ? 'cancelled'
        : 'failed';
    await replayController.complete(finalStatus);
    return {
      ...rawResult,
      runId: replayController.runId,
      replayedSteps: replayController.getReplayedSteps(),
      liveSteps: replayController.getLiveSteps(),
    };
  };

  const workerSpecifier =
    options.useWorker !== false && typeof Worker === 'function'
      ? resolveCodemodeWorkerSpecifier()
      : undefined;

  if (!workerSpecifier) {
    const interruptBuf = new SharedArrayBuffer(8);
    const interruptView = new Int32Array(interruptBuf);
    Atomics.store(interruptView, 0, CODEMODE_INTERRUPT_RUNNING);
    const onAbort = (): void => {
      Atomics.store(interruptView, 0, CODEMODE_INTERRUPT_ABORTED);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const raw = await executeCodemodeInQuickJS({
        jsCode,
        toolDescriptors: options.toolDescriptors,
        initialStore,
        timeoutMs,
        maxMemoryMb,
        interruptBuf,
        ...(options.deterministic ? { deterministic: options.deterministic } : {}),
        callTool: effectiveCallTool,
      });
      return await finalizeWithJournal(raw);
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  const interruptBuf = new SharedArrayBuffer(8);
  const interruptView = new Int32Array(interruptBuf);
  Atomics.store(interruptView, 0, CODEMODE_INTERRUPT_RUNNING);

  const workerResult = await new Promise<CodemodeExecutionResult>((resolve) => {
    const worker = new Worker(workerSpecifier, { type: 'module' });
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: CodemodeExecutionResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer);
        graceTimer = undefined;
      }
      options.signal?.removeEventListener('abort', onAbort);
      worker.terminate();
      resolve(result);
    };

    const forceStop = (code: number, message: string, timedOut: boolean, aborted: boolean): void => {
      Atomics.store(interruptView, 0, code);
      // Grace period for clean QuickJS interrupt before forced worker termination
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      graceTimer = setTimeout(() => {
        graceTimer = undefined;
        finish({
          ok: false,
          consoleLines: [],
          textOutputs: [],
          images: [],
          storeUpdates: {},
          error: message,
          ...(timedOut ? { timedOut: true } : {}),
          ...(aborted ? { aborted: true } : {}),
        });
      }, 150);
      if (typeof graceTimer.unref === 'function') graceTimer.unref();
    };

    const hardTimer = setTimeout(() => {
      forceStop(CODEMODE_INTERRUPT_TIMEOUT, `codemode execution timed out after ${timeoutMs}ms`, true, false);
    }, timeoutMs + 250);
    if (typeof hardTimer.unref === 'function') hardTimer.unref();

    const onAbort = (): void => {
      forceStop(CODEMODE_INTERRUPT_ABORTED, 'codemode execution aborted', false, true);
    };
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });

    worker.onerror = (ev) => {
      finish({
        ok: false,
        consoleLines: [],
        textOutputs: [],
        images: [],
        storeUpdates: {},
        error: `codemode worker error: ${ev.message || 'unknown error'}`,
      });
    };

    worker.onmessageerror = () => {
      finish({
        ok: false,
        consoleLines: [],
        textOutputs: [],
        images: [],
        storeUpdates: {},
        error: 'codemode worker message deserialization error',
      });
    };

    let inFlightToolCalls = 0;
    let totalWorkerToolCalls = 0;

    worker.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as
        | { type: 'done'; result: CodemodeExecutionResult }
        | { type: 'tool-call'; callId: number; name: string; args: Record<string, unknown> };

      if (msg.type === 'done') {
        finish(msg.result);
        return;
      }
      if (msg.type === 'tool-call') {
        if (settled) return;
        if (inFlightToolCalls >= CODEMODE_MAX_CONCURRENT_TOOL_CALLS) {
          worker.postMessage({
            type: 'tool-result',
            callId: msg.callId,
            ok: false,
            error: `codemode concurrent tool call limit (${CODEMODE_MAX_CONCURRENT_TOOL_CALLS}) exceeded.`,
          });
          return;
        }
        if (totalWorkerToolCalls >= CODEMODE_MAX_TOTAL_TOOL_CALLS) {
          worker.postMessage({
            type: 'tool-result',
            callId: msg.callId,
            ok: false,
            error: `codemode total tool call limit (${CODEMODE_MAX_TOTAL_TOOL_CALLS}) exceeded.`,
          });
          return;
        }
        inFlightToolCalls += 1;
        totalWorkerToolCalls += 1;
        void Promise.resolve()
          .then(() => effectiveCallTool(msg.name, msg.args))
          .then(
            (value) => {
              if (settled) return;
              try {
                worker.postMessage({ type: 'tool-result', callId: msg.callId, ok: true, value });
              } catch (postErr: unknown) {
                if (settled) return;
                try {
                  worker.postMessage({
                    type: 'tool-result',
                    callId: msg.callId,
                    ok: false,
                    error: `Tool result is not structured-cloneable: ${postErr instanceof Error ? postErr.message : String(postErr)}`,
                  });
                } catch {
                  // Worker already terminated
                }
              }
            },
            (err: unknown) => {
              if (settled) return;
              try {
                worker.postMessage({
                  type: 'tool-result',
                  callId: msg.callId,
                  ok: false,
                  error: err instanceof Error ? err.message : String(err),
                });
              } catch {
                // Worker already terminated
              }
            },
          )
          .finally(() => {
            inFlightToolCalls = Math.max(0, inFlightToolCalls - 1);
          });
      }
    };

    try {
      worker.postMessage({
        type: 'run',
        jsCode,
        toolDescriptors: options.toolDescriptors,
        initialStore,
        timeoutMs,
        maxMemoryMb,
        interruptBuf,
        ...(options.deterministic ? { deterministic: options.deterministic } : {}),
      });
    } catch (postErr) {
      finish({
        ok: false,
        consoleLines: [],
        textOutputs: [],
        images: [],
        storeUpdates: {},
        error: `codemode worker dispatch failed: ${postErr instanceof Error ? postErr.message : String(postErr)}`,
      });
    }
  });
  return finalizeWithJournal(workerResult);
}

export interface CodemodeHostOptions {
  readonly registry: ToolRegistry;
  readonly settings?: CodemodeSettings | undefined;
  readonly journal?: CodemodeJournalPort | undefined;
  readonly invokeTool?: ((name: string, args: Record<string, unknown>, ctx: ToolExecutionContext) => Promise<unknown>) | undefined;
  readonly generateImages?: ((
    input: { readonly prompt: string; readonly providerId?: string | undefined; readonly modelId?: string | undefined; readonly size?: string | undefined; readonly aspectRatio?: string | undefined },
    signal?: AbortSignal,
  ) => Promise<unknown>) | undefined;
}

/**
 * Create `codemode`, `codemode_classify`, and `codemode_generate_images` core tools.
 */
const MAX_CODEMODE_SESSIONS = 128;

export function createCodemodeTools(host: CodemodeHostOptions): CoreToolDefinition[] {
  const sessionStores = new Map<string, Record<string, unknown>>();
  const maxTimeoutMs = host.settings?.timeoutMs ?? DEFAULT_CODEMODE_TIMEOUT_MS;
  const maxMemoryMb = host.settings?.maxMemoryMb ?? DEFAULT_CODEMODE_MAX_MEMORY_MB;
  const maxOutputTokensDefault = host.settings?.maxOutputTokens ?? DEFAULT_CODEMODE_MAX_OUTPUT_TOKENS;

  const classifyTool: CoreToolDefinition<{ prompt: string; labels: string[] }> = {
    name: 'codemode_classify',
    riskClass: 'read',
    description: 'Nested codemode delegate tool classifying a prompt against candidate labels via System One.',
    inputSchema: z.object({
      prompt: z.string().min(1).max(MAX_CLASSIFY_PROMPT_CHARS),
      labels: z.array(z.string().min(1).max(MAX_CLASSIFY_LABEL_CHARS)).min(1).max(32),
    }),
    describeActivity(input) {
      return { label: `Classifying (${input.labels.length} labels)` };
    },
    async execute(input, ctx) {
      const extraSecrets = ctx.secretValuesProvider?.();
      const safePrompt = redactLocalText(input.prompt, extraSecrets);
      const safeLabels = input.labels.map((l) => redactLocalText(l, extraSecrets));

      if (!ctx.judgmentPort) {
        // Deterministic local lexical scoring when no System One port is configured.
        const pLower = safePrompt.toLowerCase();
        const hit = safeLabels.find((l) => pLower.includes(l.toLowerCase())) ?? safeLabels[0]!;
        return {
          ok: true,
          output: redactLocalText(JSON.stringify({ label: hit, method: 'lexical-fallback' }), extraSecrets),
          summary: hit,
        };
      }
      let bestLabel = safeLabels[0]!;
      let bestProb = -1;
      for (const label of safeLabels) {
        if (ctx.signal?.aborted) {
          return { ok: false, output: '', error: 'codemode_classify aborted' };
        }
        const run = await withBatteryAbortSignal(
          ctx.signal,
          DEFAULT_TOOLS_BATTERY_TIMEOUT_MS,
          (signal) =>
            codemodeClassifyBattery.run(
              ctx.judgmentPort!,
              { prompt: safePrompt, label },
              { site: 'tools-core.codemode.classify', signal },
            ),
        );
        const prob = run.readings.matches.probability;
        if (prob > bestProb) {
          bestProb = prob;
          bestLabel = label;
        }
      }
      return {
        ok: true,
        output: redactLocalText(JSON.stringify({ label: bestLabel, probability: bestProb }), extraSecrets),
        summary: bestLabel,
      };
    },
  };

  const generateImagesTool: CoreToolDefinition<{
    prompt: string;
    providerId?: string | undefined;
    modelId?: string | undefined;
    size?: string | undefined;
    aspectRatio?: string | undefined;
  }> = {
    name: 'codemode_generate_images',
    riskClass: 'network',
    description: 'Nested codemode delegate tool for image generation.',
    inputSchema: z.object({
      prompt: z.string().min(1),
      providerId: z.string().optional(),
      modelId: z.string().optional(),
      size: z.string().optional(),
      aspectRatio: z.string().optional(),
    }),
    describeActivity(input) {
      return { label: `Generating image: ${redactLocalText(input.prompt).slice(0, 48)}` };
    },
    async execute(input, ctx) {
      assertNoUnconsumedSecretRefs(input, 'codemode_generate_images input');
      if (!host.generateImages) {
        return { ok: false, output: '', error: 'Image generation backend is not configured.' };
      }
      if (ctx.signal.aborted) {
        return { ok: false, output: '', error: 'codemode_generate_images aborted' };
      }
      const extraSecrets = ctx.secretValuesProvider?.();
      const safePrompt = redactLocalText(input.prompt, extraSecrets);
      const safeInput = { ...input, prompt: safePrompt };
      const origin = input.providerId?.trim() || 'image-generator';
      let onAbort: (() => void) | undefined;
      try {
        const abortPromise = new Promise<never>((_resolve, reject) => {
          onAbort = (): void => {
            reject(new Error('codemode_generate_images aborted'));
          };
          ctx.signal.addEventListener('abort', onAbort, { once: true });
        });
        const res = await Promise.race([host.generateImages(safeInput, ctx.signal), abortPromise]);
        if (ctx.signal.aborted) {
          return { ok: false, output: '', error: 'codemode_generate_images aborted' };
        }
        const rawOut = typeof res === 'string' ? res : JSON.stringify(res);
        const safeOut = redactLocalText(rawOut, extraSecrets);
        ctx.exposure?.record(ctx.sessionId, 'image-gen', origin);
        ctx.taintLedger?.recordRead(ctx.sessionId, 'image-gen', origin, safeOut);
        return { ok: true, output: safeOut };
      } catch (err) {
        const msg = redactLocalText(err instanceof Error ? err.message : String(err), extraSecrets);
        return { ok: false, output: '', error: msg || 'Image generation failed' };
      } finally {
        if (onAbort) ctx.signal.removeEventListener('abort', onAbort);
      }
    },
  };

  const codemodeTool: CoreToolDefinition<{
    code: string;
    timeout_ms?: number | undefined;
    max_output_tokens?: number | undefined;
    replay_run_id?: string | undefined;
  }> = {
    name: 'codemode',
    riskClass: 'exec',
    description: 'Execute TypeScript/JavaScript orchestration code inside an isolated QuickJS-WASM sandbox with access to workspace tools, BM25 searchTools, and branch-scoped KV store.',
    inputSchema: z.object({
      code: z.string().min(1).describe('TypeScript/JavaScript body executed inside async QuickJS sandbox (no imports/exports)'),
      timeout_ms: z.number().int().positive().optional().describe('Execution timeout in ms (clamped to [1000, settings.timeoutMs])'),
      max_output_tokens: z.number().int().positive().optional().describe('Output token budget (clamped to [500, settings.maxOutputTokens])'),
      replay_run_id: z.string().optional().describe('Only to replay an earlier run: its run ID (cm_...). Omit for a new run.'),
    }),
    describeActivity(input) {
      const firstLine = redactLocalText(input.code.trim().split('\n', 1)[0] ?? 'script').slice(0, 60);
      return { label: `Codemode: ${firstLine}` };
    },
    async execute(input, ctx) {
      assertNoUnconsumedSecretRefs({ code: input.code, replay_run_id: input.replay_run_id }, 'codemode input');
      if (host.settings?.enabled === false) {
        return { ok: false, output: '', error: 'codemode is disabled by settings.' };
      }
      // Some models fill optional fields with "" or "new"; only a journal run ID asks for a replay.
      const replayRunId = input.replay_run_id?.trim().startsWith('cm_') ? input.replay_run_id.trim() : undefined;
      const effectiveTimeout = Math.max(1_000, Math.min(maxTimeoutMs, input.timeout_ms ?? maxTimeoutMs));
      const effectiveMaxTokens = Math.max(500, Math.min(maxOutputTokensDefault, input.max_output_tokens ?? maxOutputTokensDefault));
      const maxChars = Math.max(2_000, effectiveMaxTokens * 4);

      const descriptors: CodemodeToolDescriptor[] = host.registry
        .list()
        .filter((t) => t.name !== 'codemode' && t.name !== 'codemode_classify' && t.name !== 'codemode_generate_images')
        .map((t) => ({
          name: t.name,
          description: t.description,
          schema: getToolJsonSchema(t),
          ...(t.exposure ? { exposure: t.exposure } : {}),
        }));

      let sessionStore = sessionStores.get(ctx.sessionId);
      if (sessionStore) {
        // Refresh LRU order
        sessionStores.delete(ctx.sessionId);
      } else {
        sessionStore = Object.create(null) as Record<string, unknown>;
      }
      sessionStores.set(ctx.sessionId, sessionStore);
      while (sessionStores.size > MAX_CODEMODE_SESSIONS) {
        const oldestKey = sessionStores.keys().next().value;
        if (oldestKey === undefined) break;
        sessionStores.delete(oldestKey);
      }

      const localAbort = new AbortController();
      const onParentAbort = (): void => {
        localAbort.abort(ctx.signal.reason ?? new Error('codemode execution aborted'));
      };
      if (ctx.signal.aborted) {
        onParentAbort();
      } else {
        ctx.signal.addEventListener('abort', onParentAbort, { once: true });
      }
      const subCtx: ToolExecutionContext = { ...ctx, signal: localAbort.signal };

      const callTool: CodemodeToolCaller = async (name, args) => {
        if (localAbort.signal.aborted) {
          throw new Error('codemode execution aborted');
        }
        if (name === 'codemode') throw new Error('Recursive codemode invocation is forbidden.');
        if (host.invokeTool) {
          return host.invokeTool(name, args, subCtx);
        }
        const tool = host.registry.get(name);
        if (!tool) throw new Error(`Unknown tool "${name}"`);
        const parsed = tool.inputSchema.parse(args);
        const res = await tool.execute(parsed, subCtx);
        const fallbackSecrets = subCtx.secretValuesProvider?.();
        if (!res.ok) {
          throw new Error(redactLocalText(toolFailureText(name, res), fallbackSecrets));
        }
        return redactLocalText(res.output, fallbackSecrets);
      };

      const initialStoreSnapshot: Record<string, unknown> = Object.assign(
        Object.create(null) as Record<string, unknown>,
        sessionStore,
      );

      let result: CodemodeSandboxResult;
      try {
        result = await runCodemodeSandbox({
          code: input.code,
          toolDescriptors: descriptors,
          initialStore: initialStoreSnapshot,
          timeoutMs: effectiveTimeout,
          maxMemoryMb,
          signal: localAbort.signal,
          ...(host.settings?.deterministic ? { deterministic: host.settings.deterministic } : {}),
          ...(host.journal ? {
            journal: host.journal,
            sessionId: ctx.sessionId,
            ...(replayRunId ? { replayRunId } : {}),
            ...(ctx.exposure ? { exposure: ctx.exposure } : {}),
            ...(ctx.taintLedger ? { taintLedger: ctx.taintLedger } : {}),
            ...(ctx.secretValuesProvider ? { secretValuesProvider: ctx.secretValuesProvider } : {}),
          } : {}),
          callTool,
        });
      } catch (err) {
        return { ok: false, output: '', error: err instanceof Error ? err.message : String(err) };
      } finally {
        ctx.signal.removeEventListener('abort', onParentAbort);
        if (!localAbort.signal.aborted) {
          localAbort.abort(new Error('codemode execution completed'));
        }
      }

      const notes = (result.missingOutput ?? []).map((what) => `[Not all of the output is here: ${what}.]`);
      if (result.ok) {
        let totalStoreBytes = 0;
        for (const existingVal of Object.values(sessionStore)) {
          totalStoreBytes += Buffer.byteLength(JSON.stringify(existingVal) ?? 'null', 'utf8');
        }
        for (const [k, v] of Object.entries(result.storeUpdates)) {
          if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
          const isNew = !(k in sessionStore);
          const nextBytes = Buffer.byteLength(JSON.stringify(v) ?? 'null', 'utf8');
          const prevBytes = !isNew ? Buffer.byteLength(JSON.stringify(sessionStore[k]) ?? 'null', 'utf8') : 0;
          // Another script of the session may have filled the store in the meantime.
          if (
            (isNew && Object.keys(sessionStore).length >= CODEMODE_MAX_STORE_KEYS)
            || totalStoreBytes - prevBytes + nextBytes > CODEMODE_MAX_STORE_TOTAL_BYTES
          ) {
            notes.push(`[store("${k}") was not kept: the store is full.]`);
            continue;
          }
          sessionStore[k] = v;
          totalStoreBytes = totalStoreBytes - prevBytes + nextBytes;
        }
      }

      const sections: string[] = [];
      if (result.consoleLines.length > 0) sections.push(result.consoleLines.join('\n'));
      if (result.textOutputs.length > 0) sections.push(result.textOutputs.join('\n'));
      if (result.returnValue !== undefined) {
        sections.push(typeof result.returnValue === 'string' ? result.returnValue : JSON.stringify(result.returnValue, null, 2));
      }
      const extraSecrets = ctx.secretValuesProvider?.();
      const rawCombined = redactLocalText(sections.join('\n\n'), extraSecrets);
      const spilled = spillOverflowOutput(rawCombined, maxChars);
      const output = [spilled.text, ...notes.map((note) => redactLocalText(note, extraSecrets))].filter(Boolean).join('\n\n');

      if (!result.ok) {
        return {
          ok: false,
          output,
          error: spillOverflowOutput(redactLocalText(result.error ?? 'codemode execution failed', extraSecrets), maxChars).text,
          ...(result.images.length > 0 ? { images: result.images } : {}),
        };
      }
      return {
        ok: true,
        output: output || '(no output)',
        ...(result.images.length > 0 ? { images: result.images } : {}),
        summary: `codemode ok${spilled.spillPath ? ' (spilled)' : ''}`,
      };
    },
  };

  const out: CoreToolDefinition[] = [
    codemodeTool as CoreToolDefinition,
    classifyTool as CoreToolDefinition,
  ];
  if (host.generateImages) {
    out.push(generateImagesTool as CoreToolDefinition);
  }
  return out;
}
