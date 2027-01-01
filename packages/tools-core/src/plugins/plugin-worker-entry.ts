/**
 * Dedicated Bun Worker thread entrypoint for isolated QuickJS-WASM plugin execution.
 *
 * Runs `loadLimitedPluginInSandbox` entirely off the main daemon event loop so
 * synchronous CPU-bound plugin code (`while (true) {}`, heavy JSON parsing, etc.)
 * NEVER blocks daemon RPC/WS/UI handling. Synchronous host hooks (`getConfig`,
 * `on*Registered`, `reserveEventEmit`) use a bounded SharedArrayBuffer + Atomics
 * bridge while async host I/O (`fs`, `fetch`, `exec`, `storage`, `ui.*`) uses
 * non-blocking structured `postMessage` RPC.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { toScriptValue } from '@goodvibes/redaction';
import { runUntilStopped } from './host-calls.ts';
import { loadLimitedPluginInSandbox } from './quickjs-loader.ts';
import { PluginTierRefusalError } from './trust.ts';
import type {
  BridgedPluginChannel,
  BridgedPluginCommand,
  BridgedPluginGatewayMethod,
  BridgedPluginHook,
  BridgedPluginHostCallbacks,
  BridgedPluginPanel,
  BridgedPluginProvider,
  BridgedPluginTool,
  BridgedPluginVirtualModel,
  PluginHostExecResult,
  PluginHostFetchResponse,
  SandboxedPluginInstance,
  StoredPluginValue,
} from './validators.ts';
import {
  bytesToHandOver,
  PLUGIN_WORKER_INTERRUPT_RUNNING,
  PLUGIN_WORKER_LOOKS,
  PLUGIN_WORKER_SYNC_HEADER_BYTES,
  PLUGIN_WORKER_SYNC_PAYLOAD_BYTES,
  type AsyncHostCallPayload,
  type MainToWorkerMessage,
  type PluginWorkerLogLine,
  type SentByThread,
  type SerializedTierRefusal,
  type SyncBridgeOp,
  type SyncBridgeResponse,
  type WorkerToMainMessage,
} from './plugin-worker-protocol.ts';
import {
  getActivePluginWorkspaceRoot,
  normalizePluginWorkspaceRoot,
  runWithPluginWorkspaceRoot,
} from './workspace-context.ts';

declare const self: Worker;

const textDecoder = new TextDecoder();
const activeVmCallIdStore = new AsyncLocalStorage<number>();
const workspaceRootStack: string[] = [];

function resolveWorkerWorkspaceRoot(): string | undefined {
  const active = getActivePluginWorkspaceRoot();
  if (active !== undefined) return active;
  if (workspaceRootStack.length > 0) {
    return normalizePluginWorkspaceRoot(workspaceRootStack[workspaceRootStack.length - 1]);
  }
  return undefined;
}

/** How long the lines of a log are collected, and how many of them go out one by one in that time. */
const LOG_BUNDLE_MS = 50;
const LOG_LINES_AT_ONCE = 100;
let collectingSince = -Infinity;
let sentAtOnce = 0;
let logLines: PluginWorkerLogLine[] = [];

function giveLogLines(): void {
  if (logLines.length === 0) return;
  const lines = logLines;
  logLines = [];
  post({ type: 'host-log', lines });
}

/** A line goes out at once, so that it is there whatever the script does next. Of a script that writes without end, a message each would keep the service busy: those go together. */
function giveLogLine(line: PluginWorkerLogLine): void {
  const now = performance.now();
  if (now - collectingSince >= LOG_BUNDLE_MS) {
    giveLogLines();
    collectingSince = now;
    sentAtOnce = 0;
  }
  if (sentAtOnce < LOG_LINES_AT_ONCE) {
    sentAtOnce += 1;
    post({ type: 'host-log', lines: [line] });
  } else if (logLines.push(line) === 1) {
    setImmediate(giveLogLines);
  }
}

function post(msg: WorkerToMainMessage, handedOver: ArrayBuffer[] = []): void {
  // What the script wrote before this is in the log before it
  if (msg.type !== 'host-log') giveLogLines();
  const given = toScriptValue(msg) as WorkerToMainMessage;
  // It is a copy only when there are some.
  self.postMessage({ msg: given, hasBigInts: given !== msg } satisfies SentByThread, handedOver);
}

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
  return new Error(error ?? 'Host call failed');
}

let instance: SandboxedPluginInstance | undefined;
let interruptView: Int32Array | undefined;
let syncHeader: Int32Array | undefined;
let syncPayloadBytes: Uint8Array | undefined;
let nextSyncReqId = 1;
let nextAsyncCallId = 1;
let nextHandleId = 1;

const pendingAsyncHostCalls = new Map<
  number,
  {
    readonly resolve: (value: unknown) => void;
    readonly reject: (err: Error) => void;
    readonly parentCallId?: number | undefined;
    readonly workspaceRoot?: string | undefined;
  }
>();

const stopOfVmCall = new Map<number, AbortController>();

const commandByHandle = new Map<number, BridgedPluginCommand>();
const commandHandleByObj = new WeakMap<BridgedPluginCommand, number>();
const toolByHandle = new Map<number, BridgedPluginTool>();
const toolHandleByObj = new WeakMap<BridgedPluginTool, number>();
const providerByHandle = new Map<number, BridgedPluginProvider>();
const providerHandleByObj = new WeakMap<BridgedPluginProvider, number>();
const virtualModelByHandle = new Map<number, BridgedPluginVirtualModel>();
const virtualModelHandleByObj = new WeakMap<BridgedPluginVirtualModel, number>();
const gatewayByHandle = new Map<number, BridgedPluginGatewayMethod>();
const gatewayHandleByObj = new WeakMap<BridgedPluginGatewayMethod, number>();
const channelByHandle = new Map<number, BridgedPluginChannel>();
const channelHandleByObj = new WeakMap<BridgedPluginChannel, number>();
const hookByHandle = new Map<number, BridgedPluginHook>();
const hookHandleByObj = new WeakMap<BridgedPluginHook, number>();
const panelByHandle = new Map<number, BridgedPluginPanel>();
const panelHandleByObj = new WeakMap<BridgedPluginPanel, number>();

function callMainSync(req: SyncBridgeOp): unknown {
  if (!syncHeader || !syncPayloadBytes) {
    throw new Error('Plugin worker sync bridge is not initialized');
  }
  const reqId = nextSyncReqId++;
  const parentCallId = activeVmCallIdStore.getStore();
  const workspaceRoot = resolveWorkerWorkspaceRoot();
  Atomics.store(syncHeader, 0, 0);
  post({
    type: 'sync-req',
    reqId,
    req,
    ...(parentCallId !== undefined ? { parentCallId } : {}),
    ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
  });

  while (true) {
    const status = Atomics.load(syncHeader, 0);
    if (status === reqId) break;
    if (status === -1 || (interruptView && Atomics.load(interruptView, 0) !== PLUGIN_WORKER_INTERRUPT_RUNNING)) {
      throw new Error('Plugin worker interrupted while awaiting host response');
    }
    // It answers as soon as it gets to it. That it waits is no standstill of this thread.
    if (interruptView) Atomics.add(interruptView, PLUGIN_WORKER_LOOKS, 1);
    Atomics.wait(syncHeader, 0, 0, 200);
  }

  const len = Atomics.load(syncHeader, 1);
  if (len <= 0 || len > PLUGIN_WORKER_SYNC_PAYLOAD_BYTES) {
    throw new Error('Invalid host sync bridge payload length');
  }
  // Copy out of SharedArrayBuffer before TextDecoder.decode (WHATWG forbids decoding shared views directly)
  const copy = new Uint8Array(len);
  copy.set(syncPayloadBytes.subarray(0, len));
  const parsed = JSON.parse(textDecoder.decode(copy)) as SyncBridgeResponse;
  if (!parsed.ok) {
    throw reconstructError(parsed.error, parsed.refusal);
  }
  return parsed.value;
}

/** `over` is aborted when the plugin doesn't wait for this any more. */
function callMainAsync<T>(req: AsyncHostCallPayload, handedOver?: ArrayBuffer[], over?: AbortSignal): Promise<T> {
  const callId = nextAsyncCallId++;
  const parentCallId = activeVmCallIdStore.getStore();
  const workspaceRoot = resolveWorkerWorkspaceRoot();
  over?.addEventListener('abort', () => {
    if (pendingAsyncHostCalls.has(callId)) post({ type: 'host-async-over', callId });
  }, { once: true });
  return new Promise<T>((resolve, reject) => {
    pendingAsyncHostCalls.set(callId, {
      resolve: (val) => resolve(val as T),
      reject,
      ...(parentCallId !== undefined ? { parentCallId } : {}),
      ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
    });
    post({
      type: 'host-async-req',
      callId,
      req,
      ...(parentCallId !== undefined ? { parentCallId } : {}),
      ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
    }, handedOver);
  });
}

function clearAllHandles(): void {
  commandByHandle.clear();
  toolByHandle.clear();
  providerByHandle.clear();
  virtualModelByHandle.clear();
  gatewayByHandle.clear();
  channelByHandle.clear();
  hookByHandle.clear();
  panelByHandle.clear();
  for (const [, pending] of [...pendingAsyncHostCalls.entries()]) {
    pending.reject(new Error('Plugin worker disposed'));
  }
  pendingAsyncHostCalls.clear();
}

const handleMainMessage = (msg: MainToWorkerMessage): void => {

  if (msg.type === 'host-async-res') {
    const pending = pendingAsyncHostCalls.get(msg.callId);
    if (!pending) return;
    pendingAsyncHostCalls.delete(msg.callId);
    const settle = (): void => {
      if (msg.ok) {
        pending.resolve(msg.value);
      } else {
        pending.reject(reconstructError(msg.error, msg.refusal));
      }
    };
    const settleScoped = (): void => runWithPluginWorkspaceRoot(pending.workspaceRoot, settle);
    if (pending.parentCallId !== undefined) {
      activeVmCallIdStore.run(pending.parentCallId, settleScoped);
    } else {
      settleScoped();
    }
    return;
  }

  if (msg.type === 'dispose') {
    try {
      instance?.dispose();
    } finally {
      instance = undefined;
      clearAllHandles();
    }
    return;
  }

  if (msg.type === 'vm-unregister') {
    switch (msg.target) {
      case 'tool':
        toolByHandle.get(msg.handleId)?.unregister();
        toolByHandle.delete(msg.handleId);
        break;
      case 'command':
        commandByHandle.get(msg.handleId)?.unregister();
        commandByHandle.delete(msg.handleId);
        break;
      case 'provider':
        providerByHandle.get(msg.handleId)?.unregister();
        providerByHandle.delete(msg.handleId);
        break;
      case 'virtualModel':
        virtualModelByHandle.get(msg.handleId)?.unregister();
        virtualModelByHandle.delete(msg.handleId);
        break;
      case 'gatewayMethod':
        gatewayByHandle.get(msg.handleId)?.unregister();
        gatewayByHandle.delete(msg.handleId);
        break;
      case 'channel':
        channelByHandle.get(msg.handleId)?.unregister();
        channelByHandle.delete(msg.handleId);
        break;
      case 'hook':
        hookByHandle.get(msg.handleId)?.unregister();
        hookByHandle.delete(msg.handleId);
        break;
      case 'panel':
        panelByHandle.get(msg.handleId)?.unregister();
        panelByHandle.delete(msg.handleId);
        break;
    }
    return;
  }

  if (msg.type === 'init') {
    interruptView = new Int32Array(msg.interruptBuf);
    syncHeader = new Int32Array(msg.syncBuf, 0, PLUGIN_WORKER_SYNC_HEADER_BYTES / 4);
    syncPayloadBytes = new Uint8Array(msg.syncBuf, PLUGIN_WORKER_SYNC_HEADER_BYTES, PLUGIN_WORKER_SYNC_PAYLOAD_BYTES);

    const opts = msg.options;
    const hostCallbacks: BridgedPluginHostCallbacks = {
      log: (level, text, leftOut) => giveLogLine({ level, text, leftOut }),
      getConfig: (key) => callMainSync({ op: 'getConfig', key }),
      ...(opts.hasHostFsRead
        ? {
            hostFsRead: (pluginId, relPath) =>
              callMainAsync<string>({ op: 'hostFsRead', pluginId, relPath }),
          }
        : {}),
      ...(opts.hasHostFsWrite
        ? {
            hostFsWrite: (pluginId, relPath, content) =>
              callMainAsync<void>({ op: 'hostFsWrite', pluginId, relPath, content }),
          }
        : {}),
      ...(opts.hasHostFsListDir
        ? {
            hostFsListDir: (pluginId, relPath) =>
              callMainAsync<readonly string[]>({ op: 'hostFsListDir', pluginId, relPath }),
          }
        : {}),
      ...(opts.hasHostFsExists
        ? {
            hostFsExists: (pluginId, relPath) =>
              callMainAsync<boolean>({ op: 'hostFsExists', pluginId, relPath }),
          }
        : {}),
      ...(opts.hasHostFetch
        ? {
            hostFetch: (pluginId, url, init) =>
              callMainAsync<PluginHostFetchResponse>({ op: 'hostFetch', pluginId, url, init }),
          }
        : {}),
      ...(opts.hasHostExec
        ? {
            hostExec: (pluginId, command, args, execOpts) =>
              callMainAsync<PluginHostExecResult>({ op: 'hostExec', pluginId, command, args, opts: execOpts }),
          }
        : {}),
      ...(opts.hasHostStorageGet
        ? {
            hostStorageGet: (pluginId, key) =>
              callMainAsync<StoredPluginValue | undefined>({ op: 'hostStorageGet', pluginId, key }),
          }
        : {}),
      ...(opts.hasHostStorageSet
        ? {
            hostStorageSet: (pluginId, key, value) =>
              callMainAsync<void>({ op: 'hostStorageSet', pluginId, key, value }, bytesToHandOver(value)),
          }
        : {}),
      ...(opts.hasHostStorageDelete
        ? {
            hostStorageDelete: (pluginId, key) =>
              callMainAsync<boolean>({ op: 'hostStorageDelete', pluginId, key }),
          }
        : {}),
      ...(opts.hasHostStorageList
        ? {
            hostStorageList: (pluginId, prefix) =>
              callMainAsync<readonly string[]>({ op: 'hostStorageList', pluginId, prefix }),
          }
        : {}),
      onCommandRegistered: (cmd) => {
        const handleId = nextHandleId++;
        commandByHandle.set(handleId, cmd);
        commandHandleByObj.set(cmd, handleId);
        try {
          callMainSync({
            op: 'onCommandRegistered',
            descriptor: { handleId, name: cmd.name, description: cmd.description },
          });
        } catch (err) {
          commandByHandle.delete(handleId);
          throw err;
        }
      },
      onCommandUnregistered: (cmd) => {
        const handleId = commandHandleByObj.get(cmd);
        if (handleId !== undefined) {
          commandByHandle.delete(handleId);
          callMainSync({ op: 'onCommandUnregistered', handleId });
        }
      },
      onToolRegistered: (tool) => {
        const handleId = nextHandleId++;
        toolByHandle.set(handleId, tool);
        toolHandleByObj.set(tool, handleId);
        try {
          callMainSync({
            op: 'onToolRegistered',
            descriptor: {
              handleId,
              name: tool.name,
              description: tool.description,
              riskClass: tool.riskClass,
              schema: tool.schema,
              inputSchema: tool.inputSchema,
            },
          });
        } catch (err) {
          toolByHandle.delete(handleId);
          throw err;
        }
      },
      onToolUnregistered: (tool) => {
        const handleId = toolHandleByObj.get(tool);
        if (handleId !== undefined) {
          toolByHandle.delete(handleId);
          callMainSync({ op: 'onToolUnregistered', handleId });
        }
      },
      onProviderRegistered: (_name, _config, provider) => {
        if (!provider) return;
        const handleId = nextHandleId++;
        providerByHandle.set(handleId, provider);
        providerHandleByObj.set(provider, handleId);
        try {
          callMainSync({
            op: 'onProviderRegistered',
            descriptor: {
              handleId,
              name: provider.name,
              baseURL: provider.baseURL,
              models: provider.models,
              config: provider.config,
            },
          });
        } catch (err) {
          providerByHandle.delete(handleId);
          throw err;
        }
      },
      onProviderUnregistered: (provider) => {
        const handleId = providerHandleByObj.get(provider);
        if (handleId !== undefined) {
          providerByHandle.delete(handleId);
          callMainSync({ op: 'onProviderUnregistered', handleId });
        }
      },
      onVirtualModelRegistered: (model) => {
        const handleId = nextHandleId++;
        virtualModelByHandle.set(handleId, model);
        virtualModelHandleByObj.set(model, handleId);
        try {
          callMainSync({
            op: 'onVirtualModelRegistered',
            descriptor: {
              handleId,
              id: model.id,
              ...(model.displayName !== undefined ? { displayName: model.displayName } : {}),
              ...(model.description !== undefined ? { description: model.description } : {}),
              ...(model.providerName !== undefined ? { providerName: model.providerName } : {}),
            },
          });
        } catch (err) {
          virtualModelByHandle.delete(handleId);
          throw err;
        }
      },
      onVirtualModelUnregistered: (model) => {
        const handleId = virtualModelHandleByObj.get(model);
        if (handleId !== undefined) {
          virtualModelByHandle.delete(handleId);
          callMainSync({ op: 'onVirtualModelUnregistered', handleId });
        }
      },
      onGatewayMethodRegistered: (_desc, _handler, gwMethod) => {
        if (!gwMethod) return;
        const handleId = nextHandleId++;
        gatewayByHandle.set(handleId, gwMethod);
        gatewayHandleByObj.set(gwMethod, handleId);
        try {
          callMainSync({
            op: 'onGatewayMethodRegistered',
            descriptor: {
              handleId,
              id: gwMethod.id,
              method: gwMethod.method,
              access: gwMethod.access,
              transport: gwMethod.transport,
              descriptor: gwMethod.descriptor,
            },
          });
        } catch (err) {
          gatewayByHandle.delete(handleId);
          throw err;
        }
      },
      onGatewayMethodUnregistered: (gwMethod) => {
        const handleId = gatewayHandleByObj.get(gwMethod);
        if (handleId !== undefined) {
          gatewayByHandle.delete(handleId);
          callMainSync({ op: 'onGatewayMethodUnregistered', handleId });
        }
      },
      onChannelPluginRegistered: (channel) => {
        const handleId = nextHandleId++;
        channelByHandle.set(handleId, channel);
        channelHandleByObj.set(channel, handleId);
        try {
          callMainSync({
            op: 'onChannelPluginRegistered',
            descriptor: {
              handleId,
              id: channel.id,
              surface: channel.surface,
              webhookPath: channel.webhookPath,
              hasSend: typeof channel.send === 'function',
            },
          });
        } catch (err) {
          channelByHandle.delete(handleId);
          throw err;
        }
      },
      onChannelPluginUnregistered: (channel) => {
        const handleId = channelHandleByObj.get(channel);
        if (handleId !== undefined) {
          channelByHandle.delete(handleId);
          callMainSync({ op: 'onChannelPluginUnregistered', handleId });
        }
      },
      onHookRegistered: (hook) => {
        const handleId = nextHandleId++;
        hookByHandle.set(handleId, hook);
        hookHandleByObj.set(hook, handleId);
        try {
          callMainSync({
            op: 'onHookRegistered',
            descriptor: {
              handleId,
              pattern: hook.pattern,
              type: hook.type,
              ...(hook.command !== undefined ? { command: hook.command } : {}),
              ...(hook.prompt !== undefined ? { prompt: hook.prompt } : {}),
              ...(hook.match !== undefined ? { match: hook.match } : {}),
              ...(hook.timeoutMs !== undefined ? { timeoutMs: hook.timeoutMs } : {}),
              ...(hook.action !== undefined ? { action: hook.action } : {}),
              ...(hook.message !== undefined ? { message: hook.message } : {}),
            },
          });
        } catch (err) {
          hookByHandle.delete(handleId);
          throw err;
        }
      },
      onHookUnregistered: (hook) => {
        const handleId = hookHandleByObj.get(hook);
        if (handleId !== undefined) {
          hookByHandle.delete(handleId);
          callMainSync({ op: 'onHookUnregistered', handleId });
        }
      },
      onPanelRegistered: (panel) => {
        const handleId = nextHandleId++;
        panelByHandle.set(handleId, panel);
        panelHandleByObj.set(panel, handleId);
        try {
          callMainSync({
            op: 'onPanelRegistered',
            descriptor: {
              handleId,
              id: panel.id,
              title: panel.title,
              ...(panel.slot !== undefined ? { slot: panel.slot } : {}),
              ...(panel.description !== undefined ? { description: panel.description } : {}),
              hasActions: panel.hasActions,
            },
          });
        } catch (err) {
          panelByHandle.delete(handleId);
          throw err;
        }
      },
      onPanelUnregistered: (panel) => {
        const handleId = panelHandleByObj.get(panel);
        if (handleId !== undefined) {
          panelByHandle.delete(handleId);
          callMainSync({ op: 'onPanelUnregistered', handleId });
        }
      },
      onEventSubscribed: (eventName) => {
        callMainSync({ op: 'onEventSubscribed', eventName });
      },
      onEventUnsubscribed: (eventName) => {
        callMainSync({ op: 'onEventUnsubscribed', eventName });
      },
      ...(opts.hasReserveEventEmit
        ? {
            reserveEventEmit: (eventName) =>
              callMainSync({ op: 'reserveEventEmit', eventName }) as { readonly inheritedDepth: number },
          }
        : {}),
      ...(opts.hasOnEventEmitted
        ? {
            onEventEmitted: (eventName, payload, meta) =>
              callMainAsync<void>({ op: 'onEventEmitted', eventName, payload, meta }),
          }
        : {}),
      onQuarantined: (reason) => {
        post({ type: 'host-quarantined', reason });
      },
      ui: {
        notify: (message, level) => {
          post({ type: 'host-ui-notify', message, level });
        },
        setStatus: (key, text) => {
          post({ type: 'host-ui-status', key, text });
        },
        setWidget: (id, content) => {
          post({ type: 'host-ui-widget', id, content });
        },
        ...(opts.hasUiSelect
          ? {
              select: (prompt, choices, { signal }) =>
                callMainAsync<string | undefined>({ op: 'uiSelect', prompt, choices }, undefined, signal),
            }
          : {}),
        ...(opts.hasUiConfirm
          ? {
              confirm: (prompt, { signal }) =>
                callMainAsync<boolean | undefined>({ op: 'uiConfirm', prompt }, undefined, signal),
            }
          : {}),
        ...(opts.hasUiInput
          ? {
              input: (prompt, { signal }) =>
                callMainAsync<string | undefined>({ op: 'uiInput', prompt }, undefined, signal),
            }
          : {}),
      },
    };

    void loadLimitedPluginInSandbox({
      pluginId: opts.pluginId,
      pluginDir: opts.pluginDir,
      ...(opts.entry !== undefined ? { entry: opts.entry } : {}),
      trustTier: opts.trustTier,
      ...(opts.declaredCapabilities !== undefined ? { declaredCapabilities: opts.declaredCapabilities } : {}),
      ...(opts.allowedDomains !== undefined ? { allowedDomains: opts.allowedDomains } : {}),
      ...(opts.allowedPaths !== undefined ? { allowedPaths: opts.allowedPaths } : {}),
      ...(opts.workspaceRoot !== undefined ? { workspaceRoot: opts.workspaceRoot } : {}),
      getWorkspaceRoot: () => {
        const active = resolveWorkerWorkspaceRoot();
        if (active !== undefined) {
          return active;
        }
        const res = callMainSync({ op: 'getWorkspaceRoot' });
        return typeof res === 'string' ? res : (opts.workspaceRoot ?? '');
      },
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.memoryBytes !== undefined ? { memoryBytes: opts.memoryBytes } : {}),
      ...(opts.snapshot !== undefined ? { snapshot: opts.snapshot } : {}),
      ...(opts.bundle !== undefined ? { bundle: opts.bundle } : {}),
      ...(opts.hasBeforeStart ? { beforeStart: () => callMainAsync<void>({ op: 'beforeStart' }) } : {}),
      onStart: () => post({ type: 'started' }),
      interruptBuf: msg.interruptBuf,
      host: hostCallbacks,
    })
      .then((loaded) => {
        instance = loaded;
        post({
          type: 'init-res',
          ok: true,
          grantedCapabilities: loaded.grantedCapabilities,
          bundle: { script: loaded.script, css: loaded.css, leftOut: loaded.leftOut },
          hasDeactivate: loaded.hasDeactivate,
        }, bytesToHandOver(loaded.script));
      })
      .catch((err: unknown) => {
        const ser = serializeError(err);
        post({
          type: 'init-res',
          ok: false,
          error: ser.error,
          ...(ser.refusal ? { refusal: ser.refusal } : {}),
        });
      });
    return;
  }

  if (msg.type === 'vm-stop') {
    stopOfVmCall.get(msg.callId)?.abort(new Error(msg.reason));
    return;
  }

  if (msg.type === 'vm-call') {
    const { callId, call } = msg;
    const stop = new AbortController();
    stopOfVmCall.set(callId, stop);
    const run = async (): Promise<void> => {
      if (!instance) {
        post({ type: 'vm-res', callId, ok: false, error: 'Plugin worker is not initialized or disposed' });
        return;
      }
      try {
        switch (call.op) {
          case 'toolExecute': {
            const tool = toolByHandle.get(call.handleId);
            if (!tool) throw new Error('Tool handle not found or unregistered');
            const value = await tool.execute(call.args);
            post({ type: 'vm-res', callId, ok: true, value });
            return;
          }
          case 'commandExecute': {
            const cmd = commandByHandle.get(call.handleId);
            if (!cmd) throw new Error('Command handle not found or unregistered');
            let lines: string[] = [];
            const give = (): void => {
              if (lines.length === 0) return;
              post({ type: 'cmd-print', callId, lines });
              lines = [];
            };
            try {
              const value = await cmd.execute(
                call.args,
                (line) => {
                  // What the script prints without a pause goes as one message
                  if (lines.push(line) === 1) setImmediate(give);
                },
                call.cmdCtx,
              );
              give();
              post({ type: 'vm-res', callId, ok: true, value });
            } finally {
              give();
            }
            return;
          }
          case 'virtualModelRoute': {
            const vm = virtualModelByHandle.get(call.handleId);
            if (!vm) throw new Error('Virtual model handle not found or unregistered');
            const value = await vm.route(call.ctx);
            post({ type: 'vm-res', callId, ok: true, value });
            return;
          }
          case 'gatewayInvoke': {
            const gw = gatewayByHandle.get(call.handleId);
            if (!gw) throw new Error('Gateway method handle not found or unregistered');
            const value = await gw.invoke(call.args);
            post({ type: 'vm-res', callId, ok: true, value });
            return;
          }
          case 'channelWebhook': {
            const ch = channelByHandle.get(call.handleId);
            if (!ch) throw new Error('Channel handle not found or unregistered');
            const value = await ch.handleWebhook(call.body, call.headers, call.query);
            post({ type: 'vm-res', callId, ok: true, value });
            return;
          }
          case 'channelSend': {
            const ch = channelByHandle.get(call.handleId);
            if (!ch || !ch.send) throw new Error('Channel send handler not found or unregistered');
            const value = await ch.send(call.message);
            post({ type: 'vm-res', callId, ok: true, value });
            return;
          }
          case 'hookInvoke': {
            const hook = hookByHandle.get(call.handleId);
            if (!hook) throw new Error('Hook handle not found or unregistered');
            const value = await hook.invoke(call.payload);
            post({ type: 'vm-res', callId, ok: true, value });
            return;
          }
          case 'panelRender': {
            const panel = panelByHandle.get(call.handleId);
            if (!panel) throw new Error('Panel handle not found or unregistered');
            const value = await panel.render(call.width, call.height);
            post({ type: 'vm-res', callId, ok: true, value });
            return;
          }
          case 'panelRenderStructured': {
            const panel = panelByHandle.get(call.handleId);
            if (!panel) throw new Error('Panel handle not found or unregistered');
            const panelOutput = await panel.renderStructured(call.width, call.height);
            post({ type: 'vm-res', callId, ok: true, panelOutput });
            return;
          }
          case 'panelAction': {
            const panel = panelByHandle.get(call.handleId);
            if (!panel || !panel.onAction) throw new Error('Panel action handler not found or unregistered');
            const value = await panel.onAction(call.actionId, call.payload);
            post({ type: 'vm-res', callId, ok: true, value });
            return;
          }
          case 'emitEvent': {
            await instance.emitEvent(call.eventName, call.payload);
            post({ type: 'vm-res', callId, ok: true });
            return;
          }
          case 'deactivate': {
            await instance.deactivate();
            instance = undefined;
            clearAllHandles();
            post({ type: 'vm-res', callId, ok: true });
            return;
          }
        }
      } catch (err) {
        const ser = serializeError(err);
        post({
          type: 'vm-res',
          callId,
          ok: false,
          error: ser.error,
          ...(ser.refusal ? { refusal: ser.refusal } : {}),
        });
      }
    };
    // Defer execution to a clean macrotask so `self.onmessage` exits before any
    // `postMessage` or `Atomics.wait` runs inside the Worker.
    const scopedWorkspaceRoot = normalizePluginWorkspaceRoot(call.workspaceRoot);
    setImmediate(() => {
      if (scopedWorkspaceRoot !== undefined) {
        workspaceRootStack.push(scopedWorkspaceRoot);
      }
      const p = activeVmCallIdStore.run(callId, () =>
        runUntilStopped(stop.signal, () => runWithPluginWorkspaceRoot(scopedWorkspaceRoot, run)),
      );
      void p.finally(() => stopOfVmCall.delete(callId));
      if (scopedWorkspaceRoot !== undefined) {
        void p.finally(() => {
          const idx = workspaceRootStack.lastIndexOf(scopedWorkspaceRoot);
          if (idx >= 0) {
            workspaceRootStack.splice(idx, 1);
          }
        });
      }
    });
  }
};

self.onmessage = (ev: MessageEvent<MainToWorkerMessage>) => {
  handleMainMessage(ev.data);
};
