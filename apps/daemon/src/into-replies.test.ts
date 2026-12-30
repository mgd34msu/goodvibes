import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoodVibesClient } from '@goodvibes/client-runtime';
import type { SessionRecord } from '@goodvibes/contracts';
import type { AgentDriver, DriverTurnCallbacks } from '@goodvibes/driver-core';
import { MAY_BE_READ } from './into-replies.ts';
import { startDaemon } from './server.ts';

test('a message that went into the reply of an outside program is told again after Stop, unless the program had shown that it has read it', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'gv-into-replies-'));
  const prompts: string[] = [];
  const steered: string[] = [];
  let reply: DriverTurnCallbacks | undefined;
  const begun = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  const driver: AgentDriver = {
    id: 'codex',
    displayName: 'Codex',
    capabilities: { streaming: true, tools: true, steer: true, rollback: false, usageProbe: false },
    async probeStatus() {
      return { id: 'codex', displayName: 'Codex', installed: true, authenticated: true, models: ['openai/gpt-6'], capabilities: this.capabilities };
    },
    async startSession({ sessionId }) {
      return {
        driverId: 'codex',
        sessionId,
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
        async interrupt() {},
        async stop() {},
      };
    },
  };
  const daemon = await startDaemon({ port: 0, dataDir, writeDiscoveryFile: false, customDrivers: [driver] });
  const client = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token, reconnect: false });
  try {
    await client.connect();
    const project = await client.call<{ id: string }>('project.upsert', { name: 'demo', path: dataDir });
    const { id: sessionId } = await client.call<SessionRecord>('session.create', { projectId: project.id, title: 'Talk', driverId: 'codex', model: 'openai/gpt-6' });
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
    client.disconnect();
    await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
