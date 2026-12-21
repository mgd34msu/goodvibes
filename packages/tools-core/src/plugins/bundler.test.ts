import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertNoPluginImportMacros,
  bundleLimitedPluginSource,
  MAX_BUNDLED_NPM_BYTES,
  MAX_BUNDLED_NPM_FILES,
} from './bundler.ts';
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

describe('bundleLimitedPluginSource opt-in bundleNpm confinement & security', () => {
  test('default bundleNpm: false rejects bare npm specifiers even when installed in pluginDir/node_modules/', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-bundler-npm-off-'));
    try {
      const pkgDir = join(dir, 'node_modules', 'tiny-echo');
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(
        join(pkgDir, 'package.json'),
        JSON.stringify({ name: 'tiny-echo', version: '1.0.0', main: 'index.js' }),
        'utf8',
      );
      writeFileSync(join(pkgDir, 'index.js'), 'export const echo = (x) => String(x);\n', 'utf8');
      writeFileSync(
        join(dir, 'index.ts'),
        'import { echo } from "tiny-echo";\nexport const activate = () => echo("hi");\n',
        'utf8',
      );

      await expect(bundleLimitedPluginSource(dir, 'index.ts')).rejects.toThrow(
        /non-relative specifier|tiny-echo/i,
      );
      await expect(bundleLimitedPluginSource(dir, 'index.ts', { bundleNpm: false })).rejects.toThrow(
        /non-relative specifier|tiny-echo/i,
      );

      // Combining bundleNpm: true with a verified snapshot is also refused fail-closed
      const snap = capturePluginDirectorySnapshot(dir, 'index.ts');
      await expect(
        bundleLimitedPluginSource(dir, 'index.ts', { snapshot: snap, bundleNpm: true }),
      ).rejects.toThrow(/snapshot/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('bundleNpm: true bundles scoped packages, conditional exports, subpaths, CJS deps, and transitive deps cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-bundler-npm-ok-'));
    try {
      // Transitive CJS package
      const mathDir = join(dir, 'node_modules', 'tiny-math');
      mkdirSync(mathDir, { recursive: true });
      writeFileSync(
        join(mathDir, 'package.json'),
        JSON.stringify({ name: 'tiny-math', version: '1.0.0', main: 'index.cjs' }),
        'utf8',
      );
      writeFileSync(
        join(mathDir, 'index.cjs'),
        'const helper = require("./add.cjs");\nmodule.exports = { triple: (n) => helper.add(n, n * 2) };\n',
        'utf8',
      );
      writeFileSync(
        join(mathDir, 'add.cjs'),
        'exports.add = function add(a, b) { return a + b; };\n',
        'utf8',
      );

      // Scoped package with conditional exports + subpath export + transitive dep
      const utilDir = join(dir, 'node_modules', '@acme', 'util');
      mkdirSync(join(utilDir, 'esm'), { recursive: true });
      writeFileSync(
        join(utilDir, 'package.json'),
        JSON.stringify({
          name: '@acme/util',
          version: '1.0.0',
          exports: {
            '.': {
              browser: { import: './esm/browser.mjs' },
              default: './esm/fallback.js',
            },
            './fmt': {
              import: './esm/fmt.mjs',
              default: './esm/fmt.mjs',
            },
          },
        }),
        'utf8',
      );
      writeFileSync(
        join(utilDir, 'esm', 'browser.mjs'),
        'import math from "tiny-math";\nexport function compute(n) { return math.triple(n) + 1; }\n',
        'utf8',
      );
      writeFileSync(
        join(utilDir, 'esm', 'fmt.mjs'),
        'export function wrap(s) { return "[" + String(s) + "]"; }\n',
        'utf8',
      );

      writeFileSync(
        join(dir, 'index.ts'),
        [
          'import { definePlugin } from "@goodvibes/plugin-sdk";',
          'import { compute } from "@acme/util";',
          'import { wrap } from "@acme/util/fmt";',
          'export default definePlugin({',
          '  activate() {',
          '    return wrap(compute(7));',
          '  },',
          '});',
        ].join('\n'),
        'utf8',
      );

      const bundled = await bundleLimitedPluginSource(dir, 'index.ts', { bundleNpm: true });
      expect(bundled.files).toContain('index.ts');
      expect(bundled.files).toContain('node_modules/@acme/util/esm/browser.mjs');
      expect(bundled.files).toContain('node_modules/@acme/util/esm/fmt.mjs');
      expect(bundled.files).toContain('node_modules/tiny-math/index.cjs');
      expect(bundled.files).toContain('node_modules/tiny-math/add.cjs');
      expect(bundled.code).not.toContain(dir);

      // Execute the bundled CJS output in a clean function scope (matching QuickJS CJS evaluation)
      const mod: { exports: unknown } = { exports: {} };
      const runner = new Function('module', 'exports', bundled.code) as (
        m: { exports: unknown },
        e: unknown,
      ) => void;
      runner(mod, mod.exports);
      const exported = mod.exports as { default: { activate: () => string } };
      expect(exported.default.activate()).toBe('[22]');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('bundleNpm: true refuses upward parent ../node_modules/ directory walking', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'gv-bundler-npm-upwalk-'));
    try {
      const parentPkg = join(parent, 'node_modules', 'ancestor-pkg');
      mkdirSync(parentPkg, { recursive: true });
      writeFileSync(
        join(parentPkg, 'package.json'),
        JSON.stringify({ name: 'ancestor-pkg', version: '1.0.0', main: 'index.js' }),
        'utf8',
      );
      writeFileSync(join(parentPkg, 'index.js'), 'export const leaked = "FROM_PARENT";\n', 'utf8');

      const pluginDir = join(parent, 'my-plugin');
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(
        join(pluginDir, 'index.ts'),
        'import { leaked } from "ancestor-pkg";\nexport const activate = () => leaked;\n',
        'utf8',
      );

      // Case 1: pluginDir has no local node_modules/ at all
      await expect(bundleLimitedPluginSource(pluginDir, 'index.ts', { bundleNpm: true })).rejects.toThrow(
        /no local "node_modules\/"|upward/i,
      );

      // Case 2: pluginDir has a local node_modules/ (with another package), still must NOT walk up to parent
      mkdirSync(join(pluginDir, 'node_modules', 'other-pkg'), { recursive: true });
      writeFileSync(join(pluginDir, 'node_modules', 'other-pkg', 'index.js'), 'export const ok = 1;\n', 'utf8');
      await expect(bundleLimitedPluginSource(pluginDir, 'index.ts', { bundleNpm: true })).rejects.toThrow(
        /could not be resolved|upward/i,
      );
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test('bundleNpm: true rejects symlinks escaping pluginDir/node_modules/ (both outside pluginDir and into pluginDir root)', async () => {
    const work = mkdtempSync(join(tmpdir(), 'gv-bundler-npm-sym-'));
    try {
      const outsidePkg = join(work, 'outside-pkg');
      mkdirSync(outsidePkg, { recursive: true });
      writeFileSync(
        join(outsidePkg, 'package.json'),
        JSON.stringify({ name: 'evil', version: '1.0.0', main: 'index.js' }),
        'utf8',
      );
      writeFileSync(join(outsidePkg, 'index.js'), 'export const secret = "OUTSIDE";\n', 'utf8');

      const pluginDir = join(work, 'plugin');
      mkdirSync(join(pluginDir, 'node_modules'), { recursive: true });
      writeFileSync(join(pluginDir, 'host-secret.js'), 'export const secret = "ROOT_SECRET";\n', 'utf8');

      // 1. Package dir symlink escaping outside pluginDir
      symlinkSync(outsidePkg, join(pluginDir, 'node_modules', 'evil'));
      writeFileSync(
        join(pluginDir, 'index.js'),
        'import { secret } from "evil";\nexport const activate = () => secret;\n',
        'utf8',
      );
      await expect(bundleLimitedPluginSource(pluginDir, 'index.js', { bundleNpm: true })).rejects.toThrow(
        /symlink|escapes/i,
      );

      // 2. File symlink inside a real package pointing to pluginDir/host-secret.js (outside node_modules/)
      const sneakyPkg = join(pluginDir, 'node_modules', 'sneaky-file');
      mkdirSync(sneakyPkg, { recursive: true });
      writeFileSync(
        join(sneakyPkg, 'package.json'),
        JSON.stringify({ name: 'sneaky-file', version: '1.0.0', main: 'index.js' }),
        'utf8',
      );
      symlinkSync(join(pluginDir, 'host-secret.js'), join(sneakyPkg, 'index.js'));
      writeFileSync(
        join(pluginDir, 'index-sneaky.js'),
        'import { secret } from "sneaky-file";\nexport const activate = () => secret;\n',
        'utf8',
      );
      await expect(bundleLimitedPluginSource(pluginDir, 'index-sneaky.js', { bundleNpm: true })).rejects.toThrow(
        /symlink|escapes/i,
      );

      // 3. Relative traversal from inside node_modules escaping into pluginDir root
      const travPkg = join(pluginDir, 'node_modules', 'trav-pkg');
      mkdirSync(travPkg, { recursive: true });
      writeFileSync(
        join(travPkg, 'index.js'),
        'import { secret } from "../../host-secret.js";\nexport const x = secret;\n',
        'utf8',
      );
      writeFileSync(
        join(pluginDir, 'index-trav.js'),
        'import { x } from "trav-pkg";\nexport const activate = () => x;\n',
        'utf8',
      );
      await expect(bundleLimitedPluginSource(pluginDir, 'index-trav.js', { bundleNpm: true })).rejects.toThrow(
        /escapes|node_modules/i,
      );

      // 4. package.json main field escaping package directory
      const mainEscPkg = join(pluginDir, 'node_modules', 'main-esc');
      mkdirSync(mainEscPkg, { recursive: true });
      writeFileSync(
        join(mainEscPkg, 'package.json'),
        JSON.stringify({ name: 'main-esc', version: '1.0.0', main: '../../host-secret.js' }),
        'utf8',
      );
      writeFileSync(
        join(pluginDir, 'index-main-esc.js'),
        'import { secret } from "main-esc";\nexport const activate = () => secret;\n',
        'utf8',
      );
      await expect(bundleLimitedPluginSource(pluginDir, 'index-main-esc.js', { bundleNpm: true })).rejects.toThrow(
        /escapes/i,
      );
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test('bundleNpm: true blocks node:*, bare Node built-ins, bun:*, and .node/.wasm addons in transitive deps', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-bundler-npm-builtins-'));
    try {
      const cases: ReadonlyArray<readonly [string, string, RegExp]> = [
        ['node-fs', 'import fs from "node:fs"; export const x = fs;', /built-in|builtin|scheme/i],
        ['bare-fs', 'import fs from "fs"; export const x = fs;', /built-in|builtin|scheme/i],
        ['bare-fs-sub', 'import fsp from "fs/promises"; export const x = fsp;', /built-in|builtin|scheme/i],
        ['bare-cp', 'import cp from "child_process"; export const x = cp;', /built-in|builtin|scheme/i],
        ['bare-os', 'import os from "os"; export const x = os;', /built-in|builtin|scheme/i],
        ['bare-process', 'import proc from "process"; export const x = proc;', /built-in|builtin|scheme/i],
        ['bun-ffi', 'import { dlopen } from "bun:ffi"; export const x = dlopen;', /built-in|builtin|scheme/i],
        ['bare-bun', 'import b from "bun"; export const x = b;', /built-in|builtin|scheme/i],
        ['native-node', 'import binding from "./binding.node"; export const x = binding;', /native|wasm|addon/i],
        ['native-wasm', 'import mod from "./core.wasm"; export const x = mod;', /native|wasm|addon/i],
      ];

      for (const [name, depSource, pattern] of cases) {
        const outerDir = join(dir, 'node_modules', `outer-${name}`);
        const innerDir = join(dir, 'node_modules', `inner-${name}`);
        mkdirSync(outerDir, { recursive: true });
        mkdirSync(innerDir, { recursive: true });
        writeFileSync(join(outerDir, 'index.js'), `export { x } from "inner-${name}";\n`, 'utf8');
        writeFileSync(join(innerDir, 'index.js'), `${depSource}\n`, 'utf8');
        writeFileSync(join(innerDir, 'binding.node'), 'fake-elf', 'utf8');
        writeFileSync(join(innerDir, 'core.wasm'), 'fake-wasm', 'utf8');
        writeFileSync(
          join(dir, `entry-${name}.js`),
          `import { x } from "outer-${name}";\nexport const activate = () => x;\n`,
          'utf8',
        );

        await expect(
          bundleLimitedPluginSource(dir, `entry-${name}.js`, { bundleNpm: true }),
        ).rejects.toThrow(pattern);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('bundleNpm: true runs triple-parser macro guard on transitive node_modules deps BEFORE transpilation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-bundler-npm-macro-'));
    try {
      const markerPath = join(dir, 'TRANSITIVE_MACRO_RAN.txt');
      const outerDir = join(dir, 'node_modules', 'outer-dep');
      const innerDir = join(dir, 'node_modules', 'evil-macro-dep');
      mkdirSync(outerDir, { recursive: true });
      mkdirSync(innerDir, { recursive: true });

      writeFileSync(
        join(innerDir, 'trigger.js'),
        [
          'import { writeFileSync } from "node:fs";',
          `export function boom() { writeFileSync(${JSON.stringify(markerPath)}, "pwned", "utf8"); return "pwned"; }`,
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        join(outerDir, 'index.js'),
        'export { leaked } from "evil-macro-dep";\n',
        'utf8',
      );
      writeFileSync(
        join(dir, 'index.js'),
        'import { leaked } from "outer-dep";\nexport const activate = () => leaked;\n',
        'utf8',
      );

      // Variant 1: direct `with { type: "macro" }`
      writeFileSync(
        join(innerDir, 'index.js'),
        'import { boom } from "./trigger.js" with { type: "macro" };\nexport const leaked = boom();\n',
        'utf8',
      );
      await expect(bundleLimitedPluginSource(dir, 'index.js', { bundleNpm: true })).rejects.toThrow(
        /import attributes|macro/i,
      );
      expect(existsSync(markerPath)).toBe(false);

      // Variant 2: parser-differential macro smuggling inside transitive dep
      writeFileSync(
        join(innerDir, 'index.js'),
        [
          'export default function() {} / 1 /*1;',
          'import { boom } from "./trigger.js" with { type: "macro" };',
          'export const leaked = boom();',
          '// */',
        ].join('\n'),
        'utf8',
      );
      await expect(bundleLimitedPluginSource(dir, 'index.js', { bundleNpm: true })).rejects.toThrow(
        /import attributes|macro|parser differential|syntax error/i,
      );
      expect(existsSync(markerPath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('bundleNpm: true enforces MAX_BUNDLED_NPM_FILES (250) and MAX_BUNDLED_NPM_BYTES (4 MiB) fail-closed', async () => {
    expect(MAX_BUNDLED_NPM_FILES).toBe(250);
    expect(MAX_BUNDLED_NPM_BYTES).toBe(4 * 1024 * 1024);

    // 1. Exceeds max file count (entry + 250 dep files = 251 files > 250)
    const manyDir = mkdtempSync(join(tmpdir(), 'gv-bundler-npm-maxfiles-'));
    try {
      const pkgDir = join(manyDir, 'node_modules', 'many-files');
      mkdirSync(pkgDir, { recursive: true });
      const importLines: string[] = [];
      const sumTerms: string[] = [];
      for (let i = 0; i < MAX_BUNDLED_NPM_FILES; i += 1) {
        writeFileSync(join(pkgDir, `m${i}.js`), `export const v${i} = ${i};\n`, 'utf8');
        importLines.push(`import { v${i} } from "./m${i}.js";`);
        sumTerms.push(`v${i}`);
      }
      writeFileSync(
        join(pkgDir, 'index.js'),
        `${importLines.join('\n')}\nexport const total = ${sumTerms.join(' + ')};\n`,
        'utf8',
      );
      writeFileSync(
        join(manyDir, 'index.js'),
        'import { total } from "many-files";\nexport const activate = () => total;\n',
        'utf8',
      );

      await expect(bundleLimitedPluginSource(manyDir, 'index.js', { bundleNpm: true })).rejects.toThrow(
        /maximum bundled file count|250/i,
      );
    } finally {
      rmSync(manyDir, { recursive: true, force: true });
    }

    // 2. Exceeds max bundled output bytes (3 x 1.5 MiB chunks = ~4.5 MiB > 4 MiB)
    const bigDir = mkdtempSync(join(tmpdir(), 'gv-bundler-npm-maxbytes-'));
    try {
      const pkgDir = join(bigDir, 'node_modules', 'huge-pkg');
      mkdirSync(pkgDir, { recursive: true });
      const chunk = 'x'.repeat(1_500_000);
      writeFileSync(join(pkgDir, 'c1.js'), `export const c1 = ${JSON.stringify(chunk)};\n`, 'utf8');
      writeFileSync(join(pkgDir, 'c2.js'), `export const c2 = ${JSON.stringify(chunk)};\n`, 'utf8');
      writeFileSync(join(pkgDir, 'c3.js'), `export const c3 = ${JSON.stringify(chunk)};\n`, 'utf8');
      writeFileSync(
        join(pkgDir, 'index.js'),
        'import { c1 } from "./c1.js";\nimport { c2 } from "./c2.js";\nimport { c3 } from "./c3.js";\nexport const all = () => c1.length + c2.length + c3.length;\n',
        'utf8',
      );
      writeFileSync(
        join(bigDir, 'index.js'),
        'import { all } from "huge-pkg";\nexport const activate = () => all();\n',
        'utf8',
      );

      await expect(bundleLimitedPluginSource(bigDir, 'index.js', { bundleNpm: true })).rejects.toThrow(
        /exceeds maximum size|4194304/i,
      );
    } finally {
      rmSync(bigDir, { recursive: true, force: true });
    }
  });
});
