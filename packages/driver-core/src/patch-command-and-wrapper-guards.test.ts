import { describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  detectUnverifiableCommand,
  extractHarnessApprovalTargets,
  hasHarnessWritePayload,
  hasRawInputCommandPayload,
} from './index.ts';

describe('Driver-core patch and nested command guards', () => {
  test('extracts tab-delimited unified and context diff headers', () => {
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
  });

  test('detects top-level patchText/patch_text/unifiedDiff/unified_diff and nested patch containers for write promotion and targets', () => {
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

    for (const rawInput of payloads) {
      expect(hasHarnessWritePayload(rawInput)).toBe(true);
      const targets = extractHarnessApprovalTargets({
        toolName: 'read_file',
        riskClass: 'read',
        acpKind: 'read',
        rawInput,
      });
      expect(targets.targetPaths.some((p) => p.includes(gvHome))).toBe(true);
    }

    // However deep it is nested, it is found
    const deepInput = { a: { b: { c: { d: { e: { f: { g: { patch: unifiedBody } } } } } } } };
    expect(hasHarnessWritePayload(deepInput)).toBe(true);
    const deepTargets = extractHarnessApprovalTargets({ toolName: 'apply_patch', riskClass: 'write', rawInput: deepInput });
    expect(deepTargets.unverifiableReason).toBeUndefined();
    expect(deepTargets.targetPaths.some((p) => p.includes(gvHome))).toBe(true);
  });

  test('detects and fails closed on nested command payloads across arbitrary objects and arrays', async () => {
    expect(hasRawInputCommandPayload({ input: { command: 'rm -rf /' } })).toBe(true);
    expect(hasRawInputCommandPayload({ items: [{ cmd: 'id' }] })).toBe(true);
    expect(hasRawInputCommandPayload({ a: { b: { c: { d: { e: { f: [{ command: 'id' }] } } } } } })).toBe(true);
    expect(hasRawInputCommandPayload({ a: { b: { c: { d: { e: { safe: true } } } } } })).toBe(false);
    expect(hasRawInputCommandPayload({ path: 'src/index.ts', options: { encoding: 'utf8' } })).toBe(false);

    expect(
      detectUnverifiableCommand({
        toolName: 'read_file',
        riskClass: 'read',
        rawInput: { a: { b: { c: { d: { e: { f: [{ command: 'rm -rf /' }] } } } } } },
      }),
    ).toContain('a.b.c.d.e.f.command');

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
  });
});
