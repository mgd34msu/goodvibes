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

    const disabled = await svc.serveDisable();
    expect(disabled.disabled).toBe(true);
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
