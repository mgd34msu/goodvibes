import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, isAbsolute, join, resolve } from 'node:path';
import type { DriverId } from '@goodvibes/contracts';

/**
 * Read-only binary discovery across `$PATH` + 16 known toolchain/install directories
 * (zero execution, zero credential file reads), lifted from `main@0793f5bee:harnesses/discovery.ts`.
 * Enforces the Antigravity (`agy`) hard-pause boundary: skips `agy` in discovery and refuses resolution.
 */

export const ANTIGRAVITY_HARNESS_PAUSED = true;

export const KNOWN_ACP_CANDIDATES: ReadonlyArray<{ readonly id: string; readonly binary: string; readonly args: readonly string[] }> = [
  { id: 'claude-code-acp', binary: 'claude-code-acp', args: [] },
  { id: 'cursor-agent', binary: 'cursor-agent', args: ['acp'] },
  { id: 'kiro-cli', binary: 'kiro-cli', args: ['acp'] },
  { id: 'pi-acp', binary: 'pi-acp', args: [] },
];

export function isHarnessPaused(driverId: DriverId): boolean {
  return driverId === 'antigravity' && ANTIGRAVITY_HARNESS_PAUSED;
}

const AGY_BINARY_NAMES = new Set([
  'agy',
  'agy.exe',
  'agy.cmd',
  'agy.bat',
  'antigravity',
  'antigravity.exe',
  'antigravity.cmd',
  'antigravity.bat',
]);

export function isAntigravityBinaryPath(binaryPath: string): boolean {
  const trimmed = binaryPath.trim();
  if (!trimmed) return false;
  if (AGY_BINARY_NAMES.has(basename(trimmed).toLowerCase())) return true;
  try {
    if (existsSync(trimmed)) {
      const real = realpathSync(trimmed);
      if (AGY_BINARY_NAMES.has(basename(real).toLowerCase())) return true;
    }
  } catch { /* ignore broken/unreadable path */ }
  return false;
}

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
 * Never executes binaries and refuses Antigravity (`agy`) resolution while paused.
 */
export function resolveHarnessBinary(
  binaryNameOrPath: string,
  options?: {
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly cwd?: string | undefined;
    readonly extraDirs?: readonly string[] | undefined;
    readonly allowPausedAntigravity?: boolean | undefined;
  },
): string | null {
  const trimmed = binaryNameOrPath.trim();
  if (!trimmed) return null;
  if (!options?.allowPausedAntigravity && ANTIGRAVITY_HARNESS_PAUSED && isAntigravityBinaryPath(trimmed)) {
    return null;
  }
  if (isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    const abs = options?.cwd ? resolve(options.cwd, trimmed) : resolve(trimmed);
    if (!options?.allowPausedAntigravity && ANTIGRAVITY_HARNESS_PAUSED && isAntigravityBinaryPath(abs)) {
      return null;
    }
    return existsSync(abs) && isExecutableFile(abs) ? abs : null;
  }
  const searchDirs = [
    ...(options?.extraDirs ?? []),
    ...getKnownBinarySearchDirs(options?.env ?? process.env),
  ];
  for (const dir of searchDirs) {
    const candidate = join(dir, trimmed);
    if (existsSync(candidate) && isExecutableFile(candidate)) {
      if (!options?.allowPausedAntigravity && ANTIGRAVITY_HARNESS_PAUSED && isAntigravityBinaryPath(candidate)) {
        return null;
      }
      return candidate;
    }
  }
  return null;
}

/**
 * Returns `true` if `binaryNameOrPath` directly names OR resolves via `$PATH`/symlinks
 * to a paused Antigravity (`agy`) binary.
 */
export function isPausedAntigravityCommand(
  binaryNameOrPath: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  cwd?: string,
): boolean {
  if (!ANTIGRAVITY_HARNESS_PAUSED) return false;
  const trimmed = binaryNameOrPath.trim();
  if (!trimmed) return false;
  if (isAntigravityBinaryPath(trimmed)) return true;
  const resolved = resolveHarnessBinary(trimmed, { env, ...(cwd ? { cwd } : {}), allowPausedAntigravity: true });
  return resolved !== null && isAntigravityBinaryPath(resolved);
}

export interface DiscoveredHarness {
  readonly driverId: DriverId;
  readonly binary: string;
  readonly binaryPath: string | null;
  readonly installed: boolean;
  readonly paused: boolean;
  readonly args?: readonly string[] | undefined;
}

/** Discover installed external CLI harnesses purely via filesystem checks (zero spawns, skips paused Antigravity). */
export function discoverHostedHarnesses(
  env: Readonly<Record<string, string | undefined>> = process.env,
): DiscoveredHarness[] {
  const claudePath = resolveHarnessBinary('claude', { env });
  const codexPath = resolveHarnessBinary('codex', { env });
  const opencodePath = resolveHarnessBinary('opencode', { env });
  const musePath = resolveHarnessBinary('muse', { env });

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
    // Antigravity is deliberately never probed or resolved while paused
    { driverId: 'antigravity', binary: 'agy', binaryPath: null, installed: false, paused: ANTIGRAVITY_HARNESS_PAUSED },
  ];
}
