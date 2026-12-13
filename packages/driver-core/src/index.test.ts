import { describe, expect, test } from 'bun:test';
import {
  assertDriverModelCompatible,
  assertProviderDriverCompatible,
  DriverRegistry,
  inferProviderFamily,
  NdjsonLineBuffer,
  sanitizeSubscriptionCliEnv,
  type AgentDriver,
  type DriverSession,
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

  test('inferProviderFamily distinguishes custom colon proxies from Ollama bare model tags (B-R8 P1-2)', () => {
    // Custom proxy prefixes containing model tokens MUST return undefined (never hijack to vendor CLI)
    expect(inferProviderFamily('claude-proxy:claude-sonnet-4')).toBeUndefined();
    expect(inferProviderFamily('gpt-proxy:gpt-4o')).toBeUndefined();
    expect(inferProviderFamily('acme:deepseek-v3')).toBeUndefined();
    expect(inferProviderFamily('ollama:llama3.2:1.5b')).toBeUndefined();
    // Direct vendor prefixes resolve to their family
    expect(inferProviderFamily('anthropic:claude-sonnet-4')).toBe('anthropic');
    expect(inferProviderFamily('openai:gpt-4o')).toBe('openai');
    // Ollama-style bare model tags still resolve their model family
    expect(inferProviderFamily('llama3.2:1.5b')).toBe('meta');
    expect(inferProviderFamily('llama3.1:8b-instruct-q4_k_m')).toBe('meta');
    expect(inferProviderFamily('claude-3-5-sonnet:latest')).toBe('anthropic');
    expect(inferProviderFamily('qwen2.5:1.5b')).toBeUndefined();
    expect(inferProviderFamily('deepseek-r1:latest')).toBeUndefined();
  });

  test('inferProviderFamily ignores Object.prototype keys in slash and colon prefixes (Area 7 R3 sibling)', () => {
    for (const protoModel of [
      'constructor/foo',
      '__proto__/foo',
      'toString/foo',
      'valueOf/foo',
      'hasOwnProperty/foo',
      'constructor:foo',
      'toString:foo',
      'valueOf:foo',
    ]) {
      expect(inferProviderFamily(protoModel)).toBeUndefined();
    }
    expect(() => assertDriverModelCompatible('claude-code', 'constructor/foo')).toThrow(/Refused to route/);
    expect(() => assertDriverModelCompatible('codex', '__proto__/foo')).toThrow(/Refused to route/);

    const reg = new DriverRegistry();
    reg.register(dummyDriver('native'));
    reg.register(dummyDriver('claude-code'));
    expect(
      reg.resolveForTurn({
        model: 'constructor/foo',
        providerDrivers: { anthropic: 'claude-code' },
      }).id,
    ).toBe('native');
  });

  test('assertProviderDriverCompatible validates keys, canonicalizes aliases, and rejects vendor mismatches (C-R9 #7)', () => {
    // Reject empty, prototype keys, and invalid characters
    for (const bad of ['', '   ', '__proto__', 'prototype', 'constructor', 'bad/provider', 'bad provider', '-leading', 'a:b']) {
      expect(() => assertProviderDriverCompatible(bad, 'native')).toThrow();
    }

    // Canonicalize aliases & trim/lowercase
    expect(assertProviderDriverCompatible('  OpenAI-Codex  ', 'codex')).toBe('openai');
    expect(assertProviderDriverCompatible('  Anthropic ', 'claude-code')).toBe('anthropic');
    expect(assertProviderDriverCompatible('Meta', 'muse')).toBe('meta');
    expect(assertProviderDriverCompatible('Google', 'antigravity')).toBe('google');
    expect(assertProviderDriverCompatible('Gemini', 'antigravity')).toBe('gemini');

    // Reject single-vendor driver mismatches
    expect(() => assertProviderDriverCompatible('anthropic', 'codex')).toThrow(/Refused to map/);
    expect(() => assertProviderDriverCompatible('openai', 'claude-code')).toThrow(/Refused to map/);
    expect(() => assertProviderDriverCompatible('openai-codex', 'claude-code')).toThrow(/Refused to map/);
    expect(() => assertProviderDriverCompatible('openai', 'muse')).toThrow(/Refused to map/);
    expect(() => assertProviderDriverCompatible('anthropic', 'antigravity')).toThrow(/Refused to map/);
    expect(() => assertProviderDriverCompatible('openrouter', 'claude-code')).toThrow(/Refused to map/);
    expect(() => assertProviderDriverCompatible('amazon-bedrock', 'codex')).toThrow(/Refused to map/);

    // Multi-provider drivers accept any valid provider key
    for (const multiDriver of ['native', 'opencode', 'acp'] as const) {
      expect(assertProviderDriverCompatible('openrouter', multiDriver)).toBe('openrouter');
      expect(assertProviderDriverCompatible('lm-studio', multiDriver)).toBe('lm-studio');
      expect(assertProviderDriverCompatible('openai-codex', multiDriver)).toBe('openai');
    }
  });

  test('DriverSession supports optional setReasoningEffort (B-R9 P2-3)', async () => {
    let observed: string | undefined;
    const session: DriverSession = {
      driverId: 'native',
      sessionId: 's-effort',
      async sendTurn() {
        return { content: '', cancelled: false };
      },
      async interrupt() {},
      setReasoningEffort(effort) {
        observed = effort;
      },
      async stop() {},
    };
    await session.setReasoningEffort?.('high');
    expect(observed).toBe('high');
    await session.setReasoningEffort?.(undefined);
    expect(observed).toBeUndefined();
  });
});
