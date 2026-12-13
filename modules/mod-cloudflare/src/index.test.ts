import { describe, expect, test } from 'bun:test';
import { CloudflareService } from './index.ts';

describe('mod-cloudflare', () => {
  test('lists tunnels/DNS/workers, blocks metadata SSRF & slug traversal, and redacts bearer token on error', async () => {
    const token = ['cf', 'token', 'secret', '1234567890'].join('_');
    const svc = new CloudflareService(
      async (input) => {
        const pathname = new URL(String(input)).pathname;
        if (pathname.endsWith('/cfd_tunnel')) {
          return new Response(JSON.stringify({ success: true, result: [{ id: 'tun1', name: 'gv', status: 'healthy' }] }));
        }
        if (pathname.endsWith('/dns_records')) {
          return new Response(JSON.stringify({ success: true, result: [{ id: 'dns1', type: 'CNAME', name: 'app.example.com', content: 'tun1.cfargotunnel.com', proxied: true }] }));
        }
        return new Response(JSON.stringify({ success: false, errors: [{ message: `bad auth ${token}` }] }), { status: 401 });
      },
      { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_API_BASE: 'https://api.cloudflare.com/client/v4' },
    );

    const tunnels = await svc.listTunnels('acc_123');
    expect(tunnels[0]?.id).toBe('tun1');
    const dns = await svc.listDnsRecords('zone_123');
    expect(dns[0]?.name).toBe('app.example.com');

    await expect(svc.listTunnels('../escape')).rejects.toThrow(/Invalid Cloudflare accountId/);
    await expect(svc.listWorkers('acc_123')).rejects.toThrow(/\[REDACTED\]/);

    const ssrfSvc = new CloudflareService(fetch, {
      CLOUDFLARE_API_TOKEN: token,
      CLOUDFLARE_API_BASE: 'http://[::ffff:169.254.169.254]/latest',
    });
    await expect(ssrfSvc.listTunnels('acc_123')).rejects.toThrow(/Blocked cloud metadata/);
  });
});
