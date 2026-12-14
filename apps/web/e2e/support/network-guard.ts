import { expect, type BrowserContext } from './pw.ts';

const ALLOWED_LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  '127.0.0.1',
  'localhost',
  '[::1]',
  '::1',
]);

const GUARDED_NETWORK_PROTOCOLS: ReadonlySet<string> = new Set([
  'http:',
  'https:',
  'ws:',
  'wss:',
]);

const ALLOWED_LOCAL_PROTOCOLS: ReadonlySet<string> = new Set([
  'data:',
  'blob:',
]);

export interface LoopbackNetworkGuard {
  readonly blockedRequests: readonly string[];
  assertNoBlockedRequests(): void;
}

/**
 * Installs a browser-side Playwright route guard on `context` that aborts and
 * records any `http:`/`https:`/`ws:`/`wss:` request targeting a non-loopback
 * host (allowing only `127.0.0.1`, `localhost`, `[::1]`, plus `data:`/`blob:`).
 *
 * Paired with Chromium's `--host-resolver-rules` flag in `playwright.config.ts`,
 * this enforces defense-in-depth browser-side network isolation for all E2E runs.
 */
export async function installLoopbackOnlyNetworkGuard(
  context: BrowserContext,
  label = 'browser',
): Promise<LoopbackNetworkGuard> {
  const blockedRequests: string[] = [];

  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = request.url();
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      blockedRequests.push(`[${label}] ${request.method()} ${url} (invalid URL)`);
      try {
        await route.abort('blockedbyclient');
      } catch {
        // Context closed while aborting.
      }
      return;
    }

    const protocol = parsed.protocol.toLowerCase();
    if (ALLOWED_LOCAL_PROTOCOLS.has(protocol)) {
      try {
        await route.continue();
      } catch {
        // Context closed while continuing.
      }
      return;
    }

    if (GUARDED_NETWORK_PROTOCOLS.has(protocol)) {
      const host = parsed.hostname.toLowerCase();
      if (ALLOWED_LOOPBACK_HOSTS.has(host)) {
        try {
          await route.continue();
        } catch {
          // Context closed while continuing.
        }
        return;
      }

      blockedRequests.push(`[${label}] ${request.method()} ${url}`);
      try {
        await route.abort('blockedbyclient');
      } catch {
        // Context closed while aborting.
      }
      return;
    }

    try {
      await route.continue();
    } catch {
      // Context closed while continuing.
    }
  });

  if (typeof context.routeWebSocket === 'function') {
    await context.routeWebSocket(
      (url) => {
        const protocol = url.protocol.toLowerCase();
        if (!GUARDED_NETWORK_PROTOCOLS.has(protocol)) return false;
        return !ALLOWED_LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
      },
      async (wsRoute) => {
        blockedRequests.push(`[${label}] WS ${wsRoute.url()}`);
        try {
          await wsRoute.close({ code: 1008, reason: 'Blocked non-loopback WebSocket' });
        } catch {
          // Context closed while aborting WebSocket.
        }
      },
    );
  }

  return {
    blockedRequests,
    assertNoBlockedRequests(): void {
      expect(
        blockedRequests,
        `Blocked non-loopback browser network request(s) (${label}):\n${blockedRequests.join('\n')}`,
      ).toEqual([]);
    },
  };
}
