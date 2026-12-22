#!/usr/bin/env bun
/**
 * Builds the standalone distributable `@goodvibes/plugin-sdk` package (`dist/index.js`,
 * `dist/index.d.ts`, `package.json`, `README.md`, `LICENSE`) for inclusion in GoodVibes v4
 * release archives (`sdk/` -> `~/.goodvibes/v4/runtime/sdk/`) and as a standalone
 * `goodvibes-plugin-sdk-v4.tgz` GitHub Release asset (npm/bun tarball format).
 *
 * Usage:
 *   bun scripts/build-plugin-sdk.ts --out-dir dist-sdk [--tarball dist-sdk-tar/goodvibes-plugin-sdk-v4.tgz]
 */

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

interface CliArgs {
  readonly outDir: string;
  readonly tarballPath?: string | undefined;
}

function parseCliArgs(argv: readonly string[]): CliArgs {
  let outDir = 'dist-sdk';
  let tarballPath: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--out-dir') {
      outDir = argv[++i] ?? '';
    } else if (arg.startsWith('--out-dir=')) {
      outDir = arg.slice('--out-dir='.length);
    } else if (arg === '--tarball') {
      tarballPath = argv[++i];
    } else if (arg.startsWith('--tarball=')) {
      tarballPath = arg.slice('--tarball='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!outDir.trim()) {
    throw new Error('Missing --out-dir argument');
  }
  return {
    outDir: resolve(outDir),
    ...(tarballPath ? { tarballPath: resolve(tarballPath) } : {}),
  };
}

function runSync(cmd: readonly string[], cwd: string): void {
  const proc = Bun.spawnSync([...cmd], {
    cwd,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  if (proc.exitCode !== 0) {
    throw new Error(`Command failed (exit ${proc.exitCode}): ${cmd.join(' ')}`);
  }
}

const repoRoot = resolve(import.meta.dir, '..');
const args = parseCliArgs(process.argv.slice(2));
const sdkPkgDir = join(repoRoot, 'packages', 'plugin-sdk');
const sdkPkgJson = JSON.parse(readFileSync(join(sdkPkgDir, 'package.json'), 'utf8')) as {
  readonly name: string;
  readonly version: string;
  readonly description?: string | undefined;
};

// 1. Emit strict TypeScript declarations for packages/plugin-sdk
runSync(['bunx', 'tsc', '-b', 'packages/plugin-sdk'], repoRoot);
const dtsPath = join(sdkPkgDir, 'dist', 'index.d.ts');
if (!existsSync(dtsPath)) {
  throw new Error(`Expected TypeScript declaration file missing: ${dtsPath}`);
}

// 2. Stage clean standalone SDK directory
rmSync(args.outDir, { recursive: true, force: true });
const outDistDir = join(args.outDir, 'dist');
mkdirSync(outDistDir, { recursive: true });

// Bundle runtime JS (zero external dependencies)
runSync(
  [
    'bun',
    'build',
    join(sdkPkgDir, 'src', 'index.ts'),
    '--outfile',
    join(outDistDir, 'index.js'),
    '--target',
    'browser',
    '--format',
    'esm',
  ],
  repoRoot,
);
copyFileSync(dtsPath, join(outDistDir, 'index.d.ts'));

const distributablePkgJson = {
  name: sdkPkgJson.name,
  version: sdkPkgJson.version,
  description: sdkPkgJson.description ?? 'Typed SDK and authoring helpers for GoodVibes v4 sandboxed plugins',
  type: 'module',
  license: 'MIT',
  main: './dist/index.js',
  types: './dist/index.d.ts',
  exports: {
    '.': {
      types: './dist/index.d.ts',
      default: './dist/index.js',
    },
  },
  files: ['dist', 'README.md', 'LICENSE'],
};
writeFileSync(join(args.outDir, 'package.json'), `${JSON.stringify(distributablePkgJson, null, 2)}\n`, 'utf8');
writeFileSync(
  join(args.outDir, 'README.md'),
  [
    `# @goodvibes/plugin-sdk (${sdkPkgJson.version})`,
    '',
    'Typed SDK and authoring helpers for GoodVibes v4 sandboxed QuickJS-WASM plugins.',
    '',
    'Installed automatically alongside GoodVibes v4 into `~/.goodvibes/v4/runtime/sdk/` and published directly with each GitHub Release (`goodvibes-plugin-sdk-v4.tgz`).',
    '',
  ].join('\n'),
  'utf8',
);
const licensePath = join(repoRoot, 'LICENSE');
if (existsSync(licensePath)) {
  copyFileSync(licensePath, join(args.outDir, 'LICENSE'));
}

// Verify staged artifacts
if (!existsSync(join(outDistDir, 'index.js')) || !existsSync(join(outDistDir, 'index.d.ts'))) {
  throw new Error('Failed to build @goodvibes/plugin-sdk dist/index.js and dist/index.d.ts');
}

// 3. Optionally package npm/bun-installable .tgz (with standard `package/` root folder)
if (args.tarballPath) {
  mkdirSync(dirname(args.tarballPath), { recursive: true });
  const stageParent = mkdtempSync(join(tmpdir(), 'gv-sdk-pack-'));
  try {
    const pkgRoot = join(stageParent, 'package');
    mkdirSync(join(pkgRoot, 'dist'), { recursive: true });
    copyFileSync(join(args.outDir, 'package.json'), join(pkgRoot, 'package.json'));
    copyFileSync(join(args.outDir, 'README.md'), join(pkgRoot, 'README.md'));
    if (existsSync(join(args.outDir, 'LICENSE'))) {
      copyFileSync(join(args.outDir, 'LICENSE'), join(pkgRoot, 'LICENSE'));
    }
    copyFileSync(join(outDistDir, 'index.js'), join(pkgRoot, 'dist', 'index.js'));
    copyFileSync(join(outDistDir, 'index.d.ts'), join(pkgRoot, 'dist', 'index.d.ts'));
    runSync(['tar', '-czf', args.tarballPath, '-C', stageParent, 'package'], repoRoot);
  } finally {
    rmSync(stageParent, { recursive: true, force: true });
  }
  console.log(`[build-plugin-sdk] Built @goodvibes/plugin-sdk ${sdkPkgJson.version} -> ${args.outDir} & ${args.tarballPath}`);
} else {
  console.log(`[build-plugin-sdk] Built @goodvibes/plugin-sdk ${sdkPkgJson.version} -> ${args.outDir}`);
}
