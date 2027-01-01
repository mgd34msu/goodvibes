import type { RiskClass } from '@goodvibes/contracts';
import type { JsonSchemaObject } from '../json-schema.ts';
import type { CapturedPluginDirectorySnapshot, PluginCapability, PluginTrustTier } from './trust.ts';
import type {
  BridgedPluginHookAction,
  BridgedPluginHookType,
  PluginBundle,
  PluginHostExecOptions,
  PluginHostFetchInit,
  PluginPanelRenderedOutput,
  PluginPanelSlot,
  StoredPluginValue,
} from './validators.ts';

/** Bytes that are sent change over to the other thread instead of being copied. See `bytesOfText` for how they have to be made. */
export const bytesToHandOver = (value: unknown): ArrayBuffer[] => (value instanceof Uint8Array && value.buffer instanceof ArrayBuffer ? [value.buffer] : []);

export const PLUGIN_WORKER_INTERRUPT_RUNNING = 0;
export const PLUGIN_WORKER_INTERRUPT_TIMEOUT = 1;
export const PLUGIN_WORKER_INTERRUPT_DISPOSED = 2;
/** The size of `LoadLimitedPluginOptions.interruptBuf`, and where in it the sandbox counts how often it has looked at the script's time. */
export const PLUGIN_WORKER_INTERRUPT_BYTES = 12;
export const PLUGIN_WORKER_LOOKS = 2;

/**
 * SharedArrayBuffer layout for synchronous Worker -> Main host callbacks
 * (`getConfig`, `on*Registered`, `on*Unregistered`, `onEventSubscribed`, `reserveEventEmit`):
 * - Int32[0]: status (0 = waiting, >0 = completed reqId, -1 = disposed/aborted)
 * - Int32[1]: UTF-8 payload byte length
 * - Bytes [16..]: UTF-8 JSON payload
 */
export const PLUGIN_WORKER_SYNC_HEADER_BYTES = 16;
export const PLUGIN_WORKER_SYNC_PAYLOAD_BYTES = 256 * 1024;
export const PLUGIN_WORKER_SYNC_BUFFER_BYTES =
  PLUGIN_WORKER_SYNC_HEADER_BYTES + PLUGIN_WORKER_SYNC_PAYLOAD_BYTES;

export interface SerializedWorkerInitOptions {
  readonly pluginId: string;
  readonly pluginDir: string;
  readonly entry?: string | undefined;
  readonly trustTier: PluginTrustTier;
  readonly declaredCapabilities?: readonly PluginCapability[] | undefined;
  readonly allowedDomains?: readonly string[] | undefined;
  readonly allowedPaths?: readonly string[] | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly memoryBytes?: number | undefined;
  readonly snapshot?: CapturedPluginDirectorySnapshot | undefined;
  readonly bundle?: PluginBundle | undefined;
  readonly hasBeforeStart: boolean;
  readonly hasHostFsRead: boolean;
  readonly hasHostFsWrite: boolean;
  readonly hasHostFsListDir: boolean;
  readonly hasHostFsExists: boolean;
  readonly hasHostFetch: boolean;
  readonly hasHostExec: boolean;
  readonly hasHostStorageGet: boolean;
  readonly hasHostStorageSet: boolean;
  readonly hasHostStorageDelete: boolean;
  readonly hasHostStorageList: boolean;
  readonly hasUiSelect: boolean;
  readonly hasUiConfirm: boolean;
  readonly hasUiInput: boolean;
  readonly hasOnEventEmitted: boolean;
  readonly hasReserveEventEmit: boolean;
}

export interface SerializedToolDescriptor {
  readonly handleId: number;
  readonly name: string;
  readonly description: string;
  readonly riskClass: RiskClass;
  readonly schema: Record<string, unknown>;
  readonly inputSchema: JsonSchemaObject;
}

export interface SerializedCommandDescriptor {
  readonly handleId: number;
  readonly name: string;
  readonly description: string;
}

export interface SerializedProviderDescriptor {
  readonly handleId: number;
  readonly name: string;
  readonly baseURL: string;
  readonly models: readonly unknown[];
  readonly config: Record<string, unknown>;
}

export interface SerializedVirtualModelDescriptor {
  readonly handleId: number;
  readonly id: string;
  readonly displayName?: string | undefined;
  readonly description?: string | undefined;
  readonly providerName?: string | undefined;
}

export interface SerializedGatewayMethodDescriptor {
  readonly handleId: number;
  readonly id: string;
  readonly method: string;
  readonly access: 'public' | 'authenticated' | 'operator' | 'internal';
  readonly transport: readonly ('internal' | 'http' | 'ws' | 'ipc')[];
  readonly descriptor: Record<string, unknown>;
}

export interface SerializedChannelDescriptor {
  readonly handleId: number;
  readonly id: string;
  readonly surface: string;
  readonly webhookPath: string;
  readonly hasSend: boolean;
}

export interface SerializedHookDescriptor {
  readonly handleId: number;
  readonly pattern: string;
  readonly type: BridgedPluginHookType;
  readonly command?: string | undefined;
  readonly prompt?: string | undefined;
  readonly match?: Readonly<Record<string, unknown>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly action?: BridgedPluginHookAction | undefined;
  readonly message?: string | undefined;
}

export interface SerializedPanelDescriptor {
  readonly handleId: number;
  readonly id: string;
  readonly title: string;
  readonly slot?: PluginPanelSlot | undefined;
  readonly description?: string | undefined;
  readonly hasActions: boolean;
}

export interface SerializedTierRefusal {
  readonly message: string;
  readonly capability: string;
  readonly requiredTier: PluginTrustTier;
}

export type SyncBridgeOp =
  | { readonly op: 'getConfig'; readonly key: string }
  | { readonly op: 'getWorkspaceRoot' }
  | { readonly op: 'onCommandRegistered'; readonly descriptor: SerializedCommandDescriptor }
  | { readonly op: 'onCommandUnregistered'; readonly handleId: number }
  | { readonly op: 'onToolRegistered'; readonly descriptor: SerializedToolDescriptor }
  | { readonly op: 'onToolUnregistered'; readonly handleId: number }
  | { readonly op: 'onProviderRegistered'; readonly descriptor: SerializedProviderDescriptor }
  | { readonly op: 'onProviderUnregistered'; readonly handleId: number }
  | { readonly op: 'onVirtualModelRegistered'; readonly descriptor: SerializedVirtualModelDescriptor }
  | { readonly op: 'onVirtualModelUnregistered'; readonly handleId: number }
  | { readonly op: 'onGatewayMethodRegistered'; readonly descriptor: SerializedGatewayMethodDescriptor }
  | { readonly op: 'onGatewayMethodUnregistered'; readonly handleId: number }
  | { readonly op: 'onChannelPluginRegistered'; readonly descriptor: SerializedChannelDescriptor }
  | { readonly op: 'onChannelPluginUnregistered'; readonly handleId: number }
  | { readonly op: 'onHookRegistered'; readonly descriptor: SerializedHookDescriptor }
  | { readonly op: 'onHookUnregistered'; readonly handleId: number }
  | { readonly op: 'onPanelRegistered'; readonly descriptor: SerializedPanelDescriptor }
  | { readonly op: 'onPanelUnregistered'; readonly handleId: number }
  | { readonly op: 'onEventSubscribed'; readonly eventName: string }
  | { readonly op: 'onEventUnsubscribed'; readonly eventName: string }
  | { readonly op: 'reserveEventEmit'; readonly eventName: string };

export interface SyncBridgeResponse {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: string | undefined;
  readonly refusal?: SerializedTierRefusal | undefined;
}

export type AsyncHostCallPayload =
  | { readonly op: 'beforeStart' }
  | { readonly op: 'hostFsRead'; readonly pluginId: string; readonly relPath: string }
  | { readonly op: 'hostFsWrite'; readonly pluginId: string; readonly relPath: string; readonly content: string }
  | { readonly op: 'hostFsListDir'; readonly pluginId: string; readonly relPath?: string | undefined }
  | { readonly op: 'hostFsExists'; readonly pluginId: string; readonly relPath: string }
  | { readonly op: 'hostFetch'; readonly pluginId: string; readonly url: string; readonly init?: PluginHostFetchInit | undefined }
  | { readonly op: 'hostExec'; readonly pluginId: string; readonly command: string; readonly args?: readonly string[] | undefined; readonly opts?: PluginHostExecOptions | undefined }
  | { readonly op: 'hostStorageGet'; readonly pluginId: string; readonly key: string }
  | { readonly op: 'hostStorageSet'; readonly pluginId: string; readonly key: string; readonly value: StoredPluginValue }
  | { readonly op: 'hostStorageDelete'; readonly pluginId: string; readonly key: string }
  | { readonly op: 'hostStorageList'; readonly pluginId: string; readonly prefix?: string | undefined }
  | { readonly op: 'uiSelect'; readonly prompt: string; readonly choices: readonly string[] }
  | { readonly op: 'uiConfirm'; readonly prompt: string }
  | { readonly op: 'uiInput'; readonly prompt: string }
  | {
      readonly op: 'onEventEmitted';
      readonly eventName: string;
      readonly payload: unknown;
      readonly meta?: { readonly inheritedDepth?: number | undefined } | undefined;
    };

export type VmCallPayload =
  | { readonly op: 'toolExecute'; readonly handleId: number; readonly args: Record<string, unknown>; readonly workspaceRoot?: string | undefined }
  | { readonly op: 'commandExecute'; readonly handleId: number; readonly args: string; readonly cmdCtx?: Readonly<Record<string, unknown>> | undefined; readonly workspaceRoot?: string | undefined }
  | { readonly op: 'virtualModelRoute'; readonly handleId: number; readonly ctx: unknown; readonly workspaceRoot?: string | undefined }
  | { readonly op: 'gatewayInvoke'; readonly handleId: number; readonly args: unknown; readonly workspaceRoot?: string | undefined }
  | { readonly op: 'channelWebhook'; readonly handleId: number; readonly body: string; readonly headers: Record<string, string>; readonly query?: Record<string, string> | undefined; readonly workspaceRoot?: string | undefined }
  | { readonly op: 'channelSend'; readonly handleId: number; readonly message: unknown; readonly workspaceRoot?: string | undefined }
  | { readonly op: 'hookInvoke'; readonly handleId: number; readonly payload: unknown; readonly workspaceRoot?: string | undefined }
  | { readonly op: 'panelRender'; readonly handleId: number; readonly width: number; readonly height: number; readonly workspaceRoot?: string | undefined }
  | { readonly op: 'panelRenderStructured'; readonly handleId: number; readonly width: number; readonly height: number; readonly workspaceRoot?: string | undefined }
  | { readonly op: 'panelAction'; readonly handleId: number; readonly actionId: string; readonly payload?: unknown; readonly workspaceRoot?: string | undefined }
  | { readonly op: 'emitEvent'; readonly eventName: string; readonly payload: unknown; readonly workspaceRoot?: string | undefined }
  | { readonly op: 'deactivate'; readonly workspaceRoot?: string | undefined };

export type VmUnregisterTarget =
  | 'tool'
  | 'command'
  | 'provider'
  | 'virtualModel'
  | 'gatewayMethod'
  | 'channel'
  | 'hook'
  | 'panel';

export type MainToWorkerMessage =
  | {
      readonly type: 'init';
      readonly options: SerializedWorkerInitOptions;
      /** See `LoadLimitedPluginOptions.interruptBuf`. */
      readonly interruptBuf: SharedArrayBuffer;
      readonly syncBuf: SharedArrayBuffer;
    }
  | { readonly type: 'vm-call'; readonly callId: number; readonly call: VmCallPayload }
  /** Who waits for this call has stopped it: nothing more begins for it. */
  | { readonly type: 'vm-stop'; readonly callId: number; readonly reason: string }
  | { readonly type: 'vm-unregister'; readonly target: VmUnregisterTarget; readonly handleId: number }
  | { readonly type: 'dispose' }
  | {
      readonly type: 'host-async-res';
      readonly callId: number;
      readonly ok: boolean;
      readonly value?: unknown;
      readonly error?: string | undefined;
      readonly refusal?: SerializedTierRefusal | undefined;
    };

/** What a plugin's thread sends. It says whether there are BigInts in it, so that the service needn't look through all of it. */
export interface SentByThread {
  readonly msg: WorkerToMainMessage;
  readonly hasBigInts: boolean;
}

export interface PluginWorkerLogLine {
  readonly level: string;
  readonly text: string;
  readonly leftOut?: number | undefined;
}

export type WorkerToMainMessage =
  /** The plugin's own code begins to run. */
  | { readonly type: 'started' }
  | {
      readonly type: 'init-res';
      readonly ok: boolean;
      readonly grantedCapabilities?: readonly PluginCapability[] | undefined;
      readonly bundle?: PluginBundle | undefined;
      readonly hasDeactivate?: boolean | undefined;
      readonly error?: string | undefined;
      readonly refusal?: SerializedTierRefusal | undefined;
    }
  | { readonly type: 'sync-req'; readonly reqId: number; readonly req: SyncBridgeOp; readonly parentCallId?: number | undefined; readonly workspaceRoot?: string | undefined }
  | { readonly type: 'host-async-req'; readonly callId: number; readonly req: AsyncHostCallPayload; readonly parentCallId?: number | undefined; readonly workspaceRoot?: string | undefined }
  /** The plugin doesn't wait for the answer to this question any more. */
  | { readonly type: 'host-async-over'; readonly callId: number }
  | { readonly type: 'host-log'; readonly lines: readonly PluginWorkerLogLine[] }
  | { readonly type: 'host-ui-notify'; readonly message: string; readonly level?: string | undefined }
  | { readonly type: 'host-ui-status'; readonly key: string; readonly text: string }
  | { readonly type: 'host-ui-widget'; readonly id: string; readonly content: string }
  | { readonly type: 'host-quarantined'; readonly reason: string }
  | { readonly type: 'cmd-print'; readonly callId: number; readonly lines: readonly string[] }
  | {
      readonly type: 'vm-res';
      readonly callId: number;
      readonly ok: boolean;
      readonly value?: unknown;
      readonly panelOutput?: PluginPanelRenderedOutput | undefined;
      readonly error?: string | undefined;
      readonly refusal?: SerializedTierRefusal | undefined;
    };
