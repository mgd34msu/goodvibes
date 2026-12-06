import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import type { BrowserContext, Page } from 'playwright-core';
import { types as nodeTypes } from 'node:util';
import { captureOwnedJson } from '../gate/judgment-input.js';
import { inheritedEnvWithoutCredentials } from '../tools/exec/credential-env.js';
import { OwnedScope } from '../utils/owned-work.js';

/**
 * Talks to the Node-hosted browser process.
 *
 * The objects handed back here are shaped like the Playwright objects the
 * engine already uses, so every operation, snapshots, refs, clicks, frames,
 * runs unchanged whether the browser was launched in this process or attached
 * to through the host. There is no second implementation of how the browser is
 * driven, only a second way of reaching it.
 */

interface PendingCall {
  readonly child: ChildProcessWithoutNullStreams;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

interface HostLifetime {
  readonly child: ChildProcessWithoutNullStreams;
  /** Child close, including its owned stdio, rather than just a kill request. */
  readonly drained: Promise<void>;
  exited: boolean;
  closed: boolean;
  stopping: Promise<void> | null;
  startup: { readonly finish: (ready: boolean) => void } | null;
  startupError: string | null;
  /** Set once this host came up and became the client's helper; only its loss means the browser is gone. */
  published: boolean;
}

export class BrowserHostError extends Error {
  constructor(message: string, readonly fix: string | null = null, readonly timedOut = false) {
    super(message);
    this.name = 'BrowserHostError';
  }
}

/** Node runtimes to try, most specific first. */
function nodeCandidates(): readonly string[] {
  const candidates: string[] = [];
  if (process.execPath.toLowerCase().endsWith('node')) candidates.push(process.execPath);
  candidates.push('node');
  return [...new Set(candidates)];
}

/**
 * Where the host script is, for an ordinary install of this package.
 *
 * The first candidate is the compiled output's own directory, which is where
 * the build stages the script for anyone consuming the published package. The
 * second is the source tree, so the suite and a dev-linked checkout find it
 * without a build. A product that compiles this module into a single-file
 * executable stages the script itself and passes `scriptPath` instead, there
 * is nowhere for this function to look inside a binary.
 */
export function browserHostScriptPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, 'browser-host.mjs'),
    join(here, '..', '..', '..', 'src', 'platform', 'browser', 'browser-host.mjs'),
  ];
  return candidates.find((path) => existsSync(path)) ?? candidates[0]!;
}

/** Default upper bound on one stdout JSON-RPC frame from the browser host helper. */
export const DEFAULT_MAX_HOST_FRAME_CHARS = 32 * 1024 * 1024;

export interface BrowserHostOptions {
  /** An explicit host-script location, for a build that stages it elsewhere. */
  readonly scriptPath?: string | undefined;
  /**
   * What to tell someone whose host script is missing, phrased for how this
   * build was installed. The platform ships no installer, so the product says it.
   */
  readonly missingScriptFix?: string | undefined;
  /** Upper bound on one stdout frame from the helper process. Defaults to {@link DEFAULT_MAX_HOST_FRAME_CHARS}. */
  readonly maxFrameChars?: number | undefined;
}

export class BrowserHostClient {
  readonly #work = new OwnedScope('browser host client');
  readonly #hosts = new Map<ChildProcessWithoutNullStreams, HostLifetime>();
  #starting: Promise<void> | null = null;
  #closing: Promise<void> | null = null;
  #gone = false;
  readonly #goneListeners = new Set<() => void>();
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly pending = new Map<number, PendingCall>();
  private nextId = 1;
  private readonly options: BrowserHostOptions;
  private readonly maxFrameChars: number;

  constructor(options: BrowserHostOptions = {}) {
    const maxFrameChars = options.maxFrameChars ?? DEFAULT_MAX_HOST_FRAME_CHARS;
    if (!Number.isSafeInteger(maxFrameChars) || maxFrameChars <= 0) {
      throw new RangeError('BrowserHostClient maxFrameChars must be a positive safe integer');
    }
    this.maxFrameChars = maxFrameChars;
    this.options = Object.freeze({
      scriptPath: options.scriptPath,
      missingScriptFix: options.missingScriptFix,
      maxFrameChars,
    });
  }

  start(): Promise<void> {
    if (this.#closing) return Promise.reject(this.closedError());
    if (this.child) return Promise.resolve();
    if (this.#starting) return this.#starting;
    // The startup reservation precedes filesystem/spawn callbacks and can be
    // joined even when close reenters before the child has been created.
    const starting = this.#work.run('start owned', () => Promise.resolve().then(() => this.startOwned()));
    this.#starting = starting;
    const clear = (): void => { if (this.#starting === starting) this.#starting = null; };
    void starting.then(clear, clear);
    return starting;
  }

  /**
   * True once the browser this helper was attached to is unreachable: the
   * helper process exited, or it reported that the browser disconnected. Never
   * true again to false, a restarted helper is not attached to anything.
   */
  get gone(): boolean {
    return this.#gone;
  }

  /**
   * Who decides each request and WebSocket the attached browser makes once the
   * host's guard is installed (`guard`). With no decider every held request is
   * aborted: an attached browser never sends one unchecked.
   */
  onGuardedRequest(decider: (event: HostGuardEvent) => Promise<HostGuardDecision>): void {
    this.#guardDecider = decider;
  }

  #guardDecider: ((event: HostGuardEvent) => Promise<HostGuardDecision>) | null = null;

  private answerGuardEvent(event: HostGuardEvent): void {
    const decider = this.#guardDecider;
    const decided = decider ? decider(event).catch((): HostGuardDecision => ({ verdict: 'abort' })) : Promise.resolve<HostGuardDecision>({ verdict: 'abort' });
    void decided.then((decision) => this.call('decide', { requestId: event.requestId, ...decision })).catch(() => { /* the host aborts an unanswered request itself */ });
  }

  /** Called once, when the helper or its browser goes away. Fires at once if it already has. */
  onGone(listener: () => void): () => void {
    if (this.#gone) {
      queueMicrotask(listener);
      return () => undefined;
    }
    this.#goneListeners.add(listener);
    return () => { this.#goneListeners.delete(listener); };
  }

  private noteGone(): void {
    if (this.#gone) return;
    this.#gone = true;
    const listeners = [...this.#goneListeners];
    this.#goneListeners.clear();
    for (const listener of listeners) {
      try { listener(); } catch { /* One observer failing must not hide the loss from the rest. */ }
    }
  }

  private closedError(): BrowserHostError {
    return new BrowserHostError('The browser host is closing.', 'Attach again using a new browser connection.');
  }

  private async startOwned(): Promise<void> {
    if (this.#closing) throw this.closedError();
    // Restart after an unexpected transport failure still owns the old child.
    // Do not overlap it with a successor or ignore a failed process retirement.
    for (const host of this.#hosts.values()) await this.closeHost(host);
    if (this.#closing) throw this.closedError();
    const script = this.options.scriptPath ?? browserHostScriptPath();
    if (!existsSync(script)) {
      throw new BrowserHostError(
        `The browser host script is missing (${script}).`,
        this.options.missingScriptFix ?? 'Reinstall this build so its files are complete.',
      );
    }
    let lastError = '';
    for (const runtime of nodeCandidates()) {
      if (this.#closing) throw this.closedError();
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(runtime, [script], { stdio: ['pipe', 'pipe', 'pipe'], env: inheritedEnvWithoutCredentials() });
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        continue;
      }
      const host = this.observeHostLifetime(child);
      const started = await this.waitForReady(host);
      if (started && !host.exited && !host.stopping && !this.#closing) {
        this.child = child;
        host.published = true;
        return;
      }
      lastError = host.startupError ?? `${runtime} did not start the browser host`;
      // Never start a successor while an unsuccessful attempt still owns a
      // live process or stdio. A failed retirement is itself a hard failure.
      await this.closeHost(host);
      if (this.#closing) throw this.closedError();
    }
    throw new BrowserHostError(
      `Could not start the browser host: ${lastError}`,
      'Attaching to an already-open browser needs real Node on PATH, the shim Bun provides is not enough. Install Node, or use action:"launch", which needs no Node and opens a visible window with a saved profile you can sign into once.',
    );
  }

  private waitForReady(host: HostLifetime): Promise<boolean> {
    if (host.exited || host.stopping || this.#closing) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        host.startup = null;
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), 10_000);
      host.startup = { finish };
    });
  }

  private retireHost(child: ChildProcessWithoutNullStreams): void {
    if (this.child === child) this.child = null;
  }

  private settleRetiredHost(child: ChildProcessWithoutNullStreams): void {
    this.retireHost(child);
    for (const [id, call] of this.pending) {
      if (call.child !== child) continue;
      this.pending.delete(id);
      call.reject(new BrowserHostError('The browser host stopped before the operation completed.', 'Attach again.'));
    }
  }

  private terminateHost(child: ChildProcessWithoutNullStreams): void {
    const host = this.observeHostLifetime(child);
    void this.closeHost(host).catch(() => { /* close() retains and reports an undrained host. */ });
  }

  private observeHostLifetime(child: ChildProcessWithoutNullStreams): HostLifetime {
    const existing = this.#hosts.get(child);
    if (existing) return existing;
    let drained!: () => void;
    const host: HostLifetime = {
      child, drained: new Promise<void>(resolve => { drained = resolve; }),
      exited: false, closed: false, stopping: null, startup: null, startupError: null, published: false,
    };
    this.#hosts.set(child, host);
    // One parser owns hello and every response; stderr must also be consumed
    // so a noisy dependency cannot block the helper on a full pipe. One decoder
    // for the whole stream: a character split across two pipe chunks is
    // decoded once both halves have arrived.
    let buffer = '';
    let overflowed = false;
    const maxFrameChars = this.maxFrameChars;
    const decoder = new StringDecoder('utf8');
    const failOverflow = (): void => {
      if (overflowed) return;
      overflowed = true;
      buffer = '';
      child.stdout.removeListener('data', data);
      host.startupError ??= `browser host output frame exceeded ${maxFrameChars} characters`;
      host.startup?.finish(false);
      this.retireHost(child);
      for (const [id, call] of this.pending) {
        if (call.child !== child) continue;
        this.pending.delete(id);
        call.reject(new BrowserHostError(
          `The browser host sent an oversized frame (exceeded ${maxFrameChars} characters).`,
          'Attach again using a new browser connection.',
        ));
      }
      this.terminateHost(child);
    };
    const data = (chunk: Buffer): void => {
      if (host.closed || overflowed) return;
      buffer += decoder.write(chunk);
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        if (index > maxFrameChars) {
          failOverflow();
          return;
        }
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) this.handleLine(line, child);
        if (host.closed || overflowed) return;
        index = buffer.indexOf('\n');
      }
      if (buffer.length > maxFrameChars) {
        failOverflow();
      }
    };
    const exit = (): void => {
      host.exited = true;
      host.startup?.finish(false);
      this.settleRetiredHost(child);
      // A start-up candidate that never came up was never attached to the browser.
      if (host.published) this.noteGone();
    };
    const error = (): void => { this.terminateHost(child); };
    const close = (): void => {
      exit();
      host.closed = true;
      buffer = '';
      child.stdout.removeListener('data', data);
      child.removeListener('exit', exit);
      child.removeListener('error', error);
      child.stdin.removeListener('error', error);
      child.stdout.removeListener('error', error);
      child.stderr.removeListener('error', error);
      this.#hosts.delete(child);
      drained();
    };
    child.stdout.on('data', data);
    child.once('exit', exit);
    child.once('close', close);
    child.on('error', error);
    child.stdin.on('error', error);
    child.stdout.on('error', error);
    child.stderr.on('error', error);
    child.stderr.resume();
    if (child.exitCode !== null || child.signalCode !== null) exit();
    return host;
  }

  private closeHost(host: HostLifetime): Promise<void> {
    if (host.stopping) return host.stopping;
    if (host.closed) return Promise.resolve();
    let resolve!: () => void, reject!: (error: Error) => void;
    host.stopping = new Promise<void>((done, failed) => { resolve = done; reject = failed; });
    // Publish the same retirement before stdin/kill can synchronously emit an
    // error or reenter close. Pending calls stay owned until exit or response.
    this.retireHost(host.child);
    host.startup?.finish(false);
    let settled = false;
    let force: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(force); clearTimeout(deadline);
      if (error) reject(error); else resolve();
    };
    void host.drained.then(() => finish());
    const signal = (kind: NodeJS.Signals): void => {
      if (host.exited || host.closed) return;
      try { host.child.kill(kind); }
      catch { /* The close event, not kill's return value, proves retirement. */ }
    };
    force = setTimeout(() => signal('SIGKILL'), 2_000);
    deadline = setTimeout(() => finish(new BrowserHostError(
      'The owned browser helper did not finish shutting down.',
      'Stop the remaining browser helper before reconnecting. The attached browser has not been closed.',
    )), 7_000);
    try { host.child.stdin.end(); } catch { /* Still signal and wait for actual close. */ }
    signal('SIGTERM');
    void host.stopping.catch(() => {});
    return host.stopping;
  }

  private handleLine(line: string, child?: ChildProcessWithoutNullStreams): void {
    let message: { id?: number; ok?: boolean; result?: unknown; error?: string; timedOut?: boolean };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      return;
    }
    if (message && typeof message === 'object' && (message as { event?: unknown }).event === 'disconnected') {
      this.noteGone();
      return;
    }
    const event = (message as { event?: unknown }).event;
    if (message && typeof message === 'object' && (event === 'request' || event === 'socket')) {
      const held = message as unknown as Record<string, unknown>;
      if (typeof held.requestId !== 'number' || typeof held.url !== 'string') return;
      this.answerGuardEvent(event === 'socket'
        ? { kind: 'socket', requestId: held.requestId, url: held.url }
        : { kind: 'request', requestId: held.requestId, url: held.url, method: typeof held.method === 'string' ? held.method : 'GET',
          headers: held.headers && typeof held.headers === 'object' ? held.headers as Record<string, string> : {},
          ...(typeof held.body === 'string' ? { body: held.body } : {}) });
      return;
    }
    if (!message || typeof message !== 'object' || typeof message.id !== 'number') return;
    if (message.id === 0) {
      const host = child ? this.#hosts.get(child) : undefined;
      if (!host?.startup || host.exited || host.stopping || this.#closing) return;
      // The host's own hello line, or its refusal to run under this runtime.
      if (message.ok === false) {
        host.startupError = message.error ?? 'the browser host refused to start';
        host.startup.finish(false);
      } else {
        host.startup.finish(message.ok === true);
      }
      return;
    }
    const call = this.pending.get(message.id);
    if (!call || (child && call.child !== child)) return;
    this.pending.delete(message.id);
    if (message.ok === true) call.resolve(message.result);
    else call.reject(new BrowserHostError(message.error ?? 'the browser host reported a failure', null, message.timedOut === true));
  }

  call<T>(command: string, params: Record<string, unknown> = {}, options: { readonly signal?: AbortSignal | undefined } = {}): Promise<T> {
    if (this.#closing) return Promise.reject(this.closedError());
    return this.#work.run('call owned', () => this.callOwned<T>(command, params, options));
  }

  private async callOwned<T>(command: string, params: Record<string, unknown>, options: { readonly signal?: AbortSignal | undefined }): Promise<T> {
    const signal = options.signal;
    signal?.throwIfAborted();
    const child = this.child;
    if (!child) throw new BrowserHostError('The browser host is not running.', 'Attach again.');
    const id = this.nextId;
    this.nextId += 1;
    let retained: PendingCall | undefined;
    const response = new Promise<unknown>((resolve, reject) => {
      retained = { child, resolve, reject }; this.pending.set(id, retained);
    });
    let sent = false, cancelled = false;
    const cancel = (): void => {
      if (!sent || cancelled || this.child !== child || this.pending.get(id) !== retained) return;
      cancelled = true;
      try { child.stdin.write(`${JSON.stringify({ command: 'cancel', params: { id } })}\n`); }
      catch { this.terminateHost(child); }
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const request = JSON.stringify({ id, command, params });
      signal?.throwIfAborted();
      if (this.#closing || this.child !== child) throw new BrowserHostError('The browser host is no longer current.');
      try { child.stdin.write(`${request}\n`); sent = true; }
      catch { this.terminateHost(child); }
      if (signal?.aborted) cancel();
      // Cancellation receives the original operation's response only after native work settles.
      const result = await response;
      signal?.throwIfAborted();
      if (this.#closing || this.child !== child) throw new BrowserHostError('The browser host is no longer current.');
      return result as T;
    } finally {
      signal?.removeEventListener('abort', cancel);
      if (!sent && this.pending.get(id) === retained) this.pending.delete(id);
    }
  }

  /**
   * Ends the host process only. The browser it attached to is untouched: this
   * agent never started it, so it is not this agent's to close.
   */
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    let resolve!: () => void, reject!: (error: unknown) => void;
    this.#closing = new Promise<void>((done, failed) => { resolve = done; reject = failed; });
    const retire = [...this.#hosts.values()].map(host => this.closeHost(host));
    void Promise.allSettled(retire).then(async results => {
      const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : []);
      if (errors.length) throw new AggregateError(errors, 'Browser helper shutdown did not complete');
      await this.#work.join();
    }).then(resolve, reject);
    void this.#closing.catch(() => {});
    return this.#closing;
  }

  /** Observed compatibility wrapper; owners must await close() for drainage. */
  stop(): void {
    void this.close().catch(() => {});
  }
}

interface RemoteFrameDescriptor {
  readonly chain: readonly string[];
  readonly url: string;
  readonly main: boolean;
}

function sourceOf(fn: unknown): string {
  return typeof fn === 'function' ? fn.toString() : String(fn);
}

/** A locator addressed by page, frame chain, and selector, no remote handles. */
function remoteLocator(
  client: BrowserHostClient,
  pageId: string,
  frameChain: readonly string[],
  selector: string,
  index?: number,
  afterAction?: () => Promise<void>,
): Record<string, unknown> {
  const call = async (method: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    const { signal, ...nativeArgs } = args;
    if (signal !== undefined && !(signal instanceof AbortSignal)) throw new BrowserHostError('The browser action signal is invalid.');
    const response = await client.call<{ value: unknown }>('locator', {
      pageId,
      frameChain,
      selector,
      method,
      args: { ...nativeArgs, ...(index === undefined ? {} : { index }) },
    }, { signal });
    return response.value;
  };
  // An action can navigate or add frames; the page's cached address and frame
  // list are re-read afterwards so the next read does not describe the old page.
  const acting = async (method: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    const value = await call(method, args);
    await afterAction?.();
    return value;
  };
  const locator: Record<string, unknown> = {
    count: async () => await call('count') as number,
    first: () => remoteLocator(client, pageId, frameChain, selector, 0, afterAction),
    nth: (position: number) => remoteLocator(client, pageId, frameChain, selector, position, afterAction),
    evaluate: async (fn: unknown, arg?: unknown) => call('describe', { source: sourceOf(fn), arg }),
    click: async (options?: Record<string, unknown>) => {
      await acting('click', options ?? {});
    },
    fill: async (text: string, options?: Record<string, unknown>) => {
      await acting('fill', { text, ...options });
    },
    pressSequentially: async (text: string, options?: Record<string, unknown>) => {
      await acting('typeSequentially', { text, ...options });
    },
    press: async (key: string, options?: Record<string, unknown>) => {
      await acting('press', { key, ...options });
    },
    selectOption: async (values: readonly string[], options?: Record<string, unknown>) => await acting('selectOption', { values, ...options }) as string[],
    scrollIntoViewIfNeeded: async (options?: Record<string, unknown>) => {
      await call('scrollIntoView', options ?? {});
    },
  };
  return locator;
}

function remoteFrameLocator(client: BrowserHostClient, pageId: string, chain: readonly string[], afterAction?: () => Promise<void>): Record<string, unknown> {
  return {
    locator: (selector: string) => remoteLocator(client, pageId, chain, selector, undefined, afterAction),
    frameLocator: (selector: string) => remoteFrameLocator(client, pageId, [...chain, selector], afterAction),
  };
}

/**
 * A Page as the engine uses one, backed by the host.
 *
 * `__frameChain` on the frame objects is read by the snapshot code, which would
 * otherwise have to ask each frame for its own element, a round trip the host
 * already made when it listed them.
 */
const remotePageConnections = new WeakMap<Page, () => Promise<unknown>>();
const remotePageCloseListeners = new WeakMap<Page, Set<() => void>>();
const remoteContextRefreshers = new WeakMap<BrowserContext, () => Promise<void>>();

/**
 * Re-reads which tabs the host holds, opening and closing remote pages to
 * match. A host-backed page cannot push open/close events, so a session calls
 * this when it lists tabs. Null for a context that is not host-backed.
 */
export function refreshRemotePages(context: BrowserContext): Promise<void> | null {
  return remoteContextRefreshers.get(context)?.() ?? null;
}

/** Only the actual remote Page factory supplies its host/page association. */
export function readRemotePageConnection(page: Page): Promise<unknown> | null {
  return remotePageConnections.get(page)?.() ?? null;
}

export function remotePage(client: BrowserHostClient, pageId: string, initialUrl: string): Page {
  let url = initialUrl;
  const pageCall = async (method: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    const response = await client.call<{ value: unknown }>('pageCall', { pageId, method, args });
    return response.value;
  };
  const frameFor = (descriptor: RemoteFrameDescriptor): Record<string, unknown> => ({
    __frameChain: descriptor.chain,
    url: () => descriptor.url,
    parentFrame: () => (descriptor.main ? null : {}),
    frameElement: async () => ({ evaluate: async () => descriptor.chain.at(-1) ?? '' }),
    evaluate: async (fn: unknown, arg?: unknown) => {
      const response = await client.call<{ value: unknown }>('evaluate', {
        pageId,
        frameChain: descriptor.chain,
        source: sourceOf(fn),
        arg,
      });
      return response.value;
    },
  });

  let frames: RemoteFrameDescriptor[] = [{ chain: [], url: initialUrl, main: true }];
  const closeListeners = new Set<() => void>();
  const refreshFrames = async (options?: { readonly complete?: boolean }): Promise<void> => {
    if (options?.complete !== true) {
      const response = await client.call<{ frames: RemoteFrameDescriptor[] }>('frames', { pageId });
      frames = response.frames;
      url = frames.find(frame => frame.main)?.url ?? url;
      return;
    }
    const response = captureOwnedJson(await client.call<unknown>('frames', { pageId, complete: true }), nodeTypes.isProxy);
    if (!response || typeof response !== 'object' || Array.isArray(response)
      || !('complete' in response) || response.complete !== true || !('url' in response) || typeof response.url !== 'string'
      || !('frames' in response) || !Array.isArray(response.frames) || Object.keys(response).length !== 3) throw new BrowserHostError('Complete current browser frames are unavailable.');
    const currentFrames: RemoteFrameDescriptor[] = [];
    for (const descriptor of response.frames) {
      if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor) || Object.keys(descriptor).length !== 3
        || !('chain' in descriptor) || !Array.isArray(descriptor.chain) || descriptor.chain.some((part: unknown) => typeof part !== 'string' || !part)
        || !('url' in descriptor) || typeof descriptor.url !== 'string' || !('main' in descriptor) || typeof descriptor.main !== 'boolean') throw new BrowserHostError('Complete current browser frames are unavailable.');
      const chain: string[] = [];
      for (const part of descriptor.chain) { if (typeof part !== 'string') throw new BrowserHostError('Complete current browser frames are unavailable.'); chain.push(part); }
      if (descriptor.main !== (chain.length === 0)) throw new BrowserHostError('Complete current browser frames are unavailable.');
      currentFrames.push({ chain, url: descriptor.url, main: descriptor.main });
    }
    if (currentFrames.filter(frame => frame.main).length !== 1 || new Set(currentFrames.map(frame => JSON.stringify(frame.chain))).size !== currentFrames.length
      || currentFrames.find(frame => frame.main)?.url !== response.url) throw new BrowserHostError('Complete current browser frames are unavailable.');
    frames = currentFrames;
    url = response.url;
  };
  // The page's address and frames are cached on this side, so an action that
  // can navigate is followed by one frame listing, which carries the main
  // frame's address too. The action already happened; failing to re-read the
  // page afterwards must not turn it into an error, the next read says what is there.
  const refreshAfterAction = async (): Promise<void> => {
    try { await refreshFrames(); } catch { /* The cached address stays until the next successful read. */ }
  };
  const page: Record<string, unknown> = {
    url: () => url,
    title: async () => await pageCall('title') as string,
    on: (event: string, listener: () => void) => {
      if (event === 'close') closeListeners.add(listener);
    },
    close: async () => {
      await client.call('closePage', { pageId });
    },
    goto: async (target: string, options?: Record<string, unknown>) => {
      const value = await pageCall('goto', { url: target, ...options }) as { status: number } | null;
      await refreshFrames();
      return value ? { status: () => value.status } : null;
    },
    goBack: async (options?: Record<string, unknown>) => {
      const moved = await pageCall('goBack', options ?? {}) as boolean;
      await refreshAfterAction();
      return moved ? {} : null;
    },
    goForward: async (options?: Record<string, unknown>) => {
      const moved = await pageCall('goForward', options ?? {}) as boolean;
      await refreshAfterAction();
      return moved ? {} : null;
    },
    waitForLoadState: async (state?: string, options?: Record<string, unknown>) => {
      try { await pageCall('waitForLoadState', { state, ...options }); }
      finally { await refreshAfterAction(); }
    },
    waitForURL: async (target: string, options?: Record<string, unknown>) => {
      url = await pageCall('waitForURL', { url: target, ...options }) as string;
    },
    getByText: (text: string) => ({
      first: () => ({
        waitFor: async (options?: Record<string, unknown>) => {
          await pageCall('waitForText', { text, ...options });
        },
      }),
    }),
    screenshot: async (options?: Record<string, unknown>) => {
      const value = await pageCall('screenshot', options ?? {});
      if (!value || typeof value !== 'object' || !('bytes' in value) || typeof value.bytes !== 'number' || !Number.isSafeInteger(value.bytes)
        || value.bytes <= 0 || !('base64' in value) || typeof value.base64 !== 'string') {
        throw new BrowserHostError('The browser helper did not return a complete screenshot.', 'Update the browser helper with this runtime.');
      }
      const bytes = Buffer.from(value.base64, 'base64');
      if (bytes.byteLength !== value.bytes || bytes.toString('base64') !== value.base64) throw new BrowserHostError('The browser helper returned an invalid screenshot.');
      return bytes;
    },
    mouse: {
      wheel: async (_x: number, delta: number) => {
        await pageCall('wheel', { delta });
      },
    },
    evaluate: async (fn: unknown, arg?: unknown) => {
      const response = await client.call<{ value: unknown }>('evaluate', { pageId, frameChain: [], source: sourceOf(fn), arg });
      return response.value;
    },
    locator: (selector: string) => remoteLocator(client, pageId, [], selector, undefined, refreshAfterAction),
    frameLocator: (selector: string) => remoteFrameLocator(client, pageId, [selector], refreshAfterAction),
    mainFrame: () => frameFor(frames.find((frame) => frame.main) ?? { chain: [], url, main: true }),
    frames: () => frames.map(frameFor),
    refreshFrames,
  };
  const remote = page as unknown as Page;
  remotePageConnections.set(remote, () => client.call('pageConnection', { pageId }));
  remotePageCloseListeners.set(remote, closeListeners);
  return remote;
}

/** One request or WebSocket the attached browser is holding for a decision. */
export type HostGuardEvent =
  | { readonly kind: 'request'; readonly requestId: number; readonly url: string; readonly method: string; readonly headers: Readonly<Record<string, string>>; readonly body?: string }
  | { readonly kind: 'socket'; readonly requestId: number; readonly url: string };

/** What the host does with a held request: let the browser send it, refuse it, or answer it with a response fetched here. */
export type HostGuardDecision =
  | { readonly verdict: 'continue' | 'abort' }
  | { readonly verdict: 'fulfil'; readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: string };

export interface RemoteContextHandle {
  readonly context: BrowserContext;
  readonly refresh: () => Promise<void>;
}

/** A BrowserContext as the engine uses one, backed by the host. */
export function remoteContext(client: BrowserHostClient, initialPages: readonly { pageId: string; url: string }[]): BrowserContext {
  // Every page answers context() with this context, as a native page does, so the request guard finds it.
  let remote!: BrowserContext;
  const own = (page: Page): Page => { (page as unknown as Record<string, unknown>).context = () => remote; return page; };
  const pages = new Map<string, Page>(initialPages.map((entry): [string, Page] => [entry.pageId, own(remotePage(client, entry.pageId, entry.url))]));
  const pageListeners = new Set<(page: Page) => void>();
  let requestHandler: ((route: unknown) => Promise<void>) | null = null;
  let socketHandler: ((socket: unknown) => Promise<void>) | null = null;
  const installGuard = async (): Promise<void> => {
    client.onGuardedRequest((event) => new Promise<HostGuardDecision>((resolve) => {
      let settled = false;
      const decide = (decision: HostGuardDecision): void => { if (!settled) { settled = true; resolve(decision); } };
      if (event.kind === 'socket') {
        if (!socketHandler) { decide({ verdict: 'abort' }); return; }
        void socketHandler({
          url: () => event.url,
          connectToServer: () => decide({ verdict: 'continue' }),
          close: async () => decide({ verdict: 'abort' }),
        }).then(() => decide({ verdict: 'abort' }), () => decide({ verdict: 'abort' }));
        return;
      }
      if (!requestHandler) { decide({ verdict: 'abort' }); return; }
      const body = event.body === undefined ? null : Buffer.from(event.body, 'base64');
      void requestHandler({
        request: () => ({ url: () => event.url, method: () => event.method, headers: () => ({ ...event.headers }), postDataBuffer: () => body }),
        continue: async () => decide({ verdict: 'continue' }),
        abort: async () => decide({ verdict: 'abort' }),
        fulfill: async (answer: { status?: number; headers?: Record<string, string>; body?: Buffer | string }) => decide({
          verdict: 'fulfil', status: answer.status ?? 200, headers: answer.headers ?? {},
          body: Buffer.from(answer.body ?? '').toString('base64'),
        }),
      }).then(() => decide({ verdict: 'abort' }), () => decide({ verdict: 'abort' }));
    }));
    await client.call('guard');
  };
  const context: Record<string, unknown> = {
    // The attached browser's requests are held in the host (Playwright's route
    // over CDP's Fetch domain) and decided here, the same as a launched browser's.
    route: async (_pattern: unknown, handler: (route: unknown) => Promise<void>) => { requestHandler = handler; await installGuard(); },
    routeWebSocket: async (_pattern: unknown, handler: (socket: unknown) => Promise<void>) => { socketHandler = handler; await installGuard(); },
    pages: () => [...pages.values()],
    // The host cannot push page events, but it can say the browser is gone,
    // which is the one a session that must stop being the default needs.
    // Tabs opened or closed outside this process arrive through refreshRemotePages.
    on: (event: string, listener: (page: Page) => void) => {
      if (event === 'close') client.onGone(listener as () => void);
      if (event === 'page') pageListeners.add(listener);
    },
    isClosed: () => client.gone,
    newPage: async () => {
      const created = await client.call<{ pageId: string }>('newPage');
      const page = own(remotePage(client, created.pageId, 'about:blank'));
      pages.set(created.pageId, page);
      return page;
    },
    // Releasing the transport, never closing someone else's browser.
    close: async () => {
      try { await client.call('release'); }
      finally { await client.close(); }
    },
  };
  remote = context as unknown as BrowserContext;
  remoteContextRefreshers.set(remote, async () => {
    const listed = await client.call<{ pages: { pageId: string; url: string }[] }>('pages');
    const live = new Set(listed.pages.map((entry) => entry.pageId));
    for (const [pageId, page] of [...pages]) {
      if (live.has(pageId)) continue;
      pages.delete(pageId);
      for (const listener of [...(remotePageCloseListeners.get(page) ?? [])]) listener();
    }
    for (const entry of listed.pages) {
      if (pages.has(entry.pageId)) continue;
      const page = own(remotePage(client, entry.pageId, entry.url));
      pages.set(entry.pageId, page);
      for (const listener of [...pageListeners]) listener(page);
    }
  });
  return remote;
}
