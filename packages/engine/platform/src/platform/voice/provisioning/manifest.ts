/**
 * manifest.ts, the PINNED local-voice runtime manifest: exact versions, URLs,
 * byte sizes, and sha256 checksums for the managed engines + default models the
 * provisioner installs.
 *
 * Nothing here is fetched without a matching checksum, so a mirror swap or a
 * corrupted asset is refused rather than run. Adding a platform means pinning
 * its build here (verified against the real asset); a platform with no pinned,
 * verified build reports `unsupported` honestly instead of downloading blind.
 *
 * TTS, Piper (MIT). The official release tarball bundles the piper binary, its
 * shared libs, AND espeak-ng-data, so one archive provisions the whole engine.
 * Default voice: en_US-lessac-medium, a widely-used, well-regarded medium
 * en_US voice (good quality/size balance at ~63 MB) from rhasspy/piper-voices.
 *
 * STT, whisper.cpp (MIT). whisper.cpp publishes NO official prebuilt binary for
 * Linux/macOS in its GitHub releases (only source), and this provisioner never
 * compiles on the user's machine, so goodvibes builds the bundle reproducibly
 * and HOSTS it at the append-only `voice-runtimes-v1` release tag (with a
 * .sha256 sidecar). linux-x64 is hosted today; other platforms report
 * `unsupported` honestly until their bundle is uploaded to that same tag. The
 * default model is ggml-base.en, pinned to an immutable Hugging Face revision.
 */
import type { VerifiedDownloadSpec } from './download-verified.js';
import { voiceRuntimesAsset } from './runtime-origins.js';

export type VoicePlatform = 'linux-x64' | 'linux-arm64' | 'darwin-x64' | 'darwin-arm64';

/**
 * Platforms with managed local voice runtime provisioning.
 * Piper TTS is statically pinned on all three targets; whisper.cpp STT is
 * statically pinned on `linux-x64` (see {@link VOICE_PLATFORM_CATALOG}).
 */
export type ManagedVoicePlatform = 'linux-x64' | 'linux-arm64' | 'darwin-arm64';

export type VoiceTargetPlatform = 'linux' | 'darwin';
export type VoiceTargetArch = 'x64' | 'arm64';

/** Ordered list of managed Piper TTS targets supported by the provisioner. */
export const SUPPORTED_MANAGED_VOICE_PLATFORMS: readonly ManagedVoicePlatform[] = [
  'linux-x64',
  'linux-arm64',
  'darwin-arm64',
];

/** Ordered list of managed whisper.cpp STT targets with statically pinned bundles. */
export const SUPPORTED_WHISPER_VOICE_PLATFORMS: readonly ManagedVoicePlatform[] = [
  'linux-x64',
];

/** Platform/architecture metadata for dynamic library lookup, binary layout, and per-engine support. */
export interface VoicePlatformDescriptor {
  readonly id: ManagedVoicePlatform;
  readonly platform: VoiceTargetPlatform;
  readonly arch: VoiceTargetArch;
  readonly libraryPathEnvVar: 'LD_LIBRARY_PATH' | 'DYLD_LIBRARY_PATH';
  readonly fallbackLibraryPathEnvVar?: 'DYLD_FALLBACK_LIBRARY_PATH' | undefined;
  readonly sharedLibraryExtensions: readonly string[];
  /** Whether a statically pinned managed Piper TTS tarball is available for this target. */
  readonly managedPiper: boolean;
  /** Whether a statically pinned managed whisper.cpp STT bundle is available for this target. */
  readonly managedWhisper: boolean;
}

/** Catalog mapping each managed target to its OS, CPU arch, loader search variable, and per-engine support. */
export const VOICE_PLATFORM_CATALOG: Readonly<Record<ManagedVoicePlatform, VoicePlatformDescriptor>> = {
  'linux-x64': {
    id: 'linux-x64',
    platform: 'linux',
    arch: 'x64',
    libraryPathEnvVar: 'LD_LIBRARY_PATH',
    sharedLibraryExtensions: ['.so'],
    managedPiper: true,
    managedWhisper: true,
  },
  'linux-arm64': {
    id: 'linux-arm64',
    platform: 'linux',
    arch: 'arm64',
    libraryPathEnvVar: 'LD_LIBRARY_PATH',
    sharedLibraryExtensions: ['.so'],
    managedPiper: true,
    managedWhisper: false,
  },
  'darwin-arm64': {
    id: 'darwin-arm64',
    platform: 'darwin',
    arch: 'arm64',
    libraryPathEnvVar: 'DYLD_LIBRARY_PATH',
    fallbackLibraryPathEnvVar: 'DYLD_FALLBACK_LIBRARY_PATH',
    sharedLibraryExtensions: ['.dylib'],
    managedPiper: true,
    managedWhisper: false,
  },
};

/** Resolve an OS platform + CPU architecture pair into a known voice platform key. */
export function resolveVoicePlatform(
  platform: string = process.platform,
  arch: string = process.arch,
): VoicePlatform | null {
  if (platform === 'linux' && arch === 'x64') return 'linux-x64';
  if (platform === 'linux' && arch === 'arm64') return 'linux-arm64';
  if (platform === 'darwin' && arch === 'x64') return 'darwin-x64';
  if (platform === 'darwin' && arch === 'arm64') return 'darwin-arm64';
  return null;
}

export function currentVoicePlatform(): VoicePlatform | null {
  return resolveVoicePlatform(process.platform, process.arch);
}

/** True when a voice platform has managed local voice provisioning support (at least Piper TTS). */
export function isSupportedManagedVoicePlatform(platform: VoicePlatform | null): platform is ManagedVoicePlatform {
  return platform !== null && Object.prototype.hasOwnProperty.call(VOICE_PLATFORM_CATALOG, platform);
}

/** Actionable unsupported-platform message naming supported targets for the engine and manual voice.local.* keys. */
export function formatUnsupportedVoicePlatformReason(
  engine: 'piper' | 'whisper-cpp',
  target?: VoicePlatform | string | null,
): string {
  const label = target && target.trim().length > 0 ? target.trim() : `${process.platform}-${process.arch}`;
  if (engine === 'piper') {
    const supported = SUPPORTED_MANAGED_VOICE_PLATFORMS.join(', ');
    return `Managed piper TTS provisioning is not supported on "${label}". Supported managed piper targets: ${supported}. To use local TTS on this host, install piper manually and configure voice.local.ttsEngine, voice.local.ttsBinary, and voice.local.ttsModelPath (voice.local.*).`;
  }
  const supported = SUPPORTED_WHISPER_VOICE_PLATFORMS.join(', ');
  return `Managed whisper.cpp STT provisioning is not supported on "${label}". Supported managed whisper.cpp targets: ${supported} (pinned arm64 bundles are not yet published). To use local STT on this host, install whisper.cpp manually and configure voice.local.whisperPath / voice.local.whisperModelPath (voice.local.sttEngine, voice.local.sttBinary, voice.local.sttModelPath).`;
}

/** The piper engine archive for a platform (tarball with binary + libs + espeak-ng-data). */
export interface PiperEngineManifest {
  readonly version: string;
  readonly archive: VerifiedDownloadSpec;
  /** Path of the piper binary inside the extracted archive (relative to the extract dir). */
  readonly binaryRelPath: string;
  /** Helper binaries inside the archive that should be marked executable (0o755) when present. */
  readonly helperBinaryRelPaths?: readonly string[] | undefined;
  /** Relative directories inside the extracted archive containing bundled shared libraries. */
  readonly libraryRelDirs?: readonly string[] | undefined;
}

/** A piper voice: the onnx model plus its json config. */
export interface PiperVoiceManifest {
  readonly id: string;
  readonly onnx: VerifiedDownloadSpec;
  readonly json: VerifiedDownloadSpec;
}

/**
 * Pinned piper engine builds per platform. Only platforms with a verified,
 * checksummed official release archive appear; others resolve to `unsupported`.
 */
export const PIPER_ENGINES: Partial<Record<VoicePlatform, PiperEngineManifest>> = {
  'linux-x64': {
    version: '2023.11.14-2',
    archive: {
      url: 'https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_linux_x86_64.tar.gz',
      bytes: 26460462,
      sha256: 'a50cb45f355b7af1f6d758c1b360717877ba0a398cc8cbe6d2a7a3a26e225992',
    },
    binaryRelPath: 'piper/piper',
    helperBinaryRelPaths: ['piper/espeak-ng', 'piper/piper_phonemize'],
    libraryRelDirs: ['piper'],
  },
  'linux-arm64': {
    version: '2023.11.14-2',
    archive: {
      url: 'https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_linux_aarch64.tar.gz',
      bytes: 26004717,
      sha256: 'fea0fd2d87c54dbc7078d0f878289f404bd4d6eea6e7444a77835d1537ab88eb',
    },
    binaryRelPath: 'piper/piper',
    helperBinaryRelPaths: ['piper/espeak-ng', 'piper/piper_phonemize'],
    libraryRelDirs: ['piper'],
  },
  'darwin-arm64': {
    version: '2023.11.14-2',
    archive: {
      url: 'https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_macos_aarch64.tar.gz',
      bytes: 19146957,
      sha256: '6b1eb03b3735946cb35216e063e7eebcc33a6bbf5dd96ec0217959bf1cdcb0cc',
    },
    binaryRelPath: 'piper/piper',
    helperBinaryRelPaths: ['piper/espeak-ng', 'piper/piper_phonemize'],
    libraryRelDirs: ['piper'],
  },
};

/** The single default voice provisioned for TTS. */
export const DEFAULT_PIPER_VOICE: PiperVoiceManifest = {
  id: 'en_US-lessac-medium',
  onnx: {
    url: 'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_US/lessac/medium/en_US-lessac-medium.onnx',
    bytes: 63201294,
    sha256: '5efe09e69902187827af646e1a6e9d269dee769f9877d17b16b1b46eeaaf019f',
  },
  json: {
    url: 'https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_US/lessac/medium/en_US-lessac-medium.onnx.json',
    bytes: 4885,
    sha256: 'efe19c417bed055f2d69908248c6ba650fa135bc868b0e6abb3da181dab690a0',
  },
};

/** Human-readable total download size for the offer (bytes). */
export function piperProvisionBytes(platform: VoicePlatform): number | null {
  const engine = PIPER_ENGINES[platform];
  if (!engine) return null;
  return engine.archive.bytes + DEFAULT_PIPER_VOICE.onnx.bytes + DEFAULT_PIPER_VOICE.json.bytes;
}

/** Why STT is not provisioned on platforms with no managed goodvibes whisper bundle. */
export const WHISPER_UNSUPPORTED_REASON = formatUnsupportedVoicePlatformReason('whisper-cpp', 'this platform');

/**
 * The goodvibes-built whisper.cpp engine bundle for a platform. whisper.cpp
 * ships no official prebuilt Linux/macOS CLI binaries, so goodvibes builds them
 * reproducibly (packages/engine/scripts/build-whisper-bundle.ts, static ggml, stripped), hosts
 * them at the append-only `voice-runtimes-v1` tag with `.sha256` sidecars, and
 * pins the artifacts here.
 */
export interface WhisperEngineManifest {
  readonly version: string;
  readonly bundle: VerifiedDownloadSpec;
  /** Path of the whisper-cli binary inside the extracted archive. */
  readonly binaryRelPath: string;
  /** Helper binaries inside the archive that should be marked executable (0o755) when present. */
  readonly helperBinaryRelPaths?: readonly string[] | undefined;
  /** Relative directories inside the extracted archive containing bundled shared libraries. */
  readonly libraryRelDirs?: readonly string[] | undefined;
}

/** A whisper ggml model (hosted on Hugging Face, real, stable URLs). */
export interface WhisperModelManifest {
  readonly id: string;
  readonly bin: VerifiedDownloadSpec;
}

/**
 * Pinned goodvibes whisper.cpp builds per supported platform. Only platforms
 * with a published tarball whose exact byte size and SHA-256 digest are
 * statically pinned in code appear here; linux-arm64 and darwin-arm64 report
 * `unsupported-platform` honestly until their bundles are built, published,
 * and statically pinned.
 */
export const WHISPER_ENGINES: Partial<Record<VoicePlatform, WhisperEngineManifest>> = {
  'linux-x64': {
    version: '1.8.2',
    bundle: {
      // The canonical release is tried first and the former repository's release,
      // which holds the same pinned bytes, is the fallback (see runtime-origins.ts).
      // Hosted at the append-only voice-runtimes-v1 release tag. Assets there
      // are never re-uploaded in place or renamed, so this URL + static pin is stable.
      ...voiceRuntimesAsset('goodvibes-whisper-cpp-1.8.2-linux-x64.tar.gz'),
      bytes: 1121557,
      sha256: '80948cd00eed6b43fc7bc307424713a4b4890bc1aec11bdc560aba9357834ac5',
    },
    binaryRelPath: 'whisper/whisper-cli',
    libraryRelDirs: ['whisper', 'whisper/lib'],
  },
};

/**
 * The default STT model: base.en, the standard quality/size balance (~148MB).
 *
 * Pinned to an IMMUTABLE Hugging Face commit revision, not the mutable `main`
 * branch ref: an upstream re-export/re-quantize on main would otherwise change
 * the bytes and fail the sha256 pin on every fresh provision, bricking STT
 * platform-wide until a manifest update ships. The revision below is the repo
 * commit at which ggml-base.en.bin carries exactly the pinned sha256 (verified
 * via HF paths-info); the checksum is unchanged from the previous main pin.
 */
export const DEFAULT_WHISPER_MODEL: WhisperModelManifest = {
  id: 'ggml-base.en',
  bin: {
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base.en.bin',
    bytes: 147964211,
    sha256: 'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002',
  },
};
