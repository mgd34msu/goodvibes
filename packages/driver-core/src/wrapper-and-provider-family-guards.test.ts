import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertDriverModelCompatible,
  buildClaudeHarnessEnv,
  inferProviderFamily,
  isPausedAntigravityArgv,
  resolveHarnessSandboxBinds,
} from './index.ts';

describe('driver-core wrapper, provider family, and Claude config path guards', () => {
  test('isPausedAntigravityArgv catches env -S/--split-string flags and leading PATH= wrapper assignments', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-agy-wrap-'));
    try {
      const fakeAgy = join(dir, 'agy');
      writeFileSync(fakeAgy, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      chmodSync(fakeAgy, 0o755);
      const symDir = join(dir, 'symbin');
      mkdirSync(symDir, { recursive: true });
      const wrapperLink = join(symDir, 'my-wrapper');
      symlinkSync(fakeAgy, wrapperLink);

      // env -S / --split-string with leading env flags before agy
      expect(isPausedAntigravityArgv(['env', '-S', '-i agy acp'], { PATH: dir })).toBe(true);
      expect(isPausedAntigravityArgv(['env', '--split-string=-u FOO agy acp'], { PATH: dir })).toBe(true);
      expect(isPausedAntigravityArgv(['env', '--split-string', '-i -u BAR agy'], { PATH: dir })).toBe(true);

      // Leading PATH= assignment resolving a symlinked wrapper to agy
      expect(isPausedAntigravityArgv([`PATH=${symDir}`, 'my-wrapper', 'acp'], { PATH: '/nonexistent' })).toBe(true);
      expect(isPausedAntigravityArgv(['sh', '-c', `PATH=${symDir} my-wrapper acp`], { PATH: '/nonexistent' })).toBe(true);
      expect(isPausedAntigravityArgv(['sh', '-c', `PATH=${symDir}; my-wrapper acp`], { PATH: '/nonexistent' })).toBe(true);

      // Safe non-agy command with env -S still allowed
      expect(isPausedAntigravityArgv(['env', '-S', '-i echo hello'], { PATH: '/usr/bin:/bin' })).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('inferProviderFamily rejects Bedrock and nested-colon suffixes on colon-prefixed vendor IDs', () => {
    expect(inferProviderFamily('openai:anthropic.claude-3-5-sonnet-20241022-v2:0')).toBeUndefined();
    expect(inferProviderFamily('openai:openrouter:qwen-72b')).toBeUndefined();
    expect(inferProviderFamily('openai:anthropic:claude-sonnet-4-6')).toBeUndefined();
    expect(inferProviderFamily('openai:gpt-4o:a:b')).toBeUndefined();

    expect(() => assertDriverModelCompatible('codex', 'openai:anthropic.claude-3-5-sonnet-20241022-v2:0')).toThrow(
      /Refused to route/,
    );
    expect(() => assertDriverModelCompatible('codex', 'openai:openrouter:qwen-72b')).toThrow(/Refused to route/);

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
