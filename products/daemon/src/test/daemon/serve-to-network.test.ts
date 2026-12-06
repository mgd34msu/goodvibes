// Proves: serveDaemonToNetwork awaits TRANSPORT_CONNECTED / TRANSPORT_TERMINAL_FAILURE when widening from local to network, skips waiting when already network, and cleans up runtimeBus listeners on synchronous setDaemonValues throws and AbortSignal cancellation.
// Red when: serveDaemonToNetwork leaks runtimeBus listeners on setDaemonValues throw or abort, fails to resolve on TRANSPORT_CONNECTED / TRANSPORT_TERMINAL_FAILURE, or ignores an aborted AbortSignal.

import { describe, expect, test } from 'bun:test';
import type { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import { createEventEnvelope, RuntimeEventBus } from '../../runtime/index.js';
import { serveDaemonToNetwork } from '../../runtime/serve-to-network.js';

describe('serveDaemonToNetwork', () => {
  test('resolves on TRANSPORT_CONNECTED and TRANSPORT_TERMINAL_FAILURE for daemon:http and skips waiting when already network', async () => {
    const bus = new RuntimeEventBus();

    // Already network: resolves without waiting for any transport event.
    let wroteValues: Record<string, unknown> | undefined;
    const alreadyNetworkConfig = {
      get: () => 'network',
      setDaemonValues: (patch: Record<string, unknown>) => { wroteValues = patch; },
    } as unknown as Pick<ConfigManager, 'get' | 'setDaemonValues'>;
    await serveDaemonToNetwork(alreadyNetworkConfig, bus);
    expect(wroteValues).toEqual({
      'controlPlane.hostMode': 'network',
      'web.hostMode': 'network',
      'controlPlane.enabled': true,
    });

    const ctx = { sessionId: 'daemon-server', traceId: 'test', source: 'daemon-server' };

    // Widening from local -> network: resolves once daemon:http emits TRANSPORT_CONNECTED.
    const wideningConnectedConfig = {
      get: () => 'local',
      setDaemonValues: () => {
        queueMicrotask(() => {
          bus.emit(
            'transport',
            createEventEnvelope('TRANSPORT_CONNECTED', {
              type: 'TRANSPORT_CONNECTED',
              transportId: 'daemon:http:test',
              endpoint: 'http://0.0.0.0:3421',
            }, ctx),
          );
        });
      },
    } as unknown as Pick<ConfigManager, 'get' | 'setDaemonValues'>;
    await serveDaemonToNetwork(wideningConnectedConfig, bus);

    // Widening failure: resolves on TRANSPORT_TERMINAL_FAILURE so caller can report honestly.
    const wideningFailedConfig = {
      get: () => 'local',
      setDaemonValues: () => {
        queueMicrotask(() => {
          bus.emit(
            'transport',
            createEventEnvelope('TRANSPORT_TERMINAL_FAILURE', {
              type: 'TRANSPORT_TERMINAL_FAILURE',
              transportId: 'daemon:http:test',
              error: 'EADDRINUSE',
            }, ctx),
          );
        });
      },
    } as unknown as Pick<ConfigManager, 'get' | 'setDaemonValues'>;
    await serveDaemonToNetwork(wideningFailedConfig, bus);
  });

  test('cleans up runtimeBus listeners when setDaemonValues throws synchronously or AbortSignal aborts', async () => {
    let activeListeners = 0;
    const trackingBus = {
      on: (_type: string, _handler: unknown) => {
        activeListeners += 1;
        let removed = false;
        return () => {
          if (!removed) {
            removed = true;
            activeListeners -= 1;
          }
        };
      },
    } as unknown as RuntimeEventBus;

    const throwingConfig = {
      get: () => 'local',
      setDaemonValues: () => { throw new Error('disk full'); },
    } as unknown as Pick<ConfigManager, 'get' | 'setDaemonValues'>;
    await expect(serveDaemonToNetwork(throwingConfig, trackingBus)).rejects.toThrow('disk full');
    expect(activeListeners).toBe(0);

    const controller = new AbortController();
    const abortingConfig = {
      get: () => 'local',
      setDaemonValues: () => { controller.abort(); },
    } as unknown as Pick<ConfigManager, 'get' | 'setDaemonValues'>;
    await expect(serveDaemonToNetwork(abortingConfig, trackingBus, { signal: controller.signal })).rejects.toThrow('Cancelled');
    expect(activeListeners).toBe(0);

    // Pre-aborted signal rejects before touching config or subscribing.
    let touched = false;
    const untouchedConfig = {
      get: () => { touched = true; return 'local'; },
      setDaemonValues: () => { touched = true; },
    } as unknown as Pick<ConfigManager, 'get' | 'setDaemonValues'>;
    await expect(serveDaemonToNetwork(untouchedConfig, trackingBus, { signal: controller.signal })).rejects.toThrow('Cancelled');
    expect(touched).toBe(false);
    expect(activeListeners).toBe(0);
  });
});
