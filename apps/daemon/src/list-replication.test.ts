import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClusterService, MemoryClusterMesh, createEphemeralClusterSecretStore, generateNodeKeyBundle } from '@goodvibes/mod-cluster';
import { EncryptedSecretsStore } from '@goodvibes/secrets';
import { sharedKeys } from './credential-replication.ts';
import { SharedLists, STAYS } from './list-replication.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const newVault = (): EncryptedSecretsStore => {
  const dir = mkdtempSync(join(tmpdir(), 'gv-shared-keys-'));
  dirs.push(dir);
  return new EncryptedSecretsStore(dir, { keyStorage: 'file' });
};

async function until(what: string, isSo: () => boolean): Promise<void> {
  for (let i = 0; i < 5_000; i += 1) {
    if (isSo()) return;
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
  throw new Error(`Never happened: ${what}`);
}

class Linked extends ClusterService {
  others: readonly string[] = [];
  override connectedPeerIds(): string[] {
    return [...this.others];
  }
}

/** Two machines of a group. `sent` is all that one of them told the other. */
async function twoMachines() {
  const mesh = new MemoryClusterMesh();
  const sent: string[] = [];
  const errors: unknown[] = [];
  const make = (nodeId: string) => {
    const db = new Database(':memory:');
    const svc = new Linked(db, { nodeId, secretStore: createEphemeralClusterSecretStore(), transport: mesh.attach(nodeId) });
    return { db, svc, vault: newVault() };
  };
  const first = make('node-a');
  const second = make('node-b');
  const { joinKey } = await first.svc.group.createGroup({ name: 'mine' });
  const keys = generateNodeKeyBundle();
  const admission = await first.svc.group.admitMember({
    joinKey, candidateNodeId: 'node-b', candidateLabel: 'b', candidateVersion: '4.4.0',
    candidatePublicKeys: { identityPublicPem: keys.identityPublicPem, agreementPublicPem: keys.agreementPublicPem },
  });
  if (!admission.ok) throw new Error(admission.reason);
  expect(second.svc.group.joinFromAdmissionBundle({ nodeKeys: keys, bundle: admission.bundle }).ok).toBe(true);

  for (const [from, to] of [[first, second], [second, first]] as const) {
    from.svc.others = [to.svc.group.nodeId];
    from.svc.calls.connect((frame) => {
      sent.push(JSON.stringify(frame));
      queueMicrotask(() => to.svc.calls.receive(from.svc.group.nodeId, frame));
    });
  }
  const copy = ({ svc: from }: typeof first, { svc: to }: typeof first): void => {
    const { changes } = from.rows.changesSince(undefined, Number.MAX_SAFE_INTEGER);
    sent.push(JSON.stringify(changes));
    to.rows.take(changes);
  };
  first.svc.rows.onChange(() => copy(first, second));
  second.svc.rows.onChange(() => copy(second, first));
  const share = ({ svc, vault }: typeof first): SharedLists => {
    const lists = new SharedLists((_what, err) => { errors.push(err); });
    const { changed } = lists.share(sharedKeys(vault, () => {}, lists.placeOfKey));
    vault.onChanged = changed;
    lists.connect(svc);
    return lists;
  };
  share(first);
  share(second);
  return {
    first, second, sent, errors, share,
    end: async () => {
      for (const { db, svc, vault } of [first, second]) {
        vault.onChanged = undefined;
        vault.dispose();
        await svc.dispose();
        db.close();
      }
    },
  };
}

test('a saved key comes to the other machine sealed, stands in no row, and what belongs to one machine stays there', async () => {
  const { first, second, sent, errors, end } = await twoMachines();
  first.vault.set('MAIL_KEY', 'made-up-value-of-the-mail');
  first.vault.set('OPENAI_CODEX_REFRESH_TOKEN', 'made-up-sign-in-of-this-machine');
  first.vault.set('LOCAL_SERVER', 'http://127.0.0.1:9911/made-up-path');
  await until('the key is there', () => second.vault.get('MAIL_KEY') === 'made-up-value-of-the-mail');
  second.vault.set('MAIL_KEY', 'made-up-value-that-is-new');
  await until('the new one is back', () => first.vault.get('MAIL_KEY') === 'made-up-value-that-is-new');

  expect(second.vault.list().map(({ key }) => key)).toEqual(['MAIL_KEY']);
  const kept = [first, second].map(({ db }) => JSON.stringify([
    db.query('SELECT * FROM mod_cluster_rows').all(), db.query('SELECT * FROM mod_cluster_marks').all(),
  ]));
  expect(sent.length).toBeGreaterThan(0);
  for (const text of [...sent, ...kept]) expect(text).not.toContain('made-up');
  for (const text of [...sent, ...kept]) expect(text).not.toContain('CODEX');
  expect(errors).toEqual([]);
  await end();
});

test('the key of a server on one computer stays there, and goes from the machines that have got it before', async () => {
  const { first, second, errors, share, end } = await twoMachines();
  first.vault.set('speech.server.server-1', 'made-up-value-of-the-server');
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  expect(second.vault.list()).toEqual([]);

  const servers = new Map([['server-1', false]]);
  const lists = share(first);
  const { changed } = lists.share({
    name: 'servers',
    here: () => new Map([...servers].flatMap(([id, isOnlyHere]) => (isOnlyHere ? [] : [[id, 'one']]))),
    markOf: (id) => (servers.get(id) ? STAYS : servers.has(id) ? 'one' : undefined),
    read: () => ({}),
    put: async () => new Map(),
    remove: async () => {},
    isOnlyHere: (id) => servers.get(id) === true,
    ofKey: (name) => (name === 'speech.server.server-1' ? 'server-1' : undefined),
  });
  await until('it goes with its server', () => second.vault.has('speech.server.server-1'));

  // As it was with those that had never told of the server itself.
  first.svc.rows.delete('shared.servers', 'server-1');
  servers.set('server-1', true);
  changed();
  await until('it is only on the first', () => !second.vault.has('speech.server.server-1'));
  expect(first.vault.get('speech.server.server-1')).toBe('made-up-value-of-the-server');
  expect(errors).toEqual([]);
  await end();
});

test('a machine that has lost its keys gets them back, and takes them from no other machine', async () => {
  const { first, second, errors, share, end } = await twoMachines();
  first.vault.set('ONE_KEY', 'made-up-one');
  first.vault.set('TWO_KEY', 'made-up-two');
  await until('both are there', () => second.vault.get('ONE_KEY') === 'made-up-one' && second.vault.get('TWO_KEY') === 'made-up-two');

  second.vault.onChanged = undefined;
  second.vault.dispose();
  const again = { ...second, vault: newVault() };
  share(again);
  await until('both are back', () => again.vault.get('ONE_KEY') === 'made-up-one' && again.vault.get('TWO_KEY') === 'made-up-two');
  expect(first.vault.list().map(({ key }) => key).sort()).toEqual(['ONE_KEY', 'TWO_KEY']);

  again.vault.delete('ONE_KEY');
  await until('one that the user deletes goes', () => !first.vault.has('ONE_KEY'));
  expect(first.vault.get('TWO_KEY')).toBe('made-up-two');
  expect(errors).toEqual([]);
  again.vault.onChanged = undefined;
  again.vault.dispose();
  await end();
});
