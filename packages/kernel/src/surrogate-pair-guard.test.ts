import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { EventSink } from './event-sink.ts';
import { mendTexts, tornTexts } from './split-surrogate-repair.ts';

const face = '\u{1F600}';
const [firstHalf, secondHalf] = [face.slice(0, 1), face.slice(1)];

test('half an emoji never costs the rest of a text', () => {
  const sink = new EventSink(':memory:');
  sink.db.exec("INSERT INTO projects (id, name, path, created_at, updated_at) VALUES ('p', 'p', '/p', 1, 1)");
  const title = `A title cut here ${firstHalf}`;
  const reply = { sessionId: 's', turnId: 't', assistantMessageId: 'm' };
  sink.commit([
    { event: { type: 'session.created', session: { id: 's', projectId: 'p', title, driverId: 'native', status: 'running', activeTurnId: 't', createdAt: 1, updatedAt: 1 } } },
    { event: { type: 'message.upserted', message: { id: 'm', sessionId: 's', turnId: 't', role: 'assistant', content: '', deliveryState: 'streaming', tools: [], createdAt: 1, updatedAt: 1 } } },
  ]);
  for (const delta of ['Hello ', firstHalf, `${secondHalf} again`]) {
    sink.emitStreamingDelta({ type: 'turn.delta', ...reply, delta }, 's');
    sink.flushStreamingDeltas();
  }

  expect(sink.getSession('s')?.title).toBe('A title cut here ');
  expect(sink.getMessage('m')?.content).toBe(`Hello ${face} again`);
  sink.close();
});

test('texts that came back empty because of half an emoji are there again', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE events (seq INTEGER PRIMARY KEY, session_id TEXT, type TEXT, payload_json TEXT)');
  db.exec('CREATE TABLE messages (id TEXT, session_id TEXT, turn_id TEXT, content TEXT, parts_json TEXT)');
  db.exec('CREATE TABLE runtime_meta (key TEXT PRIMARY KEY, value_int INTEGER, updated_at INTEGER)');
  db.query("INSERT INTO messages VALUES ('cut', 's', NULL, ?, NULL)").run(`A message ${firstHalf}`);
  // The character after a half can only be told from the events.
  for (const [id, pieces] of [['torn', [firstHalf, `${secondHalf} again`]], ['known', [firstHalf, `${secondHalf}\u0430 again`]]] as const) {
    db.query("INSERT INTO messages VALUES (?, 's', ?, '', NULL)").run(id, id);
    for (const [i, delta] of pieces.entries()) {
      db.query('UPDATE messages SET content = content || ? WHERE id = ?').run(delta, id);
      if (id === 'known') {
        db.query("INSERT INTO events (session_id, type, payload_json) VALUES ('s', 'turn.delta', ?)")
          .run(JSON.stringify({ type: 'turn.delta', turnId: id, delta, offset: i }));
      }
    }
  }
  db.query("INSERT INTO messages VALUES ('shown', 's', NULL, 'All of it', ?), ('korean', 's', NULL, '\ud55c\uad6d\uc5b4 \ud7a3', NULL)")
    .run(JSON.stringify([{ kind: 'text', at: 0, text: '' }]));

  for (const _step of mendTexts(db, tornTexts(db)));

  expect(db.query('SELECT id, content, parts_json FROM messages ORDER BY rowid').values()).toEqual([
    ['cut', 'A message ', null],
    ['torn', `${face} again`, null],
    ['known', `${face}\u0430 again`, null],
    ['shown', 'All of it', JSON.stringify([{ kind: 'text', at: 0 }])],
    ['korean', '\ud55c\uad6d\uc5b4 \ud7a3', null],
  ]);
  db.close();
});
