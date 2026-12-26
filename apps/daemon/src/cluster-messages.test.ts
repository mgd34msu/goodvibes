import { expect, test } from 'bun:test';
import { EventSink } from '@goodvibes/kernel';
import type { ArrivedMessage, MessageTaker } from '@goodvibes/mod-channels';
import { ClusterService, MemoryClusterMesh, createEphemeralClusterSecretStore, generateNodeKeyBundle } from '@goodvibes/mod-cluster';
import { SharedMessages } from './cluster-messages.ts';

const PLACE = 'telegram:1:42';
const NODE_IDS = ['node-a', 'node-b', 'node-c'] as const;
type NodeId = (typeof NODE_IDS)[number];

const written = (id: string): ArrivedMessage => ({ place: PLACE, id, sender: '42', content: `message ${id}` });

async function until(what: string, isSo: () => boolean): Promise<void> {
  for (let i = 0; i < 5_000; i += 1) {
    if (isSo()) return;
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
  throw new Error(`Never happened: ${what}`);
}

test('a message that several machines get is answered by the leading one alone, and by another one once that is gone', async () => {
  const mesh = new MemoryClusterMesh();
  const gone = new Set<string>();
  const answered: string[] = [];

  class Machine extends ClusterService {
    override isPeerReachableOnMesh(peerId: string): boolean {
      return !gone.has(peerId) && !gone.has(this.group.nodeId) && super.isPeerReachableOnMesh(peerId);
    }
  }

  const machines = NODE_IDS.map((nodeId) => {
    const sink = new EventSink(':memory:');
    const svc = new Machine(sink.db, { nodeId, secretStore: createEphemeralClusterSecretStore(), transport: mesh.attach(nodeId) });
    const taken = new Set<string>();
    const taker: MessageTaker = {
      places: () => [PLACE],
      accepts: () => true,
      take: async ({ id }) => {
        answered.push(`${nodeId}: ${id}`);
        taken.add(id);
        return true;
      },
      isTaken: ({ id }) => taken.has(id),
      noteTaken: ({ id }) => { taken.add(id); },
    };
    const messages = new SharedMessages(() => ({ sink, whenToolsReady: async () => {} }));
    messages.addTaker(() => taker);
    svc.group.onEnvelope((env) => { messages.receive(env); });
    return { nodeId, sink, svc, messages };
  });
  const [first, ...others] = machines;
  if (!first) throw new Error('no machine');
  const leaveFor = (nodeId: NodeId): void => {
    gone.add(nodeId);
    for (const machine of machines) if (machine.nodeId !== nodeId) mesh.setPartition(machine.nodeId, nodeId, true);
    for (const machine of machines) if (machine.nodeId !== nodeId) machine.messages.lost(nodeId);
  };

  try {
    const { joinKey } = await first.svc.group.createGroup({ name: 'mine' });
    for (const { nodeId, svc } of others) {
      const keys = generateNodeKeyBundle();
      const admission = await first.svc.group.admitMember({
        joinKey,
        candidateNodeId: nodeId,
        candidateLabel: nodeId,
        candidateVersion: '4.4.0',
        candidatePublicKeys: { identityPublicPem: keys.identityPublicPem, agreementPublicPem: keys.agreementPublicPem },
      });
      if (!admission.ok) throw new Error(admission.reason);
      expect(svc.group.joinFromAdmissionBundle({ nodeKeys: keys, bundle: admission.bundle }).ok).toBe(true);
    }
    await until('every machine knows the two others', () => machines.every(({ svc }) => svc.group.listMembers().length === 3));
    for (const { svc, messages } of machines) {
      svc.group.roles.bind({ holdsRole: () => svc.group.nodeId === 'node-c', roleHolder: () => (gone.has('node-c') ? null : 'node-c') });
      messages.connect(svc);
    }
    // As they do when they are linked, so that each knows that the others have this version.
    for (const { svc } of machines) expect(svc.emitHeartbeatNow()).toBe(true);
    await until('every machine knows what the others have set up', () =>
      machines.every(({ sink }) => Object.keys(sink.getSetting<object>('cluster.messagePlaces', {})).length === 2));

    // Each of them gets it, as from a chat service that sends every message to every connection.
    expect(await Promise.all(machines.map(({ messages }) => messages.settle(written('1'))))).toEqual([true, true, true]);
    expect(answered).toEqual(['node-c: 1']);

    // The leading machine goes just when a message is handed to it.
    const [a, b] = machines;
    const pending = [a?.messages.settle(written('2')), b?.messages.settle(written('2'))];
    leaveFor('node-c');
    expect(await Promise.all(pending)).toEqual([true, true]);
    expect(answered.filter((entry) => entry.endsWith(': 2'))).toHaveLength(1);

    // One that it had answered comes in once more, and a new one.
    for (const id of ['1', '3']) await Promise.all([a?.messages.settle(written(id)), b?.messages.settle(written(id))]);
    expect(answered.filter((entry) => !entry.endsWith(': 2'))).toEqual(['node-c: 1', 'node-a: 3']);
  } finally {
    for (const { svc, messages, sink } of machines) {
      messages.disconnect();
      await svc.dispose();
      sink.close();
    }
  }
});
