/**
 * serve-to-network.ts, what a pairing surface's "Serve it to your network?"
 * yes does inside the daemon: the settings `goodvibes-daemon webui enable
 * --lan` writes, then the daemon's own report that its listener is bound
 * again, so the pairing code is made for the address phones can open.
 *
 * No sleep and no poll: a change of `controlPlane.hostMode` rebinds the
 * listener (daemon/facade.ts), which ends with TRANSPORT_CONNECTED (bound) or
 * TRANSPORT_TERMINAL_FAILURE (it could not bind; the caller's reach check then
 * says so). When the listener already binds the network, only
 * `controlPlane.enabled` changes, which is read per request: nothing rebinds
 * and nothing is waited for.
 */
import type { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import type { RuntimeEventBus } from './index.js';
import type { TransportEvent } from '@goodvibes/engine/platform/events';

export interface ServeDaemonToNetworkOptions {
  /** Maximum time to wait for the listener rebind event before giving up. Default 15 000 ms. */
  readonly timeoutMs?: number;
  /** Optional abort signal to cancel waiting for the listener rebind event. */
  readonly signal?: AbortSignal;
}

const DEFAULT_REBIND_TIMEOUT_MS = 15_000;

export async function serveDaemonToNetwork(
  configManager: Pick<ConfigManager, 'get' | 'setDaemonValues'>,
  runtimeBus: RuntimeEventBus,
  options: ServeDaemonToNetworkOptions = {},
): Promise<void> {
  if (options.signal?.aborted) {
    throw new Error('Cancelled while waiting for the daemon listener to bind to the network.');
  }
  const rebinds = configManager.get('controlPlane.hostMode') !== 'network';
  const timeoutMs = options.timeoutMs ?? DEFAULT_REBIND_TIMEOUT_MS;
  const stops: (() => void)[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let settled = false;
  const cleanup = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (onAbort && options.signal) {
      options.signal.removeEventListener('abort', onAbort);
      onAbort = undefined;
    }
    while (stops.length > 0) {
      stops.pop()?.();
    }
  };

  let bound: Promise<void> = Promise.resolve();
  if (rebinds) {
    bound = new Promise<void>((resolve, reject) => {
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve();
      };
      const daemonListener = (transportId: unknown): void => {
        if (String(transportId ?? '').startsWith('daemon:http')) finish();
      };
      stops.push(
        runtimeBus.on<Extract<TransportEvent, { type: 'TRANSPORT_CONNECTED' }>>('TRANSPORT_CONNECTED', (envelope) => daemonListener(envelope.payload?.transportId)),
        runtimeBus.on<Extract<TransportEvent, { type: 'TRANSPORT_TERMINAL_FAILURE' }>>('TRANSPORT_TERMINAL_FAILURE', (envelope) => daemonListener(envelope.payload?.transportId)),
      );
      if (options.signal) {
        onAbort = () => finish(new Error('Cancelled while waiting for the daemon listener to bind to the network.'));
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          finish(new Error(`Timed out after ${timeoutMs}ms waiting for the daemon listener to bind to the network.`));
        }, timeoutMs);
        timer.unref?.();
      }
    });
  }

  try {
    configManager.setDaemonValues({ 'controlPlane.hostMode': 'network', 'web.hostMode': 'network', 'controlPlane.enabled': true });
  } catch (error) {
    settled = true;
    cleanup();
    throw error;
  }

  try {
    await bound;
  } finally {
    cleanup();
  }
}
