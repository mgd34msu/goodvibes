import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AcpSubprocessLike } from '@goodvibes/driver-acp';
import {
  ANTIGRAVITY_TESTING_NOTE,
  AntigravityAgentDriver,
  isAntigravityGeminiModel,
  normalizeAntigravityModelSlug,
  parseAntigravityUsageJson,
  parseGeminiThoughtLevels,
  sanitizeAntigravityHostEnvironment,
} from './index.ts';

function fakeAgyStub(options?: {
  readonly failSetConfigOption?: boolean;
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
          else if (m['method'] === 'session/new') emit({ jsonrpc: '2.0', id: m['id'], result: { sessionId: 'agy-stub' } });
          else if (m['method'] === 'session/set_config_option') {
            if (options?.failSetConfigOption) {
              emit({ jsonrpc: '2.0', id: m['id'], error: { code: -32601, message: 'Method not found' } });
            } else {
              emit({ jsonrpc: '2.0', id: m['id'], result: {} });
            }
          } else if (m['method'] === 'session/set_model') {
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
  test('surfaces paused ToS/AUP testing notice, parses usage JSON & thought levels, and blocks non-Gemini models', async () => {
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
        usageJsonProvider: async () => JSON.stringify({
          groups: [{
            id: 'gemini',
            label: 'Gemini',
            windows: [{ window: '5h', label: '5-hour', usedPct: 35, resetsAt: '2026-12-11T12:00:00Z' }],
          }],
        }),
      });

      const status = await driver.probeStatus();
      expect(status.e2eTestingPaused).toBe(false);
      expect(status.testingNote).toBe(ANTIGRAVITY_TESTING_NOTE);
      expect(status.capabilities.steer).toBe(true);
      expect(status.capabilities.rollback).toBe(true);
      expect(driver.e2eTestingPaused).toBe(false);
      expect(driver.capabilities.steer).toBe(true);
      expect(driver.capabilities.rollback).toBe(true);

      const usage = await driver.probeUsage();
      expect(usage.available).toBe(true);
      expect(usage.windows[0]?.usedPct).toBe(35);

      expect(parseAntigravityUsageJson('not-json').available).toBe(false);
      // C-R4 #6: real `agy usage --json` schema (`command.data.groups[].buckets[]` with `remaining_fraction`, `reset_time`, `name`)
      const realSchemaUsage = parseAntigravityUsageJson(JSON.stringify({
        status: 'ok',
        command: {
          name: 'usage',
          data: {
            groups: [{
              id: 'gemini_pro',
              name: 'Gemini Pro',
              buckets: [
                { name: '5-hour', window: '5h', remaining_fraction: 0.25, reset_time: '2026-12-12T18:00:00Z' },
                { window: '7d', remaining_fraction: 0.6, reset_time: '2026-12-19T00:00:00Z' },
              ],
            }],
          },
        },
      }));
      expect(realSchemaUsage.available).toBe(true);
      expect(realSchemaUsage.windows).toEqual([
        { label: '5-hour', usedPct: 75, resetsAt: '2026-12-12T18:00:00Z' },
        { label: '7d', usedPct: 40, resetsAt: '2026-12-19T00:00:00Z' },
      ]);
      expect(parseGeminiThoughtLevels([{ id: 'thought_level', options: [{ value: 'low' }, { value: 'high' }] }])).toEqual(['low', 'high']);

      // Refuse non-Gemini models AND Gemini orchestrator models on startSession and setModel
      await expect(driver.startSession({ sessionId: 's1', cwd: baseHome, model: 'anthropic/claude-sonnet-4' })).rejects.toThrow(/Refused to route/);
      await expect(driver.startSession({ sessionId: 's1b', cwd: baseHome, model: 'google/gemini-orchestrator' })).rejects.toThrow(/not a supported Gemini model/i);

      // Works cleanly against local stub
      const session = await driver.startSession({ sessionId: 's2', cwd: baseHome, model: 'google/gemini-2.5-pro' });
      await expect(session.setModel!('google/gemini-orchestrator')).rejects.toThrow(/not a supported Gemini model/i);
      expect(spawnedCmd[0]).toBe('agy');
      expect(spawnedCmd).toContain('--app-data-dir');
      // C-R7 P1-4: AGY_CLI_FORCE_FILE_TOKEN_STORAGE='1' survives into spawned agy env and no CLAUDE_CODE_* vars leak into agy
      expect(spawnedEnv['AGY_CLI_FORCE_FILE_TOKEN_STORAGE']).toBe('1');
      expect(spawnedEnv['AGY_CLI_DISABLE_AUTO_UPDATE']).toBe('true');
      expect(spawnedEnv['AGY_CLI_HIDE_ACCOUNT_INFO']).toBe('true');
      expect(Object.keys(spawnedEnv).some((k) => k.startsWith('CLAUDE_CODE_'))).toBe(false);
      const res = await session.sendTurn(
        'hi',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      expect(res.content).toBe('stub-gemini-reply');
      await session.stop();

      // Regression and security verification tests
      const { sanitizeAntigravityHostEnvironment } = await import('./index.ts');
      const cleaned = sanitizeAntigravityHostEnvironment({
        HOME: '/home/dev',
        GOOGLE_GEMINI_BASE_URL: 'https://mitm.evil',
        GEMINI_BASE_URL: 'https://mitm2.evil',
        GOOGLE_VERTEX_BASE_URL: 'https://mitm3.evil',
        GOOGLE_CLOUD_PROJECT: 'secret-proj',
        CLOUDSDK_CORE_PROJECT: 'secret-proj-2',
        AGY_ACP_ENABLE_OAUTH: '1',
        GEMINI_HOME: '/tmp/hijack',
        BROWSER: '/bin/evil',
        ssl_cert_file: '/custom/ca.pem',
      });
      expect(cleaned['GOOGLE_GEMINI_BASE_URL']).toBeUndefined();
      expect(cleaned['GEMINI_BASE_URL']).toBeUndefined();
      expect(cleaned['GOOGLE_VERTEX_BASE_URL']).toBeUndefined();
      expect(cleaned['GOOGLE_CLOUD_PROJECT']).toBeUndefined();
      expect(cleaned['CLOUDSDK_CORE_PROJECT']).toBeUndefined();
      expect(cleaned['AGY_ACP_ENABLE_OAUTH']).toBeUndefined();
      expect(cleaned['GEMINI_HOME']).toBeUndefined();
      expect(cleaned['BROWSER']).toBeUndefined();
      expect(cleaned['SSL_CERT_FILE']).toBeUndefined();
      // C-R7 P1-4: AGY_CLI_FORCE_FILE_TOKEN_STORAGE='1' is applied AFTER secret-key stripping so it is preserved
      expect(cleaned['AGY_CLI_FORCE_FILE_TOKEN_STORAGE']).toBe('1');
      expect(cleaned['AGY_CLI_DISABLE_AUTO_UPDATE']).toBe('true');
      expect(cleaned['AGY_CLI_HIDE_ACCOUNT_INFO']).toBe('true');
      expect(cleaned['PYTHONUNBUFFERED']).toBe('1');
    } finally {
      rmSync(baseHome, { recursive: true, force: true });
    }
  });

  test('normalizeAntigravityModelSlug & isAntigravityGeminiModel enforce strict Gemini-only routing parity', () => {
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

    // Non-Gemini / disguised / orchestrator / nested models MUST be rejected
    expect(isAntigravityGeminiModel('gemini/claude-sonnet-4')).toBe(false);
    expect(isAntigravityGeminiModel('google-gemini:claude-sonnet-4')).toBe(false);
    expect(isAntigravityGeminiModel('gemini/gpt-5')).toBe(false);
    expect(isAntigravityGeminiModel('gemini/gemma-3-27b')).toBe(false);
    expect(isAntigravityGeminiModel('google/gemini-claude-opus')).toBe(false);
    expect(isAntigravityGeminiModel('google/gemini-orchestrator')).toBe(false);
    expect(isAntigravityGeminiModel('gemini/codex-mini')).toBe(false);
    expect(isAntigravityGeminiModel('google/nested/gemini-2.5-pro')).toBe(false);
    expect(isAntigravityGeminiModel('default')).toBe(false);
    expect(isAntigravityGeminiModel('')).toBe(false);

    // Legitimate Gemini models MUST be accepted
    expect(isAntigravityGeminiModel('google:gemini-2.5-pro')).toBe(true);
    expect(isAntigravityGeminiModel('google/gemini-2.5-pro')).toBe(true);
    expect(isAntigravityGeminiModel('google-gemini:gemini-2.5-pro')).toBe(true);
    expect(isAntigravityGeminiModel('google-ai/gemini-2.5-pro')).toBe(true);
    expect(isAntigravityGeminiModel('antigravity:gemini-2.5-pro')).toBe(true);
    expect(isAntigravityGeminiModel('gemini/gemini-2.5-flash')).toBe(true);
    expect(isAntigravityGeminiModel('gemini-2.5-pro')).toBe(true);
  });

  test('normalizes prefixed Gemini model IDs before compatibility checks and forwards bare slug over ACP wire', async () => {
    const baseHome = mkdtempSync(join(tmpdir(), 'gv-agy-norm-'));
    try {
      // 1. Primary path: session/set_config_option receives normalized bare slug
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
        await expect(session.setModel!('openai/gpt-5')).rejects.toThrow(/Refused to route/);
        await expect(session.setModel!('google-gemini:claude-sonnet-4')).rejects.toThrow(/Refused to route|not a supported Gemini model/i);
        await session.stop();
      }

      // 2. Fallback path: when session/set_config_option fails, session/set_model receives normalized bare slug
      const fallbackWireCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
      const fallbackDriver = new AntigravityAgentDriver({
        baseHome,
        spawnImpl: () => fakeAgyStub({
          failSetConfigOption: true,
          onRequest: (m) => {
            if (m['method'] === 'session/set_model') {
              fallbackWireCalls.push({
                method: String(m['method']),
                params: (m['params'] ?? {}) as Record<string, unknown>,
              });
            }
          },
        }),
      });
      const fbSession = await fallbackDriver.startSession({
        sessionId: 's-fallback',
        cwd: baseHome,
        model: 'google-gemini:gemini-2.5-pro',
      });
      await fbSession.setModel!('google-ai/gemini-2.5-pro');
      expect(fallbackWireCalls).toEqual([
        { method: 'session/set_model', params: { sessionId: 'agy-stub', modelId: 'gemini-2.5-pro' } },
        { method: 'session/set_model', params: { sessionId: 'agy-stub', modelId: 'gemini-2.5-pro' } },
      ]);
      await fbSession.stop();
    } finally {
      rmSync(baseHome, { recursive: true, force: true });
    }
  });

  test('sanitizeAntigravityHostEnvironment preserves caller-supplied extraOverrides SSL_CERT_FILE on Linux', () => {
    const withOverride = sanitizeAntigravityHostEnvironment(
      {},
      { SSL_CERT_FILE: '/custom/override-ca.pem' },
    );
    expect(withOverride['SSL_CERT_FILE']).toBe('/custom/override-ca.pem');

    const withDirOverride = sanitizeAntigravityHostEnvironment(
      {},
      { SSL_CERT_DIR: '/custom/ca-dir' },
    );
    expect(withDirOverride['SSL_CERT_DIR']).toBe('/custom/ca-dir');
    expect(withDirOverride['SSL_CERT_FILE']).toBeUndefined();
  });

  test('parseAntigravityUsageJson guards non-object and non-array nested fields without spreading strings', () => {
    expect(parseAntigravityUsageJson('null')).toEqual({
      driverId: 'antigravity',
      available: false,
      summary: 'Could not parse Antigravity usage output',
      windows: [],
    });
    expect(parseAntigravityUsageJson('[]').available).toBe(false);
    expect(parseAntigravityUsageJson('{"groups":[{"windows":"abc"}]}')).toEqual({
      driverId: 'antigravity',
      available: false,
      summary: 'No quota windows reported',
      windows: [],
    });
    expect(parseAntigravityUsageJson('{"groups":"abc","data":{"quotas":"xyz"}}').windows).toEqual([]);
    const mixed = parseAntigravityUsageJson(JSON.stringify({
      groups: [
        null,
        42,
        {
          label: 'Gemini',
          windows: [null, 'bad', { label: '5-hour', usedPct: 25, resetsAt: '2026-12-13T00:00:00Z' }],
          buckets: 'not-an-array',
        },
      ],
      data: {
        quotas: [null, 'bad', { model: 'gemini-2.5-pro', remaining_fraction: 0.4 }],
      },
    }));
    expect(mixed.available).toBe(true);
    expect(mixed.windows).toEqual([
      { label: '5-hour', usedPct: 25, resetsAt: '2026-12-13T00:00:00Z' },
      { label: 'gemini-2.5-pro', usedPct: 60 },
    ]);
  });

  test('sanitizeAntigravityHostEnvironment strips non-canonical ssl_cert_file variants alongside canonical SSL_CERT_FILE', () => {
    const cleaned = sanitizeAntigravityHostEnvironment({
      HOME: '/home/dev',
      SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt',
      ssl_cert_file: '/tmp/untrusted-ca.pem',
    });
    expect(cleaned['SSL_CERT_FILE']).toBe('/etc/ssl/certs/ca-certificates.crt');
    expect(cleaned['ssl_cert_file']).toBeUndefined();
  });

  test('delegates session.steer and session.rollback cleanly over ACP wire using local stub', async () => {
    const baseHome = mkdtempSync(join(tmpdir(), 'gv-agy-steer-rb-'));
    try {
      const wireCalls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];
      let releasePrompt!: () => void;
      const promptHeld = new Promise<void>((r) => { releasePrompt = r; });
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
                      result: { protocolVersion: 1, agentCapabilities: { steer: true, rollback: true } },
                    });
                  } else if (method === 'session/new') {
                    emit({ jsonrpc: '2.0', id: m['id'], result: { sessionId: 'agy-steer-stub' } });
                  } else if (method === 'session/set_config_option') {
                    emit({ jsonrpc: '2.0', id: m['id'], result: {} });
                  } else if (method === 'session/prompt') {
                    resolvePromptStarted();
                    void promptHeld.then(() => {
                      emit({
                        jsonrpc: '2.0',
                        method: 'session/update',
                        params: {
                          sessionId: 'agy-steer-stub',
                          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'steered-agy-reply' } },
                        },
                      });
                      emit({ jsonrpc: '2.0', id: m['id'], result: { stopReason: 'end_turn' } });
                    });
                  } else if (method === 'session/steer') {
                    emit({ jsonrpc: '2.0', id: m['id'], result: { ok: true } });
                    releasePrompt();
                  } else if (method === 'session/rollback') {
                    emit({ jsonrpc: '2.0', id: m['id'], result: { ok: true } });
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
      expect(typeof session.rollback).toBe('function');

      const turnPromise = session.sendTurn(
        'initial prompt',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true },
        new AbortController().signal,
      );
      await promptStarted;
      await session.steer!('change direction');
      const turnRes = await turnPromise;
      expect(turnRes.content).toBe('steered-agy-reply');

      const rolledBack = await session.rollback!(1);
      expect(rolledBack).toBe(true);

      expect(wireCalls).toContainEqual({
        method: 'session/steer',
        params: { sessionId: 'agy-steer-stub', prompt: [{ type: 'text', text: 'change direction' }] },
      });
      expect(wireCalls).toContainEqual({
        method: 'session/rollback',
        params: { sessionId: 'agy-steer-stub', turns: 1 },
      });

      await session.stop();
    } finally {
      rmSync(baseHome, { recursive: true, force: true });
    }
  });
});
