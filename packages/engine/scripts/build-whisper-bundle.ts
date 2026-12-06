/**
 * build-whisper-bundle.ts, reproducibly build the goodvibes whisper.cpp
 * engine bundle whose pin lives in
 * packages/engine/platform/src/platform/voice/provisioning/manifest.ts (WHISPER_ENGINES).
 *
 * whisper.cpp publishes no official prebuilt binaries, so goodvibes builds
 * them: pinned source tag, static ggml (BUILD_SHARED_LIBS=OFF), portable
 * codegen (GGML_NATIVE=OFF), stripped whisper-cli, packed as
 * goodvibes-whisper-cpp-<version>-<platform>.tar.gz containing
 * `whisper/whisper-cli`.
 *
 * Usage:  bun packages/engine/scripts/build-whisper-bundle.ts [--version 1.8.2] [--out DIR] [--tag voice-runtimes-v1] [--source-sha256 HEX]
 *
 * Hosting convention: ALL voice engine assets live at ONE append-only GitHub
 * release tag (default `voice-runtimes-v1`), each with a `<asset>.sha256`
 * sidecar next to it. Assets there are STABLE: never re-uploaded in place and
 * never renamed (a new build gets a new versioned filename). So the `bundle.url`
 * this script prints is durable, and any script/doc that references an asset
 * must be updated in the SAME commit that would move it. The tarball is
 * byte-reproducible (see the tar/gzip flags below), so a rebuild of identical
 * inputs matches the pinned sha256 and a sideloaded copy installs identically.
 * The compiler is one of those inputs: whisper-cli's bytes follow it, so a
 * rebuild on another toolchain (a newer CI runner image) has another sha256.
 *
 * Output: the bundle tarball, its byte count and sha256, the durable hosted URL,
 * and the ready-to-paste WHISPER_ENGINES entry. Upload the tarball AND a
 * `<name>.sha256` sidecar to the tag, then the url is live. Before it is hosted
 * for a platform, the SAME artifact installs via sideload: drop it at
 * <managedRoot>/engines/whisper.tar.gz and run voice.local.install.
 *
 * Requires: cmake, a C/C++ toolchain, tar, curl, gzip. Bails honestly when missing.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { verifySourceArchive } from './source-archive-pin.ts';
import { sweepStaleTmpDirs } from '../toolchain/src/test-runner/temp.ts';
import { DAEMON_RELEASES_LATEST_URL } from '../platform/src/platform/config/schema-domain-update.ts';

function arg(name: string, fallback: string): string {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1]! : fallback;
}

function platformKey(): string {
  const p = process.platform;
  const a = process.arch;
  if (p === 'linux' && a === 'x64') return 'linux-x64';
  if (p === 'linux' && a === 'arm64') return 'linux-arm64';
  if (p === 'darwin' && a === 'x64') return 'darwin-x64';
  if (p === 'darwin' && a === 'arm64') return 'darwin-arm64';
  throw new Error(`unsupported build platform ${p}/${a}`);
}

async function run(cmd: string[], cwd?: string): Promise<void> {
  // `cwd` is optional on SpawnOptions and exactOptionalPropertyTypes forbids
  // passing it as explicitly undefined.
  const proc = Bun.spawn(cmd, { ...(cwd !== undefined ? { cwd } : {}), stdout: 'inherit', stderr: 'inherit' });
  const code = await proc.exited;
  if (code !== 0) throw new Error(`${cmd.join(' ')} failed (exit ${code})`);
}

/**
 * sha256 of each pinned whisper.cpp source archive, keyed by version. A version
 * with no entry is built only when its digest is given with --source-sha256,
 * so a retagged or tampered upstream archive is never compiled into a shipped binary.
 */
const SOURCE_SHA256: Readonly<Record<string, string>> = {
  // github.com/ggml-org/whisper.cpp/archive/refs/tags/v1.8.2.tar.gz, read from both the archive and codeload hosts.
  '1.8.2': 'bcee25589bb8052d9e155369f6759a05729a2022d2a8085c1aa4345108523077',
};

const version = arg('version', '1.8.2');
const outDir = resolve(arg('out', '.tmp/whisper-bundle'));
// The single append-only release tag that hosts every voice engine asset.
const tag = arg('tag', 'voice-runtimes-v1');
// `owner/name` of the repository the daemon's release feed names, so the voice assets are published where updates look.
const releaseRepo = arg('repo', new URL(DAEMON_RELEASES_LATEST_URL).pathname.split('/').slice(1, 3).join('/'));
const platform = platformKey();

function isGnuTar(bin: string): boolean {
  const probe = Bun.spawnSync([bin, '--version'], { stdout: 'pipe', stderr: 'pipe' });
  if (probe.exitCode !== 0) return false;
  return probe.stdout.toString().includes('GNU tar') || probe.stderr.toString().includes('GNU tar');
}

function resolveGnuTar(): string {
  const candidates = process.platform === 'darwin' ? ['gtar', 'tar'] : ['tar', 'gtar'];
  for (const candidate of candidates) {
    if (Bun.which(candidate) && isGnuTar(candidate)) return candidate;
  }
  const hint = process.platform === 'darwin'
    ? ' Install GNU tar on macOS with `brew install gnu-tar` (provides `gtar`).'
    : ' Install GNU tar (which supports --sort=name, --mtime, --owner, --group, --numeric-owner).';
  console.error(`[build-whisper-bundle] GNU tar is required for reproducible archives, but none was found on PATH.${hint}`);
  process.exit(1);
}

for (const tool of ['cmake', 'curl', 'gzip']) {
  if (!Bun.which(tool)) {
    console.error(`[build-whisper-bundle] '${tool}' is required but not on PATH.`);
    process.exit(1);
  }
}
const gnuTar = resolveGnuTar();

// Not a test (no `afterAll`, not part of the automated suite, this runs
// standalone in the voice-runtime build workflow), but its own `mkdtempSync`
// below leaks the same way a killed test does: a `finally` block does not run
// on a signal kill (a CI job timeout, someone Ctrl-C'ing a stuck cmake build),
// so a previous run's directory is orphaned under the real `os.tmpdir()`
// forever. Sweep stale ones from a prior killed run before creating this
// run's own, same mechanism as packages/engine/scripts/test.ts (age-gated, prefix-scoped,
// never touches a run still actually in flight). Four hours is generous: a
// whisper.cpp build from source is normally minutes, but this threshold only
// needs to exceed the slowest realistic build, not the typical one.
sweepStaleTmpDirs(tmpdir(), 'gv-whisper-build-', 4 * 60 * 60 * 1000);

const work = mkdtempSync(join(tmpdir(), 'gv-whisper-build-'));
try {
  console.log(`[build-whisper-bundle] whisper.cpp v${version} for ${platform}`);
  const srcTar = join(work, 'src.tar.gz');
  // -f makes an HTTP error (a mistyped --version) fail here instead of saving an error page for tar to choke on.
  await run(['curl', '-fsSL', '-o', srcTar, `https://github.com/ggml-org/whisper.cpp/archive/refs/tags/v${version}.tar.gz`]);
  verifySourceArchive(srcTar, `whisper.cpp v${version}`, arg('source-sha256', SOURCE_SHA256[version] ?? ''));
  await run([gnuTar, '-xzf', srcTar, '-C', work]);
  const srcDir = join(work, `whisper.cpp-${version}`);
  if (!existsSync(srcDir)) throw new Error(`source directory missing after extract: ${srcDir}`);

  await run(['cmake', '-B', 'build',
    '-DCMAKE_BUILD_TYPE=Release',
    '-DBUILD_SHARED_LIBS=OFF',   // static ggml/whisper, the bundle is one binary
    '-DGGML_NATIVE=OFF',         // portable codegen, no -march=native
    '-DWHISPER_BUILD_TESTS=OFF',
    '-DWHISPER_BUILD_EXAMPLES=ON',
  ], srcDir);
  await run(['cmake', '--build', 'build', '-j', String(navigator.hardwareConcurrency ?? 4), '--target', 'whisper-cli'], srcDir);

  const binary = join(srcDir, 'build', 'bin', 'whisper-cli');
  if (!existsSync(binary) || statSync(binary).size === 0) throw new Error('whisper-cli did not build');
  if (Bun.which('strip')) await run(['strip', binary]);

  const stage = join(work, 'stage', 'whisper');
  mkdirSync(stage, { recursive: true });
  await run(['cp', binary, join(stage, 'whisper-cli')]);

  mkdirSync(outDir, { recursive: true });
  const bundleName = `goodvibes-whisper-cpp-${version}-${platform}.tar.gz`;
  const bundlePath = join(outDir, bundleName);
  const tarPath = bundlePath.replace(/\.gz$/, '');
  rmSync(bundlePath, { force: true });
  rmSync(tarPath, { force: true });
  // BYTE-REPRODUCIBLE archive: without this the tarball embeds each run's fresh
  // file mtimes + owner/group and gzip stamps its own timestamp, so a rebuild
  // never matches the pinned sha256 and the sideload recovery instruction is
  // un-followable. Normalize entry order, mtimes, and ownership in tar, then
  // gzip with -n (no name/timestamp), a clean rebuild of identical bytes now
  // reproduces the exact same archive sha256.
  await run([gnuTar, '--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner',
    '-cf', tarPath, '-C', join(work, 'stage'), 'whisper']);
  await run(['gzip', '-n', '-f', tarPath]); // writes tarPath + '.gz' === bundlePath

  const bytes = statSync(bundlePath).size;
  const sha256 = createHash('sha256').update(readFileSync(bundlePath)).digest('hex');
  // The .sha256 sidecar that must sit next to the asset at the release tag.
  const sidecarPath = `${bundlePath}.sha256`;
  await Bun.write(sidecarPath, `${sha256}  ${bundleName}\n`);
  const hostedUrl = `https://github.com/${releaseRepo}/releases/download/${tag}/${bundleName}`;
  console.log('');
  console.log(`[build-whisper-bundle] bundle:  ${bundlePath}`);
  console.log(`[build-whisper-bundle] sidecar: ${sidecarPath}`);
  console.log(`[build-whisper-bundle] bytes:   ${bytes}`);
  console.log(`[build-whisper-bundle] sha256:  ${sha256}`);
  console.log(`[build-whisper-bundle] hosted:  ${hostedUrl}`);
  console.log('');
  console.log('WHISPER_ENGINES manifest entry:');
  console.log(JSON.stringify({
    [platform]: {
      version,
      bundle: { url: hostedUrl, bytes, sha256 },
      binaryRelPath: 'whisper/whisper-cli',
    },
  }, null, 2));
  console.log('');
  console.log(`Upload BOTH files to the append-only '${tag}' tag (never re-upload in place / rename):`);
  console.log(`  gh release upload ${tag} ${bundlePath} ${sidecarPath} --repo ${releaseRepo}`);
  console.log(`Sideload (before hosting): cp ${bundleName} <managedRoot>/engines/whisper.tar.gz && run voice.local.install`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
