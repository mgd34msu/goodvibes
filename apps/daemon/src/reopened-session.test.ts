import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoodVibesClient, type ClientRuntimeState } from '@goodvibes/client-runtime';
import { partTexts, partThinking, type AgentRunRecord, type MessageRecord, type SessionRecord } from '@goodvibes/contracts';
import type { AgentDriver } from '@goodvibes/driver-core';
import { startDaemon } from './server.ts';

/** Waits until a client has come so far. */
const comesTo = (one: GoodVibesClient, isIt: (state: ClientRuntimeState) => boolean): Promise<void> => new Promise((resolve) => {
  if (isIt(one.getState())) return resolve();
  const stop = one.subscribeState((state) => {
    if (!isIt(state)) return;
    stop();
    resolve();
  });
});

/** Connects a client. It is told of what happens after its first state, and that comes a moment after the connection. */
async function watchFromNow(one: GoodVibesClient): Promise<void> {
  await one.connect();
  await comesTo(one, (state) => state.isLoaded === true);
}

describe('A session opened again', () => {
  test('has each reply in the order it happened, the agents it started, and the notes shown, as the app that watched it has them, on a paired phone too', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'gv-reopened-'));
    const notes = join(homedir(), 'notes');
    let client: GoodVibesClient | undefined;
    let phone: GoodVibesClient | undefined;
    let main = '';
    let project = '';
    const historyOf = new Map<string, readonly unknown[]>();
    const driver: AgentDriver = {
      id: 'native',
      displayName: 'GoodVibes Native',
      capabilities: { streaming: true, tools: true, steer: true, rollback: true, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'GoodVibes Native', installed: true, authenticated: true, models: ['openai/gpt-4.1'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        historyOf.set(opts.sessionId, opts.history ?? []);
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt, cb) {
            if (!prompt.includes('Look around')) {
              cb.onToolCall({ callId: 'inner', toolName: 'read', status: 'running', label: 'Read b.ts', startedAt: Date.now() });
              cb.onToolResult('inner', 'done', 'b.ts (3/3 lines)', undefined, { kind: 'code', text: 'a\nb\nc', path: 'b.ts' });
              cb.onDelta('Nothing odd.');
              return { content: 'Nothing odd.', cancelled: false };
            }
            cb.onThinkingDelta?.(`First ${notes}.`);
            cb.onDelta(`I will look in ${notes}.`);
            cb.onToolCall({ callId: 'c1', toolName: 'read', status: 'running', label: 'Read a.ts', startedAt: Date.now() });
            cb.onToolResult('c1', 'done', 'a.ts (1/1 lines)', undefined, { kind: 'code', text: 'one', path: 'a.ts' });
            cb.onThinkingDelta?.('Now ask for help.');
            const helperDone = turnEnds((id) => id !== main);
            await client!.call('delegate.spawn', { projectId: project, parentSessionId: main, title: 'helper', prompt: 'check b.ts' });
            await helperDone;
            cb.onDelta('All fine.');
            return { content: 'All fine.', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };
    const turnEnds = (isIt: (sessionId: string) => boolean): Promise<void> => new Promise((resolve) => {
      const stop = client!.subscribeEvents((env) => {
        if (env.event.type !== 'turn.completed' || !isIt(env.event.sessionId)) return;
        stop();
        resolve();
      });
    });
    const daemon = await startDaemon({ port: 0, dataDir, writeDiscoveryFile: false, customDrivers: [driver] });
    const again = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token, reconnect: false });
    try {
      client = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token, reconnect: false });
      await watchFromNow(client);
      project = (await client.call<{ id: string }>('project.upsert', { name: 'demo', path: dataDir })).id;
      main = (await client.call<SessionRecord>('session.create', { projectId: project, title: 'Look' })).id;
      await client.call('modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true });
      const { code } = await client.call<{ code: string }>('remote.createPairingCode', { scopes: ['session:read', 'session:write'] });
      const { bearerToken } = await client.call<{ bearerToken: string }>('remote.redeemPairingCode', { code, deviceName: 'Phone', principalId: 'owner' });
      phone = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: bearerToken, reconnect: false });
      await watchFromNow(phone);
      const done = turnEnds((id) => id === main);
      await client.call('turn.send', { sessionId: main, content: 'Look around' });
      await done;
      const secret = ['ghp', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('_');
      const note = { sessionId: main, id: 'note-1', text: `$ env\nTOKEN=${secret}`, tone: 'plain' };
      await client.call('session.note', note);
      await client.call('session.note', { ...note, text: 'sent a second time' });

      const reply = client.getState().messagesBySession[main]!.findLast((m) => m.role === 'assistant')!;
      expect(reply.parts?.map((p) => p.kind)).toEqual(['thinking', 'text', 'tool', 'thinking', 'agent', 'text']);

      await again.connect();
      await again.loadSessionDetail(main);
      const saved = again.getState();
      const savedReply = saved.messagesBySession[main]!.findLast((m) => m.role === 'assistant')!;
      expect(savedReply.parts).toEqual(reply.parts!);
      expect(savedReply.content).toBe(reply.content);
      expect(savedReply.thinking).toBe(`First ${notes}.Now ask for help.`);
      expect(saved.notesBySession?.[main]).toEqual(client.getState().notesBySession![main]!);
      expect(saved.notesBySession?.[main]).toHaveLength(1);
      expect(saved.notesBySession?.[main]?.[0]).toMatchObject({ id: 'note-1', afterMessageId: savedReply.id });
      expect(JSON.stringify(saved.notesBySession)).toContain(secret);

      const [agent] = saved.agentRunsBySession![main]!;
      expect(agent).toMatchObject({ title: 'helper', status: 'completed', tools: 1 });
      const { agents } = await again.call<{ agents: AgentRunRecord[] }>('session.agentRuns', { sessionId: main, agentIds: [agent!.sessionId] });
      expect(agents[0]?.messages?.map(({ parts }) => parts?.map((p) => p.kind))).toEqual([['tool', 'text']]);
      expect(agents[0]?.task).toContain('check b.ts');

      // The home folder is shortened there, so what comes after it begins earlier.
      const isWhole = (m: MessageRecord, thought = m.thinking): void => {
        const parts = m.parts!;
        expect(parts.map((p) => p.kind)).toEqual(reply.parts!.map((p) => p.kind));
        const thinking = [...partThinking(parts, thought!).values()];
        const texts = [...partTexts(parts, m.content).values()];
        expect([...thinking, ...texts].join()).not.toContain(notes);
        expect(thinking).toEqual([expect.stringMatching(/^First .+\.$/), 'Now ask for help.']);
        expect(texts).toEqual([expect.stringMatching(/^I will look in .+\.$/), 'All fine.']);
      };
      // The note is the last that it is told
      await comesTo(phone, (state) => state.notesBySession?.[main] !== undefined);
      const onPhone = phone.getState();
      const watched = onPhone.messagesBySession[main]!.findLast((m) => m.role === 'assistant')!;
      isWhole(watched, onPhone.thinkingByMessage[watched.id]);
      expect(onPhone.notesBySession?.[main]?.map((n) => n.id)).toEqual(['note-1']);
      const opened = await phone.loadSessionDetail(main);
      isWhole(opened.messages.at(-1)!);
      expect(opened.agents).toMatchObject([{ title: 'helper', status: 'completed', tools: 1, messages: [{ parts: [{ kind: 'tool' }, { kind: 'text' }] }] }]);
      expect(opened.notes?.map((n) => n.id)).toEqual(['note-1']);
      const older = await phone.call<{ agents: AgentRunRecord[] }>('session.agentRuns', { sessionId: main, agentIds: [agent!.sessionId] });
      expect(older.agents[0]?.messages?.map(({ parts }) => parts?.map((p) => p.kind))).toEqual([['tool', 'text']]);

      // An agent started before there is any reply has a place too, and is nothing the model said.
      const fresh = (await client.call<SessionRecord>('session.create', { projectId: project, title: 'Fresh' })).id;
      const helperDone = turnEnds((id) => id !== fresh);
      const { sessionId: helper } = await client.call<{ sessionId: string }>('delegate.spawn', { projectId: project, parentSessionId: fresh, title: 'early', prompt: 'check b.ts' });
      await helperDone;
      const freshDone = turnEnds((id) => id === fresh);
      await client.call('turn.send', { sessionId: fresh, content: 'Anything odd?' });
      await freshDone;
      const kept = client.getState().messagesBySession[fresh]!;
      expect(kept.map((m) => m.role)).toEqual(['assistant', 'user', 'assistant']);
      expect(kept[0]?.parts).toEqual([{ kind: 'agent', sessionId: helper }]);
      expect(kept[2]?.parts?.map((p) => p.kind)).toEqual(['tool', 'text']);
      await again.loadSessionDetail(fresh);
      expect(again.getState().messagesBySession[fresh]?.map((m) => m.parts)).toEqual(kept.map((m) => m.parts));
      expect(historyOf.get(fresh)).toEqual([]);
    } finally {
      client?.disconnect();
      phone?.disconnect();
      again.disconnect();
      await daemon.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
