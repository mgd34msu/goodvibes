import { describe, expect, test } from 'bun:test';
import { TailscaleService } from './index.ts';

describe('mod-tailscale', () => {
  test('parses tailnet status/peers, validates serve paths, and executes serve commands safely', async () => {
    const calls: string[][] = [];
    const svc = new TailscaleService(async (args) => {
      calls.push([...args]);
      if (args[0] === 'status') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            BackendState: 'Running',
            Self: { HostName: 'workstation', DNSName: 'workstation.tail.ts.net.', TailscaleIPs: ['100.64.0.1'], Online: true, OS: 'linux' },
            Peer: {
              p1: { HostName: 'server', DNSName: 'server.tail.ts.net.', TailscaleIPs: ['100.64.0.2'], Online: true, OS: 'linux' },
            },
          }),
          stderr: '',
        };
      }
      if (args[0] === 'serve' && args[1] === 'status') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true }, 5432: { TCPForward: '127.0.0.1:5432' } },
            Web: {
              'workstation.tail.ts.net:443': {
                Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' }, '/app': { Proxy: 'http://127.0.0.1:4410' } },
              },
              'workstation.tail.ts.net:8443': { Handlers: { '/notes.txt': { Path: '/srv/notes.txt' } } },
            },
            AllowFunnel: { 'workstation.tail.ts.net:8443': true },
          }),
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    });

    const st = await svc.status();
    expect(st.backendState).toBe('Running');
    expect(st.self?.dnsName).toBe('workstation.tail.ts.net');
    expect(st.peers).toHaveLength(1);
    expect(st.peers[0]?.hostName).toBe('server');

    await expect(svc.serveEnable({ port: 4410, path: '/../escape' })).rejects.toThrow();
    const served = await svc.serveEnable({ port: 4410, httpsPort: 443, path: '/app' });
    expect(served.enabled).toBe(true);
    expect(served.address).toBe('https://workstation.tail.ts.net/app/');
    expect(calls[1]).toEqual(['status', '--json']);
    expect(calls[2]).toEqual(['serve', 'status', '--json']);
    expect(calls[3]).toEqual(['serve', '--bg', '--https=443', '--set-path=/app', 'http://127.0.0.1:4410']);

    expect((await svc.listServed()).open).toEqual([
      { address: 'https://workstation.tail.ts.net/', leadsTo: 'http://127.0.0.1:3000', isPublic: false },
      { address: 'https://workstation.tail.ts.net/app/', leadsTo: 'http://127.0.0.1:4410', isPublic: false },
      { address: 'https://workstation.tail.ts.net:8443/notes.txt', leadsTo: '/srv/notes.txt', isPublic: true },
      { address: 'workstation.tail.ts.net:5432', leadsTo: '127.0.0.1:5432', isPublic: false },
    ]);
    // What the person opened there besides stays open.
    expect(await svc.serveDisable(served.address ?? '')).toEqual({ disabled: true });
    expect(calls.at(-1)).toEqual(['serve', '--https=443', '--set-path=/app', 'off']);
    expect(await svc.serveDisable('workstation.tail.ts.net:5432')).toEqual({ disabled: true });
    expect(calls.at(-1)).toEqual(['serve', '--tcp=5432', 'off']);
  });

  test('closes one address under a former name, or of a running tailscale serve, and leaves every other as it was', async () => {
    const page = (port: number) => ({ Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } });
    interface Config {
      readonly TCP: Record<string, unknown>;
      readonly Web: Record<string, { readonly Handlers: Record<string, unknown> }>;
      readonly AllowFunnel: Record<string, boolean>;
      Foreground: Record<string, unknown>;
    }
    let config: Config = {
      TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true }, 5432: { TCPForward: '127.0.0.1:5432' } },
      Web: {
        'old.tail.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:1' }, '/photos': { Proxy: 'http://127.0.0.1:2', AcceptAppCaps: ['a'] } } },
        'old.tail.ts.net:8443': page(3),
        'new.tail.ts.net:443': page(4),
      },
      AllowFunnel: { 'old.tail.ts.net:8443': true, 'new.tail.ts.net:443': true },
      Foreground: { s1: { TCP: { 10000: { HTTPS: true } }, Web: { 'new.tail.ts.net:10000': page(5) } } },
    };
    const calls: string[] = [];
    const svc = new TailscaleService(async (args, input) => {
      calls.push(args.join(' '));
      if (input !== undefined) config = JSON.parse(input) as Config;
      const answer = args[0] === 'status' ? { BackendState: 'Running', Self: { DNSName: 'new.tail.ts.net.' } } : config;
      return { exitCode: 0, stdout: JSON.stringify(answer), stderr: '' };
    });
    const expected = structuredClone(config);

    expect((await svc.listServed()).open).toHaveLength(6);
    await svc.serveDisable('https://old.tail.ts.net/');
    delete expected.Web['old.tail.ts.net:443']!.Handlers['/'];
    expect(config).toEqual(expected);
    // Port 443 stays: it is open under the name of today too.
    await svc.serveDisable('https://old.tail.ts.net/photos/');
    delete expected.Web['old.tail.ts.net:443'];
    expect(config).toEqual(expected);
    await svc.serveDisable('https://old.tail.ts.net:8443/');
    delete expected.Web['old.tail.ts.net:8443'];
    delete expected.TCP['8443'];
    delete expected.AllowFunnel['old.tail.ts.net:8443'];
    expect(config).toEqual(expected);
    await svc.serveDisable('https://new.tail.ts.net:10000/');
    expected.Foreground = {};
    expect(config).toEqual(expected);
    await svc.serveDisable('https://new.tail.ts.net/');
    expect(calls.at(-1)).toBe('serve --https=443 --set-path=/ off');
  });

  test('a page counts as one of GoodVibes only where Tailscale leads to it now, under the name of this computer', async () => {
    const page = (target: string) => ({ Handlers: { '/': { Proxy: target } } });
    const here = 'http://127.0.0.1:4410';
    const svc = new TailscaleService(async (args) => ({
      exitCode: 0,
      stdout: JSON.stringify(args[0] === 'status' ? { Self: { DNSName: 'new.tail.ts.net.' } } : {
        TCP: { 80: { HTTP: true }, 443: { HTTPS: true }, 8443: { HTTPS: true }, 9443: { HTTPS: true }, 5000: { TCPForward: 'localhost:4410' }, 5432: { TCPForward: '127.0.0.1:5432' } },
        Web: {
          'new.tail.ts.net:80': page(here),
          'new.tail.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' }, '/garden': { Proxy: here } } },
          'old.tail.ts.net:443': page(here),
          'new.tail.ts.net:8443': page('http://192.168.1.7:4410'),
          'new.tail.ts.net:9443': page(here),
        },
        // Has port 9443 for as long as it runs in some terminal
        Foreground: { s1: { TCP: { 9443: { HTTPS: true } }, Web: { 'new.tail.ts.net:9443': page('http://127.0.0.1:3000') } } },
        Services: { 'svc:notes': { TCP: { 443: { HTTPS: true } }, Web: { 'notes.tail.ts.net:443': page(here) } } },
      }),
      stderr: '',
    }));
    expect((await svc.addressesByCommand(new Set([here, 'http://localhost:4410']))).sort()).toEqual([
      'http://new.tail.ts.net/', 'http://new.tail.ts.net:5000/', 'http://new/', 'http://new:5000/', 'https://new.tail.ts.net/garden',
    ]);
  });

  test('refuses serveEnable when Funnel is active on target port or BackendState is not Running', async () => {
    let backendState = 'Running';
    let serveStatusOutput = JSON.stringify({
      AllowFunnel: { 'workstation.tail.ts.net:443': true },
    });
    const calls: string[][] = [];
    const svc = new TailscaleService(async (args) => {
      calls.push([...args]);
      if (args[0] === 'status') {
        return { exitCode: 0, stdout: JSON.stringify({ BackendState: backendState }), stderr: '' };
      }
      if (args[0] === 'serve' && args[1] === 'status') {
        return { exitCode: 0, stdout: serveStatusOutput, stderr: '' };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    });

    await expect(svc.serveEnable({ port: 4410, httpsPort: 443 })).rejects.toThrow(/Funnel is active/);
    expect(calls.some((c) => c[0] === 'serve' && c[1] === '--bg')).toBe(false);

    // Foreground funnel entry also rejected
    serveStatusOutput = JSON.stringify({
      Foreground: {
        fg1: { AllowFunnel: { 'workstation.tail.ts.net:443': true } },
      },
    });
    await expect(svc.serveEnable({ port: 4410, httpsPort: 443 })).rejects.toThrow(/Funnel is active/);

    // Explicit allowFunnel: true allows proceeding
    const allowed = await svc.serveEnable({ port: 4410, httpsPort: 443, allowFunnel: true });
    expect(allowed.enabled).toBe(true);

    // Non-Running BackendState fails closed even with allowFunnel
    backendState = 'Stopped';
    await expect(svc.serveEnable({ port: 4410, httpsPort: 443, allowFunnel: true })).rejects.toThrow(/not running/i);
  });
});
