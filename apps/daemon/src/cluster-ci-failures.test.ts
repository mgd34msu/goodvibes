import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { CiWatchService, type CiFailure } from '@goodvibes/mod-ci-watch';
import { ClusterService, createEphemeralClusterSecretStore, generateNodeKeyBundle, MemoryClusterMesh } from '@goodvibes/mod-cluster';
import { CiFailures } from './cluster-ci-failures.ts';

test('machines that watch the same branch begin one repair of a failure between them', async () => {
  const mesh = new MemoryClusterMesh();
  const machines = ['node-a', 'node-b'].map((nodeId) => {
    const db = new Database(':memory:');
    const svc = new ClusterService(db, { nodeId, secretStore: createEphemeralClusterSecretStore(), transport: mesh.attach(nodeId) });
    const ciWatchService = new CiWatchService(undefined, db);
    const repairing = new Set<string>();
    const failures = new CiFailures({ ciWatchService }, svc, ({ ref }) => repairing.has(ref));
    svc.group.onEnvelope((env) => failures.receive(env));
    return { db, svc, failures, repairing, ciWatchService };
  });
  const [a, b] = [machines[0]!, machines[1]!];
  const failure = (run: number, ref = 'main'): CiFailure => ({ forge: 'github', repo: 'acme/app', ref, runs: [`https://github.com/acme/app/actions/runs/${run}`] });
  const take = (machine: typeof a, seen: CiFailure, mayRepair = true): Promise<boolean> => machine.failures.take(seen, mayRepair, async () => failure(9));
  try {
    const { joinKey } = await a.svc.group.createGroup({ name: 'mine' });
    const nodeKeys = generateNodeKeyBundle();
    const { identityPublicPem, agreementPublicPem } = nodeKeys;
    const admission = await a.svc.group.admitMember({
      joinKey, candidateNodeId: 'node-b', candidateLabel: 'B', candidateVersion: '4.4.0', candidatePublicKeys: { identityPublicPem, agreementPublicPem },
    });
    if (!admission.ok) throw new Error(admission.reason);
    expect(b.svc.group.joinFromAdmissionBundle({ nodeKeys, bundle: admission.bundle }).ok).toBe(true);

    // Both see it at the same moment.
    expect(await Promise.all([take(b, failure(1)), take(a, failure(1))])).toEqual([false, true]);
    // The other one sees it when the repair is over, also when a webhook did not name the run.
    expect(await take(b, failure(1))).toBe(false);
    expect(await take(b, failure(2))).toBe(true);
    expect(await take(a, failure(2))).toBe(false);
    expect(await take(a, failure(9))).toBe(true);
    expect(await take(b, { ...failure(9), runs: [] })).toBe(false);
    // A run that is started again and fails again belongs to the machine that had it.
    expect(await take(b, failure(2))).toBe(true);
    // While a repair of the branch is at work nothing else begins; the new failure is still free after it.
    a.repairing.add('main');
    expect(await take(b, failure(3))).toBe(false);
    a.repairing.clear();
    expect(await take(b, failure(3))).toBe(true);
    // One that can't repair it gives way to one that can.
    expect(await Promise.all([take(a, failure(4), false), take(b, failure(4))])).toEqual([false, true]);
    // What was taken is known after a restart too.
    expect(new CiWatchService(undefined, b.db).knownFailures.find(failure(1).runs).takenBy).toEqual(['node-a']);
  } finally {
    for (const { svc } of machines) await svc.dispose();
  }
});
