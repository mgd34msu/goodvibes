import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OpenedPreview } from '@goodvibes/preview';
import { keepUsedPreviewNames } from './preview-addresses.ts';
import { startDaemon, type RunningDaemon } from './server.ts';

const TOKEN = 'preview-gates-token-1234567890';
const dataDir = mkdtempSync(join(tmpdir(), 'preview-gates-'));
let daemon: RunningDaemon;
let devServer: ReturnType<typeof Bun.serve>;

const rpc = (method: string, params: unknown, headers: Record<string, string> = {}): Promise<Response> => fetch(`${daemon.url}/api/rpc`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, ...headers },
  body: JSON.stringify({ method, params }),
});

async function open(): Promise<OpenedPreview & { readonly cookie: string }> {
  const { result } = await (await rpc('preview.open', { server: `http://localhost:${devServer.port}`, at: daemon.url })).json() as { readonly result: OpenedPreview };
  const letIn = await fetch(result.address + result.openPath, { method: 'POST', headers: { origin: daemon.url } });
  expect(letIn.status).toBe(200);
  expect((await fetch(result.address + result.openPath, { method: 'POST', headers: { origin: daemon.url } })).status).toBe(403);
  return { ...result, cookie: letIn.headers.get('set-cookie')!.split(';')[0]! };
}

beforeAll(async () => {
  devServer = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (req) => new Response(JSON.stringify(Object.fromEntries(req.headers)), {
      headers: [
        ['clear-site-data', '"*"'],
        ['set-cookie', 'gv_session=taken; Path=/'],
        ['set-cookie', '=gv_session=taken; Path=/'],
        ['set-cookie', 'mine=1; Domain=127.0.0.1; Path=/; Secure; SameSite=None'],
      ],
    }),
  });
  daemon = await startDaemon({ port: 0, token: TOKEN, dataDir, writeDiscoveryFile: false, keyStorage: 'file', managedPolicy: null });
});

afterAll(async () => {
  await daemon.stop();
  await devServer.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

test('a dev server neither gets nor ends the sign-in of GoodVibes, whose cookies the browser sends to its port too', async () => {
  const { address, cookie } = await open();
  const res = await fetch(address, { headers: { cookie: `gv_session=secret; mine=0; gv_share=secret; ${cookie}; gv_oidc_tx=secret; CF_Authorization=secret` } });
  const asked = await res.json() as Record<string, string>;
  expect(asked['cookie']).toBe('mine=0');
  expect(asked['host']).toBe(`localhost:${devServer.port}`);
  expect(res.headers.getSetCookie()).toEqual(['mine=1; Path=/']);
  expect(res.headers.get('clear-site-data')).toBe('"cache", "storage"');
  expect((await fetch(address)).status).toBe(403);
  expect((await fetch(address, { headers: { cookie, origin: daemon.url } })).status).toBe(403);
});

test('the page of a dev server never speaks for GoodVibes, not even where every address of that name may', async () => {
  const { port } = await open();
  keepUsedPreviewNames(daemon.sink, { names: new Map([['app-preview-1.example.com', { server: 'http://localhost:5173', usedAt: 0 }]]) });
  await rpc('settings.set', { key: 'remote.allowedOrigins', value: ['https://*.example.com', 'https://app-preview-1.example.com'] });
  expect((await rpc('shell.snapshot', {}, { origin: 'https://app.example.com' })).status).toBe(200);
  expect((await rpc('shell.snapshot', {}, { origin: `https://app.example.com:${port}` })).status).toBe(403);
  expect((await rpc('shell.snapshot', {}, { origin: 'https://app-preview-1.example.com' })).status).toBe(403);
});
