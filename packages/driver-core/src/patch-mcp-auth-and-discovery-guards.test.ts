import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractHarnessApprovalTargets,
  HarnessProviderService,
  sanitizeMcpServers,
  SignInFlows,
  type AgentDriver,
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

  test('object-wrapped patch payloads are read or fail closed in extractHarnessApprovalTargets', () => {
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

      // 4. A path is found however deep it is nested
      const deepInput = {
        edits: [{ edits: [{ edits: [{ edits: [{ edits: [{ path: join(gvHome, 'config.json') }] }] }] }] }],
      };
      const deepExtracted = extractHarnessApprovalTargets({
        toolName: 'edit',
        riskClass: 'write',
        rawInput: deepInput,
      });
      expect(deepExtracted.targetPaths).toEqual([join(gvHome, 'config.json')]);

      // 5. What an MCP server's tool calls a patch is its own business, but a path in it is found
      const ofServer = extractHarnessApprovalTargets({
        toolName: 'mcp:cluster:apply',
        riskClass: 'exec',
        rawInput: { patch: { spec: { replicas: 3 } }, diff: { diff: `*** Update File: ${join(gvHome, 'config.json')}\n@@\n+a` } },
      });
      expect(ofServer.unverifiableReason).toBeUndefined();
      expect(ofServer.targetPaths).toEqual([join(gvHome, 'config.json')]);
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

  test('one sign-in runs for each account, and only the device that started it sees its link', async () => {
    const flows = new SignInFlows();
    let isDropped = false;
    const url = 'https://example.test/sign-in';
    const fakeDriver: AgentDriver = {
      id: 'codex',
      displayName: 'Codex',
      capabilities: { streaming: true, tools: true, steer: true, rollback: false, usageProbe: true },
      async probeStatus() {
        return { id: 'codex', displayName: 'Codex', installed: true, authenticated: false, models: [], capabilities: this.capabilities };
      },
      async startSession() {
        throw new Error('not used');
      },
      startAuthLogin: async () => flows.start('chatgpt', 'Starting', async (stage) => {
        stage.show({ kind: 'page', url, bringsBack: 'code' }, 'Open the page.');
        await stage.answer((answer) => { throw new Error(`The program refused ${answer.kind === 'text' ? answer.text : ''} from ${url}`); });
      }),
      getAuthFlow: (flowId) => (isDropped ? undefined : flows.get(flowId)),
      answerAuthLogin: (flowId, answer) => flows.answer(flowId, answer),
      cancelAuthLogin: (flowId) => flows.cancel(flowId),
    };
    const service = new HarnessProviderService((id) => (id === 'codex' ? fakeDriver : undefined));
    const begun = await service.startSignIn('codex', { method: 'chatgpt', device: 'owner' });
    expect(begun.step).toEqual({ kind: 'page', url, bringsBack: 'code' });
    expect((await service.startSignIn('codex', { method: 'chatgpt', device: 'owner' })).id).toBe(begun.id);

    const elsewhere = await service.startSignIn('codex', { method: 'chatgpt', device: 'device:phone' });
    expect(elsewhere).toMatchObject({ id: begun.id, isElsewhere: true });
    expect(JSON.stringify([elsewhere, service.signIns.find(begun.id, 'device:phone')])).not.toContain(url);
    await expect(service.signIns.answer(begun.id, { kind: 'text', text: 'stolen' }, 'device:phone')).rejects.toThrow('another device');

    expect(service.isSigningIn('codex', {})).toBe(true);
    expect(await service.signIns.cancel(begun.id, 'owner')).toBe(true);
    expect(service.isSigningIn('codex', {})).toBe(false);

    // One that ended without anyone looking holds no message back.
    const unwatched = await service.startSignIn('codex', { method: 'chatgpt', device: 'owner' });
    await flows.cancel(unwatched.id);
    isDropped = true;
    await service.accountReady('codex', {});
  });
});
