import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AcpSubprocessLike } from '@goodvibes/driver-acp';
import { writeAntigravitySettings } from './auth.ts';
import { antigravityEnvironment } from './environment.ts';
import {
  AntigravityAgentDriver,
  antigravityProfilePaths,
  normalizeAntigravityModelSlug,
} from './index.ts';
import { bringProfileUpToDate } from './profile.ts';
import { AntigravityRunFolder } from './run-folder.ts';
import { antigravityLimits } from './usage.ts';

function fakeAgyStub(options?: {
  readonly onRequest?: (msg: Record<string, unknown>) => void;
}): AcpSubprocessLike {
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
          options?.onRequest?.(m);
          if (m['method'] === 'initialize') emit({ jsonrpc: '2.0', id: m['id'], result: { protocolVersion: 1 } });
          else if (m['method'] === 'authenticate') emit({ jsonrpc: '2.0', id: m['id'], result: {} });
          else if (m['method'] === 'session/new') emit({ jsonrpc: '2.0', id: m['id'], result: { sessionId: 'agy-stub' } });
          else if (m['method'] === 'session/set_config_option') {
            emit({ jsonrpc: '2.0', id: m['id'], result: {} });
          } else if (m['method'] === 'session/prompt') {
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
  test('surfaces paused ToS/AUP testing notice and runs against a local stub', async () => {
    const baseHome = mkdtempSync(join(tmpdir(), 'gv-agy-'));
    try {
      let spawnedCmd: readonly string[] = [];
      let spawnedEnv: Record<string, string> = {};
      const driver = new AntigravityAgentDriver({
        baseHome,
        spawnImpl: (cmd, opts) => {
          spawnedCmd = cmd;
          spawnedEnv = opts.env;
          return fakeAgyStub();
        },
      });

      const status = await driver.probeStatus();
      expect(status.capabilities.steer).toBe(true);
      expect(status.capabilities.rollback).toBe(false);
      expect(driver.capabilities.steer).toBe(true);
      expect(driver.capabilities.rollback).toBe(false);

      // Works cleanly against local stub
      const session = await driver.startSession({ sessionId: 's2', cwd: baseHome, model: 'google/gemini-2.5-pro' });
      expect(spawnedCmd[0]).toBe('agy');
      expect(spawnedCmd).toContain('--app-data-dir');
      // Its sign-in stays in the profile's own files, and no host Claude session leaks into it.
      expect(spawnedEnv['AGY_CLI_FORCE_FILE_TOKEN_STORAGE']).toBe('1');
      expect(spawnedEnv['AGY_CLI_DISABLE_AUTO_UPDATE']).toBe('true');
      expect(spawnedEnv['CLAUDE_CODE_SESSION_ID']).toBeUndefined();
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

  test('normalizeAntigravityModelSlug strips provider prefixes and treats "default" as no model', () => {
    expect(normalizeAntigravityModelSlug('')).toBeUndefined();
    expect(normalizeAntigravityModelSlug('   ')).toBeUndefined();
    expect(normalizeAntigravityModelSlug('default')).toBeUndefined();
    expect(normalizeAntigravityModelSlug('google/default')).toBeUndefined();
    expect(normalizeAntigravityModelSlug('google:gemini-2.5-pro')).toBe('gemini-2.5-pro');
    expect(normalizeAntigravityModelSlug('google/gemini-2.5-pro')).toBe('gemini-2.5-pro');
    expect(normalizeAntigravityModelSlug('google-gemini:gemini-2.5-pro')).toBe('gemini-2.5-pro');
    expect(normalizeAntigravityModelSlug('google-gemini/gemini-2.5-pro')).toBe('gemini-2.5-pro');
    expect(normalizeAntigravityModelSlug('google-ai/gemini-2.5-pro')).toBe('gemini-2.5-pro');
    expect(normalizeAntigravityModelSlug('gemini/gemini-2.5-flash')).toBe('gemini-2.5-flash');
    expect(normalizeAntigravityModelSlug('antigravity:gemini-2.5-pro')).toBe('gemini-2.5-pro');
    expect(normalizeAntigravityModelSlug('gemini-2.5-pro')).toBe('gemini-2.5-pro');
  });

  test('normalizes prefixed Gemini model IDs before compatibility checks and forwards bare slug over ACP wire', async () => {
    const baseHome = mkdtempSync(join(tmpdir(), 'gv-agy-norm-'));
    try {
      const configWireCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
      const driver = new AntigravityAgentDriver({
        baseHome,
        spawnImpl: () => fakeAgyStub({
          onRequest: (m) => {
            if (m['method'] === 'session/set_config_option' || m['method'] === 'session/set_model') {
              configWireCalls.push({
                method: String(m['method']),
                params: (m['params'] ?? {}) as Record<string, unknown>,
              });
            }
          },
        }),
      });

      for (const rawModel of [
        'google-gemini:gemini-2.5-pro',
        'google-ai/gemini-2.5-pro',
        'antigravity:gemini-2.5-pro',
      ]) {
        configWireCalls.length = 0;
        const session = await driver.startSession({ sessionId: `s-${rawModel}`, cwd: baseHome, model: rawModel });
        expect(configWireCalls).toEqual([
          {
            method: 'session/set_config_option',
            params: { sessionId: 'agy-stub', configId: 'model', value: 'gemini-2.5-pro' },
          },
        ]);
        await session.setModel!('google-gemini:gemini-2.5-pro');
        await session.setModel!('google-ai/gemini-2.5-pro');
        await session.setModel!('antigravity:gemini-2.5-pro');
        expect(configWireCalls.slice(1)).toEqual([
          { method: 'session/set_config_option', params: { sessionId: 'agy-stub', configId: 'model', value: 'gemini-2.5-pro' } },
          { method: 'session/set_config_option', params: { sessionId: 'agy-stub', configId: 'model', value: 'gemini-2.5-pro' } },
          { method: 'session/set_config_option', params: { sessionId: 'agy-stub', configId: 'model', value: 'gemini-2.5-pro' } },
        ]);
        await expect(session.setModel!('openai/gpt-5')).rejects.toThrow(/can't use the model/);
        await session.stop();
      }
    } finally {
      rmSync(baseHome, { recursive: true, force: true });
    }
  });

  test('its environment holds the profile and the key in use, and nothing that names another account', () => {
    const paths = { geminiDir: '/profile/gemini' };
    const env = antigravityEnvironment({
      HOME: '/home/dev',
      DISPLAY: ':1',
      GEMINI_API_KEY: 'from-the-shell',
      GOOGLE_CLOUD_PROJECT: 'other-project',
      AGY_ACP_ENABLE_OAUTH: '1',
      GEMINI_HOME: '/elsewhere',
      SSL_CERT_DIR: '/custom/ca-dir',
    }, paths, { method: 'agent-platform', apiKey: 'chosen' });
    expect(env).toMatchObject({
      HOME: '/home/dev',
      DISPLAY: ':1',
      GEMINI_HOME: '/profile/gemini',
      GOOGLE_API_KEY: 'chosen',
      SSL_CERT_DIR: '/custom/ca-dir',
    });
    for (const name of ['GEMINI_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'AGY_ACP_ENABLE_OAUTH', 'SSL_CERT_FILE', 'SSH_CONNECTION']) {
      expect(env[name]).toBeUndefined();
    }
  });

  test('a link that is put into its folders leads GoodVibes to no file of the person', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gv-agy-links-'));
    try {
      const closed = join(home, 'closed');
      mkdirSync(closed);
      writeFileSync(join(closed, 'key'), '{"secret":1}');

      const run = new AntigravityRunFolder(join(home, 'runs'), home);
      renameSync(run.path, `${run.path}-moved`);
      symlinkSync(closed, run.path);
      await run.end();
      expect(readdirSync(closed)).toEqual(['key']);

      const paths = antigravityProfilePaths(home);
      bringProfileUpToDate(paths, join(home, '.gemini'));
      const settings = join(paths.appDataDir, 'settings.json');
      symlinkSync(join(closed, 'key'), settings);
      writeAntigravitySettings(paths, { method: 'oauth-personal' });
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ auth: { type: 'oauth-personal' } });
      expect(readFileSync(join(closed, 'key'), 'utf8')).toBe('{"secret":1}');

      renameSync(paths.appDataDir, `${paths.appDataDir}-moved`);
      symlinkSync(closed, paths.appDataDir);
      expect(() => bringProfileUpToDate(paths, join(home, '.gemini'))).toThrow(paths.appDataDir);
      expect(readdirSync(closed)).toEqual(['key']);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('its limits are one list, Gemini first, and a window that has not begun has no reset time', () => {
    const limits = antigravityLimits(JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            { buckets: [{ id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }] },
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.6, reset_time: '2026-12-19T00:00:00Z' },
                { id: 'gemini-5h', window: '5h', remaining_fraction: 0.25, reset_time: '2026-12-12T18:00:00Z' },
                { id: 'gemini-unknown', window: '5h' },
              ],
            },
          ],
        },
      },
    }));
    expect(limits.available).toBe(true);
    expect(limits.windows).toEqual([
      { label: 'Session', usedPct: 75, durationMinutes: 300, resetsAt: '2026-12-12T18:00:00.000Z' },
      { label: 'Weekly', usedPct: 40, durationMinutes: 10_080, resetsAt: '2026-12-19T00:00:00.000Z' },
      { label: 'Claude and GPT session', usedPct: 0, durationMinutes: 300 },
    ]);
    expect(antigravityLimits('not json')).toMatchObject({ available: false, probeFailed: true, windows: [] });
  });

  test('a message sent while Antigravity works joins the reply as a second prompt, and the turn ends with that one', async () => {
    const baseHome = mkdtempSync(join(tmpdir(), 'gv-agy-steer-rb-'));
    try {
      const wireCalls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];
      let firstPromptId: unknown;
      let resolvePromptStarted!: () => void;
      const promptStarted = new Promise<void>((r) => { resolvePromptStarted = r; });

      const driver = new AntigravityAgentDriver({
        baseHome,
        spawnImpl: () => {
          let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
          const enc = new TextEncoder();
          const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
          const emit = (o: Record<string, unknown>): void => {
            ctrl?.enqueue(enc.encode(`${JSON.stringify(o)}\n`));
          };
          return {
            stdin: {
              write(data: string | Uint8Array): number {
                const txt = typeof data === 'string' ? data : new TextDecoder().decode(data);
                for (const line of txt.split('\n')) {
                  if (!line.trim()) continue;
                  const m = JSON.parse(line) as Record<string, unknown>;
                  const method = String(m['method'] ?? '');
                  const params = (m['params'] && typeof m['params'] === 'object' && !Array.isArray(m['params']))
                    ? (m['params'] as Record<string, unknown>)
                    : {};
                  wireCalls.push({ method, params });
                  if (method === 'initialize') {
                    emit({
                      jsonrpc: '2.0',
                      id: m['id'],
                      result: { protocolVersion: 1, agentInfo: { name: 'agy', version: '1.5.2' }, agentCapabilities: {} },
                    });
                  } else if (method === 'authenticate') {
                    emit({ jsonrpc: '2.0', id: m['id'], result: {} });
                  } else if (method === 'session/new') {
                    emit({ jsonrpc: '2.0', id: m['id'], result: { sessionId: 'agy-steer-stub' } });
                  } else if (method === 'session/set_config_option') {
                    emit({ jsonrpc: '2.0', id: m['id'], result: {} });
                  } else if (method === 'session/prompt' && firstPromptId === undefined) {
                    firstPromptId = m['id'];
                    resolvePromptStarted();
                    // The second message waits until it works on this one.
                    emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-steer-stub', update: { sessionUpdate: 'user_message_chunk' } } });
                  } else if (method === 'session/prompt') {
                    emit({ jsonrpc: '2.0', id: firstPromptId, result: { stopReason: 'cancelled' } });
                    emit({
                      jsonrpc: '2.0',
                      method: 'session/update',
                      params: {
                        sessionId: 'agy-steer-stub',
                        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'steered-agy-reply' } },
                      },
                    });
                    emit({ jsonrpc: '2.0', id: m['id'], result: { stopReason: 'end_turn' } });
                  } else if (method === 'session/close') {
                    emit({ jsonrpc: '2.0', id: m['id'], result: { ok: true } });
                  }
                }
                return txt.length;
              },
            },
            stdout,
            exited: Promise.resolve(0),
            kill() { try { ctrl?.close(); } catch { /* closed */ } },
          };
        },
      });

      const session = await driver.startSession({
        sessionId: 's-steer-rb',
        cwd: baseHome,
        model: 'google/gemini-2.5-pro',
      });
      expect(typeof session.steer).toBe('function');

      const turnPromise = session.sendTurn(
        'initial prompt',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      await promptStarted;
      await session.steer!('change direction');
      const turnRes = await turnPromise;
      expect(turnRes).toMatchObject({ content: 'steered-agy-reply', cancelled: false });

      expect(wireCalls).toContainEqual({
        method: 'session/prompt',
        params: { sessionId: 'agy-steer-stub', prompt: [{ type: 'text', text: 'change direction' }] },
      });

      await session.stop();
    } finally {
      rmSync(baseHome, { recursive: true, force: true });
    }
  });
});
