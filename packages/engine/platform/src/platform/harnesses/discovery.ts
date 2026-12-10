/**
 * Read-only discovery of locally installed vendor CLI harnesses.
 *
 * Scans `$PATH` and known user/system binary install directories using file
 * existence checks only. Never executes any binary, never reads vendor OAuth
 * credential files, and never makes network requests.
 */
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { isAntigravityBinaryPath, isHarnessPaused } from './routing.js';
import type {
  DiscoveredHostedHarness,
  HostedDiscoveryIo,
  HostedHarnessId,
  HostedHarnessTransport,
} from './types.js';

interface KnownHostedHarnessSpec {
  readonly id: HostedHarnessId;
  readonly agentId: string;
  readonly title: string;
  readonly transport: HostedHarnessTransport;
  readonly candidates: readonly { readonly binary: string; readonly args: readonly string[] }[];
}

export const KNOWN_HOSTED_HARNESSES: readonly KnownHostedHarnessSpec[] = [
  {
    id: 'claude-code',
    agentId: 'claude-code',
    title: 'Claude Code',
    transport: 'claude-agent-sdk',
    candidates: [{ binary: 'claude', args: [] }],
  },
  {
    id: 'codex',
    agentId: 'codex',
    title: 'Codex CLI',
    transport: 'codex-app-server',
    candidates: [{ binary: 'codex', args: ['app-server'] }],
  },
  {
    id: 'antigravity',
    agentId: 'antigravity',
    title: 'Antigravity',
    transport: 'acp',
    candidates: [{ binary: 'agy', args: ['acp'] }],
  },
  {
    id: 'muse',
    agentId: 'muse',
    title: 'Muse Code',
    transport: 'muse-msp',
    candidates: [{ binary: 'muse', args: ['serve'] }],
  },
  {
    id: 'opencode',
    agentId: 'opencode',
    title: 'OpenCode',
    transport: 'opencode-http',
    candidates: [{ binary: 'opencode', args: ['serve'] }],
  },
  {
    id: 'acp',
    agentId: 'acp',
    title: 'ACP CLI (Cursor, Kiro, Pi, Claude ACP)',
    transport: 'acp',
    candidates: [
      { binary: 'claude-code-acp', args: [] },
      { binary: 'cursor-agent', args: ['acp'] },
      { binary: 'kiro-cli', args: ['acp'] },
      { binary: 'pi-acp', args: [] },
    ],
  },
];

const defaultHostedDiscoveryIo: HostedDiscoveryIo = {
  fileExists: (path) => {
    try {
      if (!statSync(path).isFile()) return false;
      if (process.platform !== 'win32') {
        accessSync(path, constants.X_OK);
      }
      return true;
    } catch {
      return false;
    }
  },
  envPath: () => process.env['PATH'] ?? '',
  home: () => homedir(),
  env: process.env,
};

function knownInstallDirs(io: HostedDiscoveryIo): string[] {
  const home = io.home();
  const env = io.env ?? {};
  const dirs: string[] = [];
  const pushNonEmpty = (value: string | undefined, ...suffix: string[]): void => {
    if (typeof value === 'string' && value.trim().length > 0) {
      dirs.push(suffix.length > 0 ? join(value.trim(), ...suffix) : value.trim());
    }
  };
  // Native standalone installer locations first (`claude` official installer).
  pushNonEmpty(home, '.local', 'bin');
  if (process.platform === 'win32' && !isHarnessPaused('antigravity')) {
    pushNonEmpty(env['LOCALAPPDATA'], 'agy', 'bin');
  }
  pushNonEmpty(env['MISE_DATA_DIR'], 'shims');
  pushNonEmpty(env['XDG_DATA_HOME'], 'mise', 'shims');
  pushNonEmpty(env['ASDF_DATA_DIR'], 'shims');
  pushNonEmpty(env['VOLTA_HOME'], 'bin');
  pushNonEmpty(env['BUN_INSTALL'], 'bin');
  if (process.platform === 'win32') {
    pushNonEmpty(env['LOCALAPPDATA'], 'mise', 'shims');
    pushNonEmpty(env['LOCALAPPDATA'], 'Volta', 'bin');
    pushNonEmpty(env['APPDATA'], 'npm');
  }
  dirs.push(
    join(home, '.local', 'share', 'mise', 'shims'),
    join(home, '.asdf', 'shims'),
    join(home, '.volta', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.npm-global', 'bin'),
    join(home, '.claude', 'local'),
    join(home, '.opencode', 'bin'),
    join(home, 'bin'),
    '/usr/local/bin',
    '/opt/homebrew/bin',
  );
  return dirs;
}

function searchDirectories(io: HostedDiscoveryIo): string[] {
  const dirs = [...io.envPath().split(delimiter).filter(Boolean), ...knownInstallDirs(io)];
  const seen = new Set<string>();
  return dirs.filter((dir) => {
    if (seen.has(dir)) return false;
    seen.add(dir);
    return true;
  });
}

function resolveBinary(binary: string, dirs: readonly string[], io: HostedDiscoveryIo): string | null {
  const candidates = process.platform === 'win32'
    ? [`${binary}.exe`, `${binary}.cmd`, `${binary}.bat`, binary]
    : [binary];
  for (const dir of dirs) {
    for (const name of candidates) {
      const candidatePath = join(dir, name);
      if (io.fileExists(candidatePath)) return candidatePath;
    }
  }
  return null;
}

function formatSanitizedServerOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin && parsed.origin !== 'null' ? parsed.origin : null;
  } catch {
    return null;
  }
}

function normalizeBinaryName(binaryPath: string): string {
  const base = basename(binaryPath.replace(/\\/g, '/')).toLowerCase();
  return base.replace(/\.(exe|cmd|bat)$/i, '');
}

function matchCandidateArgs(
  spec: KnownHostedHarnessSpec,
  binaryPathOverride: string,
  fallbackArgs: readonly string[],
): readonly string[] {
  const normalized = normalizeBinaryName(binaryPathOverride);
  const matched = spec.candidates.find((candidate) => candidate.binary.toLowerCase() === normalized);
  return matched ? matched.args : fallbackArgs;
}

/**
 * Discover installed CLI harnesses in `$PATH` and known install directories.
 * Read-only: zero binary execution, zero network calls, zero credential reads.
 */
export function discoverHostedHarnesses(
  io: HostedDiscoveryIo = defaultHostedDiscoveryIo,
): DiscoveredHostedHarness[] {
  const dirs = searchDirectories(io);
  const found: DiscoveredHostedHarness[] = [];
  const env = io.env ?? {};

  for (const spec of KNOWN_HOSTED_HARNESSES) {
    if (isHarnessPaused(spec.id)) continue;
    for (const candidate of spec.candidates) {
      const binaryPath = resolveBinary(candidate.binary, dirs, io);
      if (!binaryPath) continue;
      let setupNote: string | undefined;
      if (spec.id === 'opencode') {
        const localServerUrl = env['OPENCODE_SERVER_URL']?.trim();
        const safeOrigin = localServerUrl ? formatSanitizedServerOrigin(localServerUrl) : null;
        if (safeOrigin) {
          setupNote = `Managed local opencode serve (127.0.0.1) with ACP fallback; OPENCODE_SERVER_URL=${safeOrigin} detected.`;
        } else if (localServerUrl) {
          setupNote = 'Managed local opencode serve (127.0.0.1) with ACP fallback; OPENCODE_SERVER_URL detected (invalid URL).';
        } else {
          setupNote = 'Managed local opencode serve (127.0.0.1) with automatic opencode acp fallback.';
        }
      }
      found.push({
        id: spec.id,
        agentId: spec.agentId,
        title: spec.title,
        transport: spec.transport,
        binaryPath,
        args: candidate.args,
        available: true,
        ...(setupNote !== undefined ? { setupNote } : {}),
      });
      break;
    }
  }

  return found;
}

/**
 * Resolve a requested harness id or descriptor against discovered binaries.
 */
export function resolveHostedHarness(
  harness: HostedHarnessId | DiscoveredHostedHarness,
  binaryPathOverride?: string | undefined,
  io: HostedDiscoveryIo = defaultHostedDiscoveryIo,
): DiscoveredHostedHarness | null {
  const requestedId = typeof harness === 'string' ? harness : harness.id;
  if (
    isHarnessPaused(requestedId)
    || isAntigravityBinaryPath(binaryPathOverride)
    || (typeof harness !== 'string' && isAntigravityBinaryPath(harness.binaryPath))
  ) {
    return null;
  }
  if (typeof harness !== 'string') {
    if (!binaryPathOverride) return harness;
    const spec = KNOWN_HOSTED_HARNESSES.find((entry) => entry.id === harness.id);
    const args = spec
      ? matchCandidateArgs(spec, binaryPathOverride, harness.args)
      : harness.args;
    return { ...harness, binaryPath: binaryPathOverride, args };
  }

  const spec = KNOWN_HOSTED_HARNESSES.find((entry) => entry.id === harness);
  const discovered = discoverHostedHarnesses(io).find((entry) => entry.id === harness);
  if (discovered) {
    if (!binaryPathOverride) return discovered;
    const args = spec
      ? matchCandidateArgs(spec, binaryPathOverride, discovered.args)
      : discovered.args;
    return { ...discovered, binaryPath: binaryPathOverride, args };
  }

  if (binaryPathOverride && spec) {
    return {
      id: spec.id,
      agentId: spec.agentId,
      title: spec.title,
      transport: spec.transport,
      binaryPath: binaryPathOverride,
      args: matchCandidateArgs(spec, binaryPathOverride, spec.candidates[0]?.args ?? []),
      available: true,
    };
  }

  return null;
}
