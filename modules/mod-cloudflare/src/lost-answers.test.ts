import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { CloudflareControlPlaneManager } from './index.ts';

interface Made { readonly id: string; readonly name: string; readonly value: string }

/** Keeps the keys and tunnels that are made in it. `loses` is what happens to the next one: only its answer gets lost, or the connection with it. */
class Cloudflare {
  readonly keys: Made[] = [];
  readonly tunnels: Made[] = [];
  loses: 'answer' | 'connection' | undefined;
  isGone = false;
  private made = 0;

  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (this.isGone) throw new TypeError('The connection is gone.');
    const path = new URL(String(input)).pathname.replace('/client/v4', '');
    const rows = path.startsWith('/user/tokens') ? this.keys : this.tunnels;
    const answer = (result: unknown): Response => Response.json({ success: true, result });
    if (init?.method === 'POST') {
      this.made += 1;
      const asked = JSON.parse(String(init.body)) as { readonly name: string };
      const made: Made = { ...asked, id: `made_${this.made}`, value: ['value', this.made].join('-') };
      rows.push(made);
      if (this.loses === undefined) return answer(made);
      this.isGone = this.loses === 'connection';
      this.loses = undefined;
      throw new TypeError('The connection broke off.');
    }
    if (init?.method === 'DELETE') return answer(rows.splice(rows.findIndex(({ id }) => path.endsWith(id)), 1)[0]);
    if (path === '/accounts') return answer([{ id: 'acc_1', name: 'Home' }]);
    if (path.endsWith('/permission_groups')) return answer(['Account Settings Read', 'Cloudflare Tunnel Write', 'Argo Tunnel Write'].map((name) => ({ id: name, name })));
    if (path.endsWith('/token')) return answer('the-token-of-the-tunnel');
    return answer(path.endsWith('/user/tokens') || path.endsWith('/cfd_tunnel') ? rows.map(({ id, name }) => ({ id, name })) : { config: { ingress: [] } });
  };
}

const start = (cloudflare: Cloudflare, db: Database, saved: Map<string, string>): CloudflareControlPlaneManager => new CloudflareControlPlaneManager({
  db,
  computer: 'laptop',
  fetchImpl: cloudflare.fetch,
  env: { CLOUDFLARE_API_TOKEN: ['cf', 'lost', 'tok'].join('_') },
  secretStore: { get: (key) => saved.get(key), set: (key, value) => { saved.set(key, value); }, delete: (key) => saved.delete(key) },
});

const ONLY_A_TUNNEL = { accountId: 'acc_1', components: { zeroTrustTunnel: true, zeroTrustAccess: false, dns: false, workers: false, queues: false } };

test('a key whose answer got lost does not stay at Cloudflare with a value nobody knows', async () => {
  const cloudflare = new Cloudflare();
  const saved = new Map<string, string>();
  const manager = start(cloudflare, new Database(':memory:'), saved);
  cloudflare.loses = 'answer';
  await manager.createOperationalToken(ONLY_A_TUNNEL);
  expect(cloudflare.keys).toHaveLength(1);
  expect([...saved.values()]).toEqual(cloudflare.keys.map(({ value }) => value));
  await manager.dispose();
});

test('a lost key is deleted later, and the one of the user with the same name is not', async () => {
  const cloudflare = new Cloudflare();
  cloudflare.keys.push({ id: 'mine', name: 'home', value: 'known-to-the-user' });
  const manager = start(cloudflare, new Database(':memory:'), new Map());
  cloudflare.loses = 'connection';
  await expect(manager.createOperationalToken({ ...ONLY_A_TUNNEL, tokenName: 'home' })).rejects.toThrow('It is not known yet whether the key "home" was made');
  cloudflare.isGone = false;
  expect(cloudflare.keys.map(({ id }) => id)).toEqual(['mine', 'made_1']);
  await manager.disable({ accountId: 'acc_1', deleteTunnel: true });
  expect(cloudflare.keys.map(({ id }) => id)).toEqual(['mine']);
  await manager.dispose();
});

test('what a set-up made before it broke off is used by the next one, and deleted with the rest', async () => {
  const cloudflare = new Cloudflare();
  const db = new Database(':memory:');
  const saved = new Map<string, string>();
  const first = start(cloudflare, db, saved);
  cloudflare.loses = 'connection';
  await expect(first.provision({ ...ONLY_A_TUNNEL, startConnector: false })).rejects.toThrow('It is not known yet whether the tunnel goodvibes-laptop was made');
  await first.dispose();

  cloudflare.isGone = false;
  const next = start(cloudflare, db, saved);
  expect((await next.status()).deployed.map(({ kind }) => kind)).toEqual(['tunnel']);
  await next.provision({ ...ONLY_A_TUNNEL, startConnector: false });
  expect(cloudflare.tunnels).toHaveLength(1);
  await next.disable({ deleteTunnel: true });
  expect(cloudflare.tunnels).toEqual([]);
  expect((await next.status()).deployed).toEqual([]);
  await next.dispose();
});
