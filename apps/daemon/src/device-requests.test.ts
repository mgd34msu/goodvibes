import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventSink } from '@goodvibes/kernel';
import { runDaemonMigrations } from './daemon-migrations.ts';
import { DeviceRequests } from './device-requests.ts';
import { PhoneCommandStore } from './phone-command-store.ts';

const dir = mkdtempSync(join(tmpdir(), 'gv-device-requests-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const PHONE = { deviceId: 'phone_1', name: 'My phone', never: [] };

/** One life of the daemon. `asked` is what the device was asked for, `over` what it needn't answer any more. */
function boot(name: string) {
  const sink = new EventSink(join(dir, name));
  runDaemonMigrations(sink);
  let time = 1_000;
  const now = (): number => (time += 1);
  const store = new PhoneCommandStore(sink.db, now);
  const asked: string[] = [];
  const over: string[] = [];
  const requests = new DeviceRequests(store, sink, { daemonStopped: false, remoteAccessService: undefined }, now, (_deviceId, event) => {
    (event['type'] === 'phone.command' ? asked : over).push(String(event['commandId']));
  });
  const ask = (signal = new AbortController().signal) => requests.ask('s1', PHONE, 'camera', undefined, { signal, seen: () => {} });
  const answer = (commandId: string, output: unknown): void => {
    requests.answered(store.recordResult({ commandId, deviceId: PHONE.deviceId, command: 'camera', ok: true, output, completedAt: now() }).record);
  };
  const end = (): void => { requests.stop(); sink.close(); };
  return { asked, over, requests, store, ask, answer, end };
}

test('what a device is asked for outlasts a restart, and the same question gets its one answer', async () => {
  const first = boot('restart.db');
  const cutOff = first.ask();
  const [commandId] = first.asked;
  first.end();
  expect((await cutOff).ok).toBe(false);

  const second = boot('restart.db');
  expect(second.store.listPending(PHONE.deviceId).map((request) => request.commandId)).toEqual([commandId!]);
  second.answer(commandId!, { picture: 1 });
  expect(await second.ask()).toMatchObject({ ok: true, output: { picture: 1 } });
  expect(second.asked).toEqual([]);
  // The answer was handed over, so asking once more is a new question.
  const again = second.ask();
  expect(second.asked).toHaveLength(1);
  second.answer(second.asked[0]!, { picture: 2 });
  expect(await again).toMatchObject({ output: { picture: 2 } });
  second.end();
});

test('a stop, or taking the device back, ends the question on the device, and no late answer counts', async () => {
  const daemon = boot('stop.db');
  const stop = new AbortController();
  const stopped = daemon.ask(stop.signal);
  stop.abort();
  expect((await stopped).ok).toBe(false);
  const takenBack = daemon.ask();
  daemon.requests.takenBack(PHONE.deviceId);
  expect((await takenBack).ok).toBe(false);
  expect(daemon.asked).toHaveLength(2);
  expect(daemon.over).toEqual(daemon.asked);
  expect(daemon.store.listPending(PHONE.deviceId)).toEqual([]);
  for (const commandId of daemon.asked) expect(() => daemon.answer(commandId, { picture: 1 })).toThrow('no longer waits');
  daemon.end();
});
