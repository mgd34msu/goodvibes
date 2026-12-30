import { afterAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventSink, SessionEngine } from '@goodvibes/kernel';
import { exportEncryptedHomeBackup, importEncryptedHomeBackup } from '@goodvibes/secrets';
import { ChannelReplies } from './channel-replies.ts';
import { runDaemonMigrations } from './daemon-migrations.ts';

const dir = mkdtempSync(join(tmpdir(), 'gv-channel-replies-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test('a chat gets each answer and what follows from it once, and nothing of what the user does in the app', async () => {
  const sink = new EventSink(join(dir, 'state.db'));
  runDaemonMigrations(sink);
  const engine = new SessionEngine(sink, undefined, { deferOutboxDrain: true });
  const said: string[] = [];
  let hasWork = false;
  const replies = new ChannelReplies(engine, sink, { daemonStopped: false, channelManager: null, clusterService: null }, {
    sendChannelMessage: async (channelId, { text }) => {
      said.push(`${channelId}: ${String(text)}`);
      return { pluginId: 'p', id: 'c', surface: 'p', result: undefined };
    },
  }, () => hasWork);
  replies.start();
  const project = engine.upsertProject({ name: 'p', path: dir });
  const { id: sessionId } = engine.createSession({ projectId: project.id, title: 'Chat', driverId: 'claude-code' });
  const chat = { channelId: 'plugin:p:c', sender: 'me' };
  /** Ends the running turn with this text; gives back what the chat got. */
  const answer = async (text: string): Promise<readonly string[]> => {
    const { turnId, id } = sink.listMessages(sessionId).findLast((message) => message.role === 'assistant')!;
    engine.settleTurnCompleted(sessionId, turnId!, id, text);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    return said.splice(0);
  };
  const byItself = (text: string): Promise<readonly string[]> => {
    engine.startOwnTurn(sessionId, {
      messageId: randomUUID(), driverId: 'claude-code', content: 'Command finished',
      reason: { isHeld: true, causes: [{ kind: 'command', result: 'finished' }] },
    });
    return answer(text);
  };
  try {
    replies.answerIn(sessionId, chat, () => engine.sendMessage(sessionId, 'Run the tests'));
    expect(await answer('Started.')).toEqual(['p:c: Started.']);
    expect(await byItself('They pass.')).toEqual(['p:c: They pass.']);

    // Typed in the app while a message of the chat waits.
    engine.sendMessage(sessionId, 'My password is wrong, why?');
    replies.answerIn(sessionId, chat, () => engine.sendMessage(sessionId, 'And the linter?'));
    expect(await answer('Because it has expired.')).toEqual([]);
    expect(await answer('Running.')).toEqual(['p:c: Running.']);

    // The linter still runs when the user goes on in the app, and is over with the next message there.
    hasWork = true;
    engine.sendMessage(sessionId, 'Look at my mail');
    expect(await answer('Three new ones.')).toEqual([]);
    expect(await byItself('No complaints.')).toEqual(['p:c: No complaints.']);
    hasWork = false;
    engine.sendMessage(sessionId, 'Answer the first');
    expect(await answer('Sent.')).toEqual([]);
    expect(await byItself('They wrote back.')).toEqual([]);
  } finally {
    engine.dispose();
    sink.close();
  }
});

test('a finished reply that comes here in a backup is not sent again by itself, and only a move shows it to the user', async () => {
  const from = join(dir, 'from');
  mkdirSync(from, { mode: 0o700 });
  const first = new EventSink(join(from, 'goodvibes.db'));
  runDaemonMigrations(first);
  const firstEngine = new SessionEngine(first, undefined, { deferOutboxDrain: true });
  const project = firstEngine.upsertProject({ name: 'p', path: from });
  const { id: sessionId } = firstEngine.createSession({ projectId: project.id, title: 'Chat', driverId: 'claude-code' });
  first.db.query("INSERT INTO daemon_channel_texts (channel_id, sender, session_id, turn_id, text) VALUES ('plugin:p:c', 'me', ?, 't', 'It is done.')").run(sessionId);
  firstEngine.dispose();
  first.close();
  const outFile = join(dir, 'home.gvbackup');
  const passphrase = 'only for this test';
  await exportEncryptedHomeBackup({ dataDir: from, outFile, passphrase, secretsStoreOptions: { keyStorage: 'file' }, kdfN: 1_024 });

  for (const mode of ['migrate', 'clone'] as const) {
    const targetDir = join(dir, mode);
    await importEncryptedHomeBackup({ inFile: outFile, targetDir, passphrase, mode, keyStorage: 'file' });
    const sink = new EventSink(join(targetDir, 'goodvibes.db'));
    runDaemonMigrations(sink);
    const engine = new SessionEngine(sink, undefined, { deferOutboxDrain: true });
    const said: unknown[] = [];
    const replies = new ChannelReplies(engine, sink, { daemonStopped: false, channelManager: null, clusterService: null }, {
      sendChannelMessage: async (_channelId, message) => {
        said.push(message);
        return { pluginId: 'p', id: 'c', surface: 'p', result: undefined };
      },
    }, () => false);
    replies.start();
    await replies.allSent();
    expect(said).toEqual([]);
    expect(sink.listNotes(sessionId).filter(({ text }) => text.endsWith('It is done.'))).toHaveLength(mode === 'migrate' ? 1 : 0);
    engine.dispose();
    sink.close();
  }
});
