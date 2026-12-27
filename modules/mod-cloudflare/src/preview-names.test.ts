import { expect, test } from 'bun:test';
import { CloudflareControlPlaneManager } from './index.ts';

const NAME = 'gv-preview-1.example.com';

test('a name for a preview only leads here while the sign-in stands in front of it, also when a step fails', async () => {
  let rules: { readonly hostname?: string; readonly service: string }[] = [{ hostname: 'gv.example.com', service: 'http://127.0.0.1:4100' }, { service: 'http_status:404' }];
  let app: Record<string, unknown> = { id: 'app_1', name: 'GoodVibes', type: 'self_hosted', domain: 'gv.example.com', destinations: [{ type: 'public', uri: 'gv.example.com' }] };
  let records: { readonly id: string; readonly name: string }[] = [];
  let refused = 'POST';
  /** What was changed there, with whether the name leads here and is asked for after it. */
  const changes: string[] = [];
  const manager = new CloudflareControlPlaneManager({
    env: { CLOUDFLARE_API_TOKEN: ['cf', 'names', 'tok'].join('_') },
    fetchImpl: async (input, init) => {
      const { pathname } = new URL(String(input));
      const method = init?.method ?? 'GET';
      const body = init?.body === undefined ? {} : JSON.parse(String(init.body)) as Record<string, never>;
      if (method === refused) return Response.json({ success: false, errors: [{ message: 'not now' }] }, { status: 500 });
      if (method === 'PUT' && pathname.endsWith('/configurations')) rules = (body as unknown as { readonly config: { readonly ingress: typeof rules } }).config.ingress;
      if (method === 'PUT' && pathname.includes('/access/apps/')) app = { ...app, ...body };
      if (method === 'POST') records.push({ ...body, id: `rec_${records.length + 1}`, name: NAME });
      if (method === 'DELETE') records = records.filter(({ id }) => !pathname.endsWith(id));
      const isAsked = JSON.stringify(app).includes(NAME);
      const leadsHere = rules.some(({ hostname }) => hostname === NAME);
      if (method !== 'GET') changes.push(`${isAsked ? 'asked' : 'open'}, ${leadsHere ? 'leads here' : 'leads nowhere'}, ${records.length > 0 ? 'known' : 'unknown'}`);
      const result = pathname.endsWith('/configurations') ? { config: { ingress: rules } }
        : pathname.includes('/access/apps/') ? app
          : pathname.endsWith('/dns_records') ? (method === 'POST' ? records.at(-1) : records)
            : { id: 'zone_1', name: 'example.com' };
      return Response.json({ success: true, result });
    },
  });
  manager.state.updateConfig({ accountId: 'acc_1', zoneId: 'zone_1', daemonHostname: 'gv.example.com' });
  manager.state.mergeProvisioned({ accountId: 'acc_1', tunnel: { id: 'tun_1', name: 'home', hostname: 'gv.example.com' }, access: { appId: 'app_1', hostname: 'gv.example.com' } });

  await expect(manager.preparePreviewName({ port: 4101 })).rejects.toThrow('not now');
  expect(changes).toEqual(['asked, leads nowhere, unknown', 'asked, leads here, unknown', 'asked, leads nowhere, unknown', 'open, leads nowhere, unknown']);
  expect(manager.previewNames().names).toEqual([]);

  refused = 'none';
  changes.length = 0;
  expect(await manager.preparePreviewName({ port: 4101 })).toEqual({ name: NAME, isNew: true });
  expect(await manager.removePreviewName('rec_1')).toBe(true);
  expect(changes).toEqual(['asked, leads nowhere, unknown', 'asked, leads here, unknown', 'asked, leads here, known', 'asked, leads here, unknown', 'asked, leads nowhere, unknown', 'open, leads nowhere, unknown']);
  await manager.dispose();
});
