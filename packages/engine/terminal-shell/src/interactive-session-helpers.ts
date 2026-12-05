/**
 * Shared interactive-shell helpers extracted from the TUI and Agent interactive
 * entry points so fail-closed SSH tool attachment and inline terminal image
 * rendering stay byte-for-byte consistent across both products.
 */
import { isInvocationAdmitted } from '@goodvibes/engine/platform/platform/gate';
import {
  createSshRemoteToolClient,
  createSshStdioTransport,
  installSshToolOverrides,
  parseSshTarget,
  type SshRemoteTarget,
  type SshRemoteToolClient,
  type SshStdioTransport,
} from '@goodvibes/engine/platform/platform/runtime/remote';
import { currentToolExecuteOptions, type ToolRegistry } from '@goodvibes/engine/platform/platform/tools';
import { summarizeError } from '@goodvibes/engine/platform/platform/utils/native-error-summary';
import { detectInlineImageProtocol, emitToolResultImages } from './renderer/inline-images.js';

export interface InteractiveSshAttachOptions {
  readonly spec: string;
  readonly toolRegistry: ToolRegistry;
  readonly checkPermission: (
    tool: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  readonly onCleanup: (cleanup: () => void) => void;
  readonly afterOverride?: ((target: SshRemoteTarget, overridden: readonly string[]) => void) | undefined;
  readonly notify: (message: string) => void;
  readonly pingTimeoutMs?: number | undefined;
}

export interface InteractiveSshAttachHandle {
  readonly target: SshRemoteTarget;
  readonly sshClient: SshRemoteToolClient;
  readonly transport: SshStdioTransport;
  readonly overridden: readonly string[];
}

export interface RemoteStdioMcpChannel {
  send(line: string): void;
  onMessage(cb: (line: string) => void): void;
  onExit(cb: (code: number | null, signal?: string | null) => void): void;
  close(): Promise<void>;
}

export type RemoteStdioMcpSpawner = (
  options: {
    readonly command: string;
    readonly args: readonly string[];
    readonly cwd?: string | undefined;
    readonly env?: Record<string, string> | undefined;
  },
  signal?: AbortSignal,
) => Promise<RemoteStdioMcpChannel>;

export interface RemoteStdioMcpRegistryTarget {
  setRemoteStdioSpawner?: ((spawner: RemoteStdioMcpSpawner | null) => void) | undefined;
}

/**
 * Bind an active SSH attachment's remote MCP stdio spawner onto `mcpRegistry`
 * when the registry exposes `setRemoteStdioSpawner`, adapting `SshRemoteMcpHandle`
 * to the newline-delimited JSON-RPC channel contract and clearing it on teardown.
 * Returns `true` when bound.
 */
export function wireRemoteMcpSpawner(
  mcpRegistry: RemoteStdioMcpRegistryTarget | null | undefined,
  sshAttachment: InteractiveSshAttachHandle | null | undefined,
  onCleanup?: ((cleanup: () => void) => void) | undefined,
): boolean {
  if (!mcpRegistry || typeof mcpRegistry.setRemoteStdioSpawner !== 'function' || !sshAttachment) {
    return false;
  }
  const setSpawner = mcpRegistry.setRemoteStdioSpawner.bind(mcpRegistry);
  setSpawner(async (mcpOptions, signal) => {
    const pendingLines: string[] = [];
    const messageListeners = new Set<(line: string) => void>();
    const exitListeners = new Set<(code: number | null, signal?: string | null) => void>();
    let latchedExit: { readonly code: number | null; readonly stderr?: string | undefined } | undefined;

    const effectiveCwd = mcpOptions.cwd ?? sshAttachment.target.remoteCwd;
    const handle = await sshAttachment.sshClient.spawnMcp(
      {
        command: mcpOptions.command,
        args: mcpOptions.args,
        ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
        ...(mcpOptions.env !== undefined ? { env: mcpOptions.env } : {}),
        onMessage: (notification) => {
          const line = notification.raw
            ?? (notification.message !== undefined ? JSON.stringify(notification.message) : '');
          if (!line) return;
          if (messageListeners.size === 0) {
            pendingLines.push(line);
            return;
          }
          for (const cb of [...messageListeners]) {
            cb(line);
          }
        },
        onExit: (exitCode, stderr) => {
          if (latchedExit !== undefined) return;
          latchedExit = { code: exitCode, ...(stderr !== undefined ? { stderr } : {}) };
          for (const cb of [...exitListeners]) {
            cb(exitCode, null);
          }
        },
      },
      signal,
    );
    return {
      send(line: string): void {
        void handle.send(line).catch(() => { /* exit/close surfaces transport loss */ });
      },
      onMessage(cb: (line: string) => void): void {
        messageListeners.add(cb);
        if (pendingLines.length > 0) {
          const drained = pendingLines.splice(0, pendingLines.length);
          for (const line of drained) {
            cb(line);
          }
        }
      },
      onExit(cb: (code: number | null, signal?: string | null) => void): void {
        exitListeners.add(cb);
        if (latchedExit !== undefined) {
          cb(latchedExit.code, null);
        }
      },
      close(): Promise<void> {
        return handle.close();
      },
    };
  });
  onCleanup?.(() => {
    setSpawner(null);
  });
  return true;
}

/**
 * Fail-closed SSH remote tool shim attachment for interactive TUI and Agent sessions:
 * parses the target, opens the SSH stdio transport, verifies connectivity via a
 * bounded startup `ping`, installs remote tool overrides with local permission
 * gating, and closes the transport on any startup failure (refusing local fallback).
 */
export async function attachInteractiveSshTools(options: InteractiveSshAttachOptions): Promise<InteractiveSshAttachHandle> {
  let sshTransport: SshStdioTransport | undefined;
  try {
    const sshTarget = parseSshTarget(options.spec);
    sshTransport = createSshStdioTransport(sshTarget);
    const activeTransport = sshTransport;
    await activeTransport.ping(AbortSignal.timeout(options.pingTimeoutMs ?? 10_000));
    options.onCleanup(() => activeTransport.close());
    const sshClient = createSshRemoteToolClient({
      target: sshTarget,
      authorize: async (tool, params, signal?: AbortSignal) => {
        // Avoid double-prompting when the orchestrator's PermissionManager already admitted this exact call.
        if (isInvocationAdmitted(tool, params)) return { allowed: true };
        const effectiveSignal = signal ?? currentToolExecuteOptions()?.signal;
        const allowed = await options.checkPermission(tool, params, effectiveSignal);
        return allowed
          ? { allowed: true }
          : { allowed: false, reason: `Local permission gate denied remote ${tool} on ${sshTarget.host}.` };
      },
      transport: activeTransport,
    });
    const overridden = installSshToolOverrides(options.toolRegistry, sshClient);
    options.afterOverride?.(sshTarget, overridden);
    options.notify(
      `[SSH] Remote tool shim active for ${sshTarget.user ? `${sshTarget.user}@` : ''}${sshTarget.host} (${overridden.join(', ')}). Credentials and permission gate stay local.`,
    );
    return {
      target: sshTarget,
      sshClient,
      transport: activeTransport,
      overridden,
    };
  } catch (error) {
    try { sshTransport?.close(); } catch { /* best-effort cleanup */ }
    throw new Error(
      `Could not attach --ssh remote tool shim for "${options.spec}": ${summarizeError(error)}. Refusing to fall back to local tools.`,
    );
  }
}

export interface InlineImageConversationSource {
  getMessageCount(): number;
  getMessageAt(index: number): { readonly content: unknown } | undefined;
  readonly revisionSource: { revision(): number };
}

export interface InlineImageEmitterOptions {
  readonly accessible: boolean;
  readonly getSessionId: () => string;
  readonly conversation: InlineImageConversationSource;
  readonly clearInline: () => void;
  readonly stdout: { write(chunk: string): boolean };
}

/**
 * Revision-cached inline image emitter shared between TUI and Agent interactive loops.
 * Emits newly arrived image parts in inline mode without re-scanning unchanged revisions.
 */
export function createInlineImageEmitter(options: InlineImageEmitterOptions): (inInlineMode: boolean) => void {
  let renderedInlineImageCount = 0;
  let lastImageCheckRevision = -1;
  let lastImageSessionId = options.getSessionId();
  let lastImageMessageCount = 0;

  return (inInlineMode: boolean): void => {
    if (!inInlineMode || options.accessible) return;
    if (detectInlineImageProtocol() === 'none') return;
    const messageCount = options.conversation.getMessageCount();
    const currentSessionId = options.getSessionId();
    if (currentSessionId !== lastImageSessionId || messageCount < lastImageMessageCount) {
      renderedInlineImageCount = 0;
      lastImageCheckRevision = -1;
      lastImageSessionId = currentSessionId;
    }
    const currentRevision = options.conversation.revisionSource.revision();
    if (currentRevision === lastImageCheckRevision) return;
    lastImageCheckRevision = currentRevision;
    lastImageMessageCount = messageCount;
    const images: { base64: string; mediaType: string }[] = [];
    for (let i = 0; i < messageCount; i++) {
      const msg = options.conversation.getMessageAt(i);
      if (msg && Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (
            part !== null
            && typeof part === 'object'
            && (part as { type?: unknown }).type === 'image'
            && typeof (part as { data?: unknown }).data === 'string'
            && typeof (part as { mediaType?: unknown }).mediaType === 'string'
          ) {
            images.push({
              base64: (part as { data: string }).data,
              mediaType: (part as { mediaType: string }).mediaType,
            });
          }
        }
      }
    }
    if (images.length < renderedInlineImageCount) {
      renderedInlineImageCount = images.length;
    } else if (images.length > renderedInlineImageCount) {
      options.clearInline();
      emitToolResultImages(images.slice(renderedInlineImageCount), options.stdout, { accessible: options.accessible });
      renderedInlineImageCount = images.length;
    }
  };
}
