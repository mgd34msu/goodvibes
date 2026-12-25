import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { PriceList } from '@goodvibes/driver-core/price-list';
import { allTokens, sumFigures, wholeCost, type RecordingProgram, type UsageFigures, type UsageRequest } from '@goodvibes/contracts/usage';
import { UsageEngine, type StoredHistory } from './engine.ts';

const NOON = Date.UTC(2026, 10, 20, 12);
const HOUR = 60 * 60_000;
const MARCH_TO_DECEMBER: UsageRequest = { from: Date.UTC(2026, 2, 1), to: Date.UTC(2026, 11, 1), timeZone: 'UTC', by: 'day' };

const PRICES: PriceList = {
  fetchedAt: NOON,
  models: {
    'claude-opus-5': { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
    'gpt-6': { input: 2, output: 10, cacheRead: 0.2 },
  },
  freeInOpenCode: [],
};

let root = '';
let engine: UsageEngine;
let now = NOON;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'gv-usage-'));
  now = NOON;
  engine = new UsageEngine(':memory:', () => now);
  engine.usePrices([], PRICES);
});

afterEach(() => {
  engine.close();
  rmSync(root, { recursive: true });
});

function write(path: string, ...lines: readonly unknown[]): string {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  return file;
}

async function read(program: RecordingProgram): Promise<void> {
  engine.startReading([{ program, folders: [root], isSubscription: false }], NOON - HOUR);
  await engine.readingEnded();
}

function history(request: UsageRequest = MARCH_TO_DECEMBER): StoredHistory & { readonly sum: UsageFigures } {
  const answer = engine.history({ request, leftOutModels: [] });
  return { ...answer, sum: sumFigures(answer.figures?.rows ?? []) };
}

function claudeLine(id: string, more: { readonly at?: number; readonly session?: string; readonly output?: number; readonly model?: string } = {}): unknown {
  return {
    type: 'assistant',
    timestamp: new Date(more.at ?? NOON).toISOString(),
    sessionId: more.session ?? 'conversation-1',
    cwd: '/work/shop',
    requestId: `request-${id}`,
    message: {
      id,
      model: more.model ?? 'claude-opus-5-20260901',
      usage: {
        input_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200,
        cache_creation: { ephemeral_1h_input_tokens: 200 }, output_tokens: more.output ?? 40,
      },
    },
  };
}

describe('Claude Code', () => {
  test('counts a request once, however many lines and files have it, and goes on where a file ended', async () => {
    const file = write('projects/shop/a.jsonl', claudeLine('m1', { output: 3 }), claudeLine('m1'), { type: 'user', message: { usage: 1 } });
    write('projects/shop/branch.jsonl', claudeLine('m1', { at: NOON + 1, session: 'conversation-2' }), claudeLine('m2', { session: 'conversation-2' }));
    await read('claude-code');
    expect(history().sum).toMatchObject({ requests: 2, input: 200, cacheRead: 2000, cacheWrite: 400, output: 80 });
    expect(history().figures?.conversations.map(({ id, requests }) => [id, requests]).sort()).toEqual([['conversation-1', 1], ['conversation-2', 1]]);
    // 100 new, 1000 from the cache, 200 kept for an hour at twice the price of input, 40 out.
    expect(wholeCost(history().sum)).toBeCloseTo(2 * (0.001 + 0.001 + 0.004 + 0.002), 10);

    appendFileSync(file, `${JSON.stringify(claudeLine('m3'))}\n${JSON.stringify(claudeLine('m4')).slice(0, 50)}`);
    await read('claude-code');
    expect(history().sum.requests).toBe(3);
    appendFileSync(file, `${JSON.stringify(claudeLine('m4')).slice(50)}\nnonsense with "usage" and "assistant"\n`);
    await read('claude-code');
    expect(history().sum.requests).toBe(4);
    expect(history().programs).toMatchObject([{ program: 'claude-code', status: 'read', unreadLines: 1 }]);
  });

  test('keeps what a deleted conversation used, and says since when nothing is missing', async () => {
    const file = write('projects/shop/a.jsonl', claudeLine('m1', { at: NOON - 100 * 24 * HOUR }));
    await read('claude-code');
    const since = history().programs[0]?.completeSince;
    rmSync(file);
    write('projects/shop/b.jsonl', claudeLine('m2'));
    now = Date.now() + 1000;
    await read('claude-code');
    expect(history().sum.requests).toBe(2);
    expect(since).toBeGreaterThan(NOON - 100 * 24 * HOUR);
  });

  test('divides by the days of the place where the user is', async () => {
    write('projects/shop/a.jsonl', claudeLine('m1', { at: Date.UTC(2026, 9, 31, 23, 30) }), claudeLine('m2', { at: Date.UTC(2026, 10, 1, 3, 59) }));
    await read('claude-code');
    const days = (timeZone: string): readonly string[] => {
      const from = timeZone === 'UTC' ? Date.UTC(2026, 9, 30) : Date.UTC(2026, 9, 30, 4);
      const { figures } = history({ from, to: from + 5 * 24 * HOUR, timeZone, by: 'day' });
      return figures?.rows.map(({ at }) => new Date(at).toISOString()) ?? [];
    };
    expect(days('UTC')).toEqual(['2026-10-31T00:00:00.000Z', '2026-11-01T00:00:00.000Z']);
    expect(days('America/New_York')).toEqual(['2026-10-31T04:00:00.000Z']);
  });
});

function codexCount(total: number, last: number, at: number): unknown {
  const tokens = (input: number): unknown => ({ input_tokens: input, cached_input_tokens: input / 2, output_tokens: input / 10, reasoning_output_tokens: 0 });
  return {
    type: 'event_msg', timestamp: new Date(at).toISOString(),
    payload: { type: 'token_count', info: { total_token_usage: tokens(total), last_token_usage: tokens(last) } },
  };
}

describe('Codex', () => {
  const first = '11111111-1111-4111-8111-111111111111';
  const branch = '22222222-2222-4222-8222-222222222222';
  const head = (id: string, more: object = {}): unknown => ({ type: 'session_meta', payload: { id, cwd: '/work/shop', model_provider: 'openai', ...more } });
  const model = { type: 'turn_context', payload: { model: 'gpt-6' } };

  test('leaves out what a branch copied from its origin and what is said twice', async () => {
    write(`sessions/2026/rollout-${branch}.jsonl`, head(branch, { forked_from_id: first }), head(first), model,
      codexCount(1000, 1000, NOON + 5), codexCount(3000, 2000, NOON + 5000), codexCount(3500, 500, NOON + 6000));
    write(`sessions/2026/rollout-${first}.jsonl`, head(first), model,
      codexCount(1000, 1000, NOON), codexCount(1000, 1000, NOON + 1), codexCount(3000, 2000, NOON + 2), codexCount(7000, 4000, NOON + 3));
    await read('codex');
    expect(history().sum).toMatchObject({ requests: 4, input: 3750, cacheRead: 3750, output: 750 });
    expect(history().figures?.conversations.map(({ id, input }) => [id, input])).toEqual([[first, 3500], [branch, 250]]);
  });

  test('takes the record of a request instead of its count', async () => {
    write(`sessions/rollout-${first}.jsonl`, head(first), model, codexCount(1000, 1000, NOON),
      { type: 'token_usage_record', timestamp: new Date(NOON).toISOString(), payload: { response_id: 'r1', usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 100 } } },
      codexCount(1000, 1000, NOON),
      { type: 'token_usage_record', timestamp: new Date(NOON).toISOString(), payload: { response_id: 'r2', usage: { input_tokens: 10, output_tokens: 1 } } },
      codexCount(1010, 10, NOON));
    await read('codex');
    expect(history().sum).toMatchObject({ requests: 2, input: 510, cacheRead: 500, output: 101 });
  });
});

describe('OpenCode', () => {
  const message = (more: object): string => JSON.stringify({
    role: 'assistant', modelID: 'gpt-6', providerID: 'openai', cost: 0, time: { created: NOON },
    tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 50, write: 0 } }, ...more,
  });

  test('takes 0 for unknown, not for free, and reads a branch of version 2 once', async () => {
    const db = new Database(join(root, 'opencode.db'));
    db.exec(`
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, fork_session_id TEXT, fork_boundary TEXT);
      INSERT INTO session VALUES ('s1', NULL, '/work/shop'), ('helper', 's1', '/work/shop');
      INSERT INTO session_v2 VALUES ('v1', NULL, '/work/shop', NULL, NULL), ('v2', NULL, '/work/shop', 'v1', '{"type":"through","messageID":"a"}');
    `);
    const add = db.query('INSERT INTO message VALUES (?, ?, ?, ?, ?)');
    add.run('m1', 's1', NOON, NOON, message({}));
    add.run('m2', 'helper', NOON, NOON, message({ cost: 0.5 }));
    add.run('m3', 's1', NOON, NOON, message({ providerID: 'opencode', modelID: 'small-free' }));
    add.run('m4', 's1', NOON, NOON, message({ role: 'user' }));
    const addNew = db.query('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)');
    addNew.run('a', 'v1', 'assistant', 1, NOON, NOON, message({}));
    addNew.run('a-copy', 'v2', 'assistant', 1, NOON, NOON, message({}));
    addNew.run('b', 'v2', 'assistant', 2, NOON, NOON, message({ time: { created: NOON + 1 } }));
    await read('opencode');
    const { sum, figures } = history();
    expect(sum).toMatchObject({ requests: 5, output: 125, thinking: 25, unpriced: 0 });
    const listed = (100 * 2 + 50 * 0.2 + 25 * 10) / 1e6;
    expect(wholeCost(sum)).toBeCloseTo(3 * listed + 0.5, 10);
    expect(new Map(figures?.conversations.map(({ id, requests }) => [id, requests]))).toEqual(new Map([['s1', 3], ['v1', 1], ['v2', 1]]));

    db.query('UPDATE message SET time_updated = ?, data = ? WHERE id = ?').run(NOON + 9, message({ tokens: { input: 300, output: 20, reasoning: 5 } }), 'm1');
    db.close();
    await read('opencode');
    expect(history().sum).toMatchObject({ requests: 5, input: 700 });
  });
});

test('Muse says how much of the input came from the cache', async () => {
  write('sessions/2026/one/session.jsonl', {
    record_type: 'event', payload_type: 'runtime.session', recorded_at: NOON * 1000, stream: { id: 'muse-1' }, source_run_record_id: 'call-1',
    payload: { event: { kind: 'model_completed', model: 'muse-spark', usage: { input_tokens: 900, cached_input_tokens: 600, output_tokens: 30, reasoning_tokens: 10 } } },
  });
  await read('muse');
  expect(history().sum).toMatchObject({ requests: 1, input: 300, cacheRead: 600, output: 30, thinking: 10, unpriced: 1, unpricedTokens: 930 });
  expect(wholeCost(history().sum)).toBe(0);
});

describe('Antigravity', () => {
  const varint = (value: number): number[] => (value < 128 ? [value] : [(value % 128) + 128, ...varint(Math.floor(value / 128))]);
  const field = (number: number, value: number | string | Uint8Array): number[] => {
    if (typeof value === 'number') return [...varint(number * 8), ...varint(value)];
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
    return [...varint(number * 8 + 2), ...varint(bytes.length), ...bytes];
  };
  const packed = (...fields: ReadonlyArray<readonly number[]>): Uint8Array => Uint8Array.from(fields.flat());
  const conversation = (name: string, data: Uint8Array): void => {
    mkdirSync(join(root, 'conversations'), { recursive: true });
    const db = new Database(join(root, 'conversations', `${name}.db`));
    db.exec('CREATE TABLE gen_metadata (data BLOB); CREATE TABLE steps (metadata BLOB); CREATE TABLE trajectory_metadata_blob (data BLOB)');
    db.query('INSERT INTO gen_metadata VALUES (?)').run(data);
    db.query('INSERT INTO trajectory_metadata_blob VALUES (?)').run(packed(field(1, packed(field(1, 'file:///work/shop')))));
    db.close();
  };
  const at = packed(field(1, NOON / 1000));

  test('counts a request only when all its numbers fit together', async () => {
    const usage = (whole: number): Uint8Array =>
      packed(field(2, 700), field(3, whole), field(5, 300), field(9, 40), field(10, 60), field(11, 'response-0001'));
    conversation('good', packed(field(1, packed(field(4, usage(100)), field(9, at)))));
    await read('antigravity');
    expect(history().sum).toMatchObject({ requests: 1, input: 700, cacheRead: 300, output: 100, thinking: 40, unpriced: 1 });
    expect(history().figures?.projects).toMatchObject([{ folder: '/work/shop' }]);

    conversation('other-numbers', packed(field(1, packed(field(4, usage(99)), field(9, at)))));
    await read('antigravity');
    expect(history().sum.requests).toBe(1);
    expect(history().programs).toMatchObject([{ status: 'read', unreadFiles: 1 }]);
  });

  test('says so when it knows none of what it finds', async () => {
    conversation('new-form', packed(field(21, 5), field(22, 'something')));
    await read('antigravity');
    expect(history().programs).toMatchObject([{ status: 'unknownForm', unreadFiles: 1 }]);
  });
});

describe('prices', () => {
  const note = (id: string, atTime: number, more: object = {}): void => {
    engine.addNoted([{
      program: 'native', isSubscription: false, key: id, at: atTime, model: 'gpt-6', conversation: 'c', speed: 'standard',
      input: 1_000_000, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 0, thinking: 0, ...more,
    }], 1);
  };
  const withPrice = (input: number, fetchedAt: number): PriceList => ({ ...PRICES, fetchedAt, models: { 'gpt-6': { input, output: 10 } } });

  test('a new price in the list does not change what was paid before', () => {
    note('1', NOON);
    expect(wholeCost(history().sum)).toBeCloseTo(2);
    now = NOON + HOUR;
    engine.usePrices([], withPrice(5, now));
    note('2', now + 1);
    expect(wholeCost(history().sum)).toBeCloseTo(2 + 5);
  });

  test('the price the user gives holds for all time, also through other names, and a circle of names is ignored', () => {
    note('1', NOON, { model: 'my-gateway-model' });
    note('2', NOON, { model: 'gpt-6', cost: 7 });
    expect(history().sum).toMatchObject({ unpriced: 1, unpricedTokens: 1_000_000 });
    expect(wholeCost(history().sum)).toBeCloseTo(7);
    engine.usePrices([{ model: 'my-gateway-model', sameAs: 'middle' }, { model: 'middle', sameAs: 'gpt-6' }], PRICES);
    expect(wholeCost(history().sum)).toBeCloseTo(2 + 7);
    engine.usePrices([{ model: 'my-gateway-model', sameAs: 'middle' }, { model: 'middle', sameAs: 'my-gateway-model' }], PRICES);
    expect(history().sum.unpriced).toBe(1);
    engine.usePrices([{ model: 'my-gateway-model', rates: { input: 1, output: 1 } }, { model: 'gpt-6', rates: { input: 0, output: 0 } }], PRICES);
    expect(history().sum.unpriced).toBe(0);
    expect(wholeCost(history().sum)).toBeCloseTo(1);
    expect(allTokens(history().sum)).toBe(2_000_000);
  });
});
