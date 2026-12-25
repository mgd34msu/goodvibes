import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoodVibesClient } from '@goodvibes/client-runtime';
import type { ConversationImport, ConversationPage, ShellSnapshot } from '@goodvibes/contracts';
import { StoredMessages, type AgentDriver, type DriverSessionOptions } from '@goodvibes/driver-core';
import { startDaemon } from './server.ts';

test('a conversation of another program is imported whole and only once, and goes on in the program and folder it is from', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'gv-import-'));
  const cwd = join(dataDir, 'shop');
  mkdirSync(cwd);
  const garden = join(dataDir, 'garden');
  mkdirSync(garden);
  const opened: DriverSessionOptions[] = [];
  const driver: AgentDriver = {
    id: 'codex',
    displayName: 'Codex',
    capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
    async probeStatus() {
      return { id: 'codex', displayName: 'Codex', installed: true, authenticated: true, models: [], capabilities: this.capabilities };
    },
    async openConversations() {
      return {
        list: async () => ({ conversations: [{ id: 'lamp', title: 'The lamp', cwd, lastUsedAt: 9_000 }] }),
        read: async ({ id }) => {
          if (id === 'broken') throw new Error('the record is damaged');
          const said = new StoredMessages();
          said.user('Make the lamp green', 1_000);
          said.call({ callId: 'c1', toolName: 'edit', label: 'Edit lamp.ts' }, 2_000);
          said.result('c1', { status: 'done', output: { kind: 'text', text: 'Edited' } }, 3_000);
          said.text('It is green now.', 4_000);
          return said.finish({ title: '' });
        },
        close: async () => {},
      };
    },
    async startSession(options) {
      opened.push(options);
      return {
        driverId: 'codex',
        sessionId: options.sessionId,
        sendTurn: async () => ({ content: 'Brighter.', cancelled: false }),
        interrupt: async () => {},
        stop: async () => {},
        resumeState: () => ({ sessionId: 'lamp' }),
      };
    },
  };
  const start = () => startDaemon({ port: 0, dataDir, writeDiscoveryFile: false, customDrivers: [driver] });
  let daemon = await start();
  const client = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token, reconnect: false });
  try {
    await client.connect();
    const conversations = [{ id: 'lamp', cwd, additionalFolders: [garden, join(dataDir, 'gone')] }, { id: 'broken', cwd }];
    const answers = await Promise.all([1, 2].map(() => client.call<ConversationImport>('conversations.import', { driverId: 'codex', conversations })));
    const sessionId = answers[0]!.imported[0]!.sessionId;
    for (const answer of answers) {
      expect(answer).toEqual({ imported: [{ id: 'lamp', sessionId }], failed: [{ id: 'broken', reason: 'the record is damaged' }] });
    }
    const { sessions, projects } = await client.call<ShellSnapshot>('shell.snapshot', {});
    expect(sessions).toMatchObject([{ id: sessionId, title: 'Make the lamp green', driverId: 'codex', createdAt: 1_000, updatedAt: 4_000 }]);
    expect(projects.map(({ path }) => path)).toEqual([cwd]);
    const page = await client.call<ConversationPage>('conversations.list', { driverId: 'codex', cwd });
    expect(page.conversations).toMatchObject([{ id: 'lamp', sessionId }]);

    const { sink } = daemon;
    const done = Promise.withResolvers<void>();
    client.subscribeEvents(({ event }) => { if (event.type === 'turn.completed') done.resolve(); });
    await client.call('turn.send', { sessionId, content: 'And brighter' });
    await done.promise;
    expect(opened).toMatchObject([{ sessionId, cwd, resumeSessionId: 'lamp', additionalWorkspaceRoots: [garden] }]);
    expect(sink.listMessages(sessionId).map(({ content }) => content)).toEqual(['Make the lamp green', 'It is green now.', 'And brighter', 'Brighter.']);

    // An import that the service was stopped in the middle of: nobody finds it, and the next start clears it away.
    const [message] = sink.listMessages(sessionId);
    const claim = (nativeId: string): unknown => sink.db
      .query('INSERT INTO daemon_program_conversations (program, native_id, session_id) VALUES (?, ?, ?)')
      .run('codex', nativeId, 'cut-off');
    expect(() => claim('lamp')).toThrow();
    const unfinished = { ...message!, id: 'm1', sessionId: 'cut-off', content: 'Mend the lantern' };
    await sink.storeAhead('cut-off', [unfinished], [{ turnId: 't1', callId: 'c1', body: new Uint8Array(1) }], () => { claim('lantern'); });
    expect(await sink.searchSessionsAndMessagesAsync('lantern')).toEqual({ sessions: [], messages: [] });
    await daemon.stop();
    daemon = await start();
    const rows = (table: string): unknown => daemon.sink.db.query(`SELECT * FROM ${table} WHERE session_id = 'cut-off'`).all();
    // It is cleared behind the other work of the service, and one after the other.
    await daemon.sink.clearImport('another');
    expect(['messages', 'tool_outputs', 'daemon_program_conversations'].map(rows)).toEqual([[], [], []]);
    expect(daemon.sink.listMessages(sessionId)).toHaveLength(4);
  } finally {
    client.disconnect();
    await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
