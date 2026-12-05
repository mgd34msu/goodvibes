/**
 * Read-only discovery of locally installed vendor CLI harnesses.
 *
 * Scans `$PATH` and known user/system binary install directories using file
 * existence checks only. Never executes any binary, never reads vendor OAuth
 * credential files, and never makes network requests.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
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
    id: 'opencode',
    agentId: 'opencode',
    title: 'OpenCode',
    transport: 'acp',
    candidates: [{ binary: 'opencode', args: ['acp'] }],
  },
  {
    id: 'acp',
    agentId: 'claude-code-acp',
    title: 'Claude Code (ACP)',
    transport: 'acp',
    candidates: [{ binary: 'claude-code-acp', args: [] }],
  },
];

const defaultHostedDiscoveryIo: HostedDiscoveryIo = {
  fileExists: (path) => existsSync(path),
  envPath: () => process.env['PATH'] ?? '',
  home: () => homedir(),
  env: process.env,
};

function knownInstallDirs(io: HostedDiscoveryIo): string[] {
  const home = io.home();
  return [
    join(home, '.local', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.npm-global', 'bin'),
    join(home, '.claude', 'local'),
    join(home, '.opencode', 'bin'),
    join(home, 'bin'),
    '/usr/local/bin',
    '/opt/homebrew/bin',
  ];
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
    ? [binary, `${binary}.exe`, `${binary}.cmd`]
    : [binary];
  for (const dir of dirs) {
    for (const name of candidates) {
      const candidatePath = join(dir, name);
      if (io.fileExists(candidatePath)) return candidatePath;
    }
  }
  return null;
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
    for (const candidate of spec.candidates) {
      const binaryPath = resolveBinary(candidate.binary, dirs, io);
      if (!binaryPath) continue;
      let setupNote: string | undefined;
      if (spec.id === 'opencode') {
        const localServerUrl = env['OPENCODE_SERVER_URL']?.trim();
        if (localServerUrl) {
          setupNote = `Local OpenCode server configured at ${localServerUrl}; ACP stdio mode also available.`;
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
  if (typeof harness !== 'string') {
    return binaryPathOverride
      ? { ...harness, binaryPath: binaryPathOverride }
      : harness;
  }

  const discovered = discoverHostedHarnesses(io).find((entry) => entry.id === harness);
  if (discovered) {
    return binaryPathOverride
      ? { ...discovered, binaryPath: binaryPathOverride }
      : discovered;
  }

  if (binaryPathOverride) {
    const spec = KNOWN_HOSTED_HARNESSES.find((entry) => entry.id === harness);
    if (spec) {
      return {
        id: spec.id,
        agentId: spec.agentId,
        title: spec.title,
        transport: spec.transport,
        binaryPath: binaryPathOverride,
        args: spec.candidates[0]?.args ?? [],
        available: true,
      };
    }
  }

  return null;
}
