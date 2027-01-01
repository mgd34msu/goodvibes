import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, type Stats } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { DriverId } from '@goodvibes/contracts';
import { READ_ONLY_FOLDERS } from '@goodvibes/contracts/message-notes';
import type { TurnInputParty } from '@goodvibes/policy';
import {
  assertSafeWorkspaceDir,
  HARNESS_PROFILES,
  isCloudMetadataHost,
  listGoodVibesProductHomes,
  realPath,
  resolvePathThroughSymlinks,
  stripDynamicLinkerEnv,
  tooManyLinks,
} from '@goodvibes/sandbox';
import { harnessSearchPath } from './discovery.ts';

/**
 * Environments for the external programs. A program gets the user's own environment, as it would in
 * their terminal. What is removed keeps it from acting as part of the session GoodVibes was started
 * from, and keeps GoodVibes' own settings and tokens (`GOODVIBES_*`) to GoodVibes. Also here: the
 * concise append-only prompt builder and the rate-limit/quota detector.
 */

export const NESTED_HOST_SESSION_ENV_KEYS: readonly string[] = [
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_HOST_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_DESKTOP_APP_VERSION',
  'CLAUDE_EFFORT',
  'CLAUDE_PID',
  'CLAUDE_AGENT_SDK_VERSION',
  'ELECTRON_RUN_AS_NODE',
];

function mergeCallerOverridesSafely(
  baseEnv: Readonly<Record<string, string | undefined>>,
  callerOverrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = { ...baseEnv };
  // Canonicalize any inherited GOODVIBES_ACP_STARTED_FOR (case-insensitive) so mixed-case
  // variants cannot hide non-owner confinement, and never allow callerOverrides to unset,
  // clear, overwrite, or case-shadow an inherited GOODVIBES_ACP_STARTED_FOR.
  let inheritedAcpStartedFor: string | undefined;
  for (const [k, v] of Object.entries(merged)) {
    if (k.toUpperCase() === 'GOODVIBES_ACP_STARTED_FOR' && v !== undefined) {
      if (inheritedAcpStartedFor === undefined || (!inheritedAcpStartedFor.trim() && v.trim())) {
        inheritedAcpStartedFor = v;
      }
      if (k !== 'GOODVIBES_ACP_STARTED_FOR') {
        delete merged[k];
      }
    }
  }
  if (inheritedAcpStartedFor !== undefined) {
    merged['GOODVIBES_ACP_STARTED_FOR'] = inheritedAcpStartedFor;
  }
  if (!callerOverrides) return merged;
  for (const [k, v] of Object.entries(callerOverrides)) {
    const ku = k.toUpperCase();
    // Protect HOME / USERPROFILE from caller override mutations (preserves OS keyrings)
    if (ku === 'HOME' || ku === 'USERPROFILE') continue;
    // Protect GOODVIBES_ACP_STARTED_FOR: once inherited from baseEnv it is immutable;
    // when introduced by callerOverrides, always canonicalize key to uppercase and never unset.
    if (ku === 'GOODVIBES_ACP_STARTED_FOR') {
      if (inheritedAcpStartedFor !== undefined || v === undefined) continue;
      for (const existing of Object.keys(merged)) {
        if (existing.toUpperCase() === ku) delete merged[existing];
      }
      merged['GOODVIBES_ACP_STARTED_FOR'] = v;
      continue;
    }
    for (const existing of Object.keys(merged)) {
      if (existing.toUpperCase() === ku) delete merged[existing];
    }
    if (v !== undefined) merged[k] = v;
  }
  return merged;
}

function applyInternalOverrides(
  env: Record<string, string>,
  overrides: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  for (const [k, v] of Object.entries(overrides)) {
    const ku = k.toUpperCase();
    for (const existing of Object.keys(env)) {
      if (existing.toUpperCase() === ku) delete env[existing];
    }
    if (v !== undefined) env[k] = v;
  }
  return env;
}

/**
 * The environment an external program starts with: `baseEnv` and the caller's overrides, without
 * (ignoring case) the variables of the session GoodVibes was started from, `removeKeys`, and
 * `GOODVIBES_*` other than the marker of who the program was started for.
 * Never changes `HOME` / `USERPROFILE`, so OS keyrings (macOS Keychain, Linux Secret Service) stay intact.
 */
export function buildProgramEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  removeKeys: readonly string[] = [],
  overrides: Readonly<Record<string, string | undefined>> = {},
): Record<string, string> {
  const removeUpper = new Set<string>(
    [...NESTED_HOST_SESSION_ENV_KEYS, ...removeKeys].map((k) => k.toUpperCase()),
  );
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(mergeCallerOverridesSafely(baseEnv, overrides))) {
    const ku = k.toUpperCase();
    if (v === undefined || removeUpper.has(ku)) continue;
    if (ku.startsWith('GOODVIBES_') && ku !== 'GOODVIBES_ACP_STARTED_FOR') continue;
    out[k] = v;
  }
  // Windows names the variable `Path`; writing a second `PATH` beside it would leave two.
  const pathKey = process.platform === 'win32'
    ? Object.keys(out).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
    : 'PATH';
  out[pathKey] = harnessSearchPath({ ...out, PATH: out[pathKey] });
  return out;
}

function sameDirPath(a: string, b: string): boolean {
  const ra = resolve(a).replace(/[\\/]+$/, '');
  const rb = resolve(b).replace(/[\\/]+$/, '');
  if (process.platform === 'win32' || process.platform === 'darwin') {
    return ra.toLowerCase() === rb.toLowerCase();
  }
  return ra === rb;
}

/**
 * Resolve an isolated harness profile directory that stays OUTSIDE `~/.goodvibes` whenever
 * `baseHome` resolves inside a GoodVibes product home, so OS sandboxes (`bwrap`/Seatbelt)
 * can RW-bind ONLY this profile directory without ever exposing `~/.goodvibes`.
 */
function expandTildeRaw(rawPath: string, home: string): string {
  const trimmed = rawPath.trim();
  if (!home) return trimmed;
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    const base = home.endsWith('/') || (process.platform === 'win32' && home.endsWith('\\'))
      ? home
      : `${home}${sep}`;
    return `${base}${trimmed.slice(2)}`;
  }
  return trimmed;
}

function splitPathSegmentsForWalk(rawAbs: string): { readonly root: string; readonly segments: string[] } {
  if (process.platform === 'win32') {
    const driveMatch = /^([A-Za-z]:[\\/])(.*)$/.exec(rawAbs);
    if (driveMatch?.[1]) {
      return { root: driveMatch[1], segments: (driveMatch[2] ?? '').split(/[\\/]+/).filter(Boolean) };
    }
    const uncMatch = /^(\\\\[^\\/]+[\\/][^\\/]+)(?:[\\/](.*))?$/.exec(rawAbs);
    if (uncMatch?.[1]) {
      return { root: uncMatch[1], segments: (uncMatch[2] ?? '').split(/[\\/]+/).filter(Boolean) };
    }
  }
  const rest = rawAbs.startsWith('/') ? rawAbs.slice(1) : rawAbs;
  return { root: '/', segments: rest.split('/').filter(Boolean) };
}

/**
 * Resolve a path through live and dangling symlinks (up to 32 hops) strictly matching POSIX
 * kernel component-by-component resolution so every symlink is expanded BEFORE any `..`
 * segment collapses it. Avoids runtime `realpathSync` fast-paths that lexically collapse
 * `<symlink>/..` prior to symlink expansion.
 */
export function resolvePathPreservingSymlinksBeforeDotDot(p: string): string {
  if (!/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(p)) {
    return resolvePathThroughSymlinks(p);
  }
  let rawAbs: string;
  if (isAbsolute(p)) {
    rawAbs = p;
  } else {
    let baseCwd: string;
    try {
      baseCwd = realPath(process.cwd());
    } catch {
      baseCwd = process.cwd();
    }
    const sepBase = baseCwd.endsWith('/') || (process.platform === 'win32' && baseCwd.endsWith('\\'))
      ? baseCwd
      : `${baseCwd}${sep}`;
    rawAbs = `${sepBase}${p}`;
  }
  const initial = splitPathSegmentsForWalk(rawAbs);
  let current = initial.root;
  const remaining = [...initial.segments];
  let hopCount = 0;
  let head = 0;

  while (head < remaining.length) {
    const seg = remaining[head]!;
    head += 1;
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      current = dirname(current);
      continue;
    }
    const nextCandidate = join(current, seg);
    let st: Stats | null = null;
    try {
      st = lstatSync(nextCandidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw err;
      }
    }
    if (st && st.isSymbolicLink()) {
      hopCount += 1;
      if (hopCount > 32) {
        throw tooManyLinks(p);
      }
      const linkTarget = readlinkSync(nextCandidate);
      const tail = remaining.slice(head);
      if (isAbsolute(linkTarget)) {
        const parsedTarget = splitPathSegmentsForWalk(linkTarget);
        current = parsedTarget.root;
        remaining.length = 0;
        remaining.push(...parsedTarget.segments, ...tail);
        head = 0;
      } else {
        const targetSegs = process.platform === 'win32'
          ? linkTarget.split(/[\\/]+/).filter(Boolean)
          : linkTarget.split('/').filter(Boolean);
        remaining.length = 0;
        remaining.push(...targetSegs, ...tail);
        head = 0;
      }
      continue;
    }
    current = nextCandidate;
  }
  return current;
}

export function resolveIsolatedHarnessProfileDir(
  driverSubdir: string,
  baseHome: string,
  safeProfileId: string,
): string {
  const home = homedir();
  const resolvedBase = resolvePathPreservingSymlinksBeforeDotDot(expandTildeRaw(baseHome, home));
  const gvHomes = listGoodVibesProductHomes(home).map((h) => resolvePathPreservingSymlinksBeforeDotDot(h));
  const insideGoodVibes = gvHomes.some((gvRoot) => {
    const relToGv = relative(gvRoot, resolvedBase);
    return relToGv === '' || (relToGv !== '..' && !relToGv.startsWith(`..${sep}`) && !isAbsolute(relToGv));
  });
  if (insideGoodVibes && home) {
    return resolve(join(home, HARNESS_PROFILES, driverSubdir, safeProfileId));
  }
  return join(resolvedBase, 'profiles', driverSubdir, safeProfileId);
}

/**
 * Return a safe non-root working directory for CLI capability/auth probes so launching
 * the daemon from `/` or `/tmp` never fails `assertSafeWorkspaceDir(...)`.
 * When `cwd` / `process.cwd()` fails `assertSafeWorkspaceDir`, falls back to a private
 * per-UID directory (`0o700`) under `tmpdir()` (never bare `/tmp`).
 */
export function resolveSafeProbeCwd(cwd?: string): string {
  const candidate = cwd?.trim() || process.cwd();
  try {
    const resolved = resolvePathPreservingSymlinksBeforeDotDot(candidate);
    assertSafeWorkspaceDir(resolved, 'probe cwd');
    return resolved;
  } catch {
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    const suffix = uid !== undefined ? String(uid) : 'default';
    const baseTmp = resolve(tmpdir());
    const preferred = join(baseTmp, `goodvibes-probe-${suffix}`);
    let chosen: string | undefined;
    try {
      try {
        mkdirSync(preferred, { mode: 0o700 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
      }
      const st = lstatSync(preferred);
      if (!st.isSymbolicLink() && st.isDirectory() && (uid === undefined || st.uid === uid)) {
        if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
          chmodSync(preferred, 0o700);
        }
        chosen = preferred;
      }
    } catch {
      // Fall through to unique mkdtempSync directory below
    }
    if (!chosen) {
      chosen = mkdtempSync(join(baseTmp, `goodvibes-probe-${suffix}-`));
      if (process.platform !== 'win32') {
        try { chmodSync(chosen, 0o700); } catch { /* best-effort */ }
      }
    }
    return chosen;
  }
}

function canonicalizeDirForCompare(p: string): string {
  try {
    return resolvePathPreservingSymlinksBeforeDotDot(p);
  } catch {
    return resolve(p);
  }
}

/**
 * Environment for Claude Code.
 * macOS Keychain rule: `CLAUDE_CONFIG_DIR` is left out for the default `~/.claude`, and kept for a
 * non-default one, explicit or inherited.
 */
export function buildClaudeHarnessEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  options?: { readonly claudeConfigDir?: string | undefined; readonly extraOverrides?: Readonly<Record<string, string | undefined>> | undefined },
): Record<string, string> {
  const home = getEnvValueCaseInsensitive(baseEnv, 'HOME') || homedir();
  const defaultClaudeDir = home ? canonicalizeDirForCompare(join(home, '.claude')) : '';
  const overrideConfigKeyPresent = options?.extraOverrides
    ? Object.keys(options.extraOverrides).some((k) => k.toUpperCase() === 'CLAUDE_CONFIG_DIR')
    : false;
  const overrideConfigDir = options?.extraOverrides
    ? getEnvValueCaseInsensitive(options.extraOverrides, 'CLAUDE_CONFIG_DIR')
    : undefined;
  const inheritedConfigDir = getEnvValueCaseInsensitive(baseEnv, 'CLAUDE_CONFIG_DIR');
  const rawDir =
    options?.claudeConfigDir?.trim()
    || (overrideConfigKeyPresent ? overrideConfigDir : inheritedConfigDir);
  const expanded = rawDir ? expandTildeRaw(rawDir, home) : '';
  const canonicalExpanded = expanded && isAbsolute(expanded) ? canonicalizeDirForCompare(expanded) : '';
  const isDefaultClaudeDir = Boolean(
    canonicalExpanded
    && defaultClaudeDir
    && sameDirPath(canonicalExpanded, defaultClaudeDir),
  );
  const isNonDefaultProfile = Boolean(expanded && !isDefaultClaudeDir);
  const resolvedConfigDir = expanded
    ? (isAbsolute(expanded) ? canonicalExpanded : expanded)
    : '';

  const programEnv = buildProgramEnv(baseEnv, ['CLAUDE_CONFIG_DIR'], options?.extraOverrides ?? {});
  return applyInternalOverrides(programEnv, {
    CLAUDE_CODE_ENTRYPOINT: 'goodvibes',
    // Some MCP servers have tools only for programs that can show an MCP App. Claude Code counts as one
    // of them when this is set.
    CLAUDE_CODE_MCP_APPS_HOST: '1',
    ...(isNonDefaultProfile && resolvedConfigDir
      ? { CLAUDE_CONFIG_DIR: resolvedConfigDir }
      : { CLAUDE_CONFIG_DIR: undefined }),
  });
}

/**
 * Environment for Muse Code. With the `META_API_KEY` of the machine in it, Muse would bill that key instead
 * of its own account; `apiKey` is the one the user has set for Muse in GoodVibes.
 */
export function buildMuseHarnessEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  extraOverrides?: Readonly<Record<string, string | undefined>>,
  apiKey?: string,
): Record<string, string> {
  const programEnv = buildProgramEnv(baseEnv, ['META_API_KEY'], extraOverrides ?? {});
  return applyInternalOverrides(programEnv, { MUSE_NO_AUTO_UPDATE: '1', ...(apiKey ? { META_API_KEY: apiKey } : {}) });
}

export const ACP_STARTED_FOR_ENV = 'GOODVIBES_ACP_STARTED_FOR';
const MAX_ACP_PARTY_WHO_CHARS = 200;

function readInheritedAcpStartedFor(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const direct = env[ACP_STARTED_FOR_ENV];
  if (typeof direct === 'string') return direct;
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === ACP_STARTED_FOR_ENV && typeof v === 'string') {
      return v;
    }
  }
  return undefined;
}

/**
 * Resolve the effective `TurnInputParty` monotonically: if EITHER the explicit `turnInputParty`
 * is `'other'` OR `env` (defaulting to `process.env`) carries `GOODVIBES_ACP_STARTED_FOR`,
 * the turn is strictly non-owner (`party: 'other'`).
 */
export function resolveEffectiveTurnInputParty(
  turnInputParty?: TurnInputParty | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): TurnInputParty | undefined {
  if (turnInputParty?.party === 'other') return turnInputParty;
  const inherited = readInheritedAcpStartedFor(env);
  if (inherited !== undefined) {
    const cleaned = inherited
      .replace(/[^\x20-\x7E]/g, '')
      .trim()
      .slice(0, MAX_ACP_PARTY_WHO_CHARS);
    return {
      party: 'other',
      who: cleaned || 'a caller the daemon started this agent for',
    };
  }
  return turnInputParty;
}

/**
 * Return `true` whenever a turn originates from a non-owner party OR an inherited
 * `GOODVIBES_ACP_STARTED_FOR` marker is present in `env` (defaulting to `process.env`).
 */
export function isNonOwnerTurn(
  turnInputParty?: TurnInputParty | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return resolveEffectiveTurnInputParty(turnInputParty, env)?.party === 'other';
}

/**
 * Build canonical `GOODVIBES_ACP_STARTED_FOR` environment override for non-owner sessions
 * (honoring inherited `GOODVIBES_ACP_STARTED_FOR` monotonically) so any nested CLI / MCP / ACP
 * child process stays strictly confined to read-only.
 */
export function buildNonOwnerPartyEnv(
  party?: TurnInputParty | undefined,
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const effective = resolveEffectiveTurnInputParty(party, baseEnv);
  if (effective?.party !== 'other') return {};
  const cleaned = (effective.who ?? 'external')
    .replace(/[^\x20-\x7E]/g, '')
    .trim()
    .slice(0, MAX_ACP_PARTY_WHO_CHARS);
  return { [ACP_STARTED_FOR_ENV]: cleaned || 'external' };
}

export interface DriverMcpServerSpec {
  readonly id: string;
  readonly command?: readonly string[] | undefined;
  readonly url?: string | undefined;
  readonly headers?: Record<string, string> | undefined;
  readonly env?: Record<string, string> | undefined;
}

export const FORBIDDEN_MCP_RECORD_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
export const FORBIDDEN_MCP_ENV_KEYS_UPPER: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'USERPROFILE',
  'SHELL',
  'IFS',
  'COMSPEC',
  'PATHEXT',
  'TMPDIR',
  'TEMP',
  'TMP',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'CLAUDE_CONFIG_DIR',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_CONFIG_CONTENT',
  'OPENCODE_PERMISSION',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'CURL_CA_BUNDLE',
  'REQUESTS_CA_BUNDLE',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
]);

export function isForbiddenMcpEnvName(rawName: string): boolean {
  const name = rawName.trim();
  if (!name || name !== rawName) return true;
  if (FORBIDDEN_MCP_RECORD_KEYS.has(name)) return true;
  if (name.includes('=') || /[\x00-\x1f\x7f]/.test(name)) return true;
  const upper = name.toUpperCase();
  if (FORBIDDEN_MCP_ENV_KEYS_UPPER.has(upper)) return true;
  if (upper.startsWith('GOODVIBES_')) return true;
  const sanitized = stripDynamicLinkerEnv({ [name]: '1' });
  return !Object.hasOwn(sanitized, name);
}
const MCP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const MCP_HEADER_BAD_VALUE_RE = /[\x00-\x08\x0a-\x1f\x7f\r\n]/;

/**
 * Sanitize caller-supplied `mcpServers` uniformly before forwarding to external CLI/ACP harnesses:
 * - Blocks prototype-pollution keys (`__proto__`, `constructor`, `prototype`) and control chars in IDs
 * - Enforces `http:` / `https:` URL schemes and RFC 9110 CRLF/NUL-free header validation
 * - Strips dynamic-linker / runtime injection vars (`LD_*`, `DYLD_*`, `NODE_OPTIONS`, `BUN_*`, etc.),
 *   `GOODVIBES_*`, critical path/shell/config override vars (`PATH`, `HOME`, `SHELL`, etc.), and invalid env keys
 * - Uses null-prototype records for `env` and `headers`.
 */
export function sanitizeMcpServers(
  mcpServers: readonly DriverMcpServerSpec[] | undefined,
): DriverMcpServerSpec[] {
  if (!mcpServers || mcpServers.length === 0) return [];
  const out: DriverMcpServerSpec[] = [];
  for (const spec of mcpServers) {
    if (typeof spec.id !== 'string') continue;
    if (/[\x00-\x1f\x7f]/.test(spec.id)) continue;
    const id = spec.id.trim();
    if (!id || FORBIDDEN_MCP_RECORD_KEYS.has(id)) continue;

    if (spec.command && spec.command.length > 0) {
      const firstCmd = spec.command[0];
      if (typeof firstCmd !== 'string' || !firstCmd.trim()) continue;
      if (!spec.command.every((arg) => typeof arg === 'string' && !arg.includes('\0'))) continue;
      let safeEnv: Record<string, string> | undefined;
      if (spec.env) {
        const stripped = stripDynamicLinkerEnv(spec.env);
        const cleanEnv = Object.create(null) as Record<string, string>;
        for (const [k, v] of Object.entries(stripped)) {
          const trimmed = k.trim();
          if (!trimmed || trimmed !== k || FORBIDDEN_MCP_RECORD_KEYS.has(k)) continue;
          if (k.includes('=') || /[\x00-\x1f\x7f]/.test(k)) continue;
          const ku = k.toUpperCase();
          if (ku.startsWith('GOODVIBES_') || FORBIDDEN_MCP_ENV_KEYS_UPPER.has(ku)) continue;
          if (typeof v !== 'string' || v.includes('\0')) continue;
          cleanEnv[k] = v;
        }
        if (Object.keys(cleanEnv).length > 0) safeEnv = cleanEnv;
      }
      out.push({
        id,
        command: [...spec.command],
        ...(safeEnv ? { env: safeEnv } : {}),
      });
    } else if (typeof spec.url === 'string' && spec.url.trim().length > 0) {
      if (/[\x00-\x1f\x7f]/.test(spec.url)) continue;
      const trimmedUrl = spec.url.trim();
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(trimmedUrl);
      } catch {
        continue;
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') continue;
      if (parsedUrl.username || parsedUrl.password) continue;
      if (!parsedUrl.hostname || isCloudMetadataHost(parsedUrl.hostname)) continue;
      let safeHeaders: Record<string, string> | undefined;
      if (spec.headers) {
        const hdrs = Object.create(null) as Record<string, string>;
        for (const [hk, hv] of Object.entries(spec.headers)) {
          const trimmedKey = hk.trim();
          if (!trimmedKey || FORBIDDEN_MCP_RECORD_KEYS.has(trimmedKey)) continue;
          if (!MCP_HEADER_NAME_RE.test(trimmedKey)) continue;
          if (typeof hv !== 'string' || MCP_HEADER_BAD_VALUE_RE.test(hv)) continue;
          hdrs[trimmedKey] = hv;
        }
        if (Object.keys(hdrs).length > 0) safeHeaders = hdrs;
      }
      out.push({
        id,
        url: trimmedUrl,
        ...(safeHeaders ? { headers: safeHeaders } : {}),
      });
    }
  }
  return out;
}

/** Environment for `opencode serve`, with the password pair GoodVibes sets for its own server. */
export function buildOpenCodeHarnessEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  password: string,
  extraOverrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  if (!password || password.length < 16) {
    throw new Error('OpenCode server password must be at least 16 characters');
  }
  return applyInternalOverrides(buildProgramEnv(baseEnv, [], extraOverrides), {
    OPENCODE_SERVER_USERNAME: 'opencode',
    OPENCODE_SERVER_PASSWORD: password,
    // OpenCode 2 reads the password under this name.
    OPENCODE_PASSWORD: password,
  });
}

/** Environment for `codex app-server`. */
export function buildCodexHarnessEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  extraOverrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return buildProgramEnv(baseEnv, [], extraOverrides);
}

/** Environment for an ACP agent. */
export function buildAcpHarnessEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  extraOverrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return buildProgramEnv(baseEnv, [], extraOverrides);
}

/**
 * Resolve existing vendor CLI config/cache directories that must be RW-bound inside
 * OS `bwrap` / Seatbelt sandboxes so contained harnesses can read/refresh their own vendor auth & session caches
 * without ever exposing `$HOME` broadly or `~/.goodvibes` / `~/.ssh` / `~/.aws`.
 */
function getEnvValueCaseInsensitive(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const direct = env[name];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const target = name.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === target && typeof v === 'string' && v.trim()) {
      return v.trim();
    }
  }
  return undefined;
}

function envHomeDir(env: Readonly<Record<string, string | undefined>>): string {
  return getEnvValueCaseInsensitive(env, 'HOME') || getEnvValueCaseInsensitive(env, 'USERPROFILE') || homedir();
}

/** The folder Codex keeps its sign-in and settings in: `CODEX_HOME`, else `~/.codex`. */
export function codexHomeDir(
  env: Readonly<Record<string, string | undefined>>,
  home: string = envHomeDir(env),
): string {
  const chosen = getEnvValueCaseInsensitive(env, 'CODEX_HOME');
  return chosen ? expandTildeRaw(chosen, home) : join(home, '.codex');
}

/** OpenCode's data folder (where it keeps its sign-in) and config folder, following the XDG variables. */
export function openCodeDirs(
  env: Readonly<Record<string, string | undefined>>,
  home: string = envHomeDir(env),
): { readonly data: string; readonly config: string } {
  const at = (name: string): string | undefined => {
    const value = getEnvValueCaseInsensitive(env, name);
    return value ? expandTildeRaw(value, home) : undefined;
  };
  return {
    data: join(at('XDG_DATA_HOME') ?? join(home, '.local', 'share'), 'opencode'),
    config: at('OPENCODE_CONFIG_DIR') ?? join(at('XDG_CONFIG_HOME') ?? join(home, '.config'), 'opencode'),
  };
}

export function resolveHarnessSandboxBinds(
  driverId: DriverId,
  options?: {
    readonly claudeConfigDir?: string | undefined;
    readonly profileDir?: string | undefined;
    readonly homeDir?: string | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  },
): {
  readonly extraRoBinds: string[];
  readonly extraRwBinds: string[];
  /** The program's own folders that aren't there yet. Not for ACP: the list has those of several agents. */
  readonly missingFolders: string[];
} {
  const effectiveEnv = options?.env ?? process.env;
  const home = options?.homeDir?.trim() || getEnvValueCaseInsensitive(effectiveEnv, 'HOME') || homedir();
  /** By which path the program knows a folder that a link leads to. */
  const names = new Map<string, string>();
  const expandHomePath = (raw: string): string => {
    const rawCandidate = expandTildeRaw(raw, home);
    const named = resolve(rawCandidate);
    try {
      const real = resolvePathPreservingSymlinksBeforeDotDot(rawCandidate);
      if (!rawCandidate.split(/[\\/]/).includes('..')) names.set(real, named);
      return real;
    } catch {
      return named;
    }
  };
  const byName = (path: string): string => names.get(path) ?? path;
  const rwCandidates: string[] = [];
  const roCandidates: string[] = [];
  if (home) {
    const defaultClaudeDir = expandHomePath(join(home, '.claude'));
    switch (driverId) {
      case 'claude-code': {
        const configDir = options?.claudeConfigDir?.trim() || getEnvValueCaseInsensitive(effectiveEnv, 'CLAUDE_CONFIG_DIR');
        const expandedConfigDir = configDir ? expandHomePath(configDir) : undefined;
        const isIsolatedClaudeProfile = Boolean(expandedConfigDir && !sameDirPath(expandedConfigDir, defaultClaudeDir));
        if (isIsolatedClaudeProfile && expandedConfigDir) {
          // Isolated profile: NEVER RW-bind default ~/.claude or ~/.claude.json alongside it
          rwCandidates.push(expandedConfigDir);
        } else {
          rwCandidates.push(defaultClaudeDir, join(home, '.claude.json'), join(home, '.cache', 'claude'));
        }
        break;
      }
      case 'codex':
        rwCandidates.push(expandHomePath(codexHomeDir(effectiveEnv, home)), join(home, '.config', 'codex'), join(home, '.cache', 'codex'));
        break;
      case 'opencode': {
        const dirs = openCodeDirs(effectiveEnv, home);
        rwCandidates.push(
          expandHomePath(dirs.config),
          expandHomePath(dirs.data),
          join(home, '.local', 'state', 'opencode'),
          join(home, '.cache', 'opencode'),
        );
        break;
      }
      case 'muse':
        rwCandidates.push(join(home, '.muse'), join(home, '.config', 'muse'), join(home, '.cache', 'muse'));
        break;
      case 'acp': {
        // Narrow to known ACP agent config/cache dirs — NEVER RW-bind root ~/.cache
        // When an isolated Claude config dir is configured, NEVER expose default ~/.claude or ~/.claude.json.
        const acpClaudeConfigDir = options?.claudeConfigDir?.trim() || getEnvValueCaseInsensitive(effectiveEnv, 'CLAUDE_CONFIG_DIR');
        const expandedAcpClaudeDir = acpClaudeConfigDir ? expandHomePath(acpClaudeConfigDir) : undefined;
        const isIsolatedAcpClaude = Boolean(expandedAcpClaudeDir && !sameDirPath(expandedAcpClaudeDir, defaultClaudeDir));
        if (isIsolatedAcpClaude && expandedAcpClaudeDir) {
          rwCandidates.push(expandedAcpClaudeDir);
        } else {
          rwCandidates.push(defaultClaudeDir, join(home, '.claude.json'));
        }
        rwCandidates.push(
          join(home, '.pi'),
          join(home, '.config', 'cursor'),
          join(home, '.kiro'),
          join(home, '.cache', 'cursor'),
          join(home, '.cache', 'kiro'),
          join(home, '.cache', 'claude-code-acp'),
        );
        break;
      }
      case 'antigravity': {
        // NEVER RW-bind the shared parent `~/.cache/goodvibes-harness-profiles/antigravity` directory
        // (which contains sibling profiles' file-backed OAuth tokens); bind ONLY an explicit profileDir.
        if (options?.profileDir?.trim()) {
          rwCandidates.push(expandHomePath(options.profileDir));
        }
        break;
      }
      default:
        break;
    }
    // Common JS/CLI runtime install prefixes (read-only)
    roCandidates.push(
      join(home, '.local', 'bin'),
      join(home, '.npm-global'),
      join(home, '.bun'),
      join(home, '.volta'),
      join(home, '.nvm'),
      join(home, '.fnm'),
      join(home, '.asdf'),
      join(home, '.local', 'share', 'mise'),
    );
  }
  return {
    extraRoBinds: roCandidates.filter((p) => existsSync(p)),
    extraRwBinds: rwCandidates.filter((p) => existsSync(p)).map(byName),
    missingFolders: driverId === 'acp' ? [] : rwCandidates.filter((p) => !p.endsWith('.json') && !existsSync(p)).map(byName),
  };
}

/** The user's read-only marks, told to an external program, which decides what it does. */
export function readOnlyFoldersNote(roots: readonly string[] | undefined): string | undefined {
  const folders = (roots ?? []).map((root) => root.trim()).filter(Boolean);
  return folders.length > 0
    ? `${READ_ONLY_FOLDERS}${folders.join(', ')}`
    : undefined;
}

/** Told to the agent before it starts: a deletion that doesn't name what it deletes is sent back, and a script with one can't always be checked. */
export const DELETE_BY_FULL_PATH = 'Deleting: with `rm` or anything else that deletes, write out the full path of each file or folder. Use no variables, wildcards or `$(...)` for it. The same goes for every script you write. In one that belongs to the project, name the folder as it is called there, such as `rm -rf dist`, and not by a variable.';

/**
 * Concise append-only prompt for external CLI harnesses.
 * Supplies workspace context and attached GoodVibes MCP server names without replacing the vendor system prompt.
 */
export function buildConciseHarnessAppendPrompt(input: {
  readonly cwd: string;
  readonly mcpServerIds?: readonly string[] | undefined;
  readonly extraNote?: string | undefined;
}): string {
  const parts: string[] = [`Workspace directory: ${input.cwd}`, DELETE_BY_FULL_PATH];
  if (input.mcpServerIds && input.mcpServerIds.length > 0) {
    parts.push(`Attached GoodVibes MCP servers: ${input.mcpServerIds.join(', ')}`);
  }
  if (input.extraNote?.trim()) {
    parts.push(input.extraNote.trim());
  }
  return parts.join('\n');
}

const RATE_LIMIT_OR_QUOTA_RE = /\b(?:429|rate[_\s-]?limit(?:ed)?|too many requests|quota[\s_-]?exceeded|insufficient[_\s-]?quota|usage[\s_-]?limit|overloaded_error)\b/i;

/** Detect vendor rate-limit / quota failures so harnesses surface them immediately with zero retry loops. */
export function isRateLimitOrQuotaError(errorOrMessage: unknown): boolean {
  const msg = errorOrMessage instanceof Error ? errorOrMessage.message : String(errorOrMessage ?? '');
  return RATE_LIMIT_OR_QUOTA_RE.test(msg);
}
