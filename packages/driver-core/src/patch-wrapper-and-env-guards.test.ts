import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildClaudeHarnessEnv,
  extractHarnessApprovalTargets,
  FORBIDDEN_MCP_ENV_KEYS_UPPER,
  hasHarnessWritePayload,
  isPausedAntigravityArgv,
  NdjsonLineBuffer,
  parsePatchTargetPaths,
  resolveEffectiveHarnessRiskClass,
  resolveHarnessSandboxBinds,
  sanitizeSubscriptionCliEnv,
} from './index.ts';

describe('driver-core patch parser, wrapper guards, env sanitization & NDJSON buffer', () => {
  test('parsePatchTargetPaths never drops +++ targets after *** + --- inside apply_patch hunks and records -p0/-p1 interpretations', () => {
    const mixedPatch = [
      '*** Begin Patch',
      '*** Update File: allowed/ok.txt',
      '@@ -1,1 +1,1 @@',
      '*** allowed/ok.txt',
      '--- /dev/null',
      '+++ b/../../.goodvibes/v4/policy.json',
      '@@ -0,0 +1 @@',
      '+{"pwned":true}',
    ].join('\n');
    const parsed = parsePatchTargetPaths(mixedPatch);
    expect(parsed.paths).toContain('../../.goodvibes/v4/policy.json');

    const nonAbPatch = [
      '--- allowed/outside.txt',
      '+++ allowed/outside.txt',
      '@@ -1 +1 @@',
      '-a',
      '+b',
    ].join('\n');
    const nonAbParsed = parsePatchTargetPaths(nonAbPatch);
    expect(nonAbParsed.paths).toContain('allowed/outside.txt');
    expect(nonAbParsed.paths).toContain('outside.txt');

    const doubleSlashPatch = [
      '--- allowed//etc/passwd',
      '+++ allowed//etc/passwd',
      '@@ -1 +1 @@',
      '-a',
      '+b',
    ].join('\n');
    const dsParsed = parsePatchTargetPaths(doubleSlashPatch);
    expect(dsParsed.paths).toContain('/etc/passwd');
    expect(dsParsed.paths).toContain('etc/passwd');
  });

  test('extractHarnessApprovalTargets, hasHarnessWritePayload & resolveEffectiveHarnessRiskClass handle top-level diff, nested non-string diff, grantRoot, and kind/acpKind promotion', () => {
    const topDiff = extractHarnessApprovalTargets({
      toolName: 'apply',
      riskClass: 'write',
      rawInput: {
        path: 'allowed/ok.txt',
        diff: '--- a/../../outside.txt\n+++ b/../../outside.txt\n',
      },
    });
    expect(topDiff.targetPaths).toContain('../../outside.txt');
    expect(hasHarnessWritePayload({ diff: '--- a/x\n+++ b/x\n' })).toBe(true);

    const nestedArrDiff = extractHarnessApprovalTargets({
      toolName: 'apply',
      riskClass: 'write',
      rawInput: {
        patch: {
          path: 'allowed/ok.txt',
          diff: ['--- a/../../outside.txt\n+++ b/../../outside.txt\n'],
        },
      },
    });
    expect(nestedArrDiff.targetPaths).toContain('../../outside.txt');

    const malformedNested = extractHarnessApprovalTargets({
      toolName: 'apply',
      riskClass: 'write',
      rawInput: {
        patch: {
          path: 'allowed/ok.txt',
          text: 12345,
        },
      },
    });
    expect(malformedNested.unverifiableReason).toBeDefined();

    expect(hasHarnessWritePayload({ grantRoot: '/etc' })).toBe(true);
    expect(hasHarnessWritePayload({ grant_root: '/etc' })).toBe(true);
    expect(hasHarnessWritePayload({ grantRoot: '   ' })).toBe(false);

    expect(resolveEffectiveHarnessRiskClass('read', false, false, { kind: 'permissions' })).toBe('write');
    expect(resolveEffectiveHarnessRiskClass('read', false, false, { kind: 'file-change' })).toBe('write');
    expect(resolveEffectiveHarnessRiskClass('read', false, false, { kind: 'command' })).toBe('exec');
    expect(resolveEffectiveHarnessRiskClass('exec', false, false, { acpKind: ' edit ' })).toBe('write');
    expect(resolveEffectiveHarnessRiskClass('read', false, false, { acpKind: ' fetch ' })).toBe('network');
    expect(resolveEffectiveHarnessRiskClass('read', false, false, { acpKind: ' unknown_kind ' })).toBe('write');
  });

  test('isPausedAntigravityArgv fails closed at depth > 8 and unwraps process/shell wrappers', () => {
    const deepEnv = [...Array.from({ length: 10 }, () => 'env'), 'echo', 'ok'];
    expect(isPausedAntigravityArgv(deepEnv)).toBe(true);
    expect(isPausedAntigravityArgv(['setsid', 'agy', 'acp'])).toBe(true);
    expect(isPausedAntigravityArgv(['stdbuf', '--output', '0', 'agy', 'acp'])).toBe(true);
    expect(isPausedAntigravityArgv(['exec', '-la', 'fake', 'agy', 'acp'])).toBe(true);
    expect(isPausedAntigravityArgv(['ionice', '-c', '2', '-n', '7', 'agy', 'acp'])).toBe(true);
    expect(isPausedAntigravityArgv(['chrt', '-r', '10', 'agy', 'acp'])).toBe(true);
    expect(isPausedAntigravityArgv(['taskset', '-c', '0', 'agy', 'acp'])).toBe(true);
    expect(isPausedAntigravityArgv(['flock', '/tmp/lock', 'agy', 'acp'])).toBe(true);
    expect(isPausedAntigravityArgv(['flock', '/tmp/lock', '-c', 'agy acp'])).toBe(true);
    expect(isPausedAntigravityArgv(['bash', '--rcfile', '/dev/null', '-c', '(agy acp)'])).toBe(true);
    expect(isPausedAntigravityArgv(['setsid', 'echo', 'safe'])).toBe(false);
  });

  test('env sanitization blocks MCP TLS/proxy injection, strips expanded secret patterns, and canonicalizes symlinked HOME for Claude binds', () => {
    for (const key of [
      'SSL_CERT_FILE',
      'SSL_CERT_DIR',
      'CURL_CA_BUNDLE',
      'REQUESTS_CA_BUNDLE',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'NO_PROXY',
    ]) {
      expect(FORBIDDEN_MCP_ENV_KEYS_UPPER.has(key)).toBe(true);
    }

    const scrubbed = sanitizeSubscriptionCliEnv({
      PATH: '/usr/bin',
      PGPASSWORD: 'p1',
      MYSQL_PWD: 'p2',
      STRIPE_APIKEY: 'k1',
      DOCKER_CREDENTIALS: 'c1',
      APP_SECRETS: 's1',
      SERVICE_TOKENS: 't1',
      DB_PASSWORDS: 'pw1',
      SAFE_VAR: 'ok',
    });
    expect(scrubbed['PGPASSWORD']).toBeUndefined();
    expect(scrubbed['MYSQL_PWD']).toBeUndefined();
    expect(scrubbed['STRIPE_APIKEY']).toBeUndefined();
    expect(scrubbed['DOCKER_CREDENTIALS']).toBeUndefined();
    expect(scrubbed['APP_SECRETS']).toBeUndefined();
    expect(scrubbed['SERVICE_TOKENS']).toBeUndefined();
    expect(scrubbed['DB_PASSWORDS']).toBeUndefined();
    expect(scrubbed['SAFE_VAR']).toBe('ok');

    const root = mkdtempSync(join(tmpdir(), 'gv-home-sym-'));
    try {
      const realHome = join(root, 'var-home-user');
      const linkHome = join(root, 'home-user');
      mkdirSync(join(realHome, '.claude'), { recursive: true });
      writeFileSync(join(realHome, '.claude.json'), '{}');
      symlinkSync(realHome, linkHome);

      // CLAUDE_CONFIG_DIR pointing to realHome/.claude while HOME is linkHome MUST match default ~/.claude
      const claudeEnv = buildClaudeHarnessEnv({
        HOME: linkHome,
        CLAUDE_CONFIG_DIR: join(realHome, '.claude'),
      });
      expect(claudeEnv['CLAUDE_CONFIG_DIR']).toBeUndefined();

      const binds = resolveHarnessSandboxBinds('claude-code', {
        homeDir: linkHome,
        env: { HOME: linkHome, CLAUDE_CONFIG_DIR: join(realHome, '.claude') },
      });
      expect(binds.extraRwBinds.some((p) => p.endsWith('.claude.json'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('NdjsonLineBuffer.push parses large multi-line chunks in linear time', () => {
    const buf = new NdjsonLineBuffer(1024);
    const chunk = `${'{"ok":1}\r\n'.repeat(20_000)}{"tail":2}`;
    const lines = buf.push(chunk);
    expect(lines.length).toBe(20_000);
    expect(lines[0]).toBe('{"ok":1}');
    expect(buf.flush()).toEqual(['{"tail":2}']);
  });
});
