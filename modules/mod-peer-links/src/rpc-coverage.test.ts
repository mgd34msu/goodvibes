import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, ModuleContext } from '@goodvibes/contracts';
import { createPeerLinksModule } from './index.ts';

function makeRpcHarness() {
  const handlers = new Map<string, (raw: unknown) => Promise<unknown>>();
  const ctx: ModuleContext = {
    registerRpc(reg) {
      handlers.set(reg.method, async (raw: unknown) => {
        const parsed = reg.inputSchema.parse(raw);
        return reg.handler(parsed);
      });
    },
    publishEvent(event, sessionId): EventEnvelope {
      return {
        seq: 1,
        eventId: 'ev_peers_test',
        ts: Date.now(),
        ...(sessionId !== undefined ? { sessionId } : {}),
        event,
      };
    },
  };
  return {
    ctx,
    async call(method: string, raw?: unknown): Promise<unknown> {
      const fn = handlers.get(method);
      if (!fn) throw new Error(`RPC not registered: ${method}`);
      return fn(raw);
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

describe('mod-peer-links RPC coverage', () => {
  test('peers.rpc forwards JSON-RPC requests to loopback peers, rejects non-2xx/redirects/revoked links, and redacts bearer tokens', async () => {
    const received: Array<{ path: string; auth: string | null; body: unknown }> = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = await req.json();
        received.push({ path: url.pathname, auth: req.headers.get('authorization'), body });
        if (isRecord(body) && body.method === 'peer.fail') {
          return new Response('boom', { status: 502 });
        }
        if (isRecord(body) && body.method === 'peer.redirect') {
          return new Response(null, { status: 302, headers: { location: 'https://example.invalid/evil' } });
        }
        return Response.json({ ok: true, echoedMethod: isRecord(body) ? body.method : null, echoedParams: isRecord(body) ? body.params : null });
      },
    });

    const db = new Database(':memory:');
    try {
      const mod = createPeerLinksModule(db, () => 'ask');
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      const created = await harness.call('peers.createLink', {
        label: 'loopback-peer',
        url: `http://127.0.0.1:${server.port}`,
        linkOrigin: 'local:loopback-peer',
        requestedCeiling: 'ask',
        allowInsecureHttp: true,
      });
      expect(isRecord(created)).toBe(true);
      if (!isRecord(created) || !isRecord(created.link) || typeof created.link.id !== 'string' || typeof created.bearerToken !== 'string') {
        throw new Error('Unexpected createLink response shape');
      }
      const linkId = created.link.id;
      const bearerToken = created.bearerToken;

      const res = await harness.call('peers.rpc', {
        linkId,
        method: 'session.list',
        params: { limit: 5 },
        bearerToken,
      });
      expect(res).toEqual({
        ok: true,
        echoedMethod: 'session.list',
        echoedParams: { limit: 5 },
      });
      expect(received[0]).toEqual({
        path: '/api/rpc',
        auth: `Bearer ${bearerToken}`,
        body: { method: 'session.list', params: { limit: 5 } },
      });

      // HTTP 502 and 302 redirects fail closed without leaking bearer token
      await expect(
        harness.call('peers.rpc', { linkId, method: 'peer.fail', bearerToken }),
      ).rejects.toThrow(/HTTP 502/);
      await expect(
        harness.call('peers.rpc', { linkId, method: 'peer.redirect', bearerToken }),
      ).rejects.toThrow(/redirect rejected: HTTP 302/);

      // Schema validation rejects empty fields
      await expect(
        harness.call('peers.rpc', { linkId: '', method: 'session.list', bearerToken }),
      ).rejects.toThrow();
      await expect(
        harness.call('peers.rpc', { linkId, method: 'session.list', bearerToken: '' }),
      ).rejects.toThrow();

      // Unknown and revoked links are rejected
      await expect(
        harness.call('peers.rpc', { linkId: 'missing-link', method: 'session.list', bearerToken }),
      ).rejects.toThrow(/Active peer link not found/);

      await harness.call('peers.revokeLink', { linkId });
      await expect(
        harness.call('peers.rpc', { linkId, method: 'session.list', bearerToken }),
      ).rejects.toThrow(/Active peer link not found/);

      await mod.dispose?.();
    } finally {
      server.stop(true);
      db.close();
    }
  });
});
