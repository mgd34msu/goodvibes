import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertDriverModelCompatible,
  buildClaudeHarnessEnv,
  inferProviderFamily,
  resolveHarnessSandboxBinds,
} from './index.ts';

describe('driver-core provider family and Claude config path guards', () => {
  test('inferProviderFamily rejects Bedrock and nested-colon suffixes on colon-prefixed vendor IDs', () => {
    expect(inferProviderFamily('openai:anthropic.claude-3-5-sonnet-20241022-v2:0')).toBeUndefined();
    expect(inferProviderFamily('openai:openrouter:qwen-72b')).toBeUndefined();
    expect(inferProviderFamily('openai:anthropic:claude-sonnet-4-6')).toBeUndefined();
    expect(inferProviderFamily('openai:gpt-4o:a:b')).toBeUndefined();

    expect(() => assertDriverModelCompatible('codex', 'openai:anthropic.claude-3-5-sonnet-20241022-v2:0')).toThrow(
      /can't use the model/,
    );
    expect(() => assertDriverModelCompatible('codex', 'openai:openrouter:qwen-72b')).toThrow(/can't use the model/);

    // Legitimate vendor:model and vendor:model:tag still resolve cleanly
    expect(inferProviderFamily('openai:gpt-4o')).toBe('openai');
    expect(inferProviderFamily('openai:gpt-4o:free')).toBe('openai');
    expect(inferProviderFamily('anthropic:claude-sonnet-4-6:thinking')).toBe('anthropic');
  });

  test('buildClaudeHarnessEnv resolves symlinked CLAUDE_CONFIG_DIR containing .. consistently with resolveHarnessSandboxBinds', () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-claude-sym-'));
    try {
      const fakeHome = join(root, 'home');
      const externalParent = join(root, 'external-parent');
      const externalChild = join(externalParent, 'child');
      mkdirSync(fakeHome, { recursive: true });
      mkdirSync(externalChild, { recursive: true });

      // ~/sym-link -> <root>/external-parent/child, so ~/sym-link/.. resolves via kernel to <root>/external-parent
      symlinkSync(externalChild, join(fakeHome, 'sym-link'));

      const env = buildClaudeHarnessEnv(
        { HOME: fakeHome, PATH: '/usr/bin' },
        { claudeConfigDir: '~/sym-link/..' },
      );
      const binds = resolveHarnessSandboxBinds('claude-code', {
        homeDir: fakeHome,
        claudeConfigDir: '~/sym-link/..',
        env: { HOME: fakeHome },
      });

      const realExternalParent = realpathSync(externalParent);
      expect(env['CLAUDE_CONFIG_DIR']).toBe(realExternalParent);
      expect(binds.extraRwBinds).toContain(realExternalParent);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
