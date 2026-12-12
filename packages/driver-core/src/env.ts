import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DriverId } from '@goodvibes/contracts';
import { stripDynamicLinkerEnv } from '@goodvibes/sandbox';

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

const AMBIENT_SECRET_KEY_RE = /(?:^|_)(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|CREDENTIAL|AUTH)(?:$|_)/i;

/**
 * Case-insensitive environment sanitizer for external CLI harnesses.
 * Never mutates `HOME` / `USERPROFILE` so OS keyrings (macOS Keychain, Linux Secret Service) stay intact.
 * Strips nested host-session markers, vendor API keys, `GOODVIBES_*` daemon secrets, and ambient secret env vars.
 */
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

  const baseClean = stripDynamicLinkerEnv(baseEnv);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseClean)) {
    const ku = k.toUpperCase();
    if (stripUpper.has(ku)) continue;
    if (ku.startsWith('GOODVIBES_') && ku !== 'GOODVIBES_ACP_STARTED_FOR') continue;
    if (AMBIENT_SECRET_KEY_RE.test(ku)) continue;
    out[k] = v;
  }
  for (const [k, v] of Object.entries(overrides)) {
    // Delete any case-variant before writing override
    const ku = k.toUpperCase();
    for (const existing of Object.keys(out)) {
      if (existing.toUpperCase() === ku) delete out[existing];
    }
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/**
 * Build production-hardened environment for Claude Code CLI spawns.
 * Critical macOS Keychain rule: omits `CLAUDE_CONFIG_DIR` when targeting default `~/.claude`.
 */
export function buildClaudeHarnessEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  options?: { readonly claudeConfigDir?: string | undefined; readonly extraOverrides?: Readonly<Record<string, string | undefined>> | undefined },
): Record<string, string> {
  const home = baseEnv['HOME']?.trim() || homedir();
  const defaultClaudeDir = home ? resolve(join(home, '.claude')) : '';
  const requestedDir = options?.claudeConfigDir?.trim();
  const isNonDefaultProfile = Boolean(requestedDir && (!defaultClaudeDir || resolve(requestedDir) !== defaultClaudeDir));

  const overrides: Record<string, string | undefined> = {
    CLAUDE_CODE_ENTRYPOINT: 'goodvibes',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
    CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
    DISABLE_AUTOUPDATER: '1',
    ...(isNonDefaultProfile && requestedDir ? { CLAUDE_CONFIG_DIR: resolve(requestedDir) } : { CLAUDE_CONFIG_DIR: undefined }),
    ...(options?.extraOverrides ?? {}),
  };
  return sanitizeSubscriptionCliEnv(baseEnv, ['CLAUDE_CONFIG_DIR'], overrides);
}

/** Build sanitized environment for Muse Code CLI spawns. */
export function buildMuseHarnessEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  extraOverrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return sanitizeSubscriptionCliEnv(baseEnv, ['META_API_KEY', 'META_ACCESS_TOKEN'], {
    MUSE_NO_AUTO_UPDATE: '1',
    ...(extraOverrides ?? {}),
  });
}

/** Build sanitized environment for OpenCode CLI server spawns (preserving HOME, injecting fresh server password). */
export function buildOpenCodeHarnessEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  password: string,
  extraOverrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  if (!password || password.length < 16) {
    throw new Error('OpenCode server password must be at least 16 characters');
  }
  return sanitizeSubscriptionCliEnv(baseEnv, [], {
    OPENCODE_SERVER_PASSWORD: password,
    ...(extraOverrides ?? {}),
  });
}

/** Build sanitized environment for Codex CLI app-server spawns. */
export function buildCodexHarnessEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  extraOverrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return sanitizeSubscriptionCliEnv(baseEnv, [], extraOverrides);
}

/** Build sanitized environment for generic ACP CLI spawns. */
export function buildAcpHarnessEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  extraOverrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return sanitizeSubscriptionCliEnv(baseEnv, [], extraOverrides);
}

/**
 * Resolve existing vendor CLI config/cache directories that must be RW-bound inside
 * OS `bwrap` / Seatbelt sandboxes so contained harnesses can read/refresh their own vendor auth & session caches
 * without ever exposing `$HOME` broadly or `~/.goodvibes` / `~/.ssh` / `~/.aws`.
 */
export function resolveHarnessSandboxBinds(
  driverId: DriverId,
  options?: { readonly claudeConfigDir?: string | undefined; readonly homeDir?: string | undefined },
): { readonly extraRoBinds: string[]; readonly extraRwBinds: string[] } {
  const home = options?.homeDir?.trim() || homedir();
  const rwCandidates: string[] = [];
  const roCandidates: string[] = [];
  if (home) {
    switch (driverId) {
      case 'claude-code':
        rwCandidates.push(join(home, '.claude'), join(home, '.claude.json'), join(home, '.cache', 'claude'));
        if (options?.claudeConfigDir?.trim()) rwCandidates.push(resolve(options.claudeConfigDir.trim()));
        break;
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
      case 'acp':
        // Narrow to known ACP agent config/cache dirs — NEVER RW-bind root ~/.cache
        rwCandidates.push(
          join(home, '.config', 'cursor'),
          join(home, '.kiro'),
          join(home, '.cache', 'cursor'),
          join(home, '.cache', 'kiro'),
          join(home, '.cache', 'claude-code-acp'),
        );
        break;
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
