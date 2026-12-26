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

test('a decision model gets the key that was given for its address and never the one of another server', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gv-decision-key-'));
  const sink = new EventSink(join(dir, 'goodvibes.db'));
  const secrets = new EncryptedSecretsStore(dir);
  const first = startModel();
  const second = startModel();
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
    await settings.save({ main: { address: second.address, model: '', format: 'decision' } });
    await ask();
    expect(second.keys).toEqual([null]);

    await settings.save({ main: { address: second.address, model: '', format: 'decision', key: 'synthetic-second' } });
    await ask();
    expect(second.keys).toEqual([null, 'Bearer synthetic-second']);

    await settings.save({ main: { address: first.address, model: '', format: 'decision' } });
    await ask();
    expect(first.keys).toEqual(['Bearer synthetic-first', 'Bearer synthetic-first']);
  } finally {
    first.stop();
    second.stop();
    sink.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
