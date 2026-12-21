import type { EventEnvelope } from '@goodvibes/contracts';

export type DeviceCapabilityId = 'camera' | 'screen' | 'location' | 'clipboard' | 'notify';
export type DeviceGrantDecision = 'ask' | 'allow' | 'deny';
export type DeviceGrants = Readonly<Record<DeviceCapabilityId, DeviceGrantDecision>>;

export const DEVICE_CAPABILITIES: readonly DeviceCapabilityId[] = [
  'camera',
  'screen',
  'location',
  'clipboard',
  'notify',
];

/** Default fail-closed grant policy requiring explicit approval before execution. */
export const DEFAULT_DEVICE_GRANTS: DeviceGrants = {
  camera: 'ask',
  screen: 'ask',
  location: 'ask',
  clipboard: 'ask',
  notify: 'ask',
};

export interface MobilePhoneCommandEvent {
  readonly eventType: 'phone.command' | 'node.dispatch';
  readonly commandId: string;
  readonly deviceId?: string | undefined;
  readonly command: string;
  readonly capability: DeviceCapabilityId;
  readonly args?: Readonly<Record<string, unknown>> | undefined;
  readonly issuedAtMs?: number | undefined;
  readonly expiresAtMs?: number | undefined;
}

export interface PhoneCommandResultPayload {
  readonly commandId: string;
  readonly deviceId?: string | undefined;
  readonly ok: boolean;
  readonly output?: unknown;
  readonly error?: string | undefined;
}

export interface MobilePhoneNodeCapabilities {
  readonly captureCamera?: (args?: Readonly<Record<string, unknown>>) => Promise<unknown>;
  readonly captureScreen?: (args?: Readonly<Record<string, unknown>>) => Promise<unknown>;
  readonly getLocation?: (args?: Readonly<Record<string, unknown>>) => Promise<unknown>;
  readonly readClipboard?: (args?: Readonly<Record<string, unknown>>) => Promise<unknown>;
  readonly sendNotification?: (args?: Readonly<Record<string, unknown>>) => Promise<unknown>;
}

export interface MobilePhoneNodeClient {
  subscribeEvents(fn: (envelope: unknown) => void): () => void;
  call<TResult = unknown>(method: string, params?: unknown): Promise<TResult>;
}

export interface MobilePhoneNodeAttachOptions {
  readonly drainOnAttach?: boolean | undefined;
}

export interface MobilePhoneNodeBridgeOptions {
  readonly deviceId: string;
  readonly initialGrants?: Partial<DeviceGrants> | undefined;
  readonly capabilities?: MobilePhoneNodeCapabilities | undefined;
  readonly confirmAsk?: ((capability: DeviceCapabilityId, command: MobilePhoneCommandEvent) => Promise<boolean>) | undefined;
  readonly maxDedupeEntries?: number | undefined;
  readonly nowFn?: (() => number) | undefined;
  readonly onResult?: ((result: PhoneCommandResultPayload, command: MobilePhoneCommandEvent) => void) | undefined;
}

const DEFAULT_MAX_DEDUPE_ENTRIES = 512;

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeCapability(commandName: string): DeviceCapabilityId | null {
  const lowered = commandName.trim().toLowerCase();
  switch (lowered) {
    case 'camera':
    case 'camera.capture':
    case 'capture_camera':
      return 'camera';
    case 'screen':
    case 'screen.capture':
    case 'capture_screen':
      return 'screen';
    case 'location':
    case 'location.get':
    case 'get_location':
      return 'location';
    case 'clipboard':
    case 'clipboard.read':
    case 'read_clipboard':
      return 'clipboard';
    case 'notify':
    case 'notification':
    case 'send_notification':
      return 'notify';
    default:
      return null;
  }
}

/**
 * Parse a `phone.command` or `node.dispatch` event from either a daemon `EventEnvelope`
 * or a raw event object. Returns `null` for unrelated or malformed events.
 */
export function parsePhoneCommandEnvelope(envelope: unknown): MobilePhoneCommandEvent | null {
  if (!isJsonRecord(envelope)) return null;
  const candidate = isJsonRecord(envelope['event']) ? envelope['event'] : envelope;
  const rawType = typeof candidate['type'] === 'string'
    ? candidate['type']
    : typeof candidate['event'] === 'string'
      ? candidate['event']
      : '';
  if (rawType !== 'phone.command' && rawType !== 'node.dispatch') return null;

  const commandId = typeof candidate['commandId'] === 'string'
    ? candidate['commandId'].trim()
    : typeof candidate['workId'] === 'string'
      ? candidate['workId'].trim()
      : '';
  const command = typeof candidate['command'] === 'string'
    ? candidate['command'].trim()
    : typeof candidate['capability'] === 'string'
      ? candidate['capability'].trim()
      : '';
  if (!commandId || !command) return null;

  const capability = normalizeCapability(command);
  if (!capability) return null;

  const deviceId = typeof candidate['deviceId'] === 'string' && candidate['deviceId'].trim().length > 0
    ? candidate['deviceId'].trim()
    : undefined;
  const args = isJsonRecord(candidate['args'])
    ? candidate['args']
    : isJsonRecord(candidate['params'])
      ? candidate['params']
      : undefined;
  const issuedAtMs = typeof candidate['issuedAtMs'] === 'number' && Number.isFinite(candidate['issuedAtMs'])
    ? candidate['issuedAtMs']
    : undefined;
  const expiresAtMs = typeof candidate['expiresAtMs'] === 'number' && Number.isFinite(candidate['expiresAtMs'])
    ? candidate['expiresAtMs']
    : undefined;

  return {
    eventType: rawType,
    commandId,
    ...(deviceId ? { deviceId } : {}),
    command,
    capability,
    ...(args ? { args } : {}),
    ...(issuedAtMs !== undefined ? { issuedAtMs } : {}),
    ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
  };
}

/**
 * Native Phone Node command executor with per-capability `DeviceGrants` enforcement,
 * bounded command deduplication, expiry checking, and `phone.commandResult` dispatch.
 */
export class MobilePhoneNodeBridge {
  private readonly deviceId: string;
  private grants: DeviceGrants;
  private readonly capabilities: MobilePhoneNodeCapabilities;
  private readonly confirmAsk?: ((capability: DeviceCapabilityId, command: MobilePhoneCommandEvent) => Promise<boolean>) | undefined;
  private readonly maxDedupeEntries: number;
  private readonly nowFn: () => number;
  private readonly onResult?: ((result: PhoneCommandResultPayload, command: MobilePhoneCommandEvent) => void) | undefined;
  private readonly seenCommandIds = new Set<string>();
  private readonly seenQueue: string[] = [];

  constructor(options: MobilePhoneNodeBridgeOptions) {
    const cleanDeviceId = options.deviceId.trim();
    if (!cleanDeviceId) {
      throw new Error('deviceId is required for MobilePhoneNodeBridge');
    }
    this.deviceId = cleanDeviceId;
    this.grants = {
      ...DEFAULT_DEVICE_GRANTS,
      ...(options.initialGrants ?? {}),
    };
    this.capabilities = options.capabilities ?? {};
    this.confirmAsk = options.confirmAsk;
    this.maxDedupeEntries = Math.max(16, Math.floor(options.maxDedupeEntries ?? DEFAULT_MAX_DEDUPE_ENTRIES));
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.onResult = options.onResult;
  }

  getGrants(): DeviceGrants {
    return { ...this.grants };
  }

  setGrant(capability: DeviceCapabilityId, decision: DeviceGrantDecision): DeviceGrants {
    this.grants = { ...this.grants, [capability]: decision };
    return this.getGrants();
  }

  private rememberCommand(commandId: string): boolean {
    if (this.seenCommandIds.has(commandId)) return false;
    this.seenCommandIds.add(commandId);
    this.seenQueue.push(commandId);
    while (this.seenQueue.length > this.maxDedupeEntries) {
      const oldest = this.seenQueue.shift();
      if (oldest !== undefined) this.seenCommandIds.delete(oldest);
    }
    return true;
  }

  private invokeCapability(
    capability: DeviceCapabilityId,
    args?: Readonly<Record<string, unknown>>,
  ): Promise<unknown> | null {
    switch (capability) {
      case 'camera':
        return this.capabilities.captureCamera ? this.capabilities.captureCamera(args) : null;
      case 'screen':
        return this.capabilities.captureScreen ? this.capabilities.captureScreen(args) : null;
      case 'location':
        return this.capabilities.getLocation ? this.capabilities.getLocation(args) : null;
      case 'clipboard':
        return this.capabilities.readClipboard ? this.capabilities.readClipboard(args) : null;
      case 'notify':
        return this.capabilities.sendNotification ? this.capabilities.sendNotification(args) : null;
    }
  }

  async executeCommand(
    command: MobilePhoneCommandEvent,
    options?: { readonly isCancelled?: (() => boolean) | undefined },
  ): Promise<PhoneCommandResultPayload | null> {
    if (options?.isCancelled?.()) {
      return null;
    }
    if (!command.deviceId || command.deviceId !== this.deviceId) {
      return null;
    }
    if (!this.rememberCommand(command.commandId)) {
      return null;
    }

    if (command.expiresAtMs !== undefined && this.nowFn() >= command.expiresAtMs) {
      const expired: PhoneCommandResultPayload = {
        commandId: command.commandId,
        deviceId: this.deviceId,
        ok: false,
        error: `Phone command "${command.commandId}" expired before execution`,
      };
      this.onResult?.(expired, command);
      return expired;
    }

    const decision = this.grants[command.capability];
    if (decision === 'deny') {
      const denied: PhoneCommandResultPayload = {
        commandId: command.commandId,
        deviceId: this.deviceId,
        ok: false,
        error: `Capability "${command.capability}" is denied on device "${this.deviceId}"`,
      };
      this.onResult?.(denied, command);
      return denied;
    }

    if (decision === 'ask') {
      if (!this.confirmAsk) {
        const unapproved: PhoneCommandResultPayload = {
          commandId: command.commandId,
          deviceId: this.deviceId,
          ok: false,
          error: `Capability "${command.capability}" requires user confirmation on device "${this.deviceId}"`,
        };
        this.onResult?.(unapproved, command);
        return unapproved;
      }
      let approved = false;
      try {
        approved = await this.confirmAsk(command.capability, command);
      } catch {
        approved = false;
      }
      if (options?.isCancelled?.()) {
        return null;
      }
      if (!approved) {
        const rejected: PhoneCommandResultPayload = {
          commandId: command.commandId,
          deviceId: this.deviceId,
          ok: false,
          error: `User declined capability "${command.capability}"`,
        };
        this.onResult?.(rejected, command);
        return rejected;
      }
      if (command.expiresAtMs !== undefined && this.nowFn() >= command.expiresAtMs) {
        const expired: PhoneCommandResultPayload = {
          commandId: command.commandId,
          deviceId: this.deviceId,
          ok: false,
          error: `Phone command "${command.commandId}" expired before execution`,
        };
        this.onResult?.(expired, command);
        return expired;
      }
      if (this.grants[command.capability] === 'deny') {
        const denied: PhoneCommandResultPayload = {
          commandId: command.commandId,
          deviceId: this.deviceId,
          ok: false,
          error: `Capability "${command.capability}" is denied on device "${this.deviceId}"`,
        };
        this.onResult?.(denied, command);
        return denied;
      }
    }

    if (options?.isCancelled?.()) {
      return null;
    }

    const handlerPromise = this.invokeCapability(command.capability, command.args);
    if (!handlerPromise) {
      const unavailable: PhoneCommandResultPayload = {
        commandId: command.commandId,
        deviceId: this.deviceId,
        ok: false,
        error: `Capability "${command.capability}" is not implemented on this device`,
      };
      this.onResult?.(unavailable, command);
      return unavailable;
    }

    try {
      const output = await handlerPromise;
      const result: PhoneCommandResultPayload = {
        commandId: command.commandId,
        deviceId: this.deviceId,
        ok: true,
        output,
      };
      this.onResult?.(result, command);
      return result;
    } catch (err) {
      const result: PhoneCommandResultPayload = {
        commandId: command.commandId,
        deviceId: this.deviceId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      this.onResult?.(result, command);
      return result;
    }
  }

  private async executeAndReport(
    client: MobilePhoneNodeClient,
    envelope: unknown,
    isDetached: () => boolean = () => false,
  ): Promise<boolean> {
    if (isDetached()) return false;
    const command = parsePhoneCommandEnvelope(envelope);
    if (!command) return false;
    const result = await this.executeCommand(command, { isCancelled: isDetached });
    if (!result || isDetached()) return false;
    await client.call('phone.commandResult', result).catch(() => {});
    return true;
  }

  /**
   * Poll `phone.pendingCommands` on the daemon for this device and route every queued
   * command through the same deduplication, expiry, grant enforcement, execution, and
   * `phone.commandResult` reporting path as live `phone.command` events.
   */
  async drainPending(
    client: MobilePhoneNodeClient,
    isDetached: () => boolean = () => false,
  ): Promise<number> {
    if (isDetached()) return 0;
    const res = await client.call<{ readonly commands?: readonly unknown[] }>(
      'phone.pendingCommands',
      { deviceId: this.deviceId },
    );
    if (isDetached()) return 0;
    const commands = Array.isArray(res?.commands) ? res.commands : [];
    let handled = 0;
    for (const rawCommand of commands) {
      if (isDetached()) break;
      const executed = await this.executeAndReport(client, rawCommand, isDetached);
      if (executed) handled += 1;
    }
    return handled;
  }

  /**
   * Subscribe to daemon events on `client`, drain queued `phone.pendingCommands`
   * (unless `drainOnAttach === false`), execute matching `phone.command` events,
   * and report outcomes back via `phone.commandResult`.
   */
  attach(client: MobilePhoneNodeClient, options?: MobilePhoneNodeAttachOptions): () => void {
    let detached = false;
    const isDetached = (): boolean => detached;

    const unsubscribe = client.subscribeEvents((envelope) => {
      void this.executeAndReport(client, envelope, isDetached).catch(() => {});
    });

    if (options?.drainOnAttach !== false) {
      void this.drainPending(client, isDetached).catch(() => {});
    }

    return () => {
      detached = true;
      unsubscribe();
    };
  }
}

// ─── Live Activity Turn-Progress Formatter (iOS ActivityKit / Android Live Updates) ─

export type LiveActivityStatus = 'idle' | 'running' | 'awaiting_approval' | 'completed' | 'failed';

export interface LiveActivityTurnState {
  readonly sessionId: string;
  readonly title: string;
  readonly status: LiveActivityStatus;
  readonly statusLabel: string;
  readonly stepLabel?: string | undefined;
  readonly progress: number;
  readonly startedAt: number;
  readonly elapsedMs: number;
  readonly pendingApprovalCount: number;
  readonly updatedAt: number;
}

export interface FormatLiveActivityInput {
  readonly sessionId: string;
  readonly title: string;
  readonly status: LiveActivityStatus;
  readonly stepLabel?: string | undefined;
  readonly progress?: number | undefined;
  readonly startedAt?: number | undefined;
  readonly pendingApprovalCount?: number | undefined;
  readonly nowMs?: number | undefined;
}

const STATUS_LABELS: Readonly<Record<LiveActivityStatus, string>> = {
  idle: 'Ready',
  running: 'Working',
  awaiting_approval: 'Approval Needed',
  completed: 'Done',
  failed: 'Failed',
};

function clampProgress(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

/**
 * Pure, deterministic formatter producing a JSON-serializable payload for
 * iOS Live Activities (ActivityKit) and Android Live Updates.
 */
export function formatLiveActivityState(input: FormatLiveActivityInput): LiveActivityTurnState {
  const nowMs = input.nowMs ?? Date.now();
  const startedAt = input.startedAt ?? nowMs;
  const elapsedMs = Math.max(0, nowMs - startedAt);
  const pendingApprovalCount = Math.max(0, Math.floor(input.pendingApprovalCount ?? 0));
  const defaultProgress = input.status === 'completed'
    ? 1
    : input.status === 'idle'
      ? 0
      : input.status === 'running'
        ? 0.5
        : input.status === 'awaiting_approval'
          ? 0.65
          : 1;

  return {
    sessionId: input.sessionId.trim(),
    title: input.title.trim() || 'GoodVibes Session',
    status: input.status,
    statusLabel: STATUS_LABELS[input.status],
    ...(input.stepLabel?.trim() ? { stepLabel: input.stepLabel.trim() } : {}),
    progress: clampProgress(input.progress ?? defaultProgress),
    startedAt,
    elapsedMs,
    pendingApprovalCount,
    updatedAt: nowMs,
  };
}

/**
 * Reduce a canonical `@goodvibes/contracts` `EventEnvelope` into an updated
 * `LiveActivityTurnState`. Returns `prev` unchanged for events targeting other sessions.
 */
export function applyEventToLiveActivity(
  prev: LiveActivityTurnState,
  envelope: EventEnvelope,
  nowFn: () => number = () => Date.now(),
): LiveActivityTurnState {
  const ev = envelope.event;
  const nowMs = nowFn();

  switch (ev.type) {
    case 'turn.started': {
      if (prev.sessionId && ev.sessionId !== prev.sessionId) return prev;
      return formatLiveActivityState({
        sessionId: ev.sessionId,
        title: prev.title,
        status: 'running',
        stepLabel: 'Thinking',
        progress: 0.15,
        startedAt: nowMs,
        pendingApprovalCount: 0,
        nowMs,
      });
    }
    case 'turn.tool_call': {
      if (ev.sessionId !== prev.sessionId) return prev;
      return formatLiveActivityState({
        sessionId: prev.sessionId,
        title: prev.title,
        status: prev.pendingApprovalCount > 0 ? 'awaiting_approval' : 'running',
        stepLabel: ev.tool.label || ev.tool.toolName,
        progress: Math.min(0.9, Math.max(prev.progress, 0.35) + 0.08),
        startedAt: prev.startedAt,
        pendingApprovalCount: prev.pendingApprovalCount,
        nowMs,
      });
    }
    case 'turn.tool_result': {
      if (ev.sessionId !== prev.sessionId) return prev;
      return formatLiveActivityState({
        sessionId: prev.sessionId,
        title: prev.title,
        status: prev.pendingApprovalCount > 0 ? 'awaiting_approval' : 'running',
        stepLabel: ev.status === 'error' ? 'Tool failed' : 'Reviewing result',
        progress: Math.min(0.92, Math.max(prev.progress, 0.5)),
        startedAt: prev.startedAt,
        pendingApprovalCount: prev.pendingApprovalCount,
        nowMs,
      });
    }
    case 'approval.requested': {
      if (ev.approval.sessionId !== prev.sessionId) return prev;
      const nextCount = prev.pendingApprovalCount + 1;
      return formatLiveActivityState({
        sessionId: prev.sessionId,
        title: prev.title,
        status: 'awaiting_approval',
        stepLabel: `Approval required (${nextCount})`,
        progress: Math.max(prev.progress, 0.6),
        startedAt: prev.startedAt,
        pendingApprovalCount: nextCount,
        nowMs,
      });
    }
    case 'approval.resolved': {
      if (ev.approval.sessionId !== prev.sessionId) return prev;
      const nextCount = Math.max(0, prev.pendingApprovalCount - 1);
      return formatLiveActivityState({
        sessionId: prev.sessionId,
        title: prev.title,
        status: nextCount > 0 ? 'awaiting_approval' : 'running',
        stepLabel: nextCount > 0 ? `Approval required (${nextCount})` : 'Resuming',
        progress: prev.progress,
        startedAt: prev.startedAt,
        pendingApprovalCount: nextCount,
        nowMs,
      });
    }
    case 'turn.completed': {
      if (ev.sessionId !== prev.sessionId) return prev;
      return formatLiveActivityState({
        sessionId: prev.sessionId,
        title: prev.title,
        status: 'completed',
        stepLabel: 'Turn completed',
        progress: 1,
        startedAt: prev.startedAt,
        pendingApprovalCount: 0,
        nowMs,
      });
    }
    case 'turn.cancelled': {
      if (ev.sessionId !== prev.sessionId) return prev;
      return formatLiveActivityState({
        sessionId: prev.sessionId,
        title: prev.title,
        status: 'idle',
        stepLabel: 'Cancelled',
        progress: 0,
        startedAt: prev.startedAt,
        pendingApprovalCount: 0,
        nowMs,
      });
    }
    case 'turn.failed': {
      if (ev.sessionId !== prev.sessionId) return prev;
      return formatLiveActivityState({
        sessionId: prev.sessionId,
        title: prev.title,
        status: 'failed',
        stepLabel: ev.error,
        progress: 1,
        startedAt: prev.startedAt,
        pendingApprovalCount: 0,
        nowMs,
      });
    }
    default:
      return prev;
  }
}
