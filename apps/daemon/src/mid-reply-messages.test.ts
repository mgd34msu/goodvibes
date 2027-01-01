import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoodVibesClient } from '@goodvibes/client-runtime';
import type { MessageRecord, SessionRecord } from '@goodvibes/contracts';
import type { AgentDriver, DriverSession, DriverTurnCallbacks } from '@goodvibes/driver-core';
import { MAY_BE_READ } from './mid-reply-messages.ts';
import { startDaemon } from './server.ts';

/** A program that messages can be sent to while it answers, and a chat with it in a project of its own. */
async function talkWith(parts: Pick<DriverSession, 'sendTurn' | 'steer'>, isInGit = false) {
  const dataDir = mkdtempSync(join(tmpdir(), 'gv-into-replies-'));
  const folder = join(dataDir, 'project');
  mkdirSync(folder);
  if (isInGit) {
    execFileSync('git', ['init', '-b', 'main'], { cwd: folder, stdio: 'pipe' });
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-m', 'begin'], { cwd: folder, stdio: 'pipe' });
  }
  const driver: AgentDriver = {
    id: 'codex',
    displayName: 'Codex',
    capabilities: { streaming: true, tools: true, steer: true, rollback: false, usageProbe: false },
    async probeStatus() {
      return { id: 'codex', displayName: 'Codex', installed: true, authenticated: true, models: ['openai/gpt-6'], capabilities: this.capabilities };
    },
    async startSession({ sessionId }) {
      return { driverId: 'codex', sessionId, ...parts, async interrupt() {}, async stop() {} };
    },
  };
  const daemon = await startDaemon({ port: 0, dataDir, writeDiscoveryFile: false, customDrivers: [driver] });
  const client = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token, reconnect: false });
  await client.connect();
  const project = await client.call<{ id: string }>('project.upsert', { name: 'demo', path: folder });
  const { id: sessionId } = await client.call<SessionRecord>('session.create', { projectId: project.id, title: 'Talk', driverId: 'codex', model: 'openai/gpt-6' });
  return {
    daemon, client, sessionId, folder,
    async end() {
      client.disconnect();
      await daemon.stop();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test('a message that went into the reply of an outside program is told again after Stop, unless the program had shown that it has read it', async () => {
  const prompts: string[] = [];
  const steered: string[] = [];
  let reply: DriverTurnCallbacks | undefined;
  const begun = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  const { client, sessionId, end } = await talkWith({
    async sendTurn(prompt, callbacks, signal) {
      prompts.push(prompt);
      callbacks.onPromptSent?.();
      callbacks.onDelta('Noted.');
      if (prompts.length === 1) {
        reply = callbacks;
        begun.resolve();
        await new Promise((resolve) => { signal.addEventListener('abort', resolve, { once: true }); });
      } else {
        answered.resolve();
      }
      return { content: 'Noted.', cancelled: signal.aborted };
    },
    async steer(_text, _attachments, _isTyped, _options, message) {
      steered.push(message!.messageId);
    },
  });
  try {
    await client.call('turn.send', { sessionId, content: 'Build it' });
    await begun.promise;
    await client.call('turn.send', { sessionId, content: 'It read this', intoReply: true });
    await client.call('turn.send', { sessionId, content: 'And not this', intoReply: true });
    reply?.onTakenIn?.([steered[0]!]);
    reply?.onDelta('I have read it.');
    await client.call('turn.cancel', { sessionId });
    await client.call('turn.send', { sessionId, content: 'Go on' });
    await answered.promise;
    const [, next = ''] = prompts;
    expect(next).toContain(`${MAY_BE_READ}\n\nAnd not this`);
    expect(next).not.toContain('It read this');
    expect(next.trimEnd().endsWith('Go on')).toBe(true);
  } finally {
    await end();
  }
});

test('going back to a message inside a reply with the files keeps what the reply had made before it', async () => {
  const written = Promise.withResolvers<void>();
  const goesOn = Promise.withResolvers<void>();
  const steered = Promise.withResolvers<string>();
  const { daemon, client, sessionId, folder, end } = await talkWith({
    async sendTurn(_prompt, callbacks) {
      callbacks.onPromptSent?.();
      callbacks.onDelta('I begin.');
      writeFileSync(join(folder, 'before.txt'), 'before\n');
      written.resolve();
      callbacks.onTakenIn?.([await steered.promise]);
      callbacks.onDelta('And on.');
      await goesOn.promise;
      writeFileSync(join(folder, 'after.txt'), 'after\n');
      return { content: 'And on.', cancelled: false };
    },
    async steer(_text, _attachments, _isTyped, _options, message) {
      steered.resolve(message!.messageId);
    },
  }, true);
  const isOver = Promise.withResolvers<void>();
  daemon.sink.subscribe(({ event }) => {
    if (event.type === 'checkpoint.created' && event.checkpoint.messageId) goesOn.resolve();
    if (event.type === 'turn.completed') isOver.resolve();
  });
  try {
    await client.call('turn.send', { sessionId, content: 'Build it' });
    await written.promise;
    await client.call('turn.send', { sessionId, content: 'Something else', intoReply: true });
    await isOver.promise;
    const { messages } = await client.call<{ messages: readonly MessageRecord[] }>('session.detail', { sessionId });
    expect(messages.map(({ content }) => content)).toEqual(['Build it', 'I begin.', 'Something else', 'And on.']);
    await client.call('session.rewind', { sessionId, upToMessageId: messages[1]!.id, restoreWorkspace: true });
    expect([existsSync(join(folder, 'before.txt')), existsSync(join(folder, 'after.txt'))]).toEqual([true, false]);
    await client.call('session.rewind', { sessionId, clearAll: true, restoreWorkspace: true });
    expect(existsSync(join(folder, 'before.txt'))).toBe(false);
  } finally {
    await end();
  }
});
