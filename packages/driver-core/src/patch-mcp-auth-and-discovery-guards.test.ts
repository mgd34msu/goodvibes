import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractHarnessApprovalTargets,
  HarnessProviderService,
  sanitizeMcpServers,
  type AgentDriver,
  type DriverAuthFlowSnapshot,
} from './index.ts';

describe('driver-core patch targets, MCP SSRF, approval escalation and OAuth cache guards', () => {
  test('patch header parser prevents timestamp/tab/dev-null truncation bypasses in apply_patch and diff headers', () => {
      const adversarialPatches = [
        // apply_patch weekday timestamp injection
        '*** Begin Patch\n*** Update File: src/ok Mon /../../../.goodvibes/v4/config.json\n@@\n+pwned\n*** End Patch',
        // apply_patch ISO date injection
        '*** Begin Patch\n*** Update File: src/ok 2026-01-01 /../../../.goodvibes/v4/config.json\n@@\n+pwned\n*** End Patch',
        // apply_patch tab truncation
        '*** Begin Patch\n*** Update File: src/ok\t/../../../.goodvibes/v4/config.json\n@@\n+pwned\n*** End Patch',
        // apply_patch /dev/null with trailing traversal
        '*** Begin Patch\n*** Update File: /dev/null Mon /../../../.goodvibes/v4/config.json\n@@\n+pwned\n*** End Patch',
        // rename header with weekday suffix
        'rename from src/ok\nrename to src/ok Tue /../../../.goodvibes/v4/config.json',
        // unified diff with path traversal hidden after tab
        '--- a/src/ok.ts\t/../../../.goodvibes/v4/config.json\n+++ b/src/ok.ts\t2026-01-01 00:00:00 +0000\n@@ -1 +1 @@\n-a\n+b',
        // unified diff with path traversal hidden after space+date
        '--- a/src/ok.ts 2026-01-01 /../../../.goodvibes/v4/config.json\n+++ b/src/ok.ts\n@@ -1 +1 @@\n-a\n+b',
      ];

      for (const patch of adversarialPatches) {
        const extracted = extractHarnessApprovalTargets({
          toolName: 'apply_patch',
          riskClass: 'write',
          rawInput: { patch },
        });
        expect(extracted.unverifiableReason, `expected unverifiableReason for patch: ${patch}`).toBeDefined();
      }

      // Legitimate unified diffs with standard ISO & ctime timestamps still parse cleanly without false positives
      const legitIso = extractHarnessApprovalTargets({
        toolName: 'apply_patch',
        riskClass: 'write',
        rawInput: {
          patch: '--- a/src/ok.ts\t2026-01-01 12:34:56.000000000 +0000\n+++ b/src/ok.ts 2026-01-01 12:34:56 +0000\n@@ -1 +1 @@\n-a\n+b',
        },
      });
      expect(legitIso.unverifiableReason).toBeUndefined();
      expect(legitIso.targetPaths).toEqual(['src/ok.ts']);

      const legitCtime = extractHarnessApprovalTargets({
        toolName: 'apply_patch',
        riskClass: 'write',
        rawInput: {
          patch: '--- a/src/ok.ts Mon Jan 01 12:34:56 2026\n+++ b/src/ok.ts Mon, 01 Jan 2026 12:34:56 +0000\n@@ -1 +1 @@\n-a\n+b',
        },
      });
      expect(legitCtime.unverifiableReason).toBeUndefined();
      expect(legitCtime.targetPaths).toEqual(['src/ok.ts']);
  });

  test('object-wrapped patch payloads and excessive nesting depth fail closed in extractHarnessApprovalTargets', () => {
    const base = mkdtempSync(join(tmpdir(), 'gv-d4-02-'));
    try {
      const gvHome = join(base, '.goodvibes', 'v4');

      // 1. Object-wrapped patch with diff text targeting product home
      const objDiff = extractHarnessApprovalTargets({
        toolName: 'edit',
        riskClass: 'write',
        rawInput: {
          patch: {
            diff: `*** Begin Patch\n*** Update File: ${join(gvHome, 'config.json')}\n@@\n+pwned\n*** End Patch`,
          },
        },
      });
      expect(objDiff.targetPaths).toContain(join(gvHome, 'config.json'));

      // 2. Object-wrapped patch mixing benign path + malicious content in patches[]
      const arrayObjContent = extractHarnessApprovalTargets({
        toolName: 'edit',
        riskClass: 'write',
        rawInput: {
          patches: [
            {
              path: 'src/ok.ts',
              content: `*** Update File: ${join(gvHome, 'config.json')}\n@@\n+pwned`,
            },
          ],
        },
      });
      expect(arrayObjContent.targetPaths).toContain(join(gvHome, 'config.json'));

      // 3. Empty object in patch and empty string in patches[] fail closed with unverifiableReason
      expect(
        extractHarnessApprovalTargets({ toolName: 'edit', riskClass: 'write', rawInput: { patch: {} } }).unverifiableReason,
      ).toBeDefined();
      expect(
        extractHarnessApprovalTargets({ toolName: 'edit', riskClass: 'write', rawInput: { patches: [''] } }).unverifiableReason,
      ).toBeDefined();

      // 4. Deeply nested (>4) edits container sets unverifiableReason
      const deepInput = {
        edits: [{ edits: [{ edits: [{ edits: [{ edits: [{ path: join(gvHome, 'config.json') }] }] }] }] }],
      };
      const deepExtracted = extractHarnessApprovalTargets({
        toolName: 'edit',
        riskClass: 'write',
        rawInput: deepInput,
      });
      expect(deepExtracted.unverifiableReason).toBeDefined();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('sanitizeMcpServers blocks cloud-metadata hosts and embedded userinfo credentials', () => {
    const out = sanitizeMcpServers([
      { id: 'imds-v4', url: 'http://169.254.169.254/latest/meta-data/' },
      { id: 'gcp-md', url: 'http://metadata.google.internal/computeMetadata/v1/' },
      { id: 'aws-v6', url: 'http://[fd00:ec2::254]/latest/meta-data/' },
      { id: 'ali-md', url: 'http://100.100.100.200/latest/meta-data/' },
      { id: 'with-creds', url: 'https://user:pass@mcp.example.com/rpc' },
      { id: 'with-user', url: 'https://token@mcp.example.com/rpc' },
      { id: 'ok-remote', url: 'https://mcp.example.com/rpc', headers: { 'X-Test': '1' } },
      { id: 'ok-local', url: 'http://127.0.0.1:8765/mcp' },
    ]);
    expect(out.map((s) => s.id)).toEqual(['ok-remote', 'ok-local']);
  });

  test('HarnessProviderService invalidates cached usage and models once when async browser OAuth flow succeeds', async () => {
    let usageProbes = 0;
    let flowStatus: DriverAuthFlowSnapshot['status'] = 'pending';
    const fakeDriver: AgentDriver = {
      id: 'claude-code',
      displayName: 'Claude',
      capabilities: { streaming: true, tools: true, steer: true, rollback: false, usageProbe: true },
      async probeStatus() {
        return { id: 'claude-code', displayName: 'Claude', installed: true, authenticated: true, models: ['claude-sonnet-4-6'], capabilities: this.capabilities };
      },
      async probeUsage() {
        usageProbes += 1;
        return { driverId: 'claude-code', available: true, summary: `acct-${usageProbes}`, windows: [] };
      },
      async startSession() {
        throw new Error('not used');
      },
      async startAuthLogin() {
        return { flowId: 'flow-oauth-1', driverId: 'claude-code', method: 'oauth', status: 'pending', startedAt: 1 };
      },
      getAuthFlow(flowId) {
        if (flowId !== 'flow-oauth-1') return undefined;
        return { flowId, driverId: 'claude-code', method: 'oauth', status: flowStatus, startedAt: 1 };
      },
    };

    const svc = new HarnessProviderService((id) => (id === 'claude-code' ? fakeDriver : undefined));
    // Start OAuth login for profile 'work'
    await svc.startAuthLogin('claude-code', { profileId: 'work' });
    // Poll usage while OAuth is still pending -> caches Account A
    const u1 = await svc.getUsage('claude-code', { profileId: 'work' });
    expect(u1.summary).toBe('acct-1');
    const genBefore = svc.getGeneration('claude-code', 'work');

    // Browser OAuth succeeds asynchronously
    flowStatus = 'succeeded';
    const snap1 = svc.getAuthFlow('claude-code', 'flow-oauth-1');
    expect(snap1?.status).toBe('succeeded');
    const genAfterFirstPoll = svc.getGeneration('claude-code', 'work');
    expect(genAfterFirstPoll).toBe(genBefore + 1);

    // Subsequent polls do NOT repeatedly invalidate cache
    const snap2 = svc.getAuthFlow('claude-code', 'flow-oauth-1');
    expect(snap2?.status).toBe('succeeded');
    expect(svc.getGeneration('claude-code', 'work')).toBe(genAfterFirstPoll);

    // Next getUsage probes fresh Account B instead of returning stale Account A
    const u2 = await svc.getUsage('claude-code', { profileId: 'work' });
    expect(u2.summary).toBe('acct-2');
  });
});
