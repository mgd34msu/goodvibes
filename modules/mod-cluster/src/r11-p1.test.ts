import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  classifyConfigPath,
  ClusterGroupRuntime,
  createEphemeralClusterSecretStore,
  FakeClusterClock,
  generateNodeKeyBundle,
  MemoryClusterMesh,
} from './index.ts';

function countHeldRows(db: Database): number {
  const row = db
    .query<{ count: number }, []>('SELECT COUNT(*) AS count FROM mod_cluster_config_held')
    .get();
  return row?.count ?? 0;
}

describe('Milestone J R11 P1 regressions', () => {
  test('P1-1: classifyConfigPath rejects bare machine-local domain voice.local while preserving voice.provider', async () => {
    const bareVoiceLocal = classifyConfigPath('voice.local');
    expect(bareVoiceLocal.replicate).toBe(false);
    if (!bareVoiceLocal.replicate) {
      expect(bareVoiceLocal.reason).toContain('voice.local.');
    }

    expect(classifyConfigPath('voice.local.model').replicate).toBe(false);
    expect(classifyConfigPath('cluster').replicate).toBe(false);
    expect(classifyConfigPath('voice.provider')).toEqual({ replicate: true, domain: 'voice.' });
    expect(classifyConfigPath('daemon.timezone')).toEqual({ replicate: true, domain: 'daemon.' });

    const db = new Database(':memory:');
    const runtime = new ClusterGroupRuntime({
      db,
      nodeId: 'node-voice-policy',
      clock: new FakeClusterClock(1_700_000_000_000),
      secretStore: createEphemeralClusterSecretStore(),
    });

    try {
      await runtime.createGroup({ name: 'Voice Policy Group' });
      expect(() => runtime.setReplicatedConfig('voice.local', { model: 'local-only' })).toThrow(
        /Machine-local domain "voice\.local\." never replicates/,
      );
      expect(runtime.getConfigReplica().entries['voice.local']).toBeUndefined();

      const applied = runtime.setReplicatedConfig('voice.provider', 'cloud-tts');
      expect('revision' in applied).toBe(true);
      expect(runtime.getConfigReplica().entries['voice.provider']?.value).toBe('cloud-tts');
    } finally {
      await runtime.dispose();
      db.close();
    }
  });

  test('P1-2: pre-join held config edits survive restart, flush on joinFromAdmissionBundle, and stay cleared after second restart', async () => {
    const clock = new FakeClusterClock(1_700_000_000_000);
    const mesh = new MemoryClusterMesh();
    const dbHost = new Database(':memory:');
    const dbJoiner = new Database(':memory:');
    const hostSecrets = createEphemeralClusterSecretStore();
    const joinerSecrets = createEphemeralClusterSecretStore();

    const host = new ClusterGroupRuntime({
      db: dbHost,
      nodeId: 'host',
      label: 'Host',
      clock,
      secretStore: hostSecrets,
      transport: mesh.attach('host'),
    });

    let joinerFirst: ClusterGroupRuntime | null = null;
    let joinerAfterFirstRestart: ClusterGroupRuntime | null = null;
    let joinerAfterSecondRestart: ClusterGroupRuntime | null = null;

    try {
      const created = await host.createGroup({ name: 'R11 Held Edit Group' });

      // Fresh node (material === null) queues a pre-join config edit
      joinerFirst = new ClusterGroupRuntime({
        db: dbJoiner,
        nodeId: 'joiner',
        label: 'Joiner',
        clock,
        secretStore: joinerSecrets,
      });
      expect(joinerFirst.getStatus().inGroup).toBe(false);
      expect(joinerFirst.getStatus().synced).toBe(false);

      const held = joinerFirst.setReplicatedConfig('surfaces.telegram.mode', 'webhook');
      expect('queuedAt' in held).toBe(true);
      expect(joinerFirst.getStatus().heldConfigEditCount).toBe(1);
      expect(countHeldRows(dbJoiner)).toBe(1);

      await joinerFirst.dispose();
      joinerFirst = null;

      // First restart against the same SQLite DB BEFORE joining (material is still null)
      joinerAfterFirstRestart = new ClusterGroupRuntime({
        db: dbJoiner,
        nodeId: 'joiner',
        label: 'Joiner',
        clock,
        secretStore: joinerSecrets,
        transport: mesh.attach('joiner'),
      });
      expect(joinerAfterFirstRestart.getStatus().inGroup).toBe(false);
      expect(joinerAfterFirstRestart.getStatus().heldConfigEditCount).toBe(1);
      expect(countHeldRows(dbJoiner)).toBe(1);

      // Admit and join group -> held edit must flush, apply locally, replicate to host, and clear SQLite
      const joinerKeys = generateNodeKeyBundle();
      const admitted = await host.admitMember({
        candidateNodeId: 'joiner',
        candidateLabel: 'Joiner',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: joinerKeys.identityPublicPem,
          agreementPublicPem: joinerKeys.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitted.ok).toBe(true);
      if (!admitted.ok) throw new Error('expected admission to succeed');

      const joined = joinerAfterFirstRestart.joinFromAdmissionBundle({
        nodeKeys: joinerKeys,
        bundle: admitted.bundle,
      });
      expect(joined.ok).toBe(true);
      expect(joinerAfterFirstRestart.getStatus().heldConfigEditCount).toBe(0);
      expect(countHeldRows(dbJoiner)).toBe(0);
      expect(joinerAfterFirstRestart.getConfigReplica().entries['surfaces.telegram.mode']?.value).toBe('webhook');
      expect(host.getConfigReplica().entries['surfaces.telegram.mode']?.value).toBe('webhook');

      await joinerAfterFirstRestart.dispose();
      joinerAfterFirstRestart = null;

      // Second restart against same DB + secretStore -> heldConfigEditCount stays 0 and config stays applied
      joinerAfterSecondRestart = new ClusterGroupRuntime({
        db: dbJoiner,
        nodeId: 'joiner',
        label: 'Joiner',
        clock,
        secretStore: joinerSecrets,
      });
      expect(joinerAfterSecondRestart.getStatus().inGroup).toBe(true);
      expect(joinerAfterSecondRestart.getStatus().synced).toBe(true);
      expect(joinerAfterSecondRestart.getStatus().heldConfigEditCount).toBe(0);
      expect(countHeldRows(dbJoiner)).toBe(0);
      expect(joinerAfterSecondRestart.getConfigReplica().entries['surfaces.telegram.mode']?.value).toBe('webhook');
    } finally {
      if (joinerFirst) await joinerFirst.dispose();
      if (joinerAfterFirstRestart) await joinerAfterFirstRestart.dispose();
      if (joinerAfterSecondRestart) await joinerAfterSecondRestart.dispose();
      await host.dispose();
      dbHost.close();
      dbJoiner.close();
    }
  });

  test('P1-2: createGroup and leaveGroup cleanly clear restored pre-join held edits from SQLite', async () => {
    const clock = new FakeClusterClock(1_700_000_000_000);
    const dbCreate = new Database(':memory:');
    const dbLeave = new Database(':memory:');
    const secretsCreate = createEphemeralClusterSecretStore();
    const secretsLeave = createEphemeralClusterSecretStore();

    let nodeCreate1: ClusterGroupRuntime | null = null;
    let nodeCreate2: ClusterGroupRuntime | null = null;
    let nodeLeave1: ClusterGroupRuntime | null = null;
    let nodeLeave2: ClusterGroupRuntime | null = null;

    try {
      // Queue pre-join edit -> restart -> createGroup clears held edits
      nodeCreate1 = new ClusterGroupRuntime({ db: dbCreate, nodeId: 'creator', clock, secretStore: secretsCreate });
      nodeCreate1.setReplicatedConfig('surfaces.telegram.mode', 'polling');
      expect(countHeldRows(dbCreate)).toBe(1);
      await nodeCreate1.dispose();
      nodeCreate1 = null;

      nodeCreate2 = new ClusterGroupRuntime({ db: dbCreate, nodeId: 'creator', clock, secretStore: secretsCreate });
      expect(nodeCreate2.getStatus().heldConfigEditCount).toBe(1);
      await nodeCreate2.createGroup({ name: 'Fresh Creator Group' });
      expect(nodeCreate2.getStatus().heldConfigEditCount).toBe(0);
      expect(countHeldRows(dbCreate)).toBe(0);

      // Queue pre-join edit -> restart -> leaveGroup clears held edits
      nodeLeave1 = new ClusterGroupRuntime({ db: dbLeave, nodeId: 'leaver', clock, secretStore: secretsLeave });
      nodeLeave1.setReplicatedConfig('surfaces.telegram.mode', 'polling');
      expect(countHeldRows(dbLeave)).toBe(1);
      await nodeLeave1.dispose();
      nodeLeave1 = null;

      nodeLeave2 = new ClusterGroupRuntime({ db: dbLeave, nodeId: 'leaver', clock, secretStore: secretsLeave });
      expect(nodeLeave2.getStatus().heldConfigEditCount).toBe(1);
      await nodeLeave2.leaveGroup();
      expect(nodeLeave2.getStatus().heldConfigEditCount).toBe(0);
      expect(countHeldRows(dbLeave)).toBe(0);
    } finally {
      if (nodeCreate1) await nodeCreate1.dispose();
      if (nodeCreate2) await nodeCreate2.dispose();
      if (nodeLeave1) await nodeLeave1.dispose();
      if (nodeLeave2) await nodeLeave2.dispose();
      dbCreate.close();
      dbLeave.close();
    }
  });
});
