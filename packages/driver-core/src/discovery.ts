import { accessSync, constants, existsSync, lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import type { DriverId } from '@goodvibes/contracts';

/**
 * Read-only binary discovery across `$PATH` + 16 known toolchain/install directories
 * (zero execution, zero credential file reads), lifted from `main@0793f5bee:harnesses/discovery.ts`.
 * Probes hosted harnesses including Antigravity (`agy`) and first-class ACP presets.
 */

export const ANTIGRAVITY_HARNESS_PAUSED = false;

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
    description: 'Anthropic Claude Code coding agent over ACP stdio',
    binary: 'claude-code-acp',
    args: [],
  },
  {
    id: 'cursor-agent',
    displayName: 'Cursor Agent (ACP)',
    description: 'Cursor CLI coding agent running in ACP mode',
    binary: 'cursor-agent',
    args: ['acp'],
  },
  {
    id: 'kiro-cli',
    displayName: 'Kiro CLI (ACP)',
    description: 'AWS Kiro CLI developer agent running in ACP mode',
    binary: 'kiro-cli',
    args: ['acp'],
  },
  {
    id: 'pi-acp',
    displayName: 'Pi Agent (ACP)',
    description: 'Pi coding agent running over ACP stdio',
    binary: 'pi-acp',
    args: [],
  },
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

function crossPlatformBasename(rawPath: string): string {
  const stripped = rawPath.replace(/[\\/]+$/, '');
  const idx = Math.max(stripped.lastIndexOf('/'), stripped.lastIndexOf('\\'));
  return (idx >= 0 ? stripped.slice(idx + 1) : stripped).toLowerCase();
}

export function isAntigravityBinaryPath(binaryPath: string): boolean {
  const trimmed = binaryPath.trim();
  if (!trimmed) return false;
  if (AGY_BINARY_NAMES.has(crossPlatformBasename(trimmed))) return true;
  // Walk intermediate symlink hops (e.g. wrapper -> agy -> cli) so an intermediate
  // symlink named `agy` / `antigravity` cannot be hidden behind a benign final target.
  try {
    let current = trimmed;
    const visited = new Set<string>();
    for (let hop = 0; hop < 40; hop += 1) {
      if (AGY_BINARY_NAMES.has(crossPlatformBasename(current))) return true;
      if (visited.has(current)) break;
      visited.add(current);
      const lst = lstatSync(current);
      if (!lst.isSymbolicLink()) break;
      const linkTarget = readlinkSync(current);
      current = isAbsolute(linkTarget) ? linkTarget : resolve(dirname(current), linkTarget);
    }
    if (AGY_BINARY_NAMES.has(crossPlatformBasename(current))) return true;
  } catch { /* ignore missing/broken/unreadable path */ }
  try {
    if (existsSync(trimmed)) {
      const real = realpathSync(trimmed);
      if (AGY_BINARY_NAMES.has(crossPlatformBasename(real))) return true;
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
 * to an Antigravity (`agy`) binary (used to prevent generic ACP drivers from bypassing
 * the dedicated Antigravity driver).
 */
export function isPausedAntigravityCommand(
  binaryNameOrPath: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  cwd?: string,
): boolean {
  const trimmed = binaryNameOrPath.trim();
  if (!trimmed) return false;
  if (isAntigravityBinaryPath(trimmed)) return true;
  const resolved = resolveHarnessBinary(trimmed, { env, ...(cwd ? { cwd } : {}), allowPausedAntigravity: true });
  return resolved !== null && isAntigravityBinaryPath(resolved);
}

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_WRAPPER_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh']);

function splitSimpleShellWords(raw: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < raw.length) {
        cur += raw[i + 1]!;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '\\' && i + 1 < raw.length) {
      cur += raw[i + 1]!;
      i += 1;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

/**
 * Returns `true` if a command argv directly invokes OR wraps (via `env`, `nohup`, `nice`,
 * `command`, `exec`, `stdbuf`, `timeout`, `time`, or `sh -c`) an Antigravity (`agy`) binary.
 */
export function isPausedAntigravityArgv(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  cwd?: string,
  depth = 0,
): boolean {
  if (argv.length === 0) return false;
  if (depth > 8) return true;
  let idx = 0;
  let effectiveEnv: Readonly<Record<string, string | undefined>> = env;
  while (idx < argv.length && ENV_ASSIGNMENT_RE.test(argv[idx]!.trim())) {
    const assignment = argv[idx]!.trim();
    if (assignment.startsWith('PATH=')) {
      effectiveEnv = { ...effectiveEnv, PATH: assignment.slice('PATH='.length) };
    }
    idx += 1;
  }
  if (idx >= argv.length) return false;
  const head = argv[idx]!.trim();
  if (!head) return false;
  if (isPausedAntigravityCommand(head, effectiveEnv, cwd)) return true;

  const base = basename(head).toLowerCase();
  if (base === 'env') {
    let i = idx + 1;
    let nextCwd = cwd;
    let nextEnv: Readonly<Record<string, string | undefined>> = effectiveEnv;
    while (i < argv.length) {
      const tok = argv[i]!.trim();
      if (!tok) {
        i += 1;
        continue;
      }
      if (tok === '--') {
        i += 1;
        break;
      }
      if (tok === '--split-string') {
        const splitArg = argv[i + 1];
        if (typeof splitArg === 'string') {
          const splitTokens = splitSimpleShellWords(splitArg);
          if (isPausedAntigravityArgv(['env', ...splitTokens, ...argv.slice(i + 2)], nextEnv, nextCwd, depth + 1)) {
            return true;
          }
        }
        i += 2;
        continue;
      }
      if (tok.startsWith('--split-string=')) {
        const splitTokens = splitSimpleShellWords(tok.slice('--split-string='.length));
        if (isPausedAntigravityArgv(['env', ...splitTokens, ...argv.slice(i + 1)], nextEnv, nextCwd, depth + 1)) {
          return true;
        }
        i += 1;
        continue;
      }
      if (tok === '--chdir') {
        const dirArg = argv[i + 1]?.trim();
        if (dirArg) nextCwd = nextCwd ? resolve(nextCwd, dirArg) : resolve(dirArg);
        i += 2;
        continue;
      }
      if (tok.startsWith('--chdir=')) {
        const dirArg = tok.slice('--chdir='.length).trim();
        if (dirArg) nextCwd = nextCwd ? resolve(nextCwd, dirArg) : resolve(dirArg);
        i += 1;
        continue;
      }
      if (tok === '--ignore-environment') {
        nextEnv = {};
        i += 1;
        continue;
      }
      if (tok === '--unset' || tok === '--argv0') {
        const argVal = argv[i + 1]?.trim();
        if (tok === '--unset' && argVal === 'PATH') {
          const copy = { ...nextEnv };
          delete copy['PATH'];
          nextEnv = copy;
        }
        i += 2;
        continue;
      }
      if (tok.startsWith('--unset=')) {
        if (tok.slice('--unset='.length).trim() === 'PATH') {
          const copy = { ...nextEnv };
          delete copy['PATH'];
          nextEnv = copy;
        }
        i += 1;
        continue;
      }
      if (tok.startsWith('--')) {
        i += 1;
        continue;
      }
      if (tok.startsWith('-') && tok.length > 1) {
        let advance = 1;
        for (let c = 1; c < tok.length; c += 1) {
          const ch = tok[c]!;
          if (ch === 'i') {
            nextEnv = {};
            continue;
          }
          if (ch === 'S') {
            const attached = c + 1 < tok.length ? tok.slice(c + 1) : undefined;
            const splitArg = attached !== undefined ? attached : argv[i + 1];
            const restOffset = attached !== undefined ? i + 1 : i + 2;
            if (typeof splitArg === 'string') {
              const splitTokens = splitSimpleShellWords(splitArg);
              if (isPausedAntigravityArgv(['env', ...splitTokens, ...argv.slice(restOffset)], nextEnv, nextCwd, depth + 1)) {
                return true;
              }
            }
            if (attached === undefined) advance = 2;
            break;
          }
          if (ch === 'C') {
            const attached = c + 1 < tok.length ? tok.slice(c + 1) : undefined;
            const dirArg = (attached !== undefined ? attached : argv[i + 1])?.trim();
            if (dirArg) nextCwd = nextCwd ? resolve(nextCwd, dirArg) : resolve(dirArg);
            if (attached === undefined) advance = 2;
            break;
          }
          if (ch === 'P') {
            const attached = c + 1 < tok.length ? tok.slice(c + 1) : undefined;
            const altPath = (attached !== undefined ? attached : argv[i + 1])?.trim();
            if (altPath) nextEnv = { ...nextEnv, PATH: altPath };
            if (attached === undefined) advance = 2;
            break;
          }
          if (ch === 'u' || ch === 'a') {
            const attached = c + 1 < tok.length ? tok.slice(c + 1) : undefined;
            const argVal = (attached !== undefined ? attached : argv[i + 1])?.trim();
            if (ch === 'u' && argVal === 'PATH') {
              const copy = { ...nextEnv };
              delete copy['PATH'];
              nextEnv = copy;
            }
            if (attached === undefined) advance = 2;
            break;
          }
        }
        i += advance;
        continue;
      }
      if (ENV_ASSIGNMENT_RE.test(tok)) {
        if (tok.startsWith('PATH=')) {
          nextEnv = { ...nextEnv, PATH: tok.slice('PATH='.length) };
        }
        i += 1;
        continue;
      }
      break;
    }
    if (i < argv.length) {
      return isPausedAntigravityArgv(argv.slice(i), nextEnv, nextCwd, depth + 1);
    }
    return false;
  }

  if (base === 'nohup' || base === 'command' || base === 'time' || base === 'exec' || base === 'setsid') {
    let i = idx + 1;
    while (i < argv.length) {
      const tok = argv[i]!.trim();
      if (tok === '--') {
        i += 1;
        break;
      }
      if (base === 'exec' && /^-[a-zA-Z]*a$/.test(tok)) {
        i += 2;
        continue;
      }
      if (tok.startsWith('-')) {
        i += 1;
        continue;
      }
      break;
    }
    return i < argv.length ? isPausedAntigravityArgv(argv.slice(i), effectiveEnv, cwd, depth + 1) : false;
  }

  if (
    base === 'nice'
    || base === 'stdbuf'
    || base === 'timeout'
    || base === 'ionice'
    || base === 'chrt'
    || base === 'taskset'
    || base === 'flock'
  ) {
    let i = idx + 1;
    while (i < argv.length) {
      const tok = argv[i]!.trim();
      if (tok === '--') {
        i += 1;
        break;
      }
      if (base === 'flock' && (tok === '-c' || tok === '--command')) {
        const script = argv[i + 1] ?? '';
        let segEnv = effectiveEnv;
        for (const segment of script.split(/(?:\$\(|[;&|\n(){}`])+/)) {
          const words = splitSimpleShellWords(segment.trim());
          if (words.length === 0) continue;
          const assignWords = words[0] === 'export' ? words.slice(1) : words;
          for (const w of assignWords) {
            if (w.startsWith('PATH=')) segEnv = { ...segEnv, PATH: w.slice('PATH='.length) };
            else if (!ENV_ASSIGNMENT_RE.test(w)) break;
          }
          if (isPausedAntigravityArgv(words, segEnv, cwd, depth + 1)) {
            return true;
          }
        }
        return false;
      }
      if (base === 'flock' && tok.startsWith('--command=')) {
        const script = tok.slice('--command='.length);
        let segEnv = effectiveEnv;
        for (const segment of script.split(/(?:\$\(|[;&|\n(){}`])+/)) {
          const words = splitSimpleShellWords(segment.trim());
          if (words.length === 0) continue;
          const assignWords = words[0] === 'export' ? words.slice(1) : words;
          for (const w of assignWords) {
            if (w.startsWith('PATH=')) segEnv = { ...segEnv, PATH: w.slice('PATH='.length) };
            else if (!ENV_ASSIGNMENT_RE.test(w)) break;
          }
          if (isPausedAntigravityArgv(words, segEnv, cwd, depth + 1)) {
            return true;
          }
        }
        return false;
      }
      if (
        (base === 'nice' && (tok === '-n' || tok === '--adjustment'))
        || (base === 'stdbuf' && (tok === '-i' || tok === '-o' || tok === '-e' || tok === '--input' || tok === '--output' || tok === '--error'))
        || (base === 'timeout' && (tok === '-k' || tok === '-s' || tok === '--kill-after' || tok === '--signal'))
        || (base === 'ionice' && (tok === '-c' || tok === '--class' || tok === '-n' || tok === '--classdata' || tok === '-p' || tok === '--pid' || tok === '-P' || tok === '--pgid' || tok === '-u' || tok === '--uid'))
        || (base === 'chrt' && (tok === '-p' || tok === '--pid'))
        || (base === 'taskset' && (tok === '-p' || tok === '--pid'))
        || (base === 'flock' && (tok === '-w' || tok === '--timeout' || tok === '--wait' || tok === '-E' || tok === '--conflict-exit-code'))
      ) {
        i += 2;
        continue;
      }
      if (tok.startsWith('-')) {
        i += 1;
        continue;
      }
      break;
    }
    // `timeout` takes a positional duration argument; `taskset` takes a positional CPU mask/list;
    // `chrt` takes a numeric priority; `flock` takes a positional lock file/fd (unless `-c` handled above)
    if (
      (base === 'timeout' || base === 'taskset' || base === 'flock')
      && i < argv.length
    ) {
      i += 1;
    } else if (base === 'chrt' && i < argv.length && /^\d+$/.test(argv[i]!.trim())) {
      i += 1;
    }
    // `flock <lockfile> -c <script>` may place `-c` after the lockfile
    if (base === 'flock' && i < argv.length) {
      const maybeFlag = argv[i]!.trim();
      if (maybeFlag === '-c' || maybeFlag === '--command') {
        const script = argv[i + 1] ?? '';
        let segEnv = effectiveEnv;
        for (const segment of script.split(/(?:\$\(|[;&|\n(){}`])+/)) {
          const words = splitSimpleShellWords(segment.trim());
          if (words.length === 0) continue;
          const assignWords = words[0] === 'export' ? words.slice(1) : words;
          for (const w of assignWords) {
            if (w.startsWith('PATH=')) segEnv = { ...segEnv, PATH: w.slice('PATH='.length) };
            else if (!ENV_ASSIGNMENT_RE.test(w)) break;
          }
          if (isPausedAntigravityArgv(words, segEnv, cwd, depth + 1)) {
            return true;
          }
        }
        return false;
      }
      if (maybeFlag.startsWith('--command=')) {
        const script = maybeFlag.slice('--command='.length);
        let segEnv = effectiveEnv;
        for (const segment of script.split(/(?:\$\(|[;&|\n(){}`])+/)) {
          const words = splitSimpleShellWords(segment.trim());
          if (words.length === 0) continue;
          const assignWords = words[0] === 'export' ? words.slice(1) : words;
          for (const w of assignWords) {
            if (w.startsWith('PATH=')) segEnv = { ...segEnv, PATH: w.slice('PATH='.length) };
            else if (!ENV_ASSIGNMENT_RE.test(w)) break;
          }
          if (isPausedAntigravityArgv(words, segEnv, cwd, depth + 1)) {
            return true;
          }
        }
        return false;
      }
    }
    return i < argv.length ? isPausedAntigravityArgv(argv.slice(i), effectiveEnv, cwd, depth + 1) : false;
  }

  if (SHELL_WRAPPER_NAMES.has(base)) {
    let i = idx + 1;
    let scriptIdx = -1;
    while (i < argv.length) {
      const tok = argv[i]!.trim();
      if (tok === '--' || tok === '-') break;
      if (tok === '-o' || tok === '+o' || tok === '--rcfile' || tok === '--init-file') {
        i += 2;
        continue;
      }
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(tok)) {
        let j = i + 1;
        while (j < argv.length) {
          const t2 = argv[j]!.trim();
          if (t2 === '--' || t2 === '-') {
            j += 1;
            break;
          }
          if (t2 === '-o' || t2 === '+o' || t2 === '--rcfile' || t2 === '--init-file') {
            j += 2;
            continue;
          }
          if (/^[-+][a-zA-Z]+$/.test(t2) || t2.startsWith('--')) {
            j += 1;
            continue;
          }
          break;
        }
        scriptIdx = j;
        break;
      }
      if (/^[-+][a-zA-Z]+$/.test(tok) || tok.startsWith('--')) {
        i += 1;
        continue;
      }
      break;
    }
    if (scriptIdx !== -1 && scriptIdx < argv.length) {
      const script = argv[scriptIdx] ?? '';
      let segEnv = effectiveEnv;
      for (const segment of script.split(/(?:\$\(|[;&|\n(){}`])+/)) {
        const words = splitSimpleShellWords(segment.trim());
        if (words.length === 0) continue;
        const assignWords = words[0] === 'export' ? words.slice(1) : words;
        for (const w of assignWords) {
          if (w.startsWith('PATH=')) segEnv = { ...segEnv, PATH: w.slice('PATH='.length) };
          else if (!ENV_ASSIGNMENT_RE.test(w)) break;
        }
        if (isPausedAntigravityArgv(words, segEnv, cwd, depth + 1)) {
          return true;
        }
      }
    }
  }

  return false;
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
