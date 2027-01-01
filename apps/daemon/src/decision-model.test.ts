import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_MODEL, noul, SqliteDecisionLog } from '@goodvibes/judgment';
import { EventSink } from '@goodvibes/kernel';
import { EncryptedSecretsStore } from '@goodvibes/secrets';
import type { DaemonLiveServices } from './daemon-context.ts';
import { DecisionModel } from './decision-model.ts';
import { createDaemonJudgmentTools } from './judgment-wiring.ts';

/** A decision model that remembers which key it was asked with. */
function startModel() {
  const keys: Array<string | null> = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      keys.push(req.headers.get('authorization'));
      return Response.json({ model: DEFAULT_MODEL, answers: { yes: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 1, output_tokens: 1 } });
    },
  });
  return { address: `http://127.0.0.1:${server.port}`, keys, stop: () => server.stop(true) };
}

test('a decision model keeps its key at another address, however that is changed, and each server can have one of its own', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gv-decision-key-'));
  const sink = new EventSink(join(dir, 'goodvibes.db'));
  const secrets = new EncryptedSecretsStore(dir);
  const first = startModel();
  const second = startModel();
  const third = startModel();
  const live = {} as DaemonLiveServices;
  const { buildJevEvaluatorAsync } = createDaemonJudgmentTools({
    dataDir: dir,
    sink,
    secrets,
    decisionLog: new SqliteDecisionLog(':memory:'),
    live,
    secretValuesProvider: () => [],
    getCalibrationRecords: () => [],
    runningSince: () => undefined,
    onAnswering: () => {},
    onAnswered: () => {},
    onServerFailure: () => {},
  });
  const ask = async (): Promise<void> => {
    await buildJevEvaluatorAsync();
    await live.currentJudgmentPort?.ask({ state: {}, questions: { yes: noul('Synthetic question') }, signal: AbortSignal.timeout(5_000) });
  };
  try {
    // As an earlier version stored it: one key by its name, for whichever address was set.
    sink.setSetting('decision.baseUrl', first.address);
    secrets.set('GOODVIBES_DECISION_API_KEY', 'synthetic-first', 'daemon-needed');
    await ask();
    expect(first.keys).toEqual(['Bearer synthetic-first']);

    const settings = new DecisionModel(sink, secrets);
    await settings.save({ main: { address: second.address, model: '', format: 'decision', keyFrom: first.address } });
    await ask();
    expect(second.keys).toEqual(['Bearer synthetic-first']);

    await settings.save({ main: { address: second.address, model: '', format: 'decision', key: 'synthetic-second' } });
    await ask();
    expect(second.keys).toEqual(['Bearer synthetic-first', 'Bearer synthetic-second']);

    await settings.save({ main: { address: first.address, model: '', format: 'decision' } });
    await ask();
    expect(first.keys).toEqual(['Bearer synthetic-first', 'Bearer synthetic-first']);

    // Not in its form, but as a setting.
    sink.setSetting('decision.baseUrl', third.address);
    await ask();
    expect(third.keys).toEqual(['Bearer synthetic-first']);

    await settings.save({ main: { address: third.address, model: '', format: 'decision', key: null } });
    await ask();
    expect(third.keys).toEqual(['Bearer synthetic-first', null]);
  } finally {
    first.stop();
    second.stop();
    third.stop();
    sink.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
