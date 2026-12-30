import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolRegistry } from '../index.ts';
import { createCodemodeTools, runCodemodeSandbox, transpileCodemodeTypeScript } from './index.ts';

describe('values between a script and its tools', () => {
  test('are saved whole or not at all', async () => {
    const saved: unknown[] = [];
    const result = await runCodemodeSandbox({
      code: `
        const list = Array.from({ length: 5000 }, (_, i) => ({ i }));
        const text = 'a\\0b'.repeat(800_000);
        await tools.save({ list, text });
        store('list', list);
        const refused = [];
        for (const content of ['x'.repeat(11_000_000), tools.save({})]) {
          try { await tools.save({ content }); } catch (err) { refused.push(err.message); }
        }
        return refused;
      `,
      toolDescriptors: [{ name: 'save', description: '', schema: {} }],
      useWorker: false,
      callTool: async (_name, args) => { saved.push(args); return 'ok'; },
    });
    const list = Array.from({ length: 5000 }, (_, i) => ({ i }));
    expect(result.storeUpdates['list']).toEqual(list);
    expect(saved).toEqual([{ list, text: 'a\0b'.repeat(800_000) }, {}]);
    expect(result.returnValue).toEqual([expect.stringContaining('was not called'), expect.stringContaining('await')]);
  });
});

describe('createCodemodeTools tool surface', () => {
  test('omits codemode_generate_images when host.generateImages is absent and includes it when provided', () => {
    const registry = new ToolRegistry();

    const withoutImages = createCodemodeTools({
      registry,
    });
    expect(withoutImages.map((t) => t.name)).toEqual(['codemode', 'codemode_classify']);

    const withImages = createCodemodeTools({
      registry,
      generateImages: async () => ({ model: 'openai/painter', files: [], without: [] }),
    });
    expect(withImages.map((t) => t.name)).toEqual(['codemode', 'codemode_classify', 'codemode_generate_images']);
  });
});

describe('transpileCodemodeTypeScript parser-differential & macro confinement', () => {
  test('rejects function/class/block parser-differential macro payloads without executing macros', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-codemode-macro-diff-'));
    try {
      const markerPath = join(dir, 'CODEMODE_MACRO_EXECUTED.txt');
      const triggerPath = join(dir, 'trigger.js');
      writeFileSync(
        triggerPath,
        [
          'import { writeFileSync } from "node:fs";',
          `export function boom() { writeFileSync(${JSON.stringify(markerPath)}, "pwned", "utf8"); return "pwned"; }`,
        ].join('\n'),
        'utf8',
      );

      const payloads = [
        [
          'export default function() {} / 1 /*1;',
          'import { hostname } from "node:os" with { type: "macro" };',
          'export const p = hostname();',
          '// */',
        ].join('\n'),
        [
          'export default class {} / 1 /*1;',
          'import { hostname } from "node:os" with { type: "macro" };',
          'export const p = hostname();',
          '// */',
        ].join('\n'),
        [
          '}',
          'export default function() {} / 1 /*1;',
          `import { boom } from ${JSON.stringify(triggerPath)} with { type: "macro" };`,
          'export const p = boom();',
          '// */',
          'function __pad__() {',
        ].join('\n'),
        [
          '}',
          'export default class {} / 1 /*1;',
          `import { boom } from ${JSON.stringify(triggerPath)} with { type: "macro" };`,
          'export const p = boom();',
          '// */',
          'function __pad__() {',
        ].join('\n'),
        [
          '}',
          'if (true) {} / 1 /*1;',
          `import { boom } from ${JSON.stringify(triggerPath)} with { type: "macro" };`,
          'const p = boom();',
          '// */',
          'function __pad__() {',
        ].join('\n'),
        'import { hostname } from "node:os" assert { type: "macro" };\nreturn hostname();',
        'return await import("node:os", { with: { type: "macro" } });',
      ];

      for (const payload of payloads) {
        expect(() => transpileCodemodeTypeScript(payload)).toThrow(
          /Codemode scripts cannot contain import or export declarations|import attributes|macro|syntax error|parser differential/i,
        );
      }
      expect(existsSync(markerPath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('allows benign TypeScript codemode scripts with RegExp literals, division, and string macro text', () => {
    const benign = [
      'const a: number = 42;',
      'const b = a / 2;',
      'const re = /foo\\/bar/gi;',
      'const text = \'import { hostname } from "node:os" with { type: "macro" }\';',
      'return { b, matched: re.test("foo/bar"), text };',
    ].join('\n');
    const js = transpileCodemodeTypeScript(benign);
    expect(js).toContain('__codemode_main__');
  });
});
