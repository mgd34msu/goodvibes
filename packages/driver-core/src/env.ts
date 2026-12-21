import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, type Stats } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { DriverId } from '@goodvibes/contracts';
import type { TurnInputParty } from '@goodvibes/policy';
import {
  assertSafeWorkspaceDir,
  isCloudMetadataHost,
  listGoodVibesProductHomes,
  resolvePathThroughSymlinks,
  stripDynamicLinkerEnv,
} from '@goodvibes/sandbox';

/**
 * Anti-ban & production hygiene environment sanitization for external CLI harnesses,
 * lifted directly from `main@0793f5bee:harnesses/env.ts`:
 * - Case-insensitive stripping across all harnesses (handles Windows/mixed-case keys)
 * - Strips all 13 nested host-session vars + `ANTHROPIC_BASE_URL` proxy/MITM var
 * - Strips Claude subscription auth & compaction overrides while preserving default `~/.claude` macOS Keychain lookup
 * - Applies Claude production hygiene switches (no auto-memory worktree pollution, no hidden turn-1 title LLM call)
 * - Strips `META_API_KEY`/`META_ACCESS_TOKEN` for Muse + sets `MUSE_NO_AUTO_UPDATE=1`
 * - Provides concise append-only prompt builder and rate-limit/quota detector
 */

export const NESTED_HOST_SESSION_ENV_KEYS: readonly string[] = [
  'CLAUDECODE',
  'CLAUDE_CODE_SSE_PORT',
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

export const CLAUDE_SUBSCRIPTION_STRIP_KEYS: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_BEDROCK_BASE_URL',
  'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_FOUNDRY_BASE_URL',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'DISABLE_COMPACT',
  'DISABLE_AUTO_COMPACT',
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
  'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE',
  'CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE',
];

export const AMBIENT_API_KEY_STRIP_KEYS: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'AZURE_OPENAI_API_KEY',
  'CODEX_API_KEY',
  'OPENROUTER_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'META_API_KEY',
  'META_ACCESS_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
];

const AMBIENT_SECRET_KEY_RE = /^(?:PGPASSWORD|MYSQL_PWD)$|(?:^|_)(?:API_?KEYS?|SECRETS?|TOKENS?|PASSWORDS?|PASSWD|PRIVATE_?KEYS?|ACCESS_?KEYS?|CREDENTIALS?|AUTH)(?:$|_)/i;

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
 * Case-insensitive environment sanitizer for external CLI harnesses.
 * Never mutates `HOME` / `USERPROFILE` so OS keyrings (macOS Keychain, Linux Secret Service) stay intact.
 * Applies caller overrides BEFORE forbidden-var and dynamic-linker stripping so callers cannot re-inject
 * stripped keys, `LD_PRELOAD`/`DYLD_*`, `GOODVIBES_*` secrets, or ambient credentials.
 */
const BENIGN_CLAUDE_HYGIENE_OVERRIDE_KEYS: ReadonlySet<string> = new Set([
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
  'CLAUDE_CODE_DISABLE_TERMINAL_TITLE',
  'CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS',
]);

export function sanitizeSubscriptionCliEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  extraStripKeys: readonly string[] = [],
  overrides: Readonly<Record<string, string | undefined>> = {},
): Record<string, string> {
  const stripUpper = new Set<string>([
    ...NESTED_HOST_SESSION_ENV_KEYS,
    ...AMBIENT_API_KEY_STRIP_KEYS,
    ...CLAUDE_SUBSCRIPTION_STRIP_KEYS,
    ...extraStripKeys,
  ].map((k) => k.toUpperCase()));

  // Strip 100% of ambient CLAUDECODE / CLAUDE_CODE_* from baseEnv BEFORE applying explicit
  // caller overrides so outer Claude Code sessions never leak into Codex/Muse/Antigravity/etc.
  const baseWithoutAmbientClaude: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    const ku = k.toUpperCase();
    if (ku === 'CLAUDECODE' || ku.startsWith('CLAUDE_CODE_')) continue;
    baseWithoutAmbientClaude[k] = v;
  }

  const merged = mergeCallerOverridesSafely(baseWithoutAmbientClaude, overrides);
  const baseClean = stripDynamicLinkerEnv(merged);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseClean)) {
    const ku = k.toUpperCase();
    if (stripUpper.has(ku)) continue;
    if (ku === 'CLAUDECODE' || (ku.startsWith('CLAUDE_CODE_') && !BENIGN_CLAUDE_HYGIENE_OVERRIDE_KEYS.has(ku))) {
      continue;
    }
    if (ku.startsWith('GOODVIBES_') && ku !== 'GOODVIBES_ACP_STARTED_FOR') continue;
    if (AMBIENT_SECRET_KEY_RE.test(ku)) continue;
    out[k] = v;
  }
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
      baseCwd = realpathSync(process.cwd());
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
        throw new Error(`Too many symlink hops while resolving "${p}"`);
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
    return resolve(join(home, '.cache', 'goodvibes-harness-profiles', driverSubdir, safeProfileId));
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

/**
 * Build production-hardened environment for Claude Code CLI spawns.
 * Critical macOS Keychain rule: omits `CLAUDE_CONFIG_DIR` when targeting default `~/.claude`,
 * while preserving non-default explicit or inherited `CLAUDE_CONFIG_DIR`.
 */
function canonicalizeDirForCompare(p: string): string {
  try {
    return resolvePathPreservingSymlinksBeforeDotDot(p);
  } catch {
    return resolve(p);
  }
}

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

  const sanitized = sanitizeSubscriptionCliEnv(baseEnv, ['CLAUDE_CONFIG_DIR'], options?.extraOverrides ?? {});
  return applyInternalOverrides(sanitized, {
    CLAUDE_CODE_ENTRYPOINT: 'goodvibes',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
    CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
    DISABLE_AUTOUPDATER: '1',
    ...(isNonDefaultProfile && resolvedConfigDir
      ? { CLAUDE_CONFIG_DIR: resolvedConfigDir }
      : { CLAUDE_CONFIG_DIR: undefined }),
  });
}

/** Build sanitized environment for Muse Code CLI spawns. */
export function buildMuseHarnessEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  extraOverrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const sanitized = sanitizeSubscriptionCliEnv(baseEnv, ['META_API_KEY', 'META_ACCESS_TOKEN'], extraOverrides ?? {});
  return applyInternalOverrides(sanitized, { MUSE_NO_AUTO_UPDATE: '1' });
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

export const OPENCODE_ALLOWED_LLM_API_KEYS: ReadonlySet<string> = new Set([
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'MISTRAL_API_KEY',
  'GROQ_API_KEY',
  'XAI_API_KEY',
  'DEEPSEEK_API_KEY',
  'COHERE_API_KEY',
  'PERPLEXITY_API_KEY',
  'CEREBRAS_API_KEY',
  'SAMBANOVA_API_KEY',
  'TOGETHER_API_KEY',
  'FIREWORKS_API_KEY',
  'DEEPINFRA_API_KEY',
  'MOONSHOT_API_KEY',
  'ZHIPU_API_KEY',
  'DASHSCOPE_API_KEY',
  'MINIMAX_API_KEY',
  'SILICONFLOW_API_KEY',
  'NOVITA_API_KEY',
  'NEBIUS_API_KEY',
  'BASETEN_API_KEY',
  'HYPERBOLIC_API_KEY',
  'VENICE_API_KEY',
  'NVIDIA_API_KEY',
  'HUGGINGFACE_API_KEY',
  'AZURE_OPENAI_API_KEY',
  'OPENCODE_API_KEY',
]);

function buildOpenCodeBaseEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  extraOverrides: Readonly<Record<string, string | undefined>> | undefined,
  preserveAcpStartedFor: boolean,
): Record<string, string> {
  // Always strip ambient OpenCode config/permission env vars from baseEnv before applying
  // GoodVibes's own controlled overrides (H10).
  const ambientOpenCodeConfigKeys = new Set([
    'OPENCODE_CONFIG',
    'OPENCODE_CONFIG_DIR',
    'OPENCODE_CONFIG_CONTENT',
    'OPENCODE_PERMISSION',
  ]);
  const sanitizedBaseEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (ambientOpenCodeConfigKeys.has(k.toUpperCase())) continue;
    sanitizedBaseEnv[k] = v;
  }
  const stripUpper = new Set<string>([
    ...NESTED_HOST_SESSION_ENV_KEYS,
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_BEDROCK_BASE_URL',
    'ANTHROPIC_VERTEX_BASE_URL',
    'ANTHROPIC_FOUNDRY_BASE_URL',
    'OPENAI_BASE_URL',
    'OPENAI_API_BASE',
    'GEMINI_BASE_URL',
    'GOOGLE_GEMINI_BASE_URL',
    'GOOGLE_VERTEX_BASE_URL',
    'OPENROUTER_BASE_URL',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
    'GOOGLE_GENAI_USE_VERTEXAI',
    'OPENCODE_SERVER_URL',
    'OPENCODE_SERVER_USERNAME',
    'OPENCODE_SERVER_PASSWORD',
    'OPENCODE_CONFIG',
    'OPENCODE_CONFIG_DIR',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
    'AWS_ACCESS_KEY_ID',
    'GITHUB_TOKEN',
    'GH_TOKEN',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'META_API_KEY',
    'META_ACCESS_TOKEN',
    'CODEX_API_KEY',
  ].map((k) => k.toUpperCase()));
  const merged = mergeCallerOverridesSafely(sanitizedBaseEnv, extraOverrides);
  const baseClean = stripDynamicLinkerEnv(merged);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseClean)) {
    const ku = k.toUpperCase();
    if (stripUpper.has(ku)) continue;
    if (ku === 'CLAUDECODE' || ku.startsWith('CLAUDE_CODE_')) continue;
    if (ku.startsWith('OPENCODE_SERVER_')) continue;
    if (ku.startsWith('GOODVIBES_') && !(preserveAcpStartedFor && ku === 'GOODVIBES_ACP_STARTED_FOR')) {
      continue;
    }
    if (AMBIENT_SECRET_KEY_RE.test(ku) && !OPENCODE_ALLOWED_LLM_API_KEYS.has(ku)) continue;
    out[k] = v;
  }
  return out;
}

/** Build sanitized environment for OpenCode CLI server spawns (retaining OpenCode multi-provider LLM API keys and `GOODVIBES_ACP_STARTED_FOR` while stripping nested host vars, proxy base URLs, ambient `OPENCODE_CONFIG*`/`OPENCODE_PERMISSION`, non-LLM secrets, and other `GOODVIBES_*`). */
export function buildOpenCodeHarnessEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  password: string,
  extraOverrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  if (!password || password.length < 16) {
    throw new Error('OpenCode server password must be at least 16 characters');
  }
  const out = buildOpenCodeBaseEnv(baseEnv, extraOverrides, true);
  return applyInternalOverrides(out, {
    OPENCODE_SERVER_USERNAME: 'opencode',
    OPENCODE_SERVER_PASSWORD: password,
  });
}

/**
 * Build sanitized environment for OpenCode ACP spawns (`opencode acp`):
 * preserves multi-provider API keys, `GOODVIBES_ACP_STARTED_FOR`, and `HOME`/`USERPROFILE`,
 * while stripping nested host session vars, `ANTHROPIC_BASE_URL`/Bedrock/Vertex/Foundry proxy vars,
 * `OPENCODE_SERVER_*`, dynamic-linker injection vars, and other `GOODVIBES_*` vars — with zero `CLAUDE_CODE_*` injections.
 */
/**
 * Return exact environment key names present in an already-sanitized harness env
 * that match `AMBIENT_SECRET_KEY_RE` and are explicitly permitted by the harness
 * (so `spawnContainedProcess` / `buildSanitizedEnv` does not silently strip them).
 */
export function collectAllowedSecretEnvKeys(
  env: Readonly<Record<string, string | undefined>>,
  extraAllowedKeys?: readonly string[] | ReadonlySet<string>,
): string[] {
  const allowUpper = new Set<string>();
  if (extraAllowedKeys) {
    for (const k of extraAllowedKeys) allowUpper.add(k.toUpperCase());
  }
  const out: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    const ku = k.toUpperCase();
    if (allowUpper.has(ku)) {
      out.push(k);
    }
  }
  return out;
}

/**
 * Return exact environment key names present in an already-sanitized harness env
 * that match `AMBIENT_SECRET_KEY_RE` (for callers whose `buildEnv` has already
 * stripped ambient secrets and intentionally retained specific provider/auth env vars).
 */
export function collectPreservedSecretEnvKeys(
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (AMBIENT_SECRET_KEY_RE.test(k)) {
      out.push(k);
    }
  }
  return out;
}

export function buildOpenCodeAcpHarnessEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  extraOverrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return buildOpenCodeBaseEnv(baseEnv, extraOverrides, true);
}

/** Build sanitized environment for Codex CLI app-server spawns. */
export function buildCodexHarnessEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  extraOverrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return sanitizeSubscriptionCliEnv(baseEnv, [], extraOverrides);
}

/** Build sanitized environment for generic ACP CLI spawns (routed through Claude hygiene & `~/.claude` Keychain rules while preserving `GOODVIBES_ACP_STARTED_FOR`). */
export function buildAcpHarnessEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  extraOverrides?: Readonly<Record<string, string | undefined>>,
  claudeConfigDir?: string | undefined,
): Record<string, string> {
  return buildClaudeHarnessEnv(baseEnv, {
    ...(claudeConfigDir !== undefined ? { claudeConfigDir } : {}),
    extraOverrides,
  });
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

export function resolveHarnessSandboxBinds(
  driverId: DriverId,
  options?: {
    readonly claudeConfigDir?: string | undefined;
    readonly profileDir?: string | undefined;
    readonly homeDir?: string | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  },
): { readonly extraRoBinds: string[]; readonly extraRwBinds: string[] } {
  const effectiveEnv = options?.env ?? process.env;
  const home = options?.homeDir?.trim() || getEnvValueCaseInsensitive(effectiveEnv, 'HOME') || homedir();
  const expandHomePath = (raw: string): string => {
    const rawCandidate = expandTildeRaw(raw, home);
    try {
      return resolvePathPreservingSymlinksBeforeDotDot(rawCandidate);
    } catch {
      return resolve(rawCandidate);
    }
  };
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
        rwCandidates.push(join(home, '.codex'), join(home, '.config', 'codex'), join(home, '.cache', 'codex'));
        break;
      case 'opencode':
        rwCandidates.push(
          join(home, '.config', 'opencode'),
          join(home, '.local', 'share', 'opencode'),
          join(home, '.local', 'state', 'opencode'),
          join(home, '.cache', 'opencode'),
        );
        break;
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
    extraRwBinds: rwCandidates.filter((p) => existsSync(p)),
  };
}

export const MAX_HARNESS_APPEND_PROMPT_CHARS = 1_200;

/**
 * Concise append-only prompt for external CLI harnesses (capped at 1200 chars).
 * Supplies workspace context and attached GoodVibes MCP server names without replacing the vendor system prompt.
 */
export function buildConciseHarnessAppendPrompt(input: {
  readonly cwd: string;
  readonly mcpServerIds?: readonly string[] | undefined;
  readonly extraNote?: string | undefined;
}): string {
  const parts: string[] = [`Workspace directory: ${input.cwd}`];
  if (input.mcpServerIds && input.mcpServerIds.length > 0) {
    parts.push(`Attached GoodVibes MCP servers: ${input.mcpServerIds.join(', ')}`);
  }
  if (input.extraNote?.trim()) {
    parts.push(input.extraNote.trim());
  }
  const joined = parts.join('\n');
  return joined.length <= MAX_HARNESS_APPEND_PROMPT_CHARS
    ? joined
    : `${joined.slice(0, MAX_HARNESS_APPEND_PROMPT_CHARS - 3)}...`;
}

const RATE_LIMIT_OR_QUOTA_RE = /\b(?:429|rate[_\s-]?limit(?:ed)?|too many requests|quota[\s_-]?exceeded|insufficient[_\s-]?quota|usage[\s_-]?limit|overloaded_error)\b/i;

/** Detect vendor rate-limit / quota failures so harnesses surface them immediately with zero retry loops. */
export function isRateLimitOrQuotaError(errorOrMessage: unknown): boolean {
  const msg = errorOrMessage instanceof Error ? errorOrMessage.message : String(errorOrMessage ?? '');
  return RATE_LIMIT_OR_QUOTA_RE.test(msg);
}
