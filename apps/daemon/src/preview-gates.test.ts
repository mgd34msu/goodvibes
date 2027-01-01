import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nextRequest, Pipes, PIPES_NAME_PREFIX, PIPES_PATH } from '@goodvibes/contracts/preview-pipes';
import type { OpenedPreview } from '@goodvibes/preview';
import { keepUsedPreviewNames } from './preview-addresses.ts';
import { startDaemon, type RunningDaemon } from './server.ts';

const TOKEN = 'preview-gates-token-1234567890';
const LONG = 3_000_000;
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
    fetch: (req) => new Response(req.url.endsWith('/long') ? 'x'.repeat(LONG) : JSON.stringify(Object.fromEntries(req.headers)), {
      headers: [
        ['clear-site-data', '"*"'],
        ['set-cookie', 'gv_session=taken; Path=/'],
        ['set-cookie', '=gv_session=taken; Path=/'],
        ['set-cookie', 'mine=1; Domain=127.0.0.1; Path=/; Secure; SameSite=None'],
      ],
    }),
  });
  daemon = await startDaemon({ port: 0, token: TOKEN, dataDir, writeDiscoveryFile: false, keyStorage: 'file', managedPolicy: null, webDistDir: join(import.meta.dir, '../../web/public') });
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

/** An app's end of a line: a socket, or an answer that doesn't end and requests, as over a relay. */
async function openLine(way: 'socket' | 'requests'): Promise<Pipes> {
  const at = daemon.url + PIPES_PATH;
  const headers = { authorization: `Bearer ${TOKEN}` };
  if (way === 'socket') {
    const { name } = await (await fetch(at, { method: 'POST', headers })).json() as { readonly name: string };
    const socket = new WebSocket(at.replace('http', 'ws'), PIPES_NAME_PREFIX + name);
    socket.binaryType = 'arraybuffer';
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    const pipes = new Pipes((part) => socket.send(part));
    socket.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => pipes.take(new Uint8Array(data));
    return pipes;
  }
  const line = `${at}?line=${crypto.randomUUID()}`;
  const { body } = await fetch(line, { headers });
  let nth = 0;
  let sending: Promise<unknown> = Promise.resolve();
  const pipes = new Pipes((part) => {
    const request = nextRequest(nth, [part]);
    nth += 1;
    sending = sending.then(() => fetch(line, { method: 'POST', headers, body: request }));
  });
  void body!.pipeTo(new WritableStream({ write: (part) => { pipes.take(part); } }));
  return pipes;
}

test.each(['socket', 'requests'] as const)('what an app carries here from a port of its own (%s) gets in with a key alone', async (way) => {
  const { result } = await (await rpc('preview.open', { server: `http://localhost:${devServer.port}`, at: 'http://localhost:5999', isCarried: true })).json() as { readonly result: OpenedPreview };
  const pipes = await openLine(way);
  /** What comes back when a browser says this at the port of the app. */
  const ask = (request: string, cookie = ''): Promise<string> => new Promise((resolve) => {
    let answer = '';
    const done = (): void => resolve(answer);
    const pipe = pipes.open(result.pipe!, { onData: (part) => { answer += Buffer.from(part).toString('latin1'); pipe.took(part.byteLength); }, onEnd: done, onBroken: done });
    void pipe.write(Buffer.from(`${request} HTTP/1.1\r\nhost: localhost:5999\r\ncookie: ${cookie}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`));
  });
  expect(await ask('GET /')).toStartWith('HTTP/1.1 403');
  const cookie = /set-cookie: (gv_preview_5999=[^;]+)/i.exec(await ask(`POST ${result.openPath}`))![1]!;
  expect(await ask(`POST ${result.openPath}`)).toStartWith('HTTP/1.1 403');
  // More than one connection has room for at a time.
  const [head, body] = (await ask('GET /long', cookie)).split('\r\n\r\n', 2);
  expect(head).toStartWith('HTTP/1.1 200');
  expect(body).toHaveLength(LONG);
  expect((await fetch(daemon.url + PIPES_PATH, { method: 'POST' })).status).toBe(401);
});

test('the page of a dev server never speaks for GoodVibes, not even where every address of that name may', async () => {
  const { port } = await open();
  keepUsedPreviewNames(daemon.sink, { names: new Map([['app-preview-1.example.com', { server: 'http://localhost:5173', usedAt: 0 }]]) });
  await rpc('settings.set', { key: 'remote.allowedOrigins', value: ['https://*.example.com', 'https://app-preview-1.example.com'] });
  expect((await rpc('shell.snapshot', {}, { origin: 'https://app.example.com' })).status).toBe(200);
  expect((await rpc('shell.snapshot', {}, { origin: `https://app.example.com:${port}` })).status).toBe(403);
  expect((await rpc('shell.snapshot', {}, { origin: 'https://app-preview-1.example.com' })).status).toBe(403);
  // An address for the page of a dev server elsewhere, which this computer never asks for anything
  const { result } = await (await rpc('preview.place', { at: daemon.url, nth: 0 })).json() as { readonly result: { readonly address: string } };
  const place = new URL(result.address).port;
  expect(place).not.toBe(String(port));
  expect((await rpc('shell.snapshot', {}, { origin: `https://app.example.com:${place}` })).status).toBe(403);
  expect((await fetch(`${result.address}/.goodvibes/frame`)).status).toBe(200);
  for (const path of ['/', '/api/me', '/.goodvibes/open']) expect((await fetch(result.address + path)).status).toBe(404);
});
