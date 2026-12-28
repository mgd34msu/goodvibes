import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { PROGRAM_NAMES, type DriverId } from '@goodvibes/contracts';
import { ProgramNotInstalledError } from './stored-conversations.ts';

/**
 * Read-only binary discovery across `$PATH` + 16 known toolchain/install directories
 * (zero execution, zero credential file reads).
 * Probes hosted harnesses including Antigravity (`agy`) and first-class ACP presets.
 */

export interface KnownAcpCandidate {
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly binary: string;
  readonly args: readonly string[];
}

export const KNOWN_ACP_CANDIDATES: readonly KnownAcpCandidate[] = [
  {
    id: 'claude-code-acp',
    displayName: 'Claude Code (ACP)',
    description: "Anthropic's coding agent, through its ACP adapter",
    binary: 'claude-code-acp',
    args: [],
  },
  {
    id: 'cursor-agent',
    displayName: 'Cursor Agent (ACP)',
    description: "Cursor's coding agent for the terminal",
    binary: 'cursor-agent',
    args: ['acp'],
  },
  {
    id: 'kiro-cli',
    displayName: 'Kiro CLI (ACP)',
    description: "Amazon's coding agent for the terminal",
    binary: 'kiro-cli',
    args: ['acp'],
  },
  {
    id: 'pi-acp',
    displayName: 'Pi Agent (ACP)',
    description: 'The Pi coding agent, through its ACP adapter',
    binary: 'pi-acp',
    args: [],
  },
];

export function getKnownBinarySearchDirs(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  const home = env['HOME']?.trim() || homedir();
  const dirs: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string | undefined): void => {
    const trimmed = dir?.trim();
    if (!trimmed) return;
    const normalized = resolve(trimmed);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      dirs.push(normalized);
    }
  };

  for (const part of (env['PATH'] ?? '').split(delimiter)) {
    add(part);
  }
  if (env['MISE_DATA_DIR']) add(join(env['MISE_DATA_DIR'], 'shims'));
  if (env['XDG_DATA_HOME']) add(join(env['XDG_DATA_HOME'], 'mise', 'shims'));
  if (env['ASDF_DATA_DIR']) add(join(env['ASDF_DATA_DIR'], 'shims'));
  if (env['VOLTA_HOME']) add(join(env['VOLTA_HOME'], 'bin'));
  if (env['BUN_INSTALL']) add(join(env['BUN_INSTALL'], 'bin'));
  if (home) {
    add(join(home, '.local', 'bin'));
    add(join(home, '.local', 'share', 'mise', 'shims'));
    add(join(home, '.asdf', 'shims'));
    add(join(home, '.volta', 'bin'));
    add(join(home, '.bun', 'bin'));
    add(join(home, '.npm-global', 'bin'));
    add(join(home, '.claude', 'local'));
    add(join(home, '.opencode', 'bin'));
    add(join(home, 'bin'));
  }
  add('/usr/local/bin');
  add('/opt/homebrew/bin');
  return dirs;
}

/**
 * `env`'s PATH as given, followed by the known install dirs it lacks. An external program gets this,
 * so that it finds its own tools (`node` for a script) when GoodVibes runs with a service's short PATH.
 */
export function harnessSearchPath(env: Readonly<Record<string, string | undefined>>): string {
  const given = env['PATH'] ?? '';
  const present = new Set(
    given.split(delimiter).map((part) => part.trim()).filter(Boolean).map((part) => resolve(part)),
  );
  const added = getKnownBinarySearchDirs(env).filter((dir) => !present.has(dir));
  return [...(given ? [given] : []), ...added].join(delimiter);
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') {
      accessSync(filePath, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Pure read-only executable lookup across `$PATH` and known developer install dirs.
 * Never executes binaries.
 */
export function resolveHarnessBinary(
  binaryNameOrPath: string,
  options?: {
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly cwd?: string | undefined;
    readonly extraDirs?: readonly string[] | undefined;
  },
): string | null {
  const trimmed = binaryNameOrPath.trim();
  if (!trimmed) return null;
  if (isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    const abs = options?.cwd ? resolve(options.cwd, trimmed) : resolve(trimmed);
    return existsSync(abs) && isExecutableFile(abs) ? abs : null;
  }
  const searchDirs = [
    ...(options?.extraDirs ?? []),
    ...getKnownBinarySearchDirs(options?.env ?? process.env),
  ];
  for (const dir of searchDirs) {
    const candidate = join(dir, trimmed);
    if (existsSync(candidate) && isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

/** How to get a program: with the installer in the apps, or from its maker. */
const HOW_TO_INSTALL: Partial<Record<DriverId, string>> = {
  'claude-code': 'Install it under Programs, in the settings of the web app or in the menu of the terminal app',
  codex: 'Install it from https://github.com/openai/codex',
  opencode: 'Install it from https://opencode.ai',
};

/** The program to start. A stand-in is started by whatever name it has. */
export function programToStart(
  id: DriverId,
  name: string,
  { binaryPath, env, isStandIn }: {
    readonly binaryPath?: string | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly isStandIn: boolean;
  },
): string {
  const found = resolveHarnessBinary(binaryPath ?? name, { env });
  if (!found && !isStandIn) {
    throw new ProgramNotInstalledError(
      `${PROGRAM_NAMES[id]} is not installed on the computer of GoodVibes. ${HOW_TO_INSTALL[id] ?? 'Install it there'}, or choose another program.`,
    );
  }
  return binaryPath ?? found ?? name;
}

export interface DiscoveredHarness {
  readonly driverId: DriverId;
  readonly binary: string;
  readonly binaryPath: string | null;
  readonly installed: boolean;
  readonly paused: boolean;
  readonly args?: readonly string[] | undefined;
}

export interface DiscoveredAcpPreset {
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly binary: string;
  readonly args: readonly string[];
  readonly binaryPath: string | null;
  readonly installed: boolean;
}

/** Discover all built-in first-class ACP presets purely via filesystem checks (zero spawns). */
export function discoverAcpPresets(
  env: Readonly<Record<string, string | undefined>> = process.env,
): DiscoveredAcpPreset[] {
  return KNOWN_ACP_CANDIDATES.map((cand) => {
    const binaryPath = resolveHarnessBinary(cand.binary, { env });
    return {
      id: cand.id,
      displayName: cand.displayName,
      description: cand.description,
      binary: cand.binary,
      args: cand.args,
      binaryPath,
      installed: Boolean(binaryPath),
    };
  });
}

/** Discover installed external CLI harnesses purely via filesystem checks (zero spawns). */
export function discoverHostedHarnesses(
  env: Readonly<Record<string, string | undefined>> = process.env,
): DiscoveredHarness[] {
  const claudePath = resolveHarnessBinary('claude', { env });
  const codexPath = resolveHarnessBinary('codex', { env });
  const opencodePath = resolveHarnessBinary('opencode', { env });
  const musePath = resolveHarnessBinary('muse', { env });
  const agyPath = resolveHarnessBinary('agy', { env });

  let acpHit: { binary: string; path: string; args: readonly string[] } | null = null;
  for (const cand of KNOWN_ACP_CANDIDATES) {
    const found = resolveHarnessBinary(cand.binary, { env });
    if (found) {
      acpHit = { binary: cand.binary, path: found, args: cand.args };
      break;
    }
  }

  return [
    { driverId: 'claude-code', binary: 'claude', binaryPath: claudePath, installed: Boolean(claudePath), paused: false },
    { driverId: 'codex', binary: 'codex', binaryPath: codexPath, installed: Boolean(codexPath), paused: false },
    { driverId: 'opencode', binary: 'opencode', binaryPath: opencodePath, installed: Boolean(opencodePath), paused: false },
    { driverId: 'muse', binary: 'muse', binaryPath: musePath, installed: Boolean(musePath), paused: false },
    {
      driverId: 'acp',
      binary: acpHit?.binary ?? 'claude-code-acp',
      binaryPath: acpHit?.path ?? null,
      installed: Boolean(acpHit),
      paused: false,
      ...(acpHit ? { args: acpHit.args } : {}),
    },
    { driverId: 'antigravity', binary: 'agy', binaryPath: agyPath, installed: Boolean(agyPath), paused: false },
  ];
}
