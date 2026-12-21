import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolRegistry } from '../index.ts';
import { createCodemodeTools, transpileCodemodeTypeScript } from './index.ts';

describe('createCodemodeTools tool surface', () => {
  test('omits codemode_generate_images when host.generateImages is absent and includes it when provided', () => {
    const registry = new ToolRegistry();

    const withoutImages = createCodemodeTools({
      registry,
    });
    expect(withoutImages.map((t) => t.name)).toEqual(['codemode', 'codemode_classify']);

    const withImages = createCodemodeTools({
      registry,
      generateImages: async () => ({ images: [] }),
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
