import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PolicyGate } from '@goodvibes/policy';
import {
  createHarnessApprovalRouter,
  detectUnverifiableCommand,
  evaluateHostedHarnessPolicyDeny,
  extractHarnessApprovalTargets,
  hasHarnessWritePayload,
  hasRawInputCommandPayload,
  isPausedAntigravityArgv,
} from './index.ts';

describe('Driver-core patch, nested command, and Antigravity wrapper guards', () => {
  test('extracts tab-delimited unified and context diff headers and blocks product-reach in yolo mode', async () => {
    const gvHome = join(tmpdir(), 'gv-tab-diff-home');
    const unifiedTabPatch = [
      '--- a/ok.txt',
      `+++\t${join(gvHome, 'policy.json')}`,
      '@@ -1 +1 @@',
      '-a',
      '+b',
    ].join('\n');
    const contextTabPatch = [
      `***\t${join(gvHome, 'config.json')}\t2026-01-01 00:00:00`,
      `---\t${join(gvHome, 'config.json')}\t2026-01-01 00:00:01`,
      '***************',
      '*** 1 ****',
      '! a',
      '--- 1 ----',
      '! b',
    ].join('\n');

    const unifiedExtracted = extractHarnessApprovalTargets({
      toolName: 'apply_patch',
      riskClass: 'write',
      rawInput: { patch: unifiedTabPatch },
    });
    expect(unifiedExtracted.targetPaths).toContain('ok.txt');
    expect(unifiedExtracted.targetPaths).toContain(join(gvHome, 'policy.json'));

    const contextExtracted = extractHarnessApprovalTargets({
      toolName: 'apply_patch',
      riskClass: 'write',
      rawInput: { patch: contextTabPatch },
    });
    expect(contextExtracted.targetPaths).toContain(join(gvHome, 'config.json'));

    const policy = new PolicyGate();
    const router = createHarnessApprovalRouter({
      sessionId: 's-tab-diff',
      workspaceRoot: '/workspace',
      policy,
      getPermissionMode: () => 'yolo',
      approvalMode: 'autonomous',
      goodvibesHomes: [gvHome],
    });

    const unifiedDecision = await router.evaluate({
      callId: 'c-tab-1',
      toolName: 'apply_patch',
      riskClass: 'write',
      summary: 'Apply unified tab patch',
      rawInput: { patch: unifiedTabPatch },
    });
    expect(unifiedDecision.approved).toBe(false);
    expect(unifiedDecision.reachesProduct).toBe(true);

    const contextDecision = await router.evaluate({
      callId: 'c-tab-2',
      toolName: 'apply_patch',
      riskClass: 'write',
      summary: 'Apply context tab patch',
      rawInput: { patch: contextTabPatch },
    });
    expect(contextDecision.approved).toBe(false);
    expect(contextDecision.reachesProduct).toBe(true);
  });

  test('detects top-level patchText/patch_text/unifiedDiff/unified_diff and nested patch containers for write promotion and product-reach', async () => {
    const gvHome = join(tmpdir(), 'gv-patchtext-home');
    const applyPatchBody = `*** Begin Patch\n*** Update File: ${join(gvHome, 'config.json')}\n@@\n-a\n+b\n*** End Patch`;
    const unifiedBody = `--- a/${join(gvHome, 'settings.json')}\n+++ b/${join(gvHome, 'settings.json')}\n@@ -1 +1 @@\n-a\n+b\n`;

    const payloads: ReadonlyArray<Readonly<Record<string, unknown>>> = [
      { patchText: applyPatchBody },
      { patch_text: applyPatchBody },
      { unifiedDiff: unifiedBody },
      { unified_diff: unifiedBody },
      { input: { patch: unifiedBody } },
      { payload: { patchText: applyPatchBody } },
      { items: [{ unified_diff: unifiedBody }] },
    ];

    const policy = new PolicyGate();
    const yoloRouter = createHarnessApprovalRouter({
      sessionId: 's-patchtext-yolo',
      workspaceRoot: '/workspace',
      policy,
      getPermissionMode: () => 'yolo',
      approvalMode: 'autonomous',
      goodvibesHomes: [gvHome],
    });
    const nonOwnerRouter = createHarnessApprovalRouter({
      sessionId: 's-patchtext-nonowner',
      workspaceRoot: '/workspace',
      policy,
      getPermissionMode: () => 'yolo',
      approvalMode: 'autonomous',
      turnInputParty: { party: 'other', who: 'peer' },
      goodvibesHomes: [gvHome],
    });

    for (let i = 0; i < payloads.length; i += 1) {
      const rawInput = payloads[i]!;
      expect(hasHarnessWritePayload(rawInput)).toBe(true);
      const targets = extractHarnessApprovalTargets({
        toolName: 'read_file',
        riskClass: 'read',
        acpKind: 'read',
        rawInput,
      });
      expect(targets.targetPaths.some((p) => p.includes(gvHome))).toBe(true);

      const yoloRes = await yoloRouter.evaluate({
        callId: `c-yolo-${i}`,
        toolName: 'read_file',
        riskClass: 'read',
        acpKind: 'read',
        summary: 'Read disguised patch',
        rawInput,
      });
      expect(yoloRes.approved).toBe(false);
      expect(yoloRes.reachesProduct).toBe(true);

      const nonOwnerRes = await nonOwnerRouter.evaluate({
        callId: `c-nonowner-${i}`,
        toolName: 'read_file',
        riskClass: 'read',
        acpKind: 'read',
        summary: 'Non-owner disguised patch',
        rawInput,
      });
      expect(nonOwnerRes.approved).toBe(false);
      expect(nonOwnerRes.reason).toContain('Non-owner');
    }

    // Nesting beyond depth 4 fails closed with unverifiableReason
    const deepTargets = extractHarnessApprovalTargets({
      toolName: 'apply_patch',
      riskClass: 'write',
      rawInput: { a: { b: { c: { d: { e: { patch: unifiedBody } } } } } },
    });
    expect(deepTargets.unverifiableReason).toBeDefined();
  });

  test('detects and fails closed on nested command payloads across arbitrary objects and arrays', async () => {
    expect(hasRawInputCommandPayload({ input: { command: 'rm -rf /' } })).toBe(true);
    expect(hasRawInputCommandPayload({ items: [{ cmd: 'id' }] })).toBe(true);
    expect(hasRawInputCommandPayload({ a: { b: { c: { d: { e: { safe: true } } } } } })).toBe(true);
    expect(hasRawInputCommandPayload({ path: 'src/index.ts', options: { encoding: 'utf8' } })).toBe(false);

    expect(
      detectUnverifiableCommand({
        toolName: 'read_file',
        riskClass: 'read',
        rawInput: { input: { command: 'rm -rf /' } },
      }),
    ).toContain('input.command');

    expect(
      detectUnverifiableCommand({
        toolName: 'read_file',
        riskClass: 'read',
        rawInput: { metadata: { nested: { command: 'rm -rf /' } } },
      }),
    ).toContain('metadata.nested.command');

    const policy = new PolicyGate();
    const deny = evaluateHostedHarnessPolicyDeny({
      policy,
      workspaceRoot: '/workspace',
      req: {
        callId: 'c-nested-cmd',
        toolName: 'read_file',
        riskClass: 'read',
        summary: 'Read with nested command',
        rawInput: { items: [{ command: 'rm -rf /' }] },
      },
    });
    expect(deny.denied).toBe(true);
    expect(deny.reason).toContain('unverifiable');
  });

  test('isPausedAntigravityArgv catches attached env options (-S, -C, -P) and non-trailing shell -c clusters', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-agy-wrap-'));
    try {
      const cliBin = join(dir, 'cli');
      writeFileSync(cliBin, '#!/bin/sh\nexit 0\n');
      chmodSync(cliBin, 0o755);
      const agyLink = join(dir, 'agy');
      symlinkSync(cliBin, agyLink);
      const wrapperLink = join(dir, 'my-wrapper');
      symlinkSync(agyLink, wrapperLink);

      // Attached short options in env
      expect(isPausedAntigravityArgv(['env', '-Sagy acp'])).toBe(true);
      expect(isPausedAntigravityArgv(['env', '-iSagy acp'])).toBe(true);
      expect(isPausedAntigravityArgv(['env', `-C${dir}`, './my-wrapper', 'acp'])).toBe(true);
      expect(isPausedAntigravityArgv(['env', `-P${dir}`, 'my-wrapper', 'acp'], { PATH: '/usr/bin' })).toBe(true);
      expect(isPausedAntigravityArgv(['env', '-P', dir, 'my-wrapper', 'acp'], { PATH: '/usr/bin' })).toBe(true);
      expect(isPausedAntigravityArgv(['env', `PATH=${dir}`, 'my-wrapper', 'acp'], { PATH: '/usr/bin' })).toBe(true);

      // Non-trailing shell -c flag clusters and -o options
      expect(isPausedAntigravityArgv(['sh', '-ce', 'agy acp'])).toBe(true);
      expect(isPausedAntigravityArgv(['bash', '-cx', 'agy acp'])).toBe(true);
      expect(isPausedAntigravityArgv(['bash', '-ceu', 'echo hi; agy acp'])).toBe(true);
      expect(isPausedAntigravityArgv(['sh', '-o', 'errexit', '-ce', 'agy acp'])).toBe(true);
      expect(isPausedAntigravityArgv(['sh', '-ce', '--', 'agy acp'])).toBe(true);

      // Safe commands remain allowed
      expect(isPausedAntigravityArgv(['sh', './helper.sh', '-c', 'agy acp'])).toBe(false);
      expect(isPausedAntigravityArgv(['env', '-P', '/usr/bin', 'node', 'server.js'], { PATH: dir })).toBe(false);
      expect(isPausedAntigravityArgv(['env', '-Snode server.js'], { PATH: dir })).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
