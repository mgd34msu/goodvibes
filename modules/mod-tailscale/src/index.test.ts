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
    expect(calls[1]).toEqual(['serve', '--bg', '--https=443', '--set-path=/app', 'http://127.0.0.1:4410']);

    const disabled = await svc.serveDisable();
    expect(disabled.disabled).toBe(true);
  });
});
