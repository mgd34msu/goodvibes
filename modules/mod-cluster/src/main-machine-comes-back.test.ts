import { expect, test } from 'bun:test';
import { ElectionNode, FakeClusterClock, MemoryClusterMesh, surfaceIdFor, telegramSurface, type ElectionMessage } from './index.ts';

test('what one machine is to have stays with the one that has it until the main machine, which has just come back, is ready to take it', async () => {
  const clock = new FakeClusterClock(3_000_000);
  const mesh = new MemoryClusterMesh();
  const surface = telegramSurface('123456:made-up');
  const id = surfaceIdFor(surface);
  const ready = { main: false, other: true };
  const machine = (nodeId: 'main' | 'other'): ElectionNode => {
    const wire = mesh.attach(nodeId);
    const rules = {
      claimOf: (of: string) => (of === 'main' ? 1 : 0),
      isAble: () => true,
      isReady: () => ready[nodeId],
      isFree: () => true,
      isAlone: () => false,
    };
    const node = new ElectionNode({
      nodeId,
      version: '4.5.0',
      clock,
      send: (message) => wire.send('*', JSON.stringify(message)),
      mayLead: rules.isReady,
      mayTakeOver: rules.isReady,
      claimOf: (_surface, of) => rules.claimOf(of),
    });
    wire.onMessage((_from, raw) => node.handleMessage(JSON.parse(raw) as ElectionMessage));
    node.registerGate({ id: nodeId, surface, start: () => Promise.resolve(), stop: () => Promise.resolve(), rules });
    return node;
  };
  const other = machine('other');
  other.start();
  clock.advance(10_000);
  await other.waitUntilSettled();
  expect(other.holdsSurface(id)).toBe(true);

  const main = machine('main');
  main.start();
  main.announceEach();
  for (let round = 0; round < 6; round += 1) {
    clock.advance(5_000);
    await Promise.all([main.waitUntilSettled(), other.waitUntilSettled()]);
    expect([main.holdsSurface(id), other.holdsSurface(id)]).toEqual([false, true]);
  }

  ready.main = true;
  for (let round = 0; round < 3; round += 1) {
    clock.advance(5_000);
    await Promise.all([main.waitUntilSettled(), other.waitUntilSettled()]);
  }
  expect([main.holdsSurface(id), other.holdsSurface(id)]).toEqual([true, false]);
});
