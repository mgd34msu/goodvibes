// Proves: `webui enable --lan`, `webui enable --lan --https-tailscale`, and `pair --lan` present concrete detected HTTPS options (Tailscale Serve, local certs, mkcert) and plain-HTTP tradeoffs.
// Red when: Plain-HTTP LAN enable or pairing omits the detected HTTPS guidance or `--https-tailscale` fails to report the detected Tailscale Serve command.

import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { ConfigManager, DaemonConfigPatch } from '@goodvibes/engine/platform/platform/config';
import { runWebuiCommand } from '../../daemon/webui-command.js';
import { runPairCommand } from '../../daemon/pair-command.js';

function createFakeConfig(initial: Record<string, unknown>): Pick<ConfigManager, 'get' | 'set' | 'setDaemonValues'> {
  const values: Record<string, unknown> = {
    'controlPlane.hostMode': 'local',
    'controlPlane.host': '127.0.0.1',
    'controlPlane.port': 3421,
    'controlPlane.enabled': false,
    'controlPlane.webui.serve': false,
    'controlPlane.webui.bundleDir': '',
    'controlPlane.lanHttps.enabled': false,
    'controlPlane.lanHttps.port': 3443,
    'controlPlane.tls.mode': 'off',
    'controlPlane.tls.certFile': '',
    'controlPlane.tls.keyFile': '',
    'secureAddress.certificate': 'local-authority',
    'secureAddress.certFile': '',
    'secureAddress.keyFile': '',
    'secureAddress.domain': '',
    'web.enabled': false,
    'web.hostMode': 'local',
    'web.publicBaseUrl': '',
    'web.staticAssetsDir': '',
    'relay.enabled': false,
    ...initial,
  };
  return {
    get: ((key: string) => values[key]) as ConfigManager['get'],
    set: ((key: string, value: unknown) => { values[key] = value; }) as ConfigManager['set'],
    setDaemonValues: (patch: DaemonConfigPatch) => {
      for (const [k, v] of Object.entries(patch)) values[k] = v;
    },
  };
}

describe('webui enable --lan and pair --lan guided HTTPS', () => {
  test('webui enable --lan surfaces detected Tailscale Serve, mkcert, and plain-HTTP tradeoffs; --https-tailscale gives the direct Tailscale Serve command', () => {
    const config = createFakeConfig({});
    const mkcertBin = join('/usr/local/bin', 'mkcert');
    const result = runWebuiCommand(['enable', '--bundle-dir', '/srv/webui', '--lan'], {
      configManager: config,
      directoryExists: (p) => p === '/srv/webui',
      fileExists: (p) => p === join('/srv/webui', 'index.html'),
      probeStableHost: () => ({
        hostname: 'studio',
        ipv4: '192.168.1.50',
        tailscale: { up: true, magicDnsName: 'studio.tail99.ts.net' },
      }),
      guidedHttps: {
        envPath: '/usr/local/bin',
        fileExists: (p) => p === mkcertBin,
      },
    });

    expect(result.exitCode).toBe(0);
    const out = result.lines.join('\n');
    expect(out).toContain('Guided HTTPS options (unlocks PWA install, Web Push, WebAuthn passkeys, camera, microphone):');
    expect(out).toContain('Plain HTTP fallback keeps working on your LAN');
    expect(out).toContain('tailscale serve --bg http://127.0.0.1:3421');
    expect(out).toContain('https://studio.tail99.ts.net');
    expect(out).toContain('mkcert -cert-file');
    expect(out).toContain('goodvibes-daemon webui enable --lan --https');

    const tsResult = runWebuiCommand(['enable', '--bundle-dir', '/srv/webui', '--lan', '--https-tailscale'], {
      configManager: config,
      directoryExists: (p) => p === '/srv/webui',
      fileExists: (p) => p === join('/srv/webui', 'index.html'),
      probeStableHost: () => ({
        hostname: 'studio',
        ipv4: '192.168.1.50',
        tailscale: { up: true, magicDnsName: 'studio.tail99.ts.net' },
      }),
      guidedHttps: {
        envPath: '/usr/local/bin',
        fileExists: () => false,
      },
    });
    expect(tsResult.exitCode).toBe(0);
    const tsOut = tsResult.lines.join('\n');
    expect(tsOut).toContain('Tailscale Serve HTTPS detected (studio.tail99.ts.net):');
    expect(tsOut).toContain('tailscale serve --bg http://127.0.0.1:3421');
    expect(tsOut).toContain('https://studio.tail99.ts.net');
  });

  test('pair --lan plan and executed pairing output include guided HTTPS options on plain HTTP', async () => {
    const config = createFakeConfig({
      'controlPlane.webui.bundleDir': '/srv/webui',
      'controlPlane.webui.serve': true,
      'web.enabled': true,
    });

    const plan = await runPairCommand({
      configManager: config,
      daemonHomeDir: '/tmp/gv-daemon',
      version: '3.8.0',
      readToken: () => 'test-operator-token',
      fetchImpl: (async () => new Response('down', { status: 503 })) as never,
      serveToNetwork: () => runWebuiCommand(['enable', '--lan'], {
        configManager: config,
        directoryExists: (p) => p === '/srv/webui',
        fileExists: (p) => p === join('/srv/webui', 'index.html'),
        probeStableHost: () => ({ hostname: 'studio', ipv4: '192.168.1.50' }),
        guidedHttps: { probeTailscale: false, envPath: '', fileExists: () => false },
      }),
      flags: { host: undefined, port: undefined, token: undefined, lan: true, yes: false, json: false },
    });
    expect(plan.exitCode).toBe(0);
    expect(plan.lines.join('\n')).toContain('PWA install, Web Push, WebAuthn passkeys, camera, and microphone');
    expect(plan.lines.join('\n')).toContain('--https-tailscale');

    // R15-B7: askLocalDaemon sends redirect:'error' + timeout signal and cancels the unread /status response body.
    let statusInit: RequestInit | undefined;
    let statusBodyCancelled = false;
    const statusProbe = await runPairCommand({
      configManager: config,
      daemonHomeDir: '/tmp/gv-daemon',
      version: '3.8.0',
      readToken: () => 'test-operator-token',
      fetchImpl: (async (url: string, init?: RequestInit) => {
        if (url.endsWith('/status')) {
          statusInit = init;
          return new Response(new ReadableStream<Uint8Array>({ cancel() { statusBodyCancelled = true; } }), { status: 401 });
        }
        return new Response('{}', { status: 200 });
      }) as never,
      flags: { host: undefined, port: undefined, token: undefined, lan: false, yes: false, json: false },
    });
    expect(statusProbe.exitCode).toBe(1);
    expect(statusInit?.redirect).toBe('error');
    expect(statusInit?.signal).toBeDefined();
    expect(statusBodyCancelled).toBe(true);

    const paired = await runPairCommand({
      configManager: config,
      daemonHomeDir: '/tmp/gv-daemon',
      version: '3.8.0',
      readToken: () => 'test-operator-token',
      fetchImpl: (async () => { throw new Error('offline'); }) as never,
      serveToNetwork: () => runWebuiCommand(['enable', '--lan'], {
        configManager: config,
        directoryExists: (p) => p === '/srv/webui',
        fileExists: (p) => p === join('/srv/webui', 'index.html'),
        probeStableHost: () => ({ hostname: 'studio', ipv4: '192.168.1.50' }),
        guidedHttps: {
          tailscaleState: { available: true, loggedIn: true, magicDnsName: 'home.tail42.ts.net' },
          envPath: '',
          fileExists: () => false,
        },
      }),
      guidedHttps: {
        tailscaleState: { available: true, loggedIn: true, magicDnsName: 'home.tail42.ts.net' },
        envPath: '',
        fileExists: () => false,
      },
      flags: { host: undefined, port: undefined, token: undefined, lan: true, yes: true, json: false },
    });
    expect(paired.exitCode).toBe(0);
    const out = paired.lines.join('\n');
    expect(out).toContain('Guided HTTPS options (unlocks PWA install, Web Push, WebAuthn passkeys, camera, microphone):');
    expect(out).toContain('tailscale serve --bg http://127.0.0.1:3421');
  });
});
