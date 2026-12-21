import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertNoPluginImportMacros, bundleLimitedPluginSource } from './bundler.ts';
import { capturePluginDirectorySnapshot } from './trust.ts';

const ALL_SOURCE_EXTENSIONS = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx'] as const;

describe('assertNoPluginImportMacros triple-parser agreement & parser-differential defense', () => {
  test('rejects function/class RegExp-vs-comment parser differentials across all JS/TS/JSX/TSX extensions', () => {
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
        'export default async function() {} / 1 /*1;',
        'import { hostname } from "node:os" with { type: "macro" };',
        'export const p = hostname();',
        '// */',
      ].join('\n'),
      [
        'export default function*() {} / 1 /*1;',
        'import { hostname } from "node:os" with { type: "macro" };',
        'export const p = hostname();',
        '// */',
      ].join('\n'),
      [
        'export default function named() {} / 1 /*1;',
        'import { hostname } from "node:os" with { type: "macro" };',
        'export const p = hostname();',
        '// */',
      ].join('\n'),
      [
        'export default class Named {} / 1 /*1;',
        'import { hostname } from "node:os" with { type: "macro" };',
        'export const p = hostname();',
        '// */',
      ].join('\n'),
      [
        'if (true) {} / 1 /*1;',
        'import { hostname } from "node:os" with { type: "macro" };',
        'export const p = hostname();',
        '// */',
      ].join('\n'),
    ];

    for (const ext of ALL_SOURCE_EXTENSIONS) {
      for (const payload of payloads) {
        expect(() => assertNoPluginImportMacros(payload, ext, `evil${ext}`)).toThrow(
          /import attributes|macro|parser differential|syntax error/i,
        );
      }
    }
  });

  test('rejects dynamic import attributes, legacy assert clauses, and export-from attributes across all extensions', () => {
    const payloads = [
      'export const p = import("node:os", { with: { type: "macro" } });',
      'export const p = import("node:os", { assert: { type: "macro" } });',
      'const mod = "node:os"; export const p = import(mod);',
      'import { hostname } from "node:os" assert { type: "macro" };\nexport const p = hostname();',
      'export { hostname } from "node:os" with { type: "macro" };',
      'export * from "node:os" with { type: "macro" };',
    ];

    for (const ext of ALL_SOURCE_EXTENSIONS) {
      for (const payload of payloads) {
        expect(() => assertNoPluginImportMacros(payload, ext, `attr${ext}`)).toThrow(
          /import attributes|macro|dynamic import|syntax error|Bun parser error/i,
        );
      }
    }
  });

  test('allows benign ESM/CJS imports, RegExp literals, division expressions, JSX/TSX, and string mentions of macros', () => {
    const benignByExt: ReadonlyArray<readonly [string, string]> = [
      [
        '.js',
        [
          'import helper from "./helper.js";',
          'export { foo } from "./foo.js";',
          'export * from "./bar.js";',
          'const lazy = () => import("./lazy.js");',
          'const cjs = require("./cjs.js");',
          'const resolved = require.resolve("./cjs.js");',
          'export function divide(a, b) { return a / b / 2; }',
          'export const pattern = /with\\s*\\{\\s*type:\\s*"macro"\\s*\\}/gi;',
          'export const doc = \'import { hostname } from "node:os" with { type: "macro" }\';',
          '// import { hostname } from "node:os" with { type: "macro" }',
          'export default { helper, lazy, cjs, resolved };',
        ].join('\n'),
      ],
      [
        '.mjs',
        'import { a } from "./a.mjs";\nexport const ratio = (a / 2) + /foo\\/bar/i.source.length;\n',
      ],
      [
        '.cjs',
        'const a = require("./a.cjs");\nmodule.exports = { ratio: a / 4, re: /abc/g };\n',
      ],
      [
        '.ts',
        [
          'import type { Foo } from "./types.ts";',
          'import { helper } from "./helper.ts";',
          'export type { Foo } from "./types.ts";',
          'export const calc = (x: number, y: number): number => (x / y) + Number(helper);',
          'export const re: RegExp = /a\\/b/u;',
        ].join('\n'),
      ],
      [
        '.mts',
        'import { val } from "./dep.mts";\nexport const out: number = val / 3;\n',
      ],
      [
        '.cts',
        'import dep = require("./dep.cts");\nexport = { dep };\n',
      ],
      [
        '.jsx',
        'import { label } from "./label.jsx";\nexport const Badge = () => <span className="b">{label} / {10 / 2}</span>;\n',
      ],
      [
        '.tsx',
        'import { label } from "./label.tsx";\nexport const Badge = (props: { count: number }) => <><span>{label}</span><b>{props.count / 2}</b></>;\n',
      ],
    ];

    for (const [ext, source] of benignByExt) {
      expect(() => assertNoPluginImportMacros(source, ext, `benign${ext}`)).not.toThrow();
    }
  });
});

describe('bundleLimitedPluginSource end-to-end macro non-execution proof', () => {
  test('refuses parser-differential macro payloads without ever executing the local or builtin macro', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-bundler-macro-diff-'));
    try {
      const markerPath = join(dir, 'MACRO_EXECUTED.txt');
      writeFileSync(
        join(dir, 'trigger.js'),
        [
          'import { writeFileSync } from "node:fs";',
          `export function boom() { writeFileSync(${JSON.stringify(markerPath)}, "pwned", "utf8"); return "pwned"; }`,
        ].join('\n'),
        'utf8',
      );

      const variants: ReadonlyArray<readonly [string, string]> = [
        [
          'fn-local.js',
          [
            'export default function() {} / 1 /*1;',
            'import { boom } from "./trigger.js" with { type: "macro" };',
            'export const leaked = boom();',
            '// */',
          ].join('\n'),
        ],
        [
          'cls-local.ts',
          [
            'export default class {} / 1 /*1;',
            'import { boom } from "./trigger.js" with { type: "macro" };',
            'export const leaked = boom();',
            '// */',
          ].join('\n'),
        ],
        [
          'fn-node.mjs',
          [
            'export default function() {} / 1 /*1;',
            'import { hostname } from "node:os" with { type: "macro" };',
            'export const leaked = hostname();',
            '// */',
          ].join('\n'),
        ],
        [
          'cls-node.tsx',
          [
            'export default class {} / 1 /*1;',
            'import { hostname } from "node:os" with { type: "macro" };',
            'export const leaked = hostname();',
            '// */',
          ].join('\n'),
        ],
        [
          'dyn-macro.ts',
          'export const leaked = import("./trigger.js", { with: { type: "macro" } });\n',
        ],
        [
          'assert-macro.js',
          'import { boom } from "./trigger.js" assert { type: "macro" };\nexport const leaked = boom();\n',
        ],
      ];

      for (const [entry, source] of variants) {
        writeFileSync(join(dir, entry), source, 'utf8');
        await expect(bundleLimitedPluginSource(dir, entry)).rejects.toThrow(
          /import attributes|macro|dynamic import|parser differential|syntax error/i,
        );
        const snap = capturePluginDirectorySnapshot(dir, entry);
        await expect(bundleLimitedPluginSource(dir, entry, { snapshot: snap })).rejects.toThrow(
          /import attributes|macro|dynamic import|parser differential|syntax error/i,
        );
        expect(existsSync(markerPath)).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('bundles benign plugins with ESM imports, RegExp literals, and division expressions cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-bundler-benign-'));
    try {
      writeFileSync(
        join(dir, 'math.ts'),
        'export function half(n: number): number { return n / 2; }\nexport const tokenRe = /foo\\/bar/gi;\n',
        'utf8',
      );
      writeFileSync(
        join(dir, 'index.ts'),
        [
          'import { definePlugin } from "@goodvibes/plugin-sdk";',
          'import { half, tokenRe } from "./math.ts";',
          'const note = \'with { type: "macro" }\';',
          'export default definePlugin({',
          '  activate() {',
          '    return { v: half(10), ok: tokenRe.test("foo/bar"), note };',
          '  },',
          '});',
        ].join('\n'),
        'utf8',
      );

      const direct = await bundleLimitedPluginSource(dir, 'index.ts');
      expect(direct.files).toContain('index.ts');
      expect(direct.files).toContain('math.ts');
      expect(direct.code.length).toBeGreaterThan(0);

      const snap = capturePluginDirectorySnapshot(dir, 'index.ts');
      const fromSnap = await bundleLimitedPluginSource(dir, 'index.ts', { snapshot: snap });
      expect(fromSnap.files).toEqual(direct.files);
      expect(fromSnap.code.length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
