import { drainOwned } from '@goodvibes/judgment/decisions';
import { type JudgmentReadingOptions } from './judgment-authority.js';

export interface RegexAdmissionOptions extends JudgmentReadingOptions {
  readonly operation: string;
  readonly maxPatternChars?: number | undefined;
  readonly maxInputChars?: number | undefined;
  /** Optional execution deadline per operation. Omitted or 0 waits for cancellation. */
  readonly timeoutMs?: number | undefined;
}
export interface RegexMatch {
  readonly captures: readonly (string | undefined)[];
  readonly index: number;
  readonly lastIndex: number;
  readonly groups?: Readonly<Record<string, string | undefined>> | undefined;
  readonly indices?: readonly (readonly [number, number] | undefined)[] | undefined;
}
/** An observation plus an isolated executor, never a native executable RegExp. */
export interface AdmittedRegex extends AsyncDisposable {
  assertCurrent(): void;
  test(input: string, maxInputChars?: number): Promise<boolean>;
  matchingLines(input: string, maxInputChars?: number): Promise<readonly number[]>;
  exec(input: string, lastIndex?: number, maxInputChars?: number): Promise<RegexMatch | null>;
  replace(input: string, replacement: string, maxInputChars?: number): Promise<string>;
  positions(input: string, maxInputChars?: number): Promise<readonly { start: number; end: number }[]>;
}

const ALLOWED_FLAGS = /^[dgimsuvy]*$/;
export class RegexAdmissionError extends Error {
  constructor(operation: string, reason: string) { super(`${operation} regex held: ${reason}`); this.name = 'RegexAdmissionError'; }
}
function limit(value: number | undefined, fallback: number, ceiling: number): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 0 || result > ceiling) throw new Error('Invalid regex mechanical limit');
  return result;
}
function syntax(source: string, flags: string, options: RegexAdmissionOptions): void {
  const maximum = limit(options.maxPatternChars, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  if (source.length > maximum) throw new Error(`${options.operation} regex exceeds ${maximum} characters`);
  if (!ALLOWED_FLAGS.test(flags) || new Set(flags).size !== flags.length) throw new Error(`${options.operation} regex flags are invalid`);
  // Compilation checks grammar only. No operator expression runs on this thread.
  void new RegExp(source, flags);
}

/**
 * Deprecated synchronous compatibility only. Production callers use admitRegex.
 * These legacy vetoes preserve the historical API; they are NOT a safety proof.
 */
export function compileLegacyRegex(source: string, flags: string, options: RegexAdmissionOptions): RegExp {
  const maximum = options.maxPatternChars ?? 512;
  if (source.length > maximum) throw new Error(`${options.operation} regex exceeds ${maximum} characters`);
  if (!ALLOWED_FLAGS.test(flags) || new Set(flags).size !== flags.length) throw new Error(`${options.operation} regex flags are invalid`);
  const checks: readonly [RegExp, string][] = [
    [/(^|[^\\])\\[1-9]/, 'backreferences are not allowed in operator-supplied regular expressions'],
    [/\((?:[^()\\]|\\.)*[+*{][^)]*\)\s*[+*{]/, 'nested quantified groups are not allowed'],
    [/\.\*(?:[^|)]{0,64})\.\*/, 'multiple wildcard repeats in one expression are not allowed'],
  ];
  for (const [pattern, reason] of checks) if (pattern.test(source)) throw new Error(`${options.operation} regex rejected: ${reason}`);
  return new RegExp(source, flags);
}

// One small self-contained program works in Web Workers (including Bun) and
// node:worker_threads. No source interpolation, executable input or asset URL.
const PROGRAM = String.raw`
const advance = (input, index, unicode) => unicode && index + 1 < input.length && input.charCodeAt(index) >= 0xd800 && input.charCodeAt(index) <= 0xdbff && input.charCodeAt(index + 1) >= 0xdc00 && input.charCodeAt(index + 1) <= 0xdfff ? index + 2 : index + 1;
function execute(message) {
  const { source, flags, input, operation, replacement, lastIndex } = message;
  const regex = new RegExp(source, flags);
  regex.lastIndex = lastIndex || 0;
  if (operation === 'test') return regex.test(input);
  if (operation === 'matchingLines') {
    const lines = input.split('\n'), matches = [];
    for (let i = 0; i < lines.length; i++) {
      regex.lastIndex = 0;
      if (regex.test(lines[i])) matches.push(i);
    }
    return matches;
  }
  if (operation === 'exec') {
    const match = regex.exec(input);
    if (!match) return null;
    return { captures: Array.from(match), index: match.index, lastIndex: regex.lastIndex, groups: match.groups, indices: match.indices };
  }
  if (operation === 'positions') {
    const positions = [];
    let match;
    while ((match = regex.exec(input)) !== null) {
      positions.push({ start: match.index, end: match.index + match[0].length });
      if (!regex.global && !regex.sticky) break;
      if (!match[0].length) regex.lastIndex = advance(input, regex.lastIndex, regex.unicode || regex.unicodeSets);
    }
    return positions;
  }
  if (operation !== 'replace') throw Error('unknown operation');
  return input.replace(regex, replacement);
}
function receive(message, send) {
  try { const result = execute(message); send({ id: message.id, result }); }
  catch { send({ id: message.id, error: true }); }
}
`;
interface WorkerPort {
  post(value: unknown): void;
  stop(): void;
  /** Keeps the process alive while an operation is in flight; a no-op where the host has no such call. */
  attach(): void;
  /** Lets the process exit while this worker is idle; a no-op where the host has no such call. */
  detach(): void;
}
interface NodeWorkerPort {
  postMessage(value: unknown): void;
  terminate(): Promise<number>;
  on(event: 'message', listener: (value: unknown) => void): this;
  on(event: 'error' | 'messageerror' | 'exit', listener: () => void): this;
}
interface NodeWorkerModule {
  readonly Worker: new (source: string, options: {
    readonly eval: true;
  }) => NodeWorkerPort;
}
async function createWorker(receive: (value: unknown) => void, failed: () => void): Promise<WorkerPort> {
  if (typeof Worker !== 'undefined') {
    const url = URL.createObjectURL(new Blob([PROGRAM, '\nonmessage = event => receive(event.data, value => postMessage(value));'], { type: 'text/javascript' }));
    try {
      const worker = new Worker(url);
      let stopped = false;
      let notified = false;
      const onFailed = () => {
        if (stopped || notified) return;
        notified = true;
        failed();
      };
      worker.onmessage = event => { if (!stopped) receive(event.data); };
      worker.onerror = onFailed;
      worker.onmessageerror = onFailed;
      // In Bun, a Web Worker that exits cleanly or fails startup can emit 'close' without 'error'.
      worker.addEventListener?.('close', onFailed);
      return {
        post: value => {
          if (stopped) throw new Error('isolated worker stopped');
          worker.postMessage(value);
        },
        stop: () => {
          if (stopped) return;
          stopped = true;
          worker.onmessage = null;
          worker.onerror = null;
          worker.onmessageerror = null;
          worker.removeEventListener?.('close', onFailed);
          URL.revokeObjectURL(url);
          worker.terminate();
        },
        attach: () => { (worker as unknown as { ref?: () => void }).ref?.(); },
        detach: () => { (worker as unknown as { unref?: () => void }).unref?.(); },
      };
    } catch (error) { URL.revokeObjectURL(url); throw error; }
  }
  if (typeof window !== 'undefined' || 'WorkerGlobalScope' in globalThis) throw new Error('Isolated regex workers are unavailable in this browser');
  // Same browser-guarded indirect import convention as transport-core/otel.ts.
  // eslint-disable-next-line @typescript-eslint/no-implied-eval, no-new-func
  const { Worker: NodeWorker } = await (new Function('m', 'return import(m)')('node:worker_threads') as Promise<NodeWorkerModule>);
  const worker = new NodeWorker(PROGRAM + '\nconst { parentPort } = require("node:worker_threads"); parentPort.on("message", message => receive(message, value => parentPort.postMessage(value)));', {
    eval: true,
  });
  let stopped = false;
  let notified = false;
  const onFailed = () => {
    if (stopped || notified) return;
    notified = true;
    failed();
  };
  worker.on('message', value => { if (!stopped) receive(value); });
  worker.on('error', onFailed);
  worker.on('messageerror', onFailed);
  worker.on('exit', onFailed);
  return {
    post: value => {
      if (stopped) throw new Error('isolated worker stopped');
      worker.postMessage(value);
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      void worker.terminate();
    },
    attach: () => { (worker as unknown as { ref?: () => void }).ref?.(); },
    detach: () => { (worker as unknown as { unref?: () => void }).unref?.(); },
  };
}

/** A long-lived isolated tester for many patterns, owned by one long-lived holder (a tool registry, the permission rules). */
export interface SharedRegexTester extends AsyncDisposable {
  test(source: string, input: string, signal?: AbortSignal, flags?: string): Promise<boolean>;
}

/**
 * One isolated worker that tests any number of patterns serially, started on
 * first use and kept for the holder's life. Only one test runs inside the
 * worker at a time; queued tests wait in order. A pattern that runs past
 * `timeoutMs` or is cancelled while active recycles the worker so a spinning
 * regex cannot keep burning CPU, rejects that test alone, and runs remaining
 * queued tests on a fresh worker; a worker crash or unexpected exit rejects
 * pending tests and starts a fresh worker on the next call. Each distinct
 * source and flag set is grammar-checked once on this thread (cached up to
 * 4096 entries) before it is sent. The idle worker detaches (`unref`) so it
 * never keeps the process alive; an active test attaches (`ref`) it while in
 * flight.
 */
export function createSharedRegexTester(options: {
  readonly operation: string; readonly timeoutMs?: number | undefined; readonly maxPatternChars?: number | undefined;
}): SharedRegexTester {
  const operation = options.operation;
  const timeoutMs = limit(options.timeoutMs, 0, Number.MAX_SAFE_INTEGER);
  const maxPatternChars = options.maxPatternChars;
  const MAX_CHECKED_PATTERNS = 4096;
  const checked = new Set<string>();
  let disposed = false, sequence = 0;
  let activeId: number | undefined;
  let generation = 0;
  let pumpingGeneration: number | undefined;
  let worker: Promise<WorkerPort> | undefined;
  let resolvedWorker: WorkerPort | undefined;
  interface PendingSharedTest {
    readonly request: {
      readonly id: number;
      readonly source: string;
      readonly flags: string;
      readonly operation: 'test';
      readonly input: string;
      readonly lastIndex: number;
      readonly replacement: string;
    };
    resolve(value: boolean): void;
    reject(error: Error): void;
    timer?: ReturnType<typeof setTimeout> | undefined;
  }
  const pending = new Map<number, PendingSharedTest>();
  const recycleWorker = () => {
    generation += 1;
    pumpingGeneration = undefined;
    const current = worker;
    const currentResolved = resolvedWorker;
    worker = undefined;
    resolvedWorker = undefined;
    if (currentResolved) {
      currentResolved.detach();
      currentResolved.stop();
    } else {
      void current?.then(port => { port.detach(); port.stop(); }, () => {});
    }
  };
  const reset = (reason: string) => {
    activeId = undefined;
    recycleWorker();
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new RegexAdmissionError(operation, reason)); }
    pending.clear();
  };
  const detachIfIdle = () => {
    if (pending.size === 0 && activeId === undefined && resolvedWorker) {
      resolvedWorker.detach();
    }
  };
  // A failure or exit counts only from the worker that is current: a stopped or
  // replaced worker's late 'exit' must not stop its successor's tests.
  const port = (): Promise<WorkerPort> => {
    if (worker) return worker;
    let created: Promise<WorkerPort>;
    created = createWorker(receive, () => { if (worker === created) reset('isolated worker stopped'); })
      .then(started => {
        if (worker !== created) { started.stop(); throw new Error('isolated worker stopped'); }
        resolvedWorker = started;
        started.detach();
        return started;
      });
    worker = created;
    return created;
  };
  const pump = () => {
    if (disposed || activeId !== undefined || pumpingGeneration === generation) return;
    const next = pending.entries().next();
    if (next.done) {
      detachIfIdle();
      return;
    }
    const [id, item] = next.value;
    const dispatch = (started: WorkerPort, gen: number) => {
      if (disposed || gen !== generation) return;
      if (activeId !== id || !pending.has(id)) {
        if (activeId === undefined) pump();
        return;
      }
      if (timeoutMs > 0) {
        item.timer = setTimeout(() => {
          if (activeId !== id || gen !== generation) return;
          pending.delete(id);
          activeId = undefined;
          recycleWorker();
          item.reject(new RegexAdmissionError(operation, `exceeded its ${timeoutMs} ms deadline`));
          pump();
        }, timeoutMs);
      }
      try {
        started.attach();
        started.post(item.request);
      } catch {
        if (activeId !== id || gen !== generation) return;
        pending.delete(id);
        clearTimeout(item.timer);
        activeId = undefined;
        recycleWorker();
        item.reject(new RegexAdmissionError(operation, 'isolated worker stopped'));
        pump();
      }
    };
    activeId = id;
    const gen = generation;
    if (resolvedWorker) {
      dispatch(resolvedWorker, gen);
      return;
    }
    pumpingGeneration = gen;
    const currentWorker = port();
    void currentWorker.then(
      started => {
        if (pumpingGeneration === gen) pumpingGeneration = undefined;
        dispatch(started, gen);
      },
      () => {
        if (pumpingGeneration === gen) pumpingGeneration = undefined;
        if (gen !== generation) return;
        if (worker === currentWorker) worker = undefined;
        activeId = undefined;
        reset('isolated worker startup is unavailable');
      },
    );
  };
  const receive = (value: unknown) => {
    const response = value as { id?: number; result?: unknown; error?: boolean } | null;
    if (!response || typeof response.id !== 'number' || response.id !== activeId) return;
    const item = pending.get(response.id);
    if (!item) return;
    pending.delete(response.id);
    clearTimeout(item.timer);
    activeId = undefined;
    if (response.error) item.reject(new RegexAdmissionError(operation, 'the pattern could not run'));
    else item.resolve(response.result === true);
    pump();
  };
  return Object.freeze({
    async test(source: string, input: string, signal?: AbortSignal, flags = ''): Promise<boolean> {
      if (disposed) throw new RegexAdmissionError(operation, 'executor is closed');
      signal?.throwIfAborted();
      const key = `${flags}/${source}`;
      if (!checked.has(key)) {
        syntax(source, flags, { operation, maxPatternChars });
        if (checked.size >= MAX_CHECKED_PATTERNS) checked.clear();
        checked.add(key);
      }
      const id = ++sequence;
      return new Promise<boolean>((resolve, reject) => {
        const onAbort = () => {
          const item = pending.get(id);
          if (!item) return;
          const wasActive = activeId === id;
          pending.delete(id);
          clearTimeout(item.timer);
          if (wasActive) {
            activeId = undefined;
            // Recycling the worker guarantees an active spinning regex cannot keep burning CPU after abort.
            recycleWorker();
          } else {
            detachIfIdle();
          }
          item.reject(new RegexAdmissionError(operation, 'cancelled'));
          if (wasActive) pump();
        };
        const entry: PendingSharedTest = {
          request: { id, source, flags, operation: 'test', input, lastIndex: 0, replacement: '' },
          resolve: (value: boolean) => { signal?.removeEventListener('abort', onAbort); resolve(value); },
          reject: (error: Error) => { signal?.removeEventListener('abort', onAbort); reject(error); },
        };
        pending.set(id, entry);
        signal?.addEventListener('abort', onAbort, { once: true });
        pump();
      });
    },
    async [Symbol.asyncDispose]() { disposed = true; reset('executor closed'); },
  });
}

/** No cache: one exact pattern/configuration and one installed/request lifetime. */
export async function admitRegex(source: string, flags: string, options: RegexAdmissionOptions): Promise<AdmittedRegex> {
  const operation = options.operation;
  syntax(source, flags, options);
  const maximum = limit(options.maxInputChars, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  // Execute off-thread until completion or cancellation, under the caller's ownership.
  const callerCurrent = options.assertCurrent;
  const signal = options.signal ?? new AbortController().signal;
  const owner = { signal, assertCurrent: () => {
    signal.throwIfAborted();
    const result: unknown = callerCurrent?.();
    if (result !== undefined) { drainOwned(result); throw new RegexAdmissionError(operation, 'asynchronous owner check'); }
    signal.throwIfAborted();
  } };
  owner.assertCurrent();
  const timeoutMs = limit(options.timeoutMs, 0, Number.MAX_SAFE_INTEGER);
  let retired = false, sequence = 0;
  let activeId: number | undefined;
  let worker: WorkerPort | undefined;
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer?: ReturnType<typeof setTimeout>; request: unknown }>();
  const pump = () => {
    if (retired || activeId !== undefined) return;
    const next = pending.entries().next();
    if (next.done) { worker?.detach(); return; }
    const [id, item] = next.value;
    activeId = id;
    worker?.attach();
    if (timeoutMs > 0) item.timer = setTimeout(stop, timeoutMs);
    try { owner.assertCurrent(); worker!.post(item.request); } catch { stop(); }
  };
  const stop = () => {
    if (retired) return;
    retired = true; activeId = undefined; owner.signal.removeEventListener('abort', stop); worker?.detach(); worker?.stop();
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new RegexAdmissionError(operation, 'executor retired, cancelled or exceeded its deadline')); }
    pending.clear();
  };
  owner.signal.addEventListener('abort', stop, { once: true });
  if (owner.signal.aborted) stop();
  try {
    worker = await createWorker(value => {
      try {
        owner.assertCurrent();
        if (!value || typeof value !== 'object') { stop(); return; }
        const response = value as { id: number; result?: unknown; error?: boolean };
        const item = pending.get(response.id);
        if (!item || response.id !== activeId || response.error) { stop(); return; }
        pending.delete(response.id); clearTimeout(item.timer); item.resolve(response.result);
        activeId = undefined; pump();
      } catch { stop(); }
    }, stop);
  } catch (error) {
    stop();
    if (owner.signal.aborted) throw owner.signal.reason;
    if (error instanceof RegexAdmissionError) throw error;
    throw new RegexAdmissionError(operation, 'isolated worker startup is unavailable');
  }
  try {
    worker.detach();
    owner.assertCurrent();
    if (retired) throw new RegexAdmissionError(operation, 'executor retired');
  } catch (error) {
    worker.stop();
    stop();
    throw error;
  }
  let yieldAt = performance.now() + 4;
  const call = async <T>(kind: string, input: string, lastIndex = 0, replacement = '', inputLimit = maximum): Promise<T> => {
    // A bad argument is that call's own mistake: it is refused here, before the
    // executor is involved, so a caller that handles the refusal (an oversize
    // file in a search over many) can keep using the same admitted expression.
    // Only an executor failure, a deadline or a change of owner retires it.
    const bound = limit(inputLimit, maximum, maximum);
    if (input.length > bound) throw new RegexAdmissionError(operation, `input exceeds ${bound} characters`);
    if (!Number.isSafeInteger(lastIndex) || lastIndex < 0) throw new RegexAdmissionError(operation, 'invalid operation input');
    try {
      // Worker replies can continuously replenish the message/microtask queue
      // during a line-by-line search. Give input and timers a turn as well.
      if (performance.now() >= yieldAt) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        yieldAt = performance.now() + 4;
      }
      owner.assertCurrent();
      if (retired) throw new RegexAdmissionError(operation, 'executor is unavailable');
      const id = ++sequence;
      const result = await new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: value => resolve(value as T), reject, request: { id, source, flags, operation: kind, input, lastIndex, replacement } });
        pump();
      });
      owner.assertCurrent();
      if (retired) throw new RegexAdmissionError(operation, 'executor retired');
      return result;
    } catch (error) { stop(); throw error; }
  };
  return Object.freeze({
    assertCurrent: () => { owner.assertCurrent(); if (retired) throw new RegexAdmissionError(operation, 'executor retired'); },
    test: (input: string, cap?: number) => call<boolean>('test', input, 0, '', cap),
    matchingLines: (input: string, cap?: number) => call<readonly number[]>('matchingLines', input, 0, '', cap),
    exec: (input: string, lastIndex = 0, cap?: number) => call<RegexMatch | null>('exec', input, lastIndex, '', cap),
    replace: (input: string, replacement: string, cap?: number) => call<string>('replace', input, 0, replacement, cap),
    positions: (input: string, cap?: number) => call<readonly { start: number; end: number }[]>('positions', input, 0, '', cap),
    [Symbol.asyncDispose]: async () => { stop(); },
  });
}
