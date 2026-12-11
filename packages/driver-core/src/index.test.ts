import { describe, expect, test } from 'bun:test';
import {
  assertDriverModelCompatible,
  DriverRegistry,
  NdjsonLineBuffer,
  sanitizeSubscriptionCliEnv,
  type AgentDriver,
} from './index.ts';

function dummyDriver(id: AgentDriver['id']): AgentDriver {
  return {
    id,
    displayName: id,
    capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
    async probeStatus() {
      return { id, displayName: id, installed: true, authenticated: true, models: [], capabilities: this.capabilities };
    },
    async startSession() {
      throw new Error('not called');
    },
  };
}

describe('driver-core routing and anti-ban guards', () => {
  test('routes per-provider harnesses concurrently and defaults unmapped providers to native', () => {
    const reg = new DriverRegistry();
    reg.register(dummyDriver('native'));
    reg.register(dummyDriver('claude-code'));
    reg.register(dummyDriver('codex'));
    reg.register(dummyDriver('antigravity'));
    reg.register(dummyDriver('muse'));

    const providerDrivers = {
      anthropic: 'claude-code' as const,
      google: 'antigravity' as const,
      meta: 'muse' as const,
    };

    expect(reg.resolveForTurn({ model: 'anthropic/claude-sonnet-4', providerDrivers }).id).toBe('claude-code');
    expect(reg.resolveForTurn({ model: 'google/gemini-2.5-pro', providerDrivers }).id).toBe('antigravity');
    expect(reg.resolveForTurn({ model: 'meta/llama-4', providerDrivers }).id).toBe('muse');
    // Unmapped provider ALWAYS stays on GoodVibes Native
    expect(reg.resolveForTurn({ model: 'openai/gpt-4.1', providerDrivers }).id).toBe('native');
  });

  test('refuses cross-vendor subscription routing to protect accounts from bans', () => {
    expect(() => assertDriverModelCompatible('claude-code', 'google/gemini-2.5-pro')).toThrow(/Refused to route/);
    expect(() => assertDriverModelCompatible('codex', 'anthropic/claude-sonnet-4')).toThrow(/Refused to route/);
    expect(() => assertDriverModelCompatible('antigravity', 'openai/gpt-4.1')).toThrow(/Refused to route/);
    expect(() => assertDriverModelCompatible('muse', 'anthropic/claude-opus-4')).toThrow(/Refused to route/);
    expect(() => assertDriverModelCompatible('native', 'anthropic/claude-sonnet-4')).not.toThrow();
  });

  test('sanitizes ambient API keys and proxy URLs while preserving HOME', () => {
    const clean = sanitizeSubscriptionCliEnv(
      {
        HOME: '/home/operator',
        PATH: '/usr/bin',
        ANTHROPIC_API_KEY: 'sk-ant-bad',
        ANTHROPIC_BASE_URL: 'https://proxy.example',
        OPENAI_API_KEY: 'sk-openai-bad',
        GEMINI_API_KEY: 'gem-bad',
        CLAUDECODE: '1',
      },
      ['META_API_KEY'],
      { CLAUDE_CODE_ENTRYPOINT: 'goodvibes' },
    );
    expect(clean['HOME']).toBe('/home/operator');
    expect(clean['CLAUDE_CODE_ENTRYPOINT']).toBe('goodvibes');
    expect(clean['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(clean['ANTHROPIC_BASE_URL']).toBeUndefined();
    expect(clean['OPENAI_API_KEY']).toBeUndefined();
    expect(clean['GEMINI_API_KEY']).toBeUndefined();
    expect(clean['CLAUDECODE']).toBeUndefined();
  });

  test('buffers chunked NDJSON lines cleanly', () => {
    const buf = new NdjsonLineBuffer(1024);
    expect(buf.push('{"a":1}\n{"b":')).toEqual(['{"a":1}']);
    expect(buf.push('2}\r\n')).toEqual(['{"b":2}']);
  });
});
