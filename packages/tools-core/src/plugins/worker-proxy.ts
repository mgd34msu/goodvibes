import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import { unrefTimer } from '@goodvibes/contracts';
import { fromScriptValue, toScriptValue } from '@goodvibes/redaction';
import { endThread, Pace, startThread } from '@goodvibes/sandbox';
import { onStopOfPlugin, readIntoRoom, stopOfPluginCall, UnderWay, type PluginHostCall } from './host-calls.ts';
import { loadLimitedPluginInSandbox } from './quickjs-loader.ts';
import { PluginTierRefusalError, resolveCapabilityManifest } from './trust.ts';
import {
  LIMITED_PLUGIN_TIMEOUT_MS,
  pluginIsEnding,
  type BridgedPluginChannel,
  type BridgedPluginCommand,
  type BridgedPluginGatewayMethod,
  type BridgedPluginHook,
  type BridgedPluginPanel,
  type BridgedPluginProvider,
  type BridgedPluginTool,
  type BridgedPluginVirtualModel,
  type LoadLimitedPluginOptions,
  type PluginBundle,
  type PluginPanelRenderedOutput,
  type SandboxedPluginInstance,
} from './validators.ts';
import {
  bytesToHandOver,
  PLUGIN_WORKER_INTERRUPT_BYTES,
  PLUGIN_WORKER_INTERRUPT_DISPOSED,
  PLUGIN_WORKER_INTERRUPT_RUNNING,
  PLUGIN_WORKER_INTERRUPT_TIMEOUT,
  PLUGIN_WORKER_LOOKS,
  PLUGIN_WORKER_SYNC_BUFFER_BYTES,
  PLUGIN_WORKER_SYNC_HEADER_BYTES,
  PLUGIN_WORKER_SYNC_PAYLOAD_BYTES,
  type AsyncHostCallPayload,
  type MainToWorkerMessage,
  type SentByThread,
  type SerializedTierRefusal,
  type SyncBridgeOp,
  type SyncBridgeResponse,
  type VmCallPayload,
  type WorkerToMainMessage,
} from './plugin-worker-protocol.ts';
import {
  getActivePluginWorkspaceRoot,
  normalizePluginWorkspaceRoot,
  runWithPluginWorkspaceRoot,
} from './workspace-context.ts';

const textEncoder = new TextEncoder();

/**
 * For the answers to the calls of all plugins. Each brings the next call, and a plugin that always has some more would leave
 * the service no time for anything else.
 */
const pace = new Pace();

function serializeError(err: unknown): { readonly error: string; readonly refusal?: SerializedTierRefusal | undefined } {
  if (err instanceof PluginTierRefusalError) {
    return {
      error: err.message,
      refusal: {
        message: err.message,
        capability: err.capability,
        requiredTier: err.requiredTier,
      },
    };
  }
  return { error: err instanceof Error ? err.message : String(err) };
}

function reconstructError(error?: string, refusal?: SerializedTierRefusal): Error {
  if (refusal) {
    return new PluginTierRefusalError(refusal.message, refusal.capability, refusal.requiredTier);
  }
  return new Error(error ?? 'Plugin worker execution failed');
}

const BUNDLED_PLUGIN_WORKER_PATH = '/$bunfs/root/packages/tools-core/src/plugins/plugin-worker-entry.js';

function resolvePluginWorkerSpecifier(): string | undefined {
  const inBunfs = import.meta.url.includes('/$bunfs/') || import.meta.url.includes('/~BUN/');
  if (inBunfs) {
    return existsSync(BUNDLED_PLUGIN_WORKER_PATH) ? BUNDLED_PLUGIN_WORKER_PATH : undefined;
  }
  return new URL('./plugin-worker-entry.ts', import.meta.url).href;
}

/**
 * Check, bundle and execute a plugin's QuickJS-WASM VM inside a dedicated Bun `Worker` thread
 * backed by a `SharedArrayBuffer` Atomics interrupt channel.
 *
 * Keeps the main daemon event loop 100% responsive even if third-party plugin code
 * enters an infinite synchronous loop (`while (true) {}`), and hard-terminates the
 * Worker on disposal or unrecoverable hang.
 *
 * Uses the embedded `/$bunfs/root/packages/tools-core/src/plugins/plugin-worker-entry.js`
 * Worker inside compiled release binaries, falling back to in-thread
 * `loadLimitedPluginInSandbox` only when `options.useWorker === false`, `Worker` is
 * unavailable, or a compiled binary was built without the worker entrypoint.
 */
export async function loadLimitedPluginInWorker(
  options: LoadLimitedPluginOptions,
): Promise<SandboxedPluginInstance> {
  const workerSpecifier =
    options.useWorker !== false && typeof Worker === 'function'
      ? resolvePluginWorkerSpecifier()
      : undefined;
  if (!workerSpecifier) {
    return loadLimitedPluginInSandbox(options);
  }

  const capRes = resolveCapabilityManifest(options.declaredCapabilities, options.trustTier);
  if (!capRes.allowedToStart) {
    throw new PluginTierRefusalError(
      `Plugin "${options.pluginId}" declares high-risk capabilities (${capRes.highRiskWithheld.join(', ')}) unavailable at tier "${options.trustTier}".`,
      capRes.highRiskWithheld[0]!,
      'trusted',
    );
  }

  options.signal?.throwIfAborted();
  const timeoutMs = Math.max(1, options.timeoutMs ?? LIMITED_PLUGIN_TIMEOUT_MS);

  const interruptBuf = new SharedArrayBuffer(PLUGIN_WORKER_INTERRUPT_BYTES);
  const interruptView = new Int32Array(interruptBuf);
  Atomics.store(interruptView, 0, PLUGIN_WORKER_INTERRUPT_RUNNING);
  const underWay = new UnderWay(new Int32Array(interruptBuf, 4, 1));
  /** Ends the plugin's programs, requests and questions, when it is told to end. */
  const leaving = new AbortController();
  /** Ends its work with files, when nothing of it runs any more. */
  const ended = new AbortController();

  const syncBuf = new SharedArrayBuffer(PLUGIN_WORKER_SYNC_BUFFER_BYTES);
  const syncHeader = new Int32Array(syncBuf, 0, PLUGIN_WORKER_SYNC_HEADER_BYTES / 4);
  const syncPayloadBytes = new Uint8Array(syncBuf, PLUGIN_WORKER_SYNC_HEADER_BYTES, PLUGIN_WORKER_SYNC_PAYLOAD_BYTES);

  const worker = startThread(workerSpecifier);

  let disposed = false;
  let quarantinedNotified = false;
  let nextVmCallId = 1;
  /** What the plugin waits for from the service. */
  let openHostCalls = 0;

  const commands: BridgedPluginCommand[] = [];
  const tools: BridgedPluginTool[] = [];
  const providers: BridgedPluginProvider[] = [];
  const virtualModels: BridgedPluginVirtualModel[] = [];
  const gatewayMethods: BridgedPluginGatewayMethod[] = [];
  const channels: BridgedPluginChannel[] = [];
  const hooks: BridgedPluginHook[] = [];
  const panels: BridgedPluginPanel[] = [];

  const commandByHandle = new Map<number, BridgedPluginCommand>();
  const toolByHandle = new Map<number, BridgedPluginTool>();
  const providerByHandle = new Map<number, BridgedPluginProvider>();
  const virtualModelByHandle = new Map<number, BridgedPluginVirtualModel>();
  const gatewayByHandle = new Map<number, BridgedPluginGatewayMethod>();
  const channelByHandle = new Map<number, BridgedPluginChannel>();
  const hookByHandle = new Map<number, BridgedPluginHook>();
  const panelByHandle = new Map<number, BridgedPluginPanel>();

  interface PendingVmCall {
    readonly resolve: (value: unknown) => void;
    readonly reject: (err: Error) => void;
    readonly onPrint?: ((line: string) => void) | undefined;
    readonly clearTimers: () => void;
  }
  const pendingVmCalls = new Map<number, PendingVmCall>();
  const activeCallAsyncSnapshots = new Map<number, <R>(fn: () => R) => R>();
  const activeCallWorkspaceRoots = new Map<number, string>();

  const postToWorker = (msg: MainToWorkerMessage, handedOver: ArrayBuffer[] = []): void => {
    if (disposed) return;
    worker.postMessage(toScriptValue(msg), handedOver);
  };

  interface Watch {
    readonly again: () => void;
    readonly end: () => void;
  }
  const watches = new Set<Watch>();
  const signOfLife = (): void => {
    for (const watch of watches) watch.again();
  };

  /**
   * Ends the plugin when its thread says nothing for `quietMs` although it owes an answer and waits for none. The script's
   * own time is counted in the sandbox, and takes longer on a busy computer; this is for a thread that doesn't look at it any more.
   */
  const watchThread = (quietMs: number, onStuck: (err: Error) => void): Watch => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let isLastChance = false;
    let looks = 0;
    const wait = (ms: number, then: () => void): void => {
      timer = setTimeout(then, ms);
      unrefTimer(timer);
    };
    const giveUp = (): void => {
      watch.end();
      const message = `Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`;
      terminateWorker(message, true);
      onStuck(new Error(message));
    };
    const watch: Watch = {
      again: () => {
        clearTimeout(timer);
        if (disposed) return;
        // The service itself can have stood still, and hears only now what the thread said long ago
        if (isLastChance) Atomics.store(interruptView, 0, PLUGIN_WORKER_INTERRUPT_RUNNING);
        isLastChance = false;
        looks = Atomics.load(interruptView, PLUGIN_WORKER_LOOKS);
        wait(quietMs, () => {
          // The end of the last one starts the time anew
          if (openHostCalls > 0) return;
          if (Atomics.load(interruptView, PLUGIN_WORKER_LOOKS) !== looks) return watch.again();
          isLastChance = true;
          Atomics.store(interruptView, 0, PLUGIN_WORKER_INTERRUPT_TIMEOUT);
          wait(200, giveUp);
        });
      },
      end: () => {
        clearTimeout(timer);
        watches.delete(watch);
      },
    };
    watches.add(watch);
    watch.again();
    return watch;
  };

  const terminateWorker = (reason?: string, notifyQuarantine = false): void => {
    const alreadyDisposed = disposed;
    disposed = true;
    Atomics.store(interruptView, 0, notifyQuarantine ? PLUGIN_WORKER_INTERRUPT_TIMEOUT : PLUGIN_WORKER_INTERRUPT_DISPOSED);
    Atomics.store(syncHeader, 0, -1);
    Atomics.notify(syncHeader, 0, 1);
    const err = new Error(reason ?? `Plugin "${options.pluginId}" disposed`);
    leaving.abort(err);
    ended.abort(err);
    for (const [id, pending] of [...pendingVmCalls.entries()]) {
      pendingVmCalls.delete(id);
      activeCallAsyncSnapshots.delete(id);
      activeCallWorkspaceRoots.delete(id);
      pending.clearTimers();
      pending.reject(err);
    }
    activeCallAsyncSnapshots.clear();
    activeCallWorkspaceRoots.clear();
    if (!alreadyDisposed) {
      try {
        endThread(worker);
      } catch {
        /* ignore */
      }
    }
    if (notifyQuarantine && !quarantinedNotified) {
      quarantinedNotified = true;
      try {
        options.host?.onQuarantined?.(reason ?? `Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`);
      } catch {
        /* ignore */
      }
    }
  };

  const invokeWorker = (
    call: VmCallPayload,
    onPrint?: (line: string) => void,
  ): Promise<unknown> => {
    if (disposed) {
      return Promise.reject(new Error(`Plugin "${options.pluginId}" is disposed`));
    }
    const callId = nextVmCallId++;
    const scopedWorkspaceRoot = normalizePluginWorkspaceRoot(call.workspaceRoot ?? getActivePluginWorkspaceRoot());
    const effectiveCall: VmCallPayload =
      scopedWorkspaceRoot !== undefined
        ? { ...call, workspaceRoot: scopedWorkspaceRoot }
        : call;
    const capturedSnapshot = AsyncLocalStorage.snapshot();
    activeCallAsyncSnapshots.set(callId, (fn) => capturedSnapshot(fn));
    if (scopedWorkspaceRoot !== undefined) {
      activeCallWorkspaceRoots.set(callId, scopedWorkspaceRoot);
    }
    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      const watch = watchThread(timeoutMs + 500, reject);
      const endTelling = onStopOfPlugin((reason) =>
        postToWorker({ type: 'vm-stop', callId, reason: reason instanceof Error ? reason.message : String(reason) }));
      const clearTimers = (): void => {
        endTelling();
        activeCallAsyncSnapshots.delete(callId);
        activeCallWorkspaceRoots.delete(callId);
        watch.end();
      };

      pendingVmCalls.set(callId, {
        resolve: (val) => {
          if (settled) return;
          settled = true;
          clearTimers();
          resolve(val);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          clearTimers();
          reject(err);
        },
        onPrint,
        clearTimers,
      });

      postToWorker({ type: 'vm-call', callId, call: effectiveCall });
    });
  };

  const writeSyncResponse = (reqId: number, res: SyncBridgeResponse): void => {
    if (disposed) return;
    let encoded: Uint8Array;
    try {
      const json = JSON.stringify(res);
      encoded = textEncoder.encode(json);
    } catch (err) {
      encoded = textEncoder.encode(
        JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
      );
    }
    if (encoded.byteLength > PLUGIN_WORKER_SYNC_PAYLOAD_BYTES) {
      encoded = textEncoder.encode(
        JSON.stringify({ ok: false, error: 'Host sync response exceeded maximum buffer size' }),
      );
    }
    syncPayloadBytes.set(encoded, 0);
    Atomics.store(syncHeader, 1, encoded.byteLength);
    Atomics.store(syncHeader, 0, reqId);
    Atomics.notify(syncHeader, 0, 1);
  };

  const handleSyncRequest = (reqId: number, req: SyncBridgeOp): void => {
    try {
      switch (req.op) {
        case 'getConfig': {
          const value = options.host?.getConfig?.(req.key);
          writeSyncResponse(reqId, { ok: true, value });
          return;
        }
        case 'getWorkspaceRoot': {
          const scoped = getActivePluginWorkspaceRoot();
          if (scoped !== undefined) {
            writeSyncResponse(reqId, { ok: true, value: scoped });
            return;
          }
          const live = options.getWorkspaceRoot?.();
          const value = typeof live === 'string' && live.trim().length > 0 ? live.trim() : (options.workspaceRoot ?? '');
          writeSyncResponse(reqId, { ok: true, value });
          return;
        }
        case 'onCommandRegistered': {
          const d = req.descriptor;
          let unregistered = false;
          const cmd: BridgedPluginCommand = {
            name: d.name,
            description: d.description,
            execute: async (args, print, cmdCtx) => {
              if (unregistered) throw new Error(`Command "${d.name}" has been unregistered`);
              return invokeWorker(
                { op: 'commandExecute', handleId: d.handleId, args, ...(cmdCtx ? { cmdCtx } : {}) },
                print,
              );
            },
            unregister: () => {
              if (unregistered) return;
              unregistered = true;
              commandByHandle.delete(d.handleId);
              const idx = commands.indexOf(cmd);
              if (idx >= 0) commands.splice(idx, 1);
              postToWorker({ type: 'vm-unregister', target: 'command', handleId: d.handleId });
              options.host?.onCommandUnregistered?.(cmd);
            },
          };
          commands.push(cmd);
          commandByHandle.set(d.handleId, cmd);
          try {
            options.host?.onCommandRegistered?.(cmd);
          } catch (err) {
            commandByHandle.delete(d.handleId);
            const idx = commands.indexOf(cmd);
            if (idx >= 0) commands.splice(idx, 1);
            throw err;
          }
          writeSyncResponse(reqId, { ok: true });
          return;
        }
        case 'onCommandUnregistered': {
          const cmd = commandByHandle.get(req.handleId);
          if (cmd) {
            commandByHandle.delete(req.handleId);
            const idx = commands.indexOf(cmd);
            if (idx >= 0) commands.splice(idx, 1);
            options.host?.onCommandUnregistered?.(cmd);
          }
          writeSyncResponse(reqId, { ok: true });
          return;
        }
        case 'onToolRegistered': {
          const d = req.descriptor;
          let unregistered = false;
          const tool: BridgedPluginTool = {
            name: d.name,
            description: d.description,
            riskClass: d.riskClass,
            schema: d.schema,
            inputSchema: d.inputSchema,
            execute: (args) => {
              if (unregistered) return Promise.reject(new Error(`Tool "${d.name}" has been unregistered`));
              return invokeWorker({ op: 'toolExecute', handleId: d.handleId, args });
            },
            unregister: () => {
              if (unregistered) return;
              unregistered = true;
              toolByHandle.delete(d.handleId);
              const idx = tools.indexOf(tool);
              if (idx >= 0) tools.splice(idx, 1);
              postToWorker({ type: 'vm-unregister', target: 'tool', handleId: d.handleId });
              options.host?.onToolUnregistered?.(tool);
            },
          };
          tools.push(tool);
          toolByHandle.set(d.handleId, tool);
          try {
            options.host?.onToolRegistered?.(tool);
          } catch (err) {
            toolByHandle.delete(d.handleId);
            const idx = tools.indexOf(tool);
            if (idx >= 0) tools.splice(idx, 1);
            throw err;
          }
          writeSyncResponse(reqId, { ok: true });
          return;
        }
        case 'onToolUnregistered': {
          const tool = toolByHandle.get(req.handleId);
          if (tool) {
            toolByHandle.delete(req.handleId);
            const idx = tools.indexOf(tool);
            if (idx >= 0) tools.splice(idx, 1);
            options.host?.onToolUnregistered?.(tool);
          }
          writeSyncResponse(reqId, { ok: true });
          return;
        }
        case 'onProviderRegistered': {
          const d = req.descriptor;
          let unregistered = false;
          const provider: BridgedPluginProvider = {
            name: d.name,
            baseURL: d.baseURL,
            models: d.models,
            config: d.config,
            unregister: () => {
              if (unregistered) return;
              unregistered = true;
              providerByHandle.delete(d.handleId);
              const idx = providers.indexOf(provider);
              if (idx >= 0) providers.splice(idx, 1);
              postToWorker({ type: 'vm-unregister', target: 'provider', handleId: d.handleId });
              options.host?.onProviderUnregistered?.(provider);
            },
          };
          providers.push(provider);
          providerByHandle.set(d.handleId, provider);
          try {
            options.host?.onProviderRegistered?.(d.name, d.config, provider);
          } catch (err) {
            providerByHandle.delete(d.handleId);
            const idx = providers.indexOf(provider);
            if (idx >= 0) providers.splice(idx, 1);
            throw err;
          }
          writeSyncResponse(reqId, { ok: true });
          return;
        }
        case 'onProviderUnregistered': {
          const provider = providerByHandle.get(req.handleId);
          if (provider) {
            providerByHandle.delete(req.handleId);
            const idx = providers.indexOf(provider);
            if (idx >= 0) providers.splice(idx, 1);
            options.host?.onProviderUnregistered?.(provider);
          }
          writeSyncResponse(reqId, { ok: true });
          return;
        }
        case 'onVirtualModelRegistered': {
          const d = req.descriptor;
          let unregistered = false;
          const model: BridgedPluginVirtualModel = {
            id: d.id,
            ...(d.displayName !== undefined ? { displayName: d.displayName } : {}),
            ...(d.description !== undefined ? { description: d.description } : {}),
            ...(d.providerName !== undefined ? { providerName: d.providerName } : {}),
            route: (routeCtx) => {
              if (unregistered) return Promise.reject(new Error(`Virtual model "${d.id}" has been unregistered`));
              return invokeWorker({ op: 'virtualModelRoute', handleId: d.handleId, ctx: routeCtx });
            },
            unregister: () => {
              if (unregistered) return;
              unregistered = true;
              virtualModelByHandle.delete(d.handleId);
              const idx = virtualModels.indexOf(model);
              if (idx >= 0) virtualModels.splice(idx, 1);
              postToWorker({ type: 'vm-unregister', target: 'virtualModel', handleId: d.handleId });
              options.host?.onVirtualModelUnregistered?.(model);
            },
          };
          virtualModels.push(model);
          virtualModelByHandle.set(d.handleId, model);
          try {
            options.host?.onVirtualModelRegistered?.(model);
          } catch (err) {
            virtualModelByHandle.delete(d.handleId);
            const idx = virtualModels.indexOf(model);
            if (idx >= 0) virtualModels.splice(idx, 1);
            throw err;
          }
          writeSyncResponse(reqId, { ok: true });
          return;
        }
        case 'onVirtualModelUnregistered': {
          const model = virtualModelByHandle.get(req.handleId);
          if (model) {
            virtualModelByHandle.delete(req.handleId);
            const idx = virtualModels.indexOf(model);
            if (idx >= 0) virtualModels.splice(idx, 1);
            options.host?.onVirtualModelUnregistered?.(model);
          }
          writeSyncResponse(reqId, { ok: true });
          return;
        }
        case 'onGatewayMethodRegistered': {
          const d = req.descriptor;
          let unregistered = false;
          const invoke = (args: unknown): Promise<unknown> => {
            if (unregistered) return Promise.reject(new Error(`Gateway method "${d.id}" has been unregistered`));
            return invokeWorker({ op: 'gatewayInvoke', handleId: d.handleId, args });
          };
          const gwMethod: BridgedPluginGatewayMethod = {
            id: d.id,
            method: d.method,
            access: d.access,
            transport: d.transport,
            descriptor: d.descriptor,
            invoke,
            unregister: () => {
              if (unregistered) return;
              unregistered = true;
              gatewayByHandle.delete(d.handleId);
              const idx = gatewayMethods.indexOf(gwMethod);
              if (idx >= 0) gatewayMethods.splice(idx, 1);
              postToWorker({ type: 'vm-unregister', target: 'gatewayMethod', handleId: d.handleId });
              options.host?.onGatewayMethodUnregistered?.(gwMethod);
            },
          };
          gatewayMethods.push(gwMethod);
          gatewayByHandle.set(d.handleId, gwMethod);
          try {
            options.host?.onGatewayMethodRegistered?.(d.descriptor, invoke, gwMethod);
          } catch (err) {
            gatewayByHandle.delete(d.handleId);
            const idx = gatewayMethods.indexOf(gwMethod);
            if (idx >= 0) gatewayMethods.splice(idx, 1);
            throw err;
          }
          writeSyncResponse(reqId, { ok: true });
          return;
        }
        case 'onGatewayMethodUnregistered': {
          const gwMethod = gatewayByHandle.get(req.handleId);
          if (gwMethod) {
            gatewayByHandle.delete(req.handleId);
            const idx = gatewayMethods.indexOf(gwMethod);
            if (idx >= 0) gatewayMethods.splice(idx, 1);
            options.host?.onGatewayMethodUnregistered?.(gwMethod);
          }
          writeSyncResponse(reqId, { ok: true });
          return;
        }
        case 'onChannelPluginRegistered': {
          const d = req.descriptor;
          let unregistered = false;
          const channel: BridgedPluginChannel = {
            id: d.id,
            surface: d.surface,
            webhookPath: d.webhookPath,
            handleWebhook: (body, headers, query) => {
              if (unregistered) return Promise.reject(new Error(`Channel plugin "${d.id}" has been unregistered`));
              return invokeWorker({ op: 'channelWebhook', handleId: d.handleId, body, headers, query });
            },
            ...(d.hasSend
              ? {
                  send: (message: unknown) => {
                    if (unregistered) return Promise.reject(new Error(`Channel plugin "${d.id}" has been unregistered`));
                    return invokeWorker({ op: 'channelSend', handleId: d.handleId, message });
                  },
                }
              : {}),
            unregister: () => {
              if (unregistered) return;
              unregistered = true;
              channelByHandle.delete(d.handleId);
              const idx = channels.indexOf(channel);
              if (idx >= 0) channels.splice(idx, 1);
              postToWorker({ type: 'vm-unregister', target: 'channel', handleId: d.handleId });
              options.host?.onChannelPluginUnregistered?.(channel);
            },
          };
          channels.push(channel);
          channelByHandle.set(d.handleId, channel);
          try {
            options.host?.onChannelPluginRegistered?.(channel);
          } catch (err) {
            channelByHandle.delete(d.handleId);
            const idx = channels.indexOf(channel);
            if (idx >= 0) channels.splice(idx, 1);
            throw err;
          }
          writeSyncResponse(reqId, { ok: true });
          return;
        }
        case 'onChannelPluginUnregistered': {
          const channel = channelByHandle.get(req.handleId);
          if (channel) {
            channelByHandle.delete(req.handleId);
            const idx = channels.indexOf(channel);
            if (idx >= 0) channels.splice(idx, 1);
            options.host?.onChannelPluginUnregistered?.(channel);
          }
          writeSyncResponse(reqId, { ok: true });
          return;
        }
        case 'onHookRegistered': {
          const d = req.descriptor;
          let unregistered = false;
          const hook: BridgedPluginHook = {
            pattern: d.pattern,
            type: d.type,
            ...(d.command !== undefined ? { command: d.command } : {}),
            ...(d.prompt !== undefined ? { prompt: d.prompt } : {}),
            ...(d.match !== undefined ? { match: d.match } : {}),
            ...(d.timeoutMs !== undefined ? { timeoutMs: d.timeoutMs } : {}),
            ...(d.action !== undefined ? { action: d.action } : {}),
            ...(d.message !== undefined ? { message: d.message } : {}),
            invoke: (payload) => {
              if (unregistered) return Promise.reject(new Error(`Hook "${d.pattern}" has been unregistered`));
              return invokeWorker({ op: 'hookInvoke', handleId: d.handleId, payload });
            },
            unregister: () => {
              if (unregistered) return;
              unregistered = true;
              hookByHandle.delete(d.handleId);
              const idx = hooks.indexOf(hook);
              if (idx >= 0) hooks.splice(idx, 1);
              postToWorker({ type: 'vm-unregister', target: 'hook', handleId: d.handleId });
              options.host?.onHookUnregistered?.(hook);
            },
          };
          hooks.push(hook);
          hookByHandle.set(d.handleId, hook);
          try {
            options.host?.onHookRegistered?.(hook);
          } catch (err) {
            hookByHandle.delete(d.handleId);
            const idx = hooks.indexOf(hook);
            if (idx >= 0) hooks.splice(idx, 1);
            throw err;
          }
          writeSyncResponse(reqId, { ok: true });
          return;
        }
        case 'onHookUnregistered': {
          const hook = hookByHandle.get(req.handleId);
          if (hook) {
            hookByHandle.delete(req.handleId);
            const idx = hooks.indexOf(hook);
            if (idx >= 0) hooks.splice(idx, 1);
            options.host?.onHookUnregistered?.(hook);
          }
          writeSyncResponse(reqId, { ok: true });
          return;
        }
        case 'onPanelRegistered': {
          const d = req.descriptor;
          let unregistered = false;
          const panel: BridgedPluginPanel = {
            id: d.id,
            title: d.title,
            ...(d.slot !== undefined ? { slot: d.slot } : {}),
            ...(d.description !== undefined ? { description: d.description } : {}),
            hasActions: d.hasActions,
            render: async (width, height) => {
              if (unregistered) throw new Error(`Panel "${d.id}" has been unregistered`);
              const res = await invokeWorker({ op: 'panelRender', handleId: d.handleId, width, height });
              return typeof res === 'string' ? res : String(res ?? '');
            },
            renderStructured: async (width, height) => {
              if (unregistered) throw new Error(`Panel "${d.id}" has been unregistered`);
              return (await invokeWorker({
                op: 'panelRenderStructured',
                handleId: d.handleId,
                width,
                height,
              })) as PluginPanelRenderedOutput;
            },
            ...(d.hasActions
              ? {
                  onAction: (actionId: string, payload?: unknown) => {
                    if (unregistered) return Promise.reject(new Error(`Panel "${d.id}" has been unregistered`));
                    return invokeWorker({
                      op: 'panelAction',
                      handleId: d.handleId,
                      actionId,
                      ...(payload !== undefined ? { payload } : {}),
                    });
                  },
                }
              : {}),
            unregister: () => {
              if (unregistered) return;
              unregistered = true;
              panelByHandle.delete(d.handleId);
              const idx = panels.indexOf(panel);
              if (idx >= 0) panels.splice(idx, 1);
              postToWorker({ type: 'vm-unregister', target: 'panel', handleId: d.handleId });
              options.host?.onPanelUnregistered?.(panel);
            },
          };
          panels.push(panel);
          panelByHandle.set(d.handleId, panel);
          try {
            options.host?.onPanelRegistered?.(panel);
          } catch (err) {
            panelByHandle.delete(d.handleId);
            const idx = panels.indexOf(panel);
            if (idx >= 0) panels.splice(idx, 1);
            throw err;
          }
          writeSyncResponse(reqId, { ok: true });
          return;
        }
        case 'onPanelUnregistered': {
          const panel = panelByHandle.get(req.handleId);
          if (panel) {
            panelByHandle.delete(req.handleId);
            const idx = panels.indexOf(panel);
            if (idx >= 0) panels.splice(idx, 1);
            options.host?.onPanelUnregistered?.(panel);
          }
          writeSyncResponse(reqId, { ok: true });
          return;
        }
        case 'onEventSubscribed': {
          options.host?.onEventSubscribed?.(req.eventName);
          writeSyncResponse(reqId, { ok: true });
          return;
        }
        case 'onEventUnsubscribed': {
          options.host?.onEventUnsubscribed?.(req.eventName);
          writeSyncResponse(reqId, { ok: true });
          return;
        }
        case 'reserveEventEmit': {
          const res = options.host?.reserveEventEmit?.(req.eventName);
          writeSyncResponse(reqId, { ok: true, value: { inheritedDepth: res?.inheritedDepth ?? 1 } });
          return;
        }
      }
    } catch (err) {
      const ser = serializeError(err);
      writeSyncResponse(reqId, {
        ok: false,
        error: ser.error,
        ...(ser.refusal ? { refusal: ser.refusal } : {}),
      });
    }
  };

  /** The open questions of the plugin. It takes one back by aborting what stands here. */
  const questions = new Map<number, AbortController>();

  const handleAsyncHostCall = async (callId: number, req: AsyncHostCallPayload): Promise<void> => {
    openHostCalls += 1;
    const isForOthers = req.op === 'hostFetch' || req.op === 'hostExec';
    const call = { signal: stopOfPluginCall((isForOthers ? leaving : ended).signal), underWay };
    const question = (): PluginHostCall => {
      const over = new AbortController();
      questions.set(callId, over);
      return { signal: AbortSignal.any([stopOfPluginCall(leaving.signal), over.signal]), underWay };
    };
    try {
      let value: unknown;
      switch (req.op) {
        case 'beforeStart':
          await options.beforeStart?.();
          break;
        case 'hostFsRead':
          value = await options.host?.hostFsRead?.(req.pluginId, req.relPath, call);
          break;
        case 'hostFsWrite':
          await options.host?.hostFsWrite?.(req.pluginId, req.relPath, req.content, call);
          break;
        case 'hostFsListDir':
          value = await options.host?.hostFsListDir?.(req.pluginId, req.relPath);
          break;
        case 'hostFsExists':
          value = await options.host?.hostFsExists?.(req.pluginId, req.relPath);
          break;
        case 'hostFetch':
          value = await options.host?.hostFetch?.(req.pluginId, req.url, req.init, call);
          break;
        case 'hostExec':
          value = await options.host?.hostExec?.(req.pluginId, req.command, req.args, req.opts, call);
          break;
        case 'hostStorageGet':
          value = await readIntoRoom(underWay, `The value for "${req.key}"`, (takeRoom) => options.host?.hostStorageGet?.(req.pluginId, req.key, takeRoom));
          break;
        case 'hostStorageSet':
          await options.host?.hostStorageSet?.(req.pluginId, req.key, req.value);
          break;
        case 'hostStorageDelete':
          value = await options.host?.hostStorageDelete?.(req.pluginId, req.key);
          break;
        case 'hostStorageList':
          value = await readIntoRoom(underWay, 'The list of its keys', (takeRoom) => options.host?.hostStorageList?.(req.pluginId, req.prefix, takeRoom));
          break;
        case 'uiSelect':
          value = await options.host?.ui?.select?.(req.prompt, req.choices, question());
          break;
        case 'uiConfirm':
          value = await options.host?.ui?.confirm?.(req.prompt, question());
          break;
        case 'uiInput':
          value = await options.host?.ui?.input?.(req.prompt, question());
          break;
        case 'onEventEmitted':
          await options.host?.onEventEmitted?.(req.eventName, req.payload, req.meta);
          break;
      }
      if (pace.isDue()) await pace.rest();
      postToWorker({ type: 'host-async-res', callId, ok: true, value }, bytesToHandOver(value));
    } catch (err) {
      const ser = serializeError(err);
      postToWorker({
        type: 'host-async-res',
        callId,
        ok: false,
        error: ser.error,
        ...(ser.refusal ? { refusal: ser.refusal } : {}),
      });
    } finally {
      questions.delete(callId);
      openHostCalls -= 1;
      signOfLife();
    }
  };

  type Loaded = PluginBundle & Pick<SandboxedPluginInstance, 'grantedCapabilities' | 'hasDeactivate'>;
  let initResolve!: (loaded: Loaded) => void;
  let initReject!: (err: Error) => void;
  let initSettled = false;
  const initPromise = new Promise<Loaded>((resolve, reject) => {
    initResolve = (loaded) => {
      if (initSettled) return;
      initSettled = true;
      resolve(loaded);
    };
    initReject = (err) => {
      if (initSettled) return;
      initSettled = true;
      reject(err);
    };
  });

  let startWatch: Watch | undefined;

  worker.onerror = (ev) => {
    startWatch?.end();
    const err = new Error(`Plugin "${options.pluginId}" worker error: ${ev.message || 'unknown error'}`);
    terminateWorker(err.message, !initSettled ? false : true);
    initReject(err);
  };

  worker.onmessageerror = () => {
    startWatch?.end();
    const err = new Error(`Plugin "${options.pluginId}" worker message deserialization error`);
    terminateWorker(err.message, false);
    initReject(err);
  };

  // Settle caller promises on a fresh macrotask outside `worker.onmessage`'s native
  // dispatch frame so chained `postMessage` / `expect().rejects` continuations never
  // run while Bun's Worker message queue is still mid-dispatch.
  const settleAsync = (fn: () => void): void => {
    setImmediate(fn);
  };

  worker.onmessage = ({ data }: MessageEvent<SentByThread>) => {
    if (disposed) return;
    signOfLife();
    const msg = data.hasBigInts ? fromScriptValue(data.msg) as WorkerToMainMessage : data.msg;
    switch (msg.type) {
      case 'started':
        startWatch = watchThread(timeoutMs + 1_500, initReject);
        return;
      case 'init-res':
        startWatch?.end();
        if (msg.ok && msg.bundle) {
          const loaded = {
            grantedCapabilities: msg.grantedCapabilities ?? capRes.granted,
            ...msg.bundle,
            hasDeactivate: msg.hasDeactivate ?? false,
          };
          settleAsync(() => initResolve(loaded));
        } else {
          const err = reconstructError(msg.error, msg.refusal);
          terminateWorker(err.message, false);
          settleAsync(() => initReject(err));
        }
        return;
      case 'sync-req': {
        const snap = msg.parentCallId !== undefined ? activeCallAsyncSnapshots.get(msg.parentCallId) : undefined;
        const callWs =
          normalizePluginWorkspaceRoot(msg.workspaceRoot)
          ?? (msg.parentCallId !== undefined ? activeCallWorkspaceRoots.get(msg.parentCallId) : undefined);
        const exec = (): void => runWithPluginWorkspaceRoot(callWs, () => handleSyncRequest(msg.reqId, msg.req));
        if (snap) {
          snap(exec);
        } else {
          exec();
        }
        return;
      }
      case 'host-async-req': {
        const snap = msg.parentCallId !== undefined ? activeCallAsyncSnapshots.get(msg.parentCallId) : undefined;
        const callWs =
          normalizePluginWorkspaceRoot(msg.workspaceRoot)
          ?? (msg.parentCallId !== undefined ? activeCallWorkspaceRoots.get(msg.parentCallId) : undefined);
        const exec = (): Promise<void> =>
          runWithPluginWorkspaceRoot(callWs, () => handleAsyncHostCall(msg.callId, msg.req));
        if (snap) {
          void snap(exec);
        } else {
          void exec();
        }
        return;
      }
      case 'host-async-over':
        questions.get(msg.callId)?.abort();
        return;
      case 'host-log':
        for (const { level, text, leftOut } of msg.lines) options.host?.log?.(level, text, leftOut);
        return;
      case 'host-ui-notify':
        options.host?.ui?.notify?.(msg.message, msg.level);
        return;
      case 'host-ui-status':
        options.host?.ui?.setStatus?.(msg.key, msg.text);
        return;
      case 'host-ui-widget':
        options.host?.ui?.setWidget?.(msg.id, msg.content);
        return;
      case 'host-quarantined':
        terminateWorker(msg.reason, true);
        return;
      case 'cmd-print': {
        const print = pendingVmCalls.get(msg.callId)?.onPrint;
        if (print) for (const line of msg.lines) print(line);
        return;
      }
      case 'vm-res': {
        const pending = pendingVmCalls.get(msg.callId);
        if (!pending) return;
        pendingVmCalls.delete(msg.callId);
        if (msg.ok) {
          const val = msg.panelOutput !== undefined ? msg.panelOutput : msg.value;
          settleAsync(() => pending.resolve(val));
        } else {
          const err = reconstructError(msg.error, msg.refusal);
          settleAsync(() => pending.reject(err));
        }
        return;
      }
    }
  };

  postToWorker({
    type: 'init',
    interruptBuf,
    syncBuf,
    options: {
      pluginId: options.pluginId,
      pluginDir: options.pluginDir,
      ...(options.entry !== undefined ? { entry: options.entry } : {}),
      // A Buffer does not arrive as one. The worker reads the files it needs and compares them with the snapshot.
      ...(options.snapshot !== undefined ? { snapshot: { ...options.snapshot, fileContents: {} } } : {}),
      ...(options.bundle !== undefined ? { bundle: options.bundle } : {}),
      hasBeforeStart: options.beforeStart !== undefined,
      trustTier: options.trustTier,
      ...(options.declaredCapabilities !== undefined ? { declaredCapabilities: options.declaredCapabilities } : {}),
      ...(options.allowedDomains !== undefined ? { allowedDomains: options.allowedDomains } : {}),
      ...(options.allowedPaths !== undefined ? { allowedPaths: options.allowedPaths } : {}),
      ...(options.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.memoryBytes !== undefined ? { memoryBytes: options.memoryBytes } : {}),
      hasHostFsRead: Boolean(options.host?.hostFsRead),
      hasHostFsWrite: Boolean(options.host?.hostFsWrite),
      hasHostFsListDir: Boolean(options.host?.hostFsListDir),
      hasHostFsExists: Boolean(options.host?.hostFsExists),
      hasHostFetch: Boolean(options.host?.hostFetch),
      hasHostExec: Boolean(options.host?.hostExec),
      hasHostStorageGet: Boolean(options.host?.hostStorageGet),
      hasHostStorageSet: Boolean(options.host?.hostStorageSet),
      hasHostStorageDelete: Boolean(options.host?.hostStorageDelete),
      hasHostStorageList: Boolean(options.host?.hostStorageList),
      hasUiSelect: Boolean(options.host?.ui?.select),
      hasUiConfirm: Boolean(options.host?.ui?.confirm),
      hasUiInput: Boolean(options.host?.ui?.input),
      hasOnEventEmitted: Boolean(options.host?.onEventEmitted),
      hasReserveEventEmit: Boolean(options.host?.reserveEventEmit),
    },
  });

  const giveUp = (): void => {
    startWatch?.end();
    const msg = `Plugin "${options.pluginId}" is not loaded any further`;
    terminateWorker(msg);
    initReject(new Error(msg));
  };
  options.signal?.addEventListener('abort', giveUp, { once: true });
  const loaded = await initPromise.finally(() => options.signal?.removeEventListener('abort', giveUp));

  return {
    pluginId: options.pluginId,
    trustTier: options.trustTier,
    ...loaded,
    commands,
    tools,
    providers,
    virtualModels,
    gatewayMethods,
    channels,
    hooks,
    panels,
    get disposed(): boolean {
      return disposed;
    },
    emitEvent: async (eventName, payload) => {
      if (disposed) return;
      await invokeWorker({ op: 'emitEvent', eventName, payload });
    },
    deactivate: async () => {
      if (disposed) return;
      leaving.abort(pluginIsEnding(options.pluginId));
      try {
        // One that has nothing to do then is not asked, as its thread can be at work for long
        if (loaded.hasDeactivate) await invokeWorker({ op: 'deactivate' });
      } finally {
        terminateWorker(`Plugin "${options.pluginId}" deactivated`, false);
      }
    },
    dispose: () => {
      terminateWorker(`Plugin "${options.pluginId}" disposed`, false);
    },
  };
}
