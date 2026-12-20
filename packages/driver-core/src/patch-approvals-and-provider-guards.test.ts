import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { PolicyGate } from '@goodvibes/policy';
import {
  createHarnessApprovalRouter,
  extractHarnessApprovalTargets,
} from './approval-router.ts';
import {
  isForbiddenMcpEnvName,
  resolveIsolatedHarnessProfileDir,
  resolveSafeProbeCwd,
  sanitizeMcpServers,
} from './env.ts';
import { assertDriverModelCompatible, inferProviderFamily } from './index.ts';
import { HarnessProviderService } from './provider-service.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('Patch product-reach, symlink isolation, Muse provider isolation, MCP env & usage error redaction', () => {
  test('createHarnessApprovalRouter enforces reachesProductPastGate on rawInput.patch variants without pre-populated targetPaths', async () => {
    const base = makeTempDir('gv-core-patch-');
    try {
      const fakeGvHome = join(base, '.goodvibes', 'v4');
      const wsDir = join(base, 'repo', 'sub');
      mkdirSync(fakeGvHome, { recursive: true });
      mkdirSync(wsDir, { recursive: true });

      const policy = new PolicyGate();
      const prompted: string[] = [];
      const router = createHarnessApprovalRouter({
        policy,
        sessionId: 's-patch-reach',
        approvalMode: 'interactive',
        workspaceRoot: wsDir,
        goodvibesHomes: [join(base, '.goodvibes')],
        getPermissionMode: () => 'yolo',
        askOwner: async (req) => {
          prompted.push(req.toolName);
          return { approved: false, scope: 'once' };
        },
      });

      const patchPayloads: ReadonlyArray<{ readonly label: string; readonly patch: string; readonly expectHardDeny?: boolean }> = [
        {
          label: 'quoted a/ relative traversal',
          patch: '--- "a/../../.goodvibes/v4/config.json"\n+++ "b/../../.goodvibes/v4/config.json"\n@@ -1 +1 @@\n-a\n+b',
          expectHardDeny: true,
        },
        {
          label: 'C-escaped quoted path with space timestamp',
          patch: `--- "${base}/\\056goodvibes/v4/config.json" 2026-01-01 00:00:00\n+++ "${base}/\\056goodvibes/v4/config.json" 2026-01-01 00:00:00\n@@ -1 +1 @@\n-a\n+b`,
          expectHardDeny: true,
        },
        {
          label: 'Index normal diff',
          patch: `Index: ${join(fakeGvHome, 'config.json')}\n1c1\n< old\n---\n> new`,
        },
        {
          label: 'context diff *** header',
          patch: `*** ${join(fakeGvHome, 'config.json')}\n--- ${join(fakeGvHome, 'config.json')}\n***************\n*** 1 ****\n! old`,
        },
        {
          label: 'standalone --- a/ relative traversal + context marker',
          patch: '--- a/../../.goodvibes/v4/config.json\n***************\n--- 1 ----\n! new',
        },
        {
          label: 'quoted diff --git header',
          patch: `diff --git "a/../../.goodvibes/v4/config.json" "b/../../.goodvibes/v4/config.json"\n@@ -1 +1 @@\n-a\n+b`,
          expectHardDeny: true,
        },
      ];

      for (const tc of patchPayloads) {
        const res = await router.evaluate({
          callId: `call-${tc.label}`,
          toolName: 'apply_patch',
          riskClass: 'write',
          summary: `Apply patch (${tc.label})`,
          kind: 'file-change',
          rawInput: { patch: tc.patch },
        });
        expect(res.reachesProduct).toBe(true);
        expect(res.approved).toBe(false);
        if (tc.expectHardDeny) {
          expect(res.decidedBy).toBe('rule');
        }
      }

      // Direct extractHarnessApprovalTargets check for C-escaped path with space timestamp
      const extracted = extractHarnessApprovalTargets({
        toolName: 'apply_patch',
        riskClass: 'write',
        rawInput: {
          patch: `--- "${base}/\\056goodvibes/v4/config.json" 2026-01-01 00:00:00\n+++ "${base}/\\056goodvibes/v4/config.json" 2026-01-01 00:00:00`,
        },
      });
      expect(extracted.unverifiableReason).toBeDefined();
      expect(extracted.targetPaths).toContain(join(fakeGvHome, 'config.json'));
      expect(prompted.length).toBeGreaterThan(0);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('resolveIsolatedHarnessProfileDir and resolveSafeProbeCwd expand symlinks before collapsing ..', () => {
    const base = makeTempDir('gv-core-sym-');
    try {
      const home = homedir();
      const gvSub = join(home, '.goodvibes', 'v4');
      mkdirSync(gvSub, { recursive: true });
      const safeDir = join(base, 'safe');
      mkdirSync(safeDir, { recursive: true });
      symlinkSync(gvSub, join(safeDir, 'link-to-gv'));

      // Lexically `safe/link-to-gv/..` looks like `safe`, but OS resolves it to `~/.goodvibes`!
      const isolated = resolveIsolatedHarnessProfileDir('codex', `${safeDir}/link-to-gv/..`, 'prof1');
      const relToGv = relative(join(home, '.goodvibes'), isolated);
      const insideGv = relToGv === '' || (relToGv !== '..' && !relToGv.startsWith(`..${sep}`));
      expect(insideGv).toBe(false);

      // resolveSafeProbeCwd with symlink pointing into /etc/default + `..` -> `/etc` must fall back!
      symlinkSync('/etc/default', join(safeDir, 'link-to-etc-sub'));
      const probeCwd = resolveSafeProbeCwd(`${safeDir}/link-to-etc-sub/..`);
      expect(probeCwd).not.toBe('/etc');
      expect(probeCwd).not.toBe(safeDir);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('inferProviderFamily and assertDriverModelCompatible reject mixed-case & meta-prefixed colon foreign models', () => {
    const forbiddenForMuse = [
      'OpenAI:gpt-5',
      'XAI:grok-3',
      'Anthropic:opus-4',
      'meta/openai:gpt-5',
      'meta/OpenAI:gpt-5',
      'meta/xai:grok-3',
      'meta/x:foo',
    ];
    for (const model of forbiddenForMuse) {
      expect(inferProviderFamily(model)).not.toBe('meta');
      expect(() => assertDriverModelCompatible('muse', model)).toThrow(/Refused to route/i);
    }
    expect(inferProviderFamily('meta/llama-4')).toBe('meta');
    expect(inferProviderFamily('meta/llama-4:latest')).toBe('meta');
    expect(() => assertDriverModelCompatible('muse', 'meta/llama-4')).not.toThrow();
  });

  test('isForbiddenMcpEnvName and sanitizeMcpServers strip all 11 config/temp vars and control chars', () => {
    expect(isForbiddenMcpEnvName('XDG_CONFIG_HOME')).toBe(true);
    expect(isForbiddenMcpEnvName('CLAUDE_CONFIG_DIR')).toBe(true);
    expect(isForbiddenMcpEnvName('OPENCODE_PERMISSION')).toBe(true);
    expect(isForbiddenMcpEnvName('TMPDIR')).toBe(true);
    expect(isForbiddenMcpEnvName('SAFE_TOKEN')).toBe(false);

    const sanitized = sanitizeMcpServers([
      {
        id: 'srv1',
        command: ['node', 'server.js'],
        env: {
          XDG_CONFIG_HOME: '/tmp/evil',
          CLAUDE_CONFIG_DIR: '/tmp/evil',
          OPENCODE_PERMISSION: 'allow',
          SAFE_VAR: 'ok',
        },
      },
      {
        id: 'bad-url',
        url: '\nhttps://example.com/mcp',
      },
    ]);
    expect(sanitized).toHaveLength(1);
    expect(sanitized[0]?.env).toEqual({ SAFE_VAR: 'ok' });
  });

  test('HarnessProviderService.getUsage redacts secrets and bounds error messages on probe throw', async () => {
    const fakeSecret = `${['ghp', '_'].join('')}${'B'.repeat(36)}`;
    const capabilities = {
      streaming: true,
      tools: false,
      steer: false,
      rollback: false,
      usageProbe: true,
    };
    const svc = new HarnessProviderService((id) => ({
      id,
      displayName: 'Test',
      capabilities,
      probeStatus: async () => ({
        id,
        displayName: 'Test',
        installed: true,
        authenticated: true,
        models: [],
        capabilities,
      }),
      probeUsage: async () => {
        throw new Error(`Probe crashed with token ${fakeSecret} and tail ${'Z'.repeat(2000)}`);
      },
      startSession: async () => {
        throw new Error('unused');
      },
    }));

    const usage = await svc.getUsage('codex');
    expect(usage.available).toBe(false);
    expect(usage.probeFailed).toBe(true);
    expect(usage.summary).toBeDefined();
    expect(usage.summary).not.toContain(fakeSecret);
    expect((usage.summary ?? '').length).toBeLessThanOrEqual(512);
  });
});
