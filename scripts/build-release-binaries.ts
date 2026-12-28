#!/usr/bin/env bun
/**
 * Canonical single-file binary compiler for GoodVibes v4 releases (`goodvibes`,
 * `goodvibes-agent`, `goodvibes-daemon`).
 *
 * Compiles every entrypoint with `--root .` alongside ALL runtime Worker
 * entrypoints so QuickJS-WASM plugins, QuickJS-WASM codemode, the SQLite
 * off-thread WAL read worker, the deletion of old decisions, the check of long scripts for what is
 * never run, the reader of Claude Code's stored conversations, the readers of attached Office files and pictures, the
 * usage history, the reader of browser histories, the copies of databases for a backup, the look at who
 * holds a connection, the watch over what programs start on macOS, the reader of checkout pages, the changes to files,
 * the preparation of long scripts, the search in the code index and the builds of it, and the watch over a
 * start all run inside real OS Worker threads in compiled binaries — and
 * verifies every compiled executable actually embeds:
 *   1. QuickJS WASM (`emscripten-module-*.wasm` + `\x00asm\x01\x00\x00\x00` magic header)
 *   2. All these Worker scripts under `/$bunfs/root/...`
 *   3. The target OS/arch `@ast-grep/napi` native `.node` binding
 *
 * Usage:
 *   bun scripts/build-release-binaries.ts [--out-dir stage] [--target bun-linux-x64] [--bin-ext ""] [--only goodvibes-daemon]
 */

import { chmodSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const COMPILED_WORKER_ENTRYPOINTS = [
  'packages/tools-core/src/plugins/plugin-worker-entry.ts',
  'packages/tools-core/src/codemode/sandbox-worker.ts',
  'packages/tools-core/src/codemode/transpile-worker-entry.ts',
  'packages/tools-core/src/change-worker-entry.ts',
  'packages/tools-core/src/repl/prepare-worker-entry.ts',
  'packages/tools-core/src/code-index/index-search-worker-entry.ts',
  'packages/tools-core/src/code-index/index-build-worker-entry.ts',
  'packages/kernel/src/sqlite-read-worker-entry.ts',
  'packages/judgment/src/log/forget-worker-entry.ts',
  'packages/policy/src/never-run-worker-entry.ts',
  'packages/driver-claude-code/src/history-worker-entry.ts',
  'packages/documents/src/office-text-worker-entry.ts',
  'packages/documents/src/media-worker-entry.ts',
  'packages/usage-history/src/usage-worker-entry.ts',
  'packages/browser-history/src/history-worker-entry.ts',
  'packages/secrets/src/backup-database-worker-entry.ts',
  'packages/sandbox/src/holder-worker-entry.ts',
  'packages/sandbox/src/fork-worker-entry.ts',
  'packages/sandbox/src/join-worker-entry.ts',
  'modules/mod-payments/src/page-worker-entry.ts',
  'apps/daemon/src/start-watch-worker-entry.ts',
] as const;

export const EXPECTED_BUNDLED_WORKER_PATHS = [
  'packages/tools-core/src/plugins/plugin-worker-entry.js',
  'packages/tools-core/src/codemode/sandbox-worker.js',
  'packages/tools-core/src/codemode/transpile-worker-entry.js',
  'packages/tools-core/src/change-worker-entry.js',
  'packages/tools-core/src/repl/prepare-worker-entry.js',
  'packages/tools-core/src/code-index/index-search-worker-entry.js',
  'packages/tools-core/src/code-index/index-build-worker-entry.js',
  'packages/kernel/src/sqlite-read-worker-entry.js',
  'packages/judgment/src/log/forget-worker-entry.js',
  'packages/policy/src/never-run-worker-entry.js',
  'packages/driver-claude-code/src/history-worker-entry.js',
  'packages/documents/src/office-text-worker-entry.js',
  'packages/documents/src/media-worker-entry.js',
  'packages/usage-history/src/usage-worker-entry.js',
  'packages/browser-history/src/history-worker-entry.js',
  'packages/secrets/src/backup-database-worker-entry.js',
  'packages/sandbox/src/holder-worker-entry.js',
  'packages/sandbox/src/fork-worker-entry.js',
  'packages/sandbox/src/join-worker-entry.js',
  'modules/mod-payments/src/page-worker-entry.js',
  'apps/daemon/src/start-watch-worker-entry.js',
] as const;

interface BinarySpec {
  readonly name: 'goodvibes' | 'goodvibes-agent' | 'goodvibes-daemon';
  readonly entry: string;
}

export const BINARY_SPECS: readonly BinarySpec[] = [
  { name: 'goodvibes', entry: 'apps/cli/src/index.ts' },
  { name: 'goodvibes-agent', entry: 'apps/cli/src/agent-alias.ts' },
  { name: 'goodvibes-daemon', entry: 'apps/daemon/src/index.ts' },
];

const WASM_MAGIC_HEADER = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

interface TargetInfo {
  readonly os: 'linux' | 'darwin';
  readonly arch: 'x64' | 'arm64';
  readonly bunTarget?: string | undefined;
}

function parseTargetInfo(bunTarget?: string): TargetInfo {
  if (!bunTarget) {
    const os = process.platform === 'darwin' ? 'darwin' : 'linux';
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    return { os, arch };
  }
  const match = /^bun-(linux|darwin)-(x64|arm64)(?:-[a-z0-9]+)*$/i.exec(bunTarget.trim());
  if (!match) {
    throw new Error(`Unsupported release target "${bunTarget}". Expected bun-(linux|darwin)-(x64|arm64).`);
  }
  return {
    os: match[1]!.toLowerCase() as 'linux' | 'darwin',
    arch: match[2]!.toLowerCase() as 'x64' | 'arm64',
    bunTarget: bunTarget.trim(),
  };
}

function parseCliArgs(argv: readonly string[]): {
  readonly outDir: string;
  readonly target?: string | undefined;
  readonly binExt: string;
  readonly only?: ReadonlySet<string> | undefined;
} {
  let outDir = 'stage';
  let target: string | undefined;
  let binExt = '';
  let only: Set<string> | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--out-dir') {
      outDir = argv[++i] ?? '';
    } else if (arg.startsWith('--out-dir=')) {
      outDir = arg.slice('--out-dir='.length);
    } else if (arg === '--target') {
      target = argv[++i];
    } else if (arg.startsWith('--target=')) {
      target = arg.slice('--target='.length);
    } else if (arg === '--bin-ext') {
      binExt = argv[++i] ?? '';
    } else if (arg.startsWith('--bin-ext=')) {
      binExt = arg.slice('--bin-ext='.length);
    } else if (arg === '--only') {
      const raw = argv[++i] ?? '';
      only = new Set(raw.split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg.startsWith('--only=')) {
      const raw = arg.slice('--only='.length);
      only = new Set(raw.split(',').map((s) => s.trim()).filter(Boolean));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!outDir.trim()) {
    throw new Error('--out-dir must be non-empty.');
  }
  return { outDir, target, binExt, only };
}

export function verifyCompiledBinaryAssets(binaryPath: string, target: TargetInfo): void {
  const buf = readFileSync(binaryPath);
  const failures: string[] = [];

  if (!buf.includes(WASM_MAGIC_HEADER)) {
    failures.push('missing embedded WebAssembly binary (\\x00asm\\x01\\x00\\x00\\x00 magic header not found)');
  }
  if (!buf.includes(Buffer.from('emscripten-module-', 'utf8')) || !buf.includes(Buffer.from('.wasm', 'utf8'))) {
    failures.push('missing embedded QuickJS WASM asset reference (emscripten-module-*.wasm)');
  }

  for (const workerPath of EXPECTED_BUNDLED_WORKER_PATHS) {
    if (!buf.includes(Buffer.from(workerPath, 'utf8'))) {
      failures.push(`missing bundled Worker entrypoint: ${workerPath}`);
    }
  }

  const astGrepPrefix = `/$bunfs/root/ast-grep-napi.${target.os}-${target.arch}`;
  const astGrepUniversal = target.os === 'darwin' ? '/$bunfs/root/ast-grep-napi.darwin-universal' : '';
  const hasAstGrep =
    buf.includes(Buffer.from(astGrepPrefix, 'utf8'))
    || (astGrepUniversal.length > 0 && buf.includes(Buffer.from(astGrepUniversal, 'utf8')));
  if (!hasAstGrep) {
    failures.push(
      `missing embedded @ast-grep/napi native binding (${astGrepPrefix}*.node). `
      + `For cross-compilation, run: bun install --frozen-lockfile --os=${target.os} --cpu=${target.arch}`,
    );
  }

  if (failures.length > 0) {
    throw new Error(
      `Compiled binary asset verification failed for "${binaryPath}" (${target.os}-${target.arch}):\n`
      + failures.map((f) => `  - ${f}`).join('\n'),
    );
  }
}

function main(): void {
  const args = parseCliArgs(process.argv.slice(2));
  const target = parseTargetInfo(args.target);
  const repoRoot = resolve(import.meta.dir, '..');
  const outDirAbs = resolve(repoRoot, args.outDir);
  mkdirSync(outDirAbs, { recursive: true });

  const specs = args.only
    ? BINARY_SPECS.filter((s) => args.only!.has(s.name))
    : BINARY_SPECS;

  if (specs.length === 0) {
    throw new Error('No matching binaries selected via --only.');
  }

  for (const spec of specs) {
    const outPath = join(outDirAbs, `${spec.name}${args.binExt}`);
    const cmd: string[] = [
      process.execPath,
      'build',
      '--compile',
      // A compiled program would otherwise read the `.env` of whatever folder it is started in, and run what its `bunfig.toml` names.
      '--no-compile-autoload-dotenv',
      '--no-compile-autoload-bunfig',
      '--root',
      '.',
      ...(target.bunTarget ? [`--target=${target.bunTarget}`] : []),
      spec.entry,
      ...COMPILED_WORKER_ENTRYPOINTS,
      '--outfile',
      outPath,
    ];
    console.log(`[build-release-binaries] Compiling ${spec.name} (${target.os}-${target.arch}) -> ${outPath}`);
    const proc = Bun.spawnSync(cmd, {
      cwd: repoRoot,
      stdout: 'inherit',
      stderr: 'inherit',
    });
    if (proc.exitCode !== 0) {
      throw new Error(`bun build --compile failed for ${spec.name} (exit=${proc.exitCode})`);
    }
    chmodSync(outPath, 0o755);
    verifyCompiledBinaryAssets(outPath, target);
    console.log(`[build-release-binaries] Verified embedded QuickJS WASM, ${EXPECTED_BUNDLED_WORKER_PATHS.length} Workers, and @ast-grep/napi in ${spec.name}.`);
  }
}

if (import.meta.main) {
  main();
}
