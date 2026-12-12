import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AcpSubprocessLike } from '@goodvibes/driver-acp';
import {
  ANTIGRAVITY_TESTING_NOTE,
  AntigravityAgentDriver,
  parseAntigravityUsageJson,
  parseGeminiThoughtLevels,
} from './index.ts';

function fakeAgyStub(): AcpSubprocessLike {
  let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  const enc = new TextEncoder();
  const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
  const emit = (o: Record<string, unknown>): void => { ctrl?.enqueue(enc.encode(`${JSON.stringify(o)}\n`)); };
  return {
    stdin: {
      write(data: string | Uint8Array): number {
        const txt = typeof data === 'string' ? data : new TextDecoder().decode(data);
        for (const line of txt.split('\n')) {
          if (!line.trim()) continue;
          const m = JSON.parse(line) as Record<string, unknown>;
          if (m['method'] === 'initialize') emit({ jsonrpc: '2.0', id: m['id'], result: { protocolVersion: 1 } });
          else if (m['method'] === 'session/new') emit({ jsonrpc: '2.0', id: m['id'], result: { sessionId: 'agy-stub' } });
          else if (m['method'] === 'session/set_config_option') emit({ jsonrpc: '2.0', id: m['id'], result: {} });
          else if (m['method'] === 'session/prompt') {
            emit({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'stub-gemini-reply' } } },
            });
            emit({ jsonrpc: '2.0', id: m['id'], result: { stopReason: 'end_turn' } });
          }
        }
        return txt.length;
      },
    },
    stdout,
    exited: Promise.resolve(0),
    kill() { try { ctrl?.close(); } catch { /* closed */ } },
  };
}

describe('driver-antigravity (local stub unit tests ONLY — never live agy)', () => {
  test('surfaces paused ToS/AUP testing notice, parses usage JSON & thought levels, and blocks non-Gemini models', async () => {
    const baseHome = mkdtempSync(join(tmpdir(), 'gv-agy-'));
    try {
      let spawnedCmd: readonly string[] = [];
      const driver = new AntigravityAgentDriver({
        baseHome,
        spawnImpl: (cmd) => {
          spawnedCmd = cmd;
          return fakeAgyStub();
        },
        usageJsonProvider: async () => JSON.stringify({
          groups: [{
            id: 'gemini',
            label: 'Gemini',
            windows: [{ window: '5h', label: '5-hour', usedPct: 35, resetsAt: '2026-12-11T12:00:00Z' }],
          }],
        }),
      });

      const status = await driver.probeStatus();
      expect(status.e2eTestingPaused).toBe(true);
      expect(status.testingNote).toBe(ANTIGRAVITY_TESTING_NOTE);

      const usage = await driver.probeUsage();
      expect(usage.available).toBe(true);
      expect(usage.windows[0]?.usedPct).toBe(35);

      expect(parseAntigravityUsageJson('not-json').available).toBe(false);
      expect(parseGeminiThoughtLevels([{ id: 'thought_level', options: [{ value: 'low' }, { value: 'high' }] }])).toEqual(['low', 'high']);

      // Refuse non-Gemini models AND Gemini orchestrator models on startSession and setModel
      await expect(driver.startSession({ sessionId: 's1', cwd: baseHome, model: 'anthropic/claude-sonnet-4' })).rejects.toThrow(/Refused to route/);
      await expect(driver.startSession({ sessionId: 's1b', cwd: baseHome, model: 'google/gemini-orchestrator' })).rejects.toThrow(/not a supported Gemini model/i);

      // Works cleanly against local stub
      const session = await driver.startSession({ sessionId: 's2', cwd: baseHome, model: 'google/gemini-2.5-pro' });
      await expect(session.setModel!('google/gemini-orchestrator')).rejects.toThrow(/not a supported Gemini model/i);
      expect(spawnedCmd[0]).toBe('agy');
      expect(spawnedCmd).toContain('--app-data-dir');
      const res = await session.sendTurn(
        'hi',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(res.content).toBe('stub-gemini-reply');
      await session.stop();
    } finally {
      rmSync(baseHome, { recursive: true, force: true });
    }
  });
});
