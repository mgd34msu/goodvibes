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
  const daemon = await startDaemon({ port: 0, dataDir, writeDiscoveryFile: false, customDrivers: [driver] });
  const client = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token, reconnect: false });
  try {
    await client.connect();
    const conversations = [{ id: 'lamp', cwd }, { id: 'broken', cwd }];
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

    // Whatever cannot be written takes all the rest with it.
    const { sink } = daemon;
    const [session] = sessions;
    const [message] = sink.listMessages(sessionId);
    expect(() => sink.importSession(
      { session: { ...session!, id: 'second' }, messages: [{ ...message!, id: 'second-1', sessionId: 'second' }], toolOutputs: [] },
      () => sink.db.query('INSERT INTO daemon_program_conversations (program, native_id, session_id) VALUES (?, ?, ?)').run('codex', 'lamp', 'second'),
    )).toThrow();
    expect(sink.getSession('second')).toBeUndefined();
    expect(sink.listMessages('second')).toEqual([]);

    const done = Promise.withResolvers<void>();
    client.subscribeEvents(({ event }) => { if (event.type === 'turn.completed') done.resolve(); });
    await client.call('turn.send', { sessionId, content: 'And brighter' });
    await done.promise;
    expect(opened).toMatchObject([{ sessionId, cwd, resumeSessionId: 'lamp' }]);
    expect(sink.listMessages(sessionId).map(({ content }) => content)).toEqual(['Make the lamp green', 'It is green now.', 'And brighter', 'Brighter.']);
  } finally {
    client.disconnect();
    await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
