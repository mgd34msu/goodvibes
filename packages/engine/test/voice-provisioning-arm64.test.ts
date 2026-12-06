// Proves: Managed local voice provisioning pins Piper TTS statically across linux-x64, linux-arm64, and darwin-arm64, pins whisper.cpp STT statically on linux-x64 while reporting actionable manual guidance on unsupported targets, enforces static SHA-256/byte pins fail-closed, blocks tar symlink traversal and symlink-following chmod outside the extraction root, and keeps flake.nix/flake.lock pinned and offline-safe.
// Red when: arm64 platform catalog entries drift, unpinned or 404 whisper bundles are advertised, empty/corrupt SHA-256 pins are accepted, tar extraction follows symlinks or chmods files outside the extract root, unsupported errors drop manual voice.local.* guidance, or flake.nix/flake.lock lose cleanSrc exclusions, OFFLINE_CACHE resolution, or stale-lock recovery.
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { buildLocalEngineEnv } from '../platform/src/platform/voice/providers/local.ts';
import {
  DEFAULT_PIPER_VOICE,
  DEFAULT_WHISPER_MODEL,
  PIPER_ENGINES,
  SUPPORTED_MANAGED_VOICE_PLATFORMS,
  SUPPORTED_WHISPER_VOICE_PLATFORMS,
  VOICE_PLATFORM_CATALOG,
  WHISPER_ENGINES,
  downloadVerifiedFile,
  extractEngineAtomically,
  formatUnsupportedVoicePlatformReason,
  isSupportedManagedVoicePlatform,
  localVoiceRuntimeStatus,
  piperProvisionBytes,
  provisionLocalVoiceRuntime,
  resolveManagedLibraryDirs,
  resolveManagedVoicePaths,
  resolveVoicePlatform,
  type ManagedVoicePlatform,
  type PiperEngineManifest,
  type PiperVoiceManifest,
  type VerifiedDownloadSpec,
  type WhisperEngineManifest,
  type WhisperModelManifest,
} from '../platform/src/platform/voice/provisioning/index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function makeFakeFetch(routes: ReadonlyMap<string, { readonly status?: number; readonly body: Buffer | string }>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const entry = routes.get(url);
    if (!entry) {
      return new Response('not found', { status: 404 });
    }
    const payload = typeof entry.body === 'string' ? Buffer.from(entry.body, 'utf8') : entry.body;
    return new Response(new Uint8Array(payload), {
      status: entry.status ?? 200,
      headers: { 'content-length': String(payload.byteLength) },
    });
  }) as typeof fetch;
}

function packTarGz(stageDir: string, entryName: string, outPath: string): void {
  const proc = Bun.spawnSync(['tar', '-czf', outPath, '-C', stageDir, entryName], { stdout: 'pipe', stderr: 'pipe' });
  if (proc.exitCode !== 0) {
    throw new Error(`tar -czf failed (${proc.exitCode}): ${proc.stderr.toString()}`);
  }
}

describe('managed voice provisioning across linux-x64, linux-arm64, and darwin-arm64', () => {
  test('pins Piper TTS statically on all 3 targets and whisper.cpp STT statically on linux-x64 only', () => {
    expect(SUPPORTED_MANAGED_VOICE_PLATFORMS).toEqual(['linux-x64', 'linux-arm64', 'darwin-arm64']);
    expect(SUPPORTED_WHISPER_VOICE_PLATFORMS).toEqual(['linux-x64']);
    expect(resolveVoicePlatform('linux', 'x64')).toBe('linux-x64');
    expect(resolveVoicePlatform('linux', 'arm64')).toBe('linux-arm64');
    expect(resolveVoicePlatform('darwin', 'arm64')).toBe('darwin-arm64');
    expect(resolveVoicePlatform('darwin', 'x64')).toBe('darwin-x64');
    expect(resolveVoicePlatform('win32', 'x64')).toBeNull();

    expect(isSupportedManagedVoicePlatform('linux-x64')).toBe(true);
    expect(isSupportedManagedVoicePlatform('linux-arm64')).toBe(true);
    expect(isSupportedManagedVoicePlatform('darwin-arm64')).toBe(true);
    expect(isSupportedManagedVoicePlatform('darwin-x64')).toBe(false);
    expect(isSupportedManagedVoicePlatform(null)).toBe(false);

    const expectedPiperFiles: Record<ManagedVoicePlatform, string> = {
      'linux-x64': 'piper_linux_x86_64.tar.gz',
      'linux-arm64': 'piper_linux_aarch64.tar.gz',
      'darwin-arm64': 'piper_macos_aarch64.tar.gz',
    };

    for (const target of SUPPORTED_MANAGED_VOICE_PLATFORMS) {
      const descriptor = VOICE_PLATFORM_CATALOG[target];
      expect(descriptor.id).toBe(target);
      expect(descriptor.platform).toBe(target.startsWith('darwin') ? 'darwin' : 'linux');
      expect(descriptor.arch).toBe(target.endsWith('arm64') ? 'arm64' : 'x64');
      expect(descriptor.managedPiper).toBe(true);
      expect(descriptor.managedWhisper).toBe(target === 'linux-x64');
      if (descriptor.platform === 'darwin') {
        expect(descriptor.libraryPathEnvVar).toBe('DYLD_LIBRARY_PATH');
        expect(descriptor.fallbackLibraryPathEnvVar).toBe('DYLD_FALLBACK_LIBRARY_PATH');
        expect(descriptor.sharedLibraryExtensions).toContain('.dylib');
      } else {
        expect(descriptor.libraryPathEnvVar).toBe('LD_LIBRARY_PATH');
        expect(descriptor.sharedLibraryExtensions).toContain('.so');
      }

      const piper = PIPER_ENGINES[target];
      expect(piper).toBeDefined();
      expect(piper!.archive.url).toContain(expectedPiperFiles[target]);
      expect(piper!.archive.bytes).toBeGreaterThan(0);
      expect(piper!.archive.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(piper!.binaryRelPath).toBe('piper/piper');
      expect(piperProvisionBytes(target)).toBe(
        piper!.archive.bytes + DEFAULT_PIPER_VOICE.onnx.bytes + DEFAULT_PIPER_VOICE.json.bytes,
      );
    }

    // Whisper STT is statically pinned on linux-x64 only; arm64 targets stay unadvertised until pinned tarballs ship.
    const linuxWhisper = WHISPER_ENGINES['linux-x64'];
    expect(linuxWhisper).toBeDefined();
    expect(linuxWhisper!.bundle.url).toContain(`goodvibes-whisper-cpp-${linuxWhisper!.version}-linux-x64.tar.gz`);
    expect(linuxWhisper!.bundle.bytes).toBeGreaterThan(0);
    expect(linuxWhisper!.bundle.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(linuxWhisper!.binaryRelPath).toBe('whisper/whisper-cli');

    expect(WHISPER_ENGINES['linux-arm64']).toBeUndefined();
    expect(WHISPER_ENGINES['darwin-arm64']).toBeUndefined();
    expect(WHISPER_ENGINES['darwin-x64']).toBeUndefined();
    expect(PIPER_ENGINES['darwin-x64']).toBeUndefined();
    expect(piperProvisionBytes('darwin-x64')).toBeNull();
  });

  test('provisions Piper TTS across all 3 targets, provisions Whisper STT on linux-x64, and honestly reports unsupported STT on arm64', async () => {
    const targets: readonly { readonly id: ManagedVoicePlatform; readonly os: NodeJS.Platform; readonly libName: string }[] = [
      { id: 'linux-x64', os: 'linux', libName: 'libonnxruntime.so.1.14.1' },
      { id: 'linux-arm64', os: 'linux', libName: 'libonnxruntime.so.1.14.1' },
      { id: 'darwin-arm64', os: 'darwin', libName: 'libonnxruntime.1.14.1.dylib' },
    ];

    for (const target of targets) {
      const root = makeTempDir(`gv-voice-${target.id}-`);
      const piperTar = Buffer.from(`synthetic-piper-archive-${target.id}`, 'utf8');
      const whisperTar = Buffer.from(`synthetic-whisper-archive-${target.id}`, 'utf8');
      const voiceOnnx = Buffer.from(`onnx-model-${target.id}`, 'utf8');
      const voiceJson = Buffer.from('{"audio":{"sample_rate":22050}}', 'utf8');
      const whisperModel = Buffer.from(`ggml-model-${target.id}`, 'utf8');

      const piperUrl = `https://example.invalid/piper/${target.id}.tar.gz`;
      const whisperUrl = `https://example.invalid/whisper/${target.id}.tar.gz`;
      const onnxUrl = `https://example.invalid/voices/${target.id}.onnx`;
      const jsonUrl = `https://example.invalid/voices/${target.id}.onnx.json`;
      const whisperModelUrl = `https://example.invalid/models/${target.id}.bin`;

      const piperManifest: PiperEngineManifest = {
        version: '2023.11.14-2',
        archive: { url: piperUrl, bytes: piperTar.byteLength, sha256: sha256Hex(piperTar) },
        binaryRelPath: 'piper/piper',
        helperBinaryRelPaths: ['piper/espeak-ng', 'piper/piper_phonemize'],
        libraryRelDirs: ['piper'],
      };
      const whisperManifest: WhisperEngineManifest = {
        version: '1.8.2',
        bundle: { url: whisperUrl, bytes: whisperTar.byteLength, sha256: sha256Hex(whisperTar) },
        binaryRelPath: 'whisper/whisper-cli',
        libraryRelDirs: ['whisper', 'whisper/lib'],
      };
      const voiceManifest: PiperVoiceManifest = {
        id: DEFAULT_PIPER_VOICE.id,
        onnx: { url: onnxUrl, bytes: voiceOnnx.byteLength, sha256: sha256Hex(voiceOnnx) },
        json: { url: jsonUrl, bytes: voiceJson.byteLength, sha256: sha256Hex(voiceJson) },
      };
      const whisperModelManifest: WhisperModelManifest = {
        id: DEFAULT_WHISPER_MODEL.id,
        bin: { url: whisperModelUrl, bytes: whisperModel.byteLength, sha256: sha256Hex(whisperModel) },
      };

      const fetchImpl = makeFakeFetch(new Map<string, { readonly body: Buffer | string }>([
        [piperUrl, { body: piperTar }],
        [whisperUrl, { body: whisperTar }],
        [onnxUrl, { body: voiceOnnx }],
        [jsonUrl, { body: voiceJson }],
        [whisperModelUrl, { body: whisperModel }],
      ]));

      const result = await provisionLocalVoiceRuntime({
        managedRoot: root,
        platform: target.id,
        fetchImpl,
        engineOverride: piperManifest,
        voiceOverride: voiceManifest,
        ...(target.id === 'linux-x64' ? { whisperOverride: whisperManifest, whisperModelOverride: whisperModelManifest } : {}),
        extractArchive: async (archivePath, destDir) => {
          if (archivePath.endsWith('piper.tar.gz')) {
            const piperDir = join(destDir, 'piper');
            mkdirSync(join(piperDir, 'espeak-ng-data'), { recursive: true });
            // Deliberately write non-executable 0o644 files to prove 0o755 normalization.
            writeFileSync(join(piperDir, 'piper'), '#!/bin/sh\necho piper\n', { mode: 0o644 });
            writeFileSync(join(piperDir, 'espeak-ng'), '#!/bin/sh\necho espeak\n', { mode: 0o644 });
            writeFileSync(join(piperDir, target.libName), 'fake-shared-lib', { mode: 0o644 });
          } else {
            const whisperDir = join(destDir, 'whisper');
            mkdirSync(join(whisperDir, 'lib'), { recursive: true });
            writeFileSync(join(whisperDir, 'whisper-cli'), '#!/bin/sh\necho whisper\n', { mode: 0o644 });
            writeFileSync(join(whisperDir, 'lib', target.libName), 'fake-ggml-lib', { mode: 0o644 });
          }
        },
      });

      expect(result.platform).toBe(target.id);
      expect(result.tts.state).toBe('provisioned');

      const paths = resolveManagedVoicePaths(root, target.id);
      expect(result.tts.binaryPath).toBe(paths.piperBinary);

      // Verify 0o755 executable bits were applied to Piper binary, helper binary, and bundled shared libs.
      expect(statSync(paths.piperBinary).mode & 0o777).toBe(0o755);
      expect(statSync(join(dirname(paths.piperBinary), 'espeak-ng')).mode & 0o777).toBe(0o755);
      expect(statSync(join(dirname(paths.piperBinary), target.libName)).mode & 0o777).toBe(0o755);

      const piperLibDirs = resolveManagedLibraryDirs(root, 'piper', target.id);
      expect(piperLibDirs).toEqual([join(root, 'engines', 'piper')]);

      const piperEnv = buildLocalEngineEnv(paths.piperBinary, {
        platform: target.os,
        baseEnv: { LD_LIBRARY_PATH: '/opt/existing', DYLD_LIBRARY_PATH: '/opt/existing' },
      });
      expect(piperEnv['ESPEAK_DATA_PATH']).toBe(join(dirname(paths.piperBinary), 'espeak-ng-data'));
      if (target.os === 'darwin') {
        expect(piperEnv['DYLD_LIBRARY_PATH']).toBe(`${dirname(paths.piperBinary)}:/opt/existing`);
        expect(piperEnv['DYLD_FALLBACK_LIBRARY_PATH']).toBe(dirname(paths.piperBinary));
      } else {
        expect(piperEnv['LD_LIBRARY_PATH']).toBe(`${dirname(paths.piperBinary)}:/opt/existing`);
      }

      if (target.id === 'linux-x64') {
        expect(result.stt.state).toBe('provisioned');
        expect(result.stt.binaryPath).toBe(paths.whisperBinary);
        expect(statSync(paths.whisperBinary).mode & 0o777).toBe(0o755);
        expect(statSync(join(dirname(paths.whisperBinary), 'lib', target.libName)).mode & 0o777).toBe(0o755);
        expect(resolveManagedLibraryDirs(root, 'whisper-cpp', target.id)).toEqual([
          join(root, 'engines', 'whisper'),
          join(root, 'engines', 'whisper', 'lib'),
        ]);
        const whisperEnv = buildLocalEngineEnv(paths.whisperBinary, { platform: target.os, baseEnv: {} });
        expect(whisperEnv['LD_LIBRARY_PATH']).toBe(`${dirname(paths.whisperBinary)}:${join(dirname(paths.whisperBinary), 'lib')}`);
      } else {
        // Honest unsupported-platform STT on arm64 targets with actionable manual guidance.
        expect(result.stt.state).toBe('unsupported-platform');
        expect(result.stt.reason).toContain(target.id);
        expect(result.stt.reason).toContain('voice.local.sttEngine');
        expect(result.stt.reason).toContain('voice.local.sttBinary');
        expect(result.stt.reason).toContain('voice.local.sttModelPath');
        expect(result.stt.reason).toContain('linux-x64');

        const status = localVoiceRuntimeStatus({ managedRoot: root, platform: target.id });
        expect(status.stt.supported).toBe(false);
        expect(status.stt.state).toBe('unsupported-platform');
        expect(status.stt.reason).toContain('voice.local.sttBinary');
        expect(status.stt.reason).toContain('voice.local.sttModelPath');
      }
    }
  });

  test('fails closed on empty/unpinned SHA-256, non-positive byte pin, or tampered bytes without keeping artifacts', async () => {
    const root = makeTempDir('gv-voice-pin-fail-');
    const url = 'https://example.invalid/whisper.tar.gz';
    const payload = Buffer.from('archive-payload-bytes', 'utf8');
    let fetchCalls = 0;
    const countingFetch = (async () => {
      fetchCalls++;
      return new Response(new Uint8Array(payload), {
        status: 200,
        headers: { 'content-length': String(payload.byteLength) },
      });
    }) as unknown as typeof fetch;

    // 1. Empty sha256 pin must fail closed before touching the network.
    const emptyShaDest = join(root, 'empty-sha.tar.gz');
    const emptyShaSpec: VerifiedDownloadSpec = { url, bytes: payload.byteLength, sha256: '' };
    const emptyShaResult = await downloadVerifiedFile({ spec: emptyShaSpec, destPath: emptyShaDest, fetchImpl: countingFetch });
    expect(emptyShaResult.ok).toBe(false);
    if (!emptyShaResult.ok) expect(emptyShaResult.reason).toBe('checksum-mismatch');
    expect(fetchCalls).toBe(0);
    expect(existsSync(emptyShaDest)).toBe(false);

    // 2. Malformed sha256 pin must fail closed before touching the network.
    const badShaDest = join(root, 'bad-sha.tar.gz');
    const badShaResult = await downloadVerifiedFile({
      spec: { url, bytes: payload.byteLength, sha256: 'not-a-valid-sha256-digest' },
      destPath: badShaDest,
      fetchImpl: countingFetch,
    });
    expect(badShaResult.ok).toBe(false);
    if (!badShaResult.ok) expect(badShaResult.reason).toBe('checksum-mismatch');
    expect(fetchCalls).toBe(0);
    expect(existsSync(badShaDest)).toBe(false);

    // 3. Zero byte pin must fail closed before touching the network.
    const zeroBytesDest = join(root, 'zero-bytes.tar.gz');
    const zeroBytesResult = await downloadVerifiedFile({
      spec: { url, bytes: 0, sha256: sha256Hex(payload) },
      destPath: zeroBytesDest,
      fetchImpl: countingFetch,
    });
    expect(zeroBytesResult.ok).toBe(false);
    if (!zeroBytesResult.ok) expect(zeroBytesResult.reason).toBe('size-mismatch');
    expect(fetchCalls).toBe(0);
    expect(existsSync(zeroBytesDest)).toBe(false);

    // 4. Tampered bytes with matching size must fail checksum verification and leave no file.
    const tamperedDest = join(root, 'tampered.tar.gz');
    const expectedGoodHash = sha256Hex('DIFFERENT-SAME-LENGTH');
    const tamperedResult = await downloadVerifiedFile({
      spec: { url, bytes: payload.byteLength, sha256: expectedGoodHash },
      destPath: tamperedDest,
      fetchImpl: countingFetch,
    });
    expect(tamperedResult.ok).toBe(false);
    if (!tamperedResult.ok) expect(tamperedResult.reason).toBe('checksum-mismatch');
    expect(fetchCalls).toBe(1);
    expect(existsSync(tamperedDest)).toBe(false);
  });

  test('extractEngineAtomically blocks symlink binaries and escaping directory symlinks without chmodding targets outside extraction root', async () => {
    const workspace = makeTempDir('gv-voice-symlink-');
    const enginesDir = join(workspace, 'engines');
    mkdirSync(enginesDir, { recursive: true });

    // Create a sensitive file outside the extraction root with strict 0o600 permissions.
    const outsideDir = join(workspace, 'outside');
    mkdirSync(outsideDir, { recursive: true });
    const outsideSecret = join(outsideDir, 'secret');
    writeFileSync(outsideSecret, 'do-not-chmod-me\n', { mode: 0o600 });
    expect(statSync(outsideSecret).mode & 0o777).toBe(0o600);

    // Case 1: Crafted tarball whose binary `piper/piper` is an absolute symlink -> outsideSecret.
    const stage1 = join(workspace, 'stage-symlink-binary');
    mkdirSync(join(stage1, 'piper'), { recursive: true });
    symlinkSync(outsideSecret, join(stage1, 'piper', 'piper'));
    const tar1 = join(workspace, 'evil-symlink-binary.tar.gz');
    packTarGz(stage1, 'piper', tar1);

    await expect(extractEngineAtomically(enginesDir, tar1, 'piper/piper')).rejects.toThrow(/symlink/i);
    // Crucial: chmodSync(0o755) must NEVER have followed the symlink to outsideSecret.
    expect(statSync(outsideSecret).mode & 0o777).toBe(0o600);
    expect(existsSync(join(enginesDir, 'piper'))).toBe(false);

    // Case 2: Crafted tarball containing a relative escaping directory symlink `piper/lib -> ../../../outside`.
    const stage2 = join(workspace, 'stage-escaping-dir');
    mkdirSync(join(stage2, 'piper'), { recursive: true });
    writeFileSync(join(stage2, 'piper', 'piper'), '#!/bin/sh\necho ok\n', { mode: 0o644 });
    symlinkSync('../../../outside', join(stage2, 'piper', 'lib'));
    const tar2 = join(workspace, 'evil-escaping-dir.tar.gz');
    packTarGz(stage2, 'piper', tar2);

    await expect(extractEngineAtomically(enginesDir, tar2, 'piper/piper')).rejects.toThrow(/symlink|escap/i);
    expect(statSync(outsideSecret).mode & 0o777).toBe(0o600);
    expect(existsSync(join(enginesDir, 'piper'))).toBe(false);

    // Case 3: Intra-tree symlink used as the main binary (`piper/piper -> espeak-ng`) is rejected without chmodding target.
    const stage3 = join(workspace, 'stage-intratree-symlink-binary');
    mkdirSync(join(stage3, 'piper'), { recursive: true });
    writeFileSync(join(stage3, 'piper', 'espeak-ng'), '#!/bin/sh\necho helper\n', { mode: 0o600 });
    symlinkSync('espeak-ng', join(stage3, 'piper', 'piper'));
    const tar3 = join(workspace, 'evil-intratree-binary.tar.gz');
    packTarGz(stage3, 'piper', tar3);

    await expect(extractEngineAtomically(enginesDir, tar3, 'piper/piper')).rejects.toThrow(/regular file/i);
    expect(existsSync(join(enginesDir, 'piper'))).toBe(false);

    // Control: Legitimate tarball with a regular binary + safe relative intra-tree shared-lib symlink succeeds cleanly.
    const stageGood = join(workspace, 'stage-good');
    mkdirSync(join(stageGood, 'piper'), { recursive: true });
    writeFileSync(join(stageGood, 'piper', 'piper'), '#!/bin/sh\necho piper\n', { mode: 0o644 });
    writeFileSync(join(stageGood, 'piper', 'libonnxruntime.so.1.14.1'), 'shared-lib-bytes', { mode: 0o644 });
    symlinkSync('libonnxruntime.so.1.14.1', join(stageGood, 'piper', 'libonnxruntime.so'));
    const tarGood = join(workspace, 'good-piper.tar.gz');
    packTarGz(stageGood, 'piper', tarGood);

    await extractEngineAtomically(enginesDir, tarGood, 'piper/piper');
    expect(statSync(join(enginesDir, 'piper', 'piper')).mode & 0o777).toBe(0o755);
    expect(statSync(join(enginesDir, 'piper', 'libonnxruntime.so.1.14.1')).mode & 0o777).toBe(0o755);
  });

  test('reports actionable unsupported-platform messages accurately per engine on win32-x64, darwin-x64, and arm64', async () => {
    const root = makeTempDir('gv-voice-unsupported-');

    const winStatus = localVoiceRuntimeStatus({
      managedRoot: root,
      target: { platform: 'win32', arch: 'x64' },
    });
    expect(winStatus.platform).toBeNull();
    expect(winStatus.state).toBe('unsupported-platform');
    expect(winStatus.offerBytes).toBeNull();
    expect(winStatus.stt.supported).toBe(false);
    expect(winStatus.stt.state).toBe('unsupported-platform');

    const winProvision = await provisionLocalVoiceRuntime({
      managedRoot: root,
      target: { platform: 'win32', arch: 'x64' },
    });
    expect(winProvision.platform).toBeNull();
    expect(winProvision.tts.state).toBe('unsupported-platform');
    expect(winProvision.stt.state).toBe('unsupported-platform');

    for (const reason of [winStatus.tts.reason, winProvision.tts.reason]) {
      expect(reason).toBeDefined();
      expect(reason).toContain('win32-x64');
      expect(reason).toContain('linux-x64');
      expect(reason).toContain('linux-arm64');
      expect(reason).toContain('darwin-arm64');
      expect(reason).toContain('voice.local.ttsBinary');
    }
    for (const reason of [winStatus.stt.reason, winProvision.stt.reason]) {
      expect(reason).toBeDefined();
      expect(reason).toContain('win32-x64');
      expect(reason).toContain('linux-x64');
      expect(reason).toContain('voice.local.sttEngine');
      expect(reason).toContain('voice.local.sttBinary');
      expect(reason).toContain('voice.local.sttModelPath');
    }

    const darwinX64Provision = await provisionLocalVoiceRuntime({
      managedRoot: root,
      target: { platform: 'darwin', arch: 'x64' },
    });
    expect(darwinX64Provision.platform).toBe('darwin-x64');
    expect(darwinX64Provision.tts.state).toBe('unsupported-platform');
    expect(darwinX64Provision.stt.state).toBe('unsupported-platform');
    expect(darwinX64Provision.tts.reason).toContain('darwin-x64');
    expect(darwinX64Provision.stt.reason).toContain('darwin-x64');
    expect(formatUnsupportedVoicePlatformReason('piper', 'win32-x64')).toContain('voice.local.ttsBinary');
    expect(formatUnsupportedVoicePlatformReason('whisper-cpp', 'linux-arm64')).toContain('voice.local.sttBinary');
    expect(formatUnsupportedVoicePlatformReason('whisper-cpp', 'darwin-arm64')).toContain('voice.local.sttModelPath');
  });
});

describe('Nix flake.lock pinning and offline-safe flake.nix', () => {
  interface FlakeLockNode {
    readonly inputs?: Record<string, string>;
    readonly locked?: {
      readonly lastModified: number;
      readonly narHash: string;
      readonly owner: string;
      readonly repo: string;
      readonly rev: string;
      readonly type: string;
    };
    readonly original?: {
      readonly owner: string;
      readonly repo: string;
      readonly ref?: string;
      readonly type: string;
    };
  }
  interface FlakeLockDocument {
    readonly version: number;
    readonly root: string;
    readonly nodes: Record<string, FlakeLockNode>;
  }

  const repoRoot = resolve(import.meta.dir, '..', '..', '..');

  test('flake.lock matches Nix lockfile v7 schema with real pinned revs and SRI narHashes', () => {
    const lockPath = join(repoRoot, 'flake.lock');
    expect(existsSync(lockPath)).toBe(true);
    const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as FlakeLockDocument;

    expect(lock.version).toBe(7);
    expect(lock.root).toBe('root');
    expect(lock.nodes['root']?.inputs).toEqual({
      'flake-utils': 'flake-utils',
      nixpkgs: 'nixpkgs',
    });
    expect(lock.nodes['flake-utils']?.inputs).toEqual({ systems: 'systems' });

    const expectedGithubNodes: readonly { readonly key: string; readonly owner: string; readonly repo: string }[] = [
      { key: 'nixpkgs', owner: 'NixOS', repo: 'nixpkgs' },
      { key: 'flake-utils', owner: 'numtide', repo: 'flake-utils' },
      { key: 'systems', owner: 'nix-systems', repo: 'default' },
    ];
    for (const expected of expectedGithubNodes) {
      const node = lock.nodes[expected.key];
      expect(node).toBeDefined();
      expect(node?.locked?.type).toBe('github');
      expect(node?.locked?.owner).toBe(expected.owner);
      expect(node?.locked?.repo).toBe(expected.repo);
      expect(node?.locked?.rev).toMatch(/^[a-f0-9]{40}$/);
      expect(node?.locked?.narHash).toMatch(/^sha256-[A-Za-z0-9+/]{43}=$/);
      expect(typeof node?.locked?.lastModified).toBe('number');
      expect(node!.locked!.lastModified).toBeGreaterThan(1_700_000_000);
      expect(node?.original?.owner).toBe(expected.owner);
      expect(node?.original?.repo).toBe(expected.repo);
    }
  });

  test('flake.nix excludes local build/test artifacts, resolves OFFLINE_CACHE before cd, recovers stale locks, and passes bash -n', () => {
    const flakePath = join(repoRoot, 'flake.nix');
    const pkgJsonPath = join(repoRoot, 'package.json');
    expect(existsSync(flakePath)).toBe(true);
    const flake = readFileSync(flakePath, 'utf8');
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { version: string };

    expect(flake).toContain('nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";');
    expect(flake).toContain('flake-utils.url = "github:numtide/flake-utils";');
    expect(flake).toContain('builtins.fromJSON (builtins.readFile ./package.json)');
    expect(pkg.version.length).toBeGreaterThan(0);

    // cleanSrc excludes local caches, node_modules, and temp/platform state.
    expect(flake).toContain('cleanSourceWith');
    for (const excluded of ['".git"', '".goodvibes"', '".tmp"', '".test-tmp"', '".plat"', '"node_modules"']) {
      expect(flake).toContain(excluded);
    }

    // Offline-safe build & runtime guarantees + FOD documentation.
    expect(flake).toContain('bunDeps');
    expect(flake).toContain('outputHashMode = "recursive"');
    expect(flake).toContain('outputHashAlgo = "sha256"');
    expect(flake).toContain('GOODVIBES_OFFLINE_CACHE');
    expect(flake).toContain('GOODVIBES_ALLOW_RUNTIME_INSTALL');

    // Extract launch.sh, verify OFFLINE_CACHE absolute resolution precedes cd "$TMP_DIR", fail-closed offline flags are set, stale-lock recovery exists, and syntax passes bash -n.
    const startMarker = "<<'LAUNCHER'\n";
    const startIdx = flake.indexOf(startMarker);
    expect(startIdx).toBeGreaterThan(0);
    const endIdx = flake.indexOf('\nLAUNCHER', startIdx + startMarker.length);
    expect(endIdx).toBeGreaterThan(startIdx);
    const launchScript = flake
      .slice(startIdx + startMarker.length, endIdx)
      .replaceAll("''$", '$')
      .replaceAll('@OUT@', '/nix/store/fake-goodvibes')
      .replaceAll('@BUN@', '/nix/store/fake-bun')
      .replaceAll('@VERSION@', pkg.version);

    expect(launchScript).not.toContain('--offline');
    expect(launchScript).toContain('--cache-dir="$OFFLINE_CACHE"');
    expect(launchScript).toContain('--registry=http://127.0.0.1:1');
    expect(launchScript).toContain('HTTP_PROXY="http://127.0.0.1:1"');
    expect(launchScript).toContain('HTTPS_PROXY="http://127.0.0.1:1"');
    expect(launchScript).toContain('ALL_PROXY="http://127.0.0.1:1"');
    expect(launchScript).toContain('NO_PROXY=""');

    const resolveIdx = launchScript.indexOf('OFFLINE_CACHE="$(cd "$OFFLINE_CACHE" && pwd)"');
    const cdTmpIdx = launchScript.indexOf('cd "$TMP_DIR"');
    expect(resolveIdx).toBeGreaterThan(0);
    expect(cdTmpIdx).toBeGreaterThan(resolveIdx);

    expect(launchScript).toContain('$LOCK_DIR/pid');
    expect(launchScript).toContain('! kill -0 "$LOCK_PID"');

    const syntaxCheck = Bun.spawnSync(['bash', '-n'], {
      stdin: new TextEncoder().encode(launchScript),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(syntaxCheck.exitCode).toBe(0);

    // Supported Nix target systems matching pinned pkgs.bun (Linux x86_64/aarch64 + Apple Silicon macOS).
    for (const system of ['x86_64-linux', 'aarch64-linux', 'aarch64-darwin']) {
      expect(flake).toContain(`"${system}"`);
    }
    expect(flake).toContain('doInstallCheck = true;');
    expect(flake).toContain('installCheckPhase');
  });
});
