import { existsSync } from 'node:fs';
import { z } from 'zod';
import { firstChars } from '@goodvibes/contracts';
import { CALL_LIMIT_MS, mapLimit, withCallLimit } from '@goodvibes/judgment';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { fromScriptValue, toScriptValue } from '@goodvibes/redaction';
import { endThread } from '@goodvibes/sandbox';
import { codemodeClassifyBattery, isAboutOneQuestion, UNSURE, whyNoAnswer } from '../batteries.ts';
import { ChatMemoryHere, type ChatMemory } from '../chat-memory.ts';
import { toolFailureText } from '../exec-format.ts';
import type { CoreToolDefinition, ToolExecutionContext, ToolFile, ToolRegistry } from '../index.ts';
import { getToolJsonSchema } from '../index.ts';
import { ScriptCalls, type ScriptCall } from '../script-calls.ts';
import { ScriptClock } from '../script-clock.ts';
import { askScriptThread, QUICK_CHARS } from '../script-thread.ts';
import { keepScriptFiles } from '../tool-files.ts';
import { readToolInput } from '../tool-input.ts';
import { giveBackThread, takeThread } from '../thread-pool.ts';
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
  CODEMODE_INTERRUPT_BYTES,
  CODEMODE_INTERRUPT_RUNNING,
  CODEMODE_INTERRUPT_TIMEOUT,
  CODEMODE_JOBS_PER_POLL,
  executeCodemodeInQuickJS,
  type CodemodeDeterministicOptions,
  type CodemodeExecutionResult,
  type CodemodeToolCaller,
  type CodemodeToolDescriptor,
} from './sandbox-worker.ts';
import { StoredValues } from './stored-values.ts';
import { transpileCodemodeTypeScript } from './transpile.ts';

export { transpileCodemodeTypeScript };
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
 * QuickJS-WASM `codemode` tool + nested `codemode_classify` / `codemode_generate_images` tools.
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
/** A script is ended in its own thread when its time is up. When the thread hasn't done that after so much longer, it is stuck. */
const STUCK_AFTER_MS = 250;
const MAX_CLASSIFY_PROMPT_CHARS = 16_384;
const MAX_CLASSIFY_LABEL_CHARS = 256;
/** The decision model is asked about so many labels at once. */
const LABELS_AT_ONCE = 8;

const BUNDLED_CODEMODE_WORKER_PATH = '/$bunfs/root/packages/tools-core/src/codemode/sandbox-worker.js';
const BUNDLED_TRANSPILE_WORKER = '/$bunfs/root/packages/tools-core/src/codemode/transpile-worker-entry.js';

function resolveCodemodeWorkerSpecifier(): string | undefined {
  const inBunfs = import.meta.url.includes('/$bunfs/') || import.meta.url.includes('/~BUN/');
  if (inBunfs) {
    return existsSync(BUNDLED_CODEMODE_WORKER_PATH) ? BUNDLED_CODEMODE_WORKER_PATH : undefined;
  }
  return new URL('./sandbox-worker.ts', import.meta.url).href;
}

/** Throws when the script may not run, and when `signal` ends it. */
async function transpile(source: string, signal: AbortSignal): Promise<string> {
  if (source.length <= QUICK_CHARS) return transpileCodemodeTypeScript(source);
  const worker = import.meta.url.includes('/$bunfs/') && existsSync(BUNDLED_TRANSPILE_WORKER)
    ? BUNDLED_TRANSPILE_WORKER
    : new URL('./transpile-worker-entry.ts', import.meta.url);
  return askScriptThread<string>(worker, source, signal);
}

export interface CodemodeOptions {
  readonly code: string;
  readonly toolDescriptors: readonly CodemodeToolDescriptor[];
  readonly initialStore?: Readonly<Record<string, unknown>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxMemoryMb?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly callTool: CodemodeToolCaller;
  /** Gets what the script prints, in order and while it runs. The script goes on no faster than what this returns, but for a few MB. */
  readonly onPrinted?: ((text: string) => Promise<void> | void) | undefined;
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
}

export interface CodemodeSandboxResult extends CodemodeExecutionResult {
  readonly runId?: string | undefined;
  readonly replayedSteps?: number | undefined;
  readonly liveSteps?: number | undefined;
  readonly diverged?: boolean | undefined;
}

const FAILED = { ok: false, images: [], storeUpdates: {} } as const;

/** What the agent is told of a run that was cut off. */
export const goOnWithRun = (runId: string): string => (
  `To go on with that script, run the same code again with replay_run_id "${runId}". The calls that were over are not made again, but one that was cut off is.`);

/**
 * Run transpiled JS in an isolated Worker thread backed by `SharedArrayBuffer` Atomics interrupt
 * (falling back cleanly to current-thread QuickJS-WASM when running inside compiled `/$bunfs/` binaries).
 * When `journal` is provided, records tool calls and supports deterministic crash replay.
 */
export async function runCodemodeSandbox(options: CodemodeOptions): Promise<CodemodeSandboxResult> {
  const signal = options.signal ?? new AbortController().signal;
  let jsCode = '';
  try {
    jsCode = await transpile(options.code, signal);
  } catch (err) {
    if (!signal.aborted) throw err;
  }
  const timeoutMs = Math.max(50, options.timeoutMs ?? DEFAULT_CODEMODE_TIMEOUT_MS);
  const maxMemoryMb = options.maxMemoryMb ?? DEFAULT_CODEMODE_MAX_MEMORY_MB;
  const initialStore = options.initialStore ?? {};

  if (signal.aborted) {
    return { ...FAILED, error: 'codemode execution aborted', aborted: true };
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
      liveCallTool: options.callTool,
      signal,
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
        // The agent reads at once how it goes on.
        : rawResult.timedOut ? 'suspended' : 'failed';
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
    const interruptBuf = new SharedArrayBuffer(CODEMODE_INTERRUPT_BYTES);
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
        onWaiting: replayController?.scriptWaits,
        onPrinted: (text) => void options.onPrinted?.(text),
      });
      return await finalizeWithJournal(raw);
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  const interruptBuf = new SharedArrayBuffer(CODEMODE_INTERRUPT_BYTES);
  const interruptView = new Int32Array(interruptBuf);
  Atomics.store(interruptView, 0, CODEMODE_INTERRUPT_RUNNING);

  const workerResult = await new Promise<CodemodeExecutionResult>((resolve) => {
    const worker = takeThread(workerSpecifier);
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    /** Runs from when the script begins. */
    let hardLimit: ScriptClock | undefined;

    const finish = (result: CodemodeExecutionResult, isThreadDone = false): void => {
      if (settled) return;
      settled = true;
      hardLimit?.stop();
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer);
        graceTimer = undefined;
      }
      options.signal?.removeEventListener('abort', onAbort);
      if (isThreadDone) giveBackThread(worker);
      else void endThread(worker);
      resolve(result);
    };

    const forceStop = (code: number, message: string, timedOut: boolean, aborted: boolean): void => {
      Atomics.store(interruptView, 0, code);
      // Grace period for clean QuickJS interrupt before forced worker termination
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      graceTimer = setTimeout(() => {
        graceTimer = undefined;
        // Nobody can say any more whether it has stored something.
        finish({
          ...FAILED,
          hasStoreLost: true,
          error: message,
          ...(timedOut ? { timedOut: true } : {}),
          ...(aborted ? { aborted: true } : {}),
        });
      }, 150);
      if (typeof graceTimer.unref === 'function') graceTimer.unref();
    };

    const onAbort = (): void => {
      forceStop(CODEMODE_INTERRUPT_ABORTED, 'codemode execution aborted', false, true);
    };
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });

    worker.onerror = (ev) => {
      finish({ ...FAILED, error: `codemode worker error: ${ev.message || 'unknown error'}` });
    };

    worker.onmessageerror = () => {
      finish({ ...FAILED, error: 'codemode worker message deserialization error' });
    };

    worker.onmessage = (ev: MessageEvent) => {
      const msg = fromScriptValue(ev.data) as
        | { type: 'begun' }
        | { type: 'printed'; text: string }
        | { type: 'waiting'; answersTaken: number }
        | { type: 'done'; result: CodemodeExecutionResult }
        | { type: 'time-up'; ranMs: number }
        | { type: 'tool-call'; callId: number; name: string; args: Record<string, unknown>; ranMs: number; size: number };

      if (msg.type === 'begun') {
        if (settled) return;
        hardLimit = new ScriptClock(timeoutMs + STUCK_AFTER_MS, () => {
          forceStop(CODEMODE_INTERRUPT_TIMEOUT, `codemode execution timed out after ${timeoutMs}ms`, true, false);
        });
        return;
      }
      if (msg.type === 'printed') {
        if (settled) return;
        void Promise.resolve(options.onPrinted?.(msg.text)).finally(() => {
          Atomics.sub(interruptView, 1, msg.text.length);
          Atomics.notify(interruptView, 1);
        });
        return;
      }
      if (msg.type === 'done') {
        finish(msg.result, true);
        return;
      }
      if (msg.type === 'waiting') {
        replayController?.scriptWaits(msg.answersTaken);
        return;
      }
      if (msg.type === 'time-up') {
        const leftMs = hardLimit ? hardLimit.hasRun(msg.ranMs) - STUCK_AFTER_MS : 0;
        if (leftMs > 0) Atomics.store(interruptView, 3, Math.min(Math.ceil(leftMs), 2 ** 31 - 1));
        else Atomics.compareExchange(interruptView, 0, CODEMODE_INTERRUPT_RUNNING, CODEMODE_INTERRUPT_TIMEOUT);
        return;
      }
      if (msg.type === 'tool-call') {
        if (settled) return;
        hardLimit?.callStarted(msg.ranMs);
        // At once: its number in the journal is its place in the order in which the script makes its calls.
        void (async () => effectiveCallTool(msg.name, msg.args))()
          .then(
            (value) => {
              if (settled) return;
              try {
                worker.postMessage({ type: 'tool-result', callId: msg.callId, ok: true, value: toScriptValue(value) });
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
            Atomics.sub(interruptView, 2, msg.size);
            Atomics.notify(interruptView, 2);
            hardLimit?.callEnded();
          });
      }
    };

    try {
      worker.postMessage({
        type: 'run',
        jsCode,
        toolDescriptors: options.toolDescriptors,
        initialStore: toScriptValue(initialStore),
        timeoutMs,
        maxMemoryMb,
        interruptBuf,
        isReplay: replayController?.isReplay === true,
        ...(options.deterministic ? { deterministic: options.deterministic } : {}),
      });
    } catch (postErr) {
      finish({ ...FAILED, error: `codemode worker dispatch failed: ${postErr instanceof Error ? postErr.message : String(postErr)}` });
    }
  });
  return finalizeWithJournal(workerResult);
}

/** A picture an agent wants to have made. */
export interface ImageWish {
  readonly prompt: string;
  readonly providerId?: string | undefined;
  readonly modelId?: string | undefined;
  readonly size?: string | undefined;
  readonly aspectRatio?: string | undefined;
}

export interface MadeImages {
  /** The model that made them, as `provider/model`. */
  readonly model: string;
  readonly files: readonly ToolFile[];
  /** What was wished for and the provider doesn't take. */
  readonly without: readonly string[];
}

export interface CodemodeHostOptions {
  readonly registry: ToolRegistry;
  readonly settings?: CodemodeSettings | undefined;
  readonly journal?: CodemodeJournalPort | undefined;
  /** Has what the scripts store. */
  readonly memory?: ChatMemory | undefined;
  readonly invokeTool?: ((name: string, args: Record<string, unknown>, ctx: ToolExecutionContext, call: ScriptCall) => Promise<unknown>) | undefined;
  readonly generateImages?: ((wish: ImageWish, ctx: ToolExecutionContext) => Promise<MadeImages>) | undefined;
}

/**
 * Create `codemode`, `codemode_classify`, and `codemode_generate_images` core tools.
 */
export function createCodemodeTools(host: CodemodeHostOptions): CoreToolDefinition[] {
  const storedValues = new StoredValues(host.memory ?? new ChatMemoryHere());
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
      const { prompt, labels } = input;
      /** By the words of the prompt, without a decision model or when it gives no answer. */
      const byWords = (problem?: string) => {
        const words = prompt.toLowerCase();
        const hit = labels.find((label) => words.includes(label.toLowerCase())) ?? labels[0]!;
        return {
          ok: true,
          output: JSON.stringify({ label: hit, method: 'lexical-fallback', ...(problem ? { problem } : {}) }),
          summary: hit,
        };
      };
      const port = ctx.judgmentPort;
      if (!port) return byWords();
      const unanswered: unknown[] = [];
      try {
        const matches = await mapLimit(labels, LABELS_AT_ONCE, async (label) => {
          try {
            const { readings } = await withCallLimit(port, CALL_LIMIT_MS, ctx.signal, (signal) =>
              codemodeClassifyBattery.run(port, { prompt, label }, { site: 'tools-core.codemode.classify', signal }));
            return { label, probability: readings.matches.probability };
          } catch (err) {
            if (!isAboutOneQuestion(err)) throw err;
            unanswered.push(err);
            return { label, probability: UNSURE };
          }
        });
        if (unanswered.length === labels.length) throw unanswered[0];
        const best = matches.reduce((a, b) => (b.probability > a.probability ? b : a));
        return {
          ok: true,
          output: JSON.stringify({
            ...best,
            ...(unanswered.length > 0 ? { problem: `The decision model could not judge ${unanswered.length} of the ${labels.length} labels.` } : {}),
          }),
          summary: best.label,
        };
      } catch (err) {
        if (ctx.signal?.aborted) return { ok: false, output: '', error: 'codemode_classify aborted' };
        return byWords(`The decision model did not choose the label, so the words of the prompt did${whyNoAnswer(err)}`);
      }
    },
  };

  const generateImagesTool: CoreToolDefinition<ImageWish> = {
    name: 'codemode_generate_images',
    riskClass: 'network',
    description: 'Makes a picture from a description with a provider the user has connected. The user sees it in the chat; the answer names the file, which a command can copy to where it belongs. In a codemode script: await models.generateImages(prompt, { aspectRatio, size, providerId, modelId }).',
    inputSchema: z.object({
      prompt: z.string().min(1),
      providerId: z.string().optional().describe('Only when the user wants a certain provider'),
      modelId: z.string().optional().describe('Only when the user wants a certain model'),
      size: z.string().optional().describe('As the provider names it, e.g. 1536x1024 or 2K'),
      aspectRatio: z.string().optional().describe('e.g. 16:9'),
    }),
    describeActivity(input) {
      return { label: `Generating image: ${firstChars(input.prompt, 48)}` };
    },
    async execute(input, ctx) {
      if (!host.generateImages) {
        return { ok: false, output: '', error: 'Image generation backend is not configured.' };
      }
      if (ctx.signal.aborted) {
        return { ok: false, output: '', error: 'codemode_generate_images aborted' };
      }
      let onAbort: (() => void) | undefined;
      try {
        const abortPromise = new Promise<never>((_resolve, reject) => {
          onAbort = (): void => {
            reject(new Error('codemode_generate_images aborted'));
          };
          ctx.signal.addEventListener('abort', onAbort, { once: true });
        });
        const { model, files, without } = await Promise.race([host.generateImages(input, ctx), abortPromise]);
        if (ctx.signal.aborted) {
          return { ok: false, output: '', error: 'codemode_generate_images aborted' };
        }
        const output = JSON.stringify({
          model,
          images: files.map(({ name, path, mimeType }) => ({ path: path ?? name, mimeType })),
          ...(without.length > 0 ? { note: `The provider does not take this, so the picture was made without it: ${without.join(', ')}` } : {}),
        });
        ctx.exposure?.record(ctx.sessionId, 'image-gen', model);
        ctx.taintLedger?.recordRead(ctx.sessionId, 'image-gen', model, output);
        const given = {
          files,
          images: files.flatMap(({ name, path, mimeType, dataBase64 }) => (dataBase64 === undefined || mimeType === 'image/svg+xml' ? [] : [{ mimeType, dataBase64, path: path ?? name }])),
        };
        ctx.passFiles?.(given);
        return { ok: true, output, ...given, summary: model };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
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
    description: 'Execute TypeScript/JavaScript orchestration code inside an isolated QuickJS-WASM sandbox with access to workspace tools, BM25 searchTools, and branch-scoped KV store. Of the tools called at once (Promise.all), those that only read and changes of different files run side by side. Commands and all others run one after the other, in the order of the calls. An answer that is JSON comes as an object, every other one as text; tools.NAME.text(args) always gives the text, as in `await tools.exec.text({ command })`.',
    inputSchema: z.object({
      code: z.string().min(1).describe('TypeScript/JavaScript body executed inside async QuickJS sandbox (no imports/exports). Whole numbers above 2^53 from tools are BigInts; pass them the same way (123n)'),
      timeout_ms: z.number().int().positive().optional().describe('Execution timeout in ms, not counting the time while a tool it called works or waits for approval (clamped to [1000, settings.timeoutMs])'),
      max_output_tokens: z.number().int().positive().optional().describe('Output token budget (clamped to [500, settings.maxOutputTokens])'),
      replay_run_id: z.string().optional().describe('Only to go on with a run that was cut off, with the same code: its run ID (cm_...), which you were told then. The calls that were over give the same answers and are not made again, but one that was cut off is. Omit for a new run.'),
    }),
    describeActivity(input) {
      const firstLine = firstChars(input.code.trim().split('\n', 1)[0] ?? 'script', 60);
      return { label: `Codemode: ${firstLine}` };
    },
    async execute(input, ctx) {
      if (host.settings?.enabled === false) {
        return { ok: false, output: '', error: 'codemode is disabled by settings.' };
      }
      // Some models fill optional fields with "" or "new"; only a journal run ID asks for a replay.
      const replayRunId = input.replay_run_id?.trim().startsWith('cm_') ? input.replay_run_id.trim() : undefined;
      const effectiveTimeout = Math.max(1_000, Math.min(maxTimeoutMs, input.timeout_ms ?? maxTimeoutMs));
      const effectiveMaxTokens = Math.max(500, Math.min(maxOutputTokensDefault, input.max_output_tokens ?? maxOutputTokensDefault));
      const maxChars = Math.max(2_000, effectiveMaxTokens * 4);

      const descriptors: CodemodeToolDescriptor[] = host.registry
        .list(ctx.sessionId)
        .filter((t) => t.name !== 'codemode' && t.name !== 'codemode_classify' && t.name !== 'codemode_generate_images')
        .map((t) => ({
          name: t.name,
          description: t.description,
          schema: getToolJsonSchema(t),
          ...(t.exposure ? { exposure: t.exposure } : {}),
        }));

      const localAbort = new AbortController();
      const onParentAbort = (): void => {
        localAbort.abort(ctx.signal.reason ?? new Error('codemode execution aborted'));
      };
      if (ctx.signal.aborted) {
        onParentAbort();
      } else {
        ctx.signal.addEventListener('abort', onParentAbort, { once: true });
      }
      const brought = keepScriptFiles(ctx);
      const calls = new ScriptCalls(ctx.workspaceRoot, localAbort.signal);

      const callTool: CodemodeToolCaller = (name, args) => {
        const subCtx: ToolExecutionContext = { ...ctx, signal: localAbort.signal, passFiles: brought.nextCall(), confirmedByUser: undefined };
        return calls.run(async (call) => {
          if (name === 'codemode') throw new Error('Recursive codemode invocation is forbidden.');
          if (host.invokeTool) return host.invokeTool(name, args, subCtx, call);
          const tool = host.registry.get(name, ctx.sessionId);
          if (!tool) throw new Error(`Unknown tool "${name}"`);
          const input = readToolInput(tool.inputSchema, args);
          await call.begin(tool, () => tool.describeActivity(input, ctx));
          const res = await tool.execute(input, subCtx);
          if (!res.ok) throw new Error(toolFailureText(name, res));
          return res.output;
        });
      };

      const all = host.registry.longAnswer(maxChars, ctx.sessionId);
      const shownOutput = async (): Promise<string> => (await all.finish()).replace(/\n$/, '');
      let result: CodemodeSandboxResult;
      try {
        result = await runCodemodeSandbox({
          code: input.code,
          toolDescriptors: descriptors,
          initialStore: storedValues.of(ctx.sessionId),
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
          } : {}),
          callTool,
          onPrinted: (text) => all.add(text),
        });
      } catch (err) {
        return { ok: false, output: await shownOutput(), error: err instanceof Error ? err.message : String(err) };
      } finally {
        ctx.signal.removeEventListener('abort', onParentAbort);
        if (!localAbort.signal.aborted) {
          localAbort.abort(new Error('codemode execution completed'));
        }
      }

      const notes = (result.missingOutput ?? []).map((what) => `[Not all of the output is here: ${what}.]`);
      notes.push(...(result.leftOut ?? []).map((what) => `[${what}]`));
      const { said: failures, count: failed } = result.unnoticed ?? { said: [], count: 0 };
      notes.push(...failures.map((what) => `[This failed without the script noticing, as nothing awaited it: ${what}]`));
      if (failed > failures.length) notes.push(`[${failed - failures.length} more failed in the same way.]`);
      if (result.ok) {
        try {
          for (const key of storedValues.add(ctx.sessionId, result.storeUpdates)) notes.push(`[store("${key}") was not kept: the store is full.]`);
        } catch (err) {
          notes.push(`[What this script stored was not kept: ${err instanceof Error ? err.message : String(err)}]`);
        }
      } else if (result.hasStoreLost || Object.keys(result.storeUpdates).length > 0) {
        notes.push('[What this script stored was not kept, because it failed or was stopped.]');
      }

      if (result.returnValue !== undefined) {
        const returned = typeof result.returnValue === 'string' ? result.returnValue : JSON.stringify(result.returnValue, null, 2);
        void all.add(all.isEmpty ? returned : `\n${returned}`);
      }
      const output = [await shownOutput(), ...notes].filter(Boolean).join('\n\n');
      const { files, images: imagesOfCalls } = brought.kept();
      const images = [...result.images, ...imagesOfCalls];
      const given = {
        ...(images.length > 0 ? { images } : {}),
        ...(files.length > 0 ? { files } : {}),
      };

      const hasCalls = (result.replayedSteps ?? 0) + (result.liveSteps ?? 0) > 0;
      const goesOnWith = !result.timedOut && !result.aborted ? undefined : hasCalls ? result.runId : replayRunId;
      // Of two runs, the newer one has the answers of both. One that the script didn't fit is still there for the right one.
      const ended = new Set([result.runId, result.diverged ? undefined : replayRunId]);
      try {
        for (const runId of ended) if (runId && runId !== goesOnWith) await host.journal?.deleteCodemodeRun(runId, ctx.sessionId);
      } catch {
        // They are deleted at the next start of GoodVibes.
      }

      if (!result.ok) {
        const error = await host.registry.answerForModel(result.error ?? 'codemode execution failed', maxChars, ctx.sessionId);
        const howToGoOn = goesOnWith && goOnWithRun(goesOnWith);
        return {
          ok: false,
          output,
          error: howToGoOn ? `${error}. ${howToGoOn}` : error,
          ...given,
          ...(howToGoOn ? { howToGoOn } : {}),
        };
      }
      return {
        ok: true,
        output: output || '(no output)',
        ...given,
        summary: failed > 0 ? `codemode ok, but it missed ${failed === 1 ? 'a failure' : `${failed} failures`}` : 'codemode ok',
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
