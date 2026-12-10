/**
 * Hard Anti-Ban Environment & Prompt Guardrails for Hosted CLI Harnesses.
 *
 * Combines official-protocol hosting invariants across GoodVibes, Infinitary,
 * and T3 Code:
 * - Never reads or extracts vendor OAuth credentials (~/.claude/.credentials.json,
 *   macOS Keychain Claude tokens, ~/.codex/auth.json, antigravity-oauth-token).
 * - Never sets ANTHROPIC_BASE_URL to a proxy or MITM endpoint, and strips any
 *   injected ANTHROPIC_BASE_URL override from every hosted harness env.
 * - Strips inherited nested host-session variables so a hosted CLI never
 *   impersonates or attaches to a parent Claude Code or Electron host session.
 * - Identifies honestly via CLAUDE_CODE_ENTRYPOINT='goodvibes' and never
 *   mutates HOME (leaving CLAUDE_CONFIG_DIR unset for ~/.claude so macOS
 *   Keychain lookup never breaks, while preserving non-default profile dirs).
 * - Sets Claude production hygiene switches (auto-memory off, hidden turn-1
 *   terminal-title LLM call off, session-state idle events on) and strips
 *   ambient API/OAuth/compaction-override vars so Claude subscriptions stay
 *   clean and predictable.
 * - Scrubs all ambient Gemini/Google/Vertex/GCloud API key & project vars on
 *   Antigravity (`agy acp`), disables `agy` mid-run auto-update (`="true"`),
 *   hides account banners, enables Linux CA bundle fallback, and scopes
 *   `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` to explicit isolated `--gemini-dir`
 *   profiles.
 * - Keeps system-prompt append concise (workspace + attached MCP server context).
 */
import { existsSync } from 'node:fs';
import { posix as posixPath, win32 as win32Path } from 'node:path';
import { MAX_HARNESS_APPEND_PROMPT_CHARS, type HostedHarnessId } from './types.js';

/** Honest entrypoint identifier for hosted Claude Code sessions. */
export const CLAUDE_CODE_ENTRYPOINT_VALUE = 'goodvibes';

/**
 * Inherited host-session variables stripped before spawning any hosted harness
 * so nested processes do not bind to an enclosing Claude Code / Electron host.
 */
export const CLAUDE_HOST_SESSION_ENV_VARS = [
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
] as const;

/**
 * Variables that could redirect official vendor CLI API traffic through an
 * unauthorized proxy or MITM endpoint. Stripped unconditionally for all hosted
 * harnesses.
 */
export const FORBIDDEN_CLAUDE_PROXY_ENV_VARS = [
  'ANTHROPIC_BASE_URL',
] as const;

/**
 * Anthropic API/Bearer/ambient OAuth and storage variables stripped inside
 * `sanitizeClaudeHostEnvironment` (`claude-code` and `acp`) so the hosted
 * `claude` CLI always uses the user's own Claude Code subscription sign-in
 * (`claude auth login`) rather than accidentally billing an ambient API key,
 * leaking an ambient OAuth token, or hashing the wrong Keychain item.
 */
export const FORBIDDEN_CLAUDE_SUBSCRIPTION_AUTH_ENV_VARS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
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
] as const;

/**
 * Ambient compaction-override variables stripped for hosted Claude sessions so
 * host shell overrides cannot silently disable compaction or break context bounds.
 */
export const FORBIDDEN_CLAUDE_COMPACTION_OVERRIDE_ENV_VARS = [
  'DISABLE_COMPACT',
  'DISABLE_AUTO_COMPACT',
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
  'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE',
  'CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE',
] as const;

/**
 * Claude Code production hygiene environment variables applied on every hosted
 * Claude session:
 * - `CLAUDE_CODE_DISABLE_AUTO_MEMORY`: stops fleet worktrees from polluting or
 *   sharing `~/.claude/projects/.../memory/MEMORY.md`.
 * - `CLAUDE_CODE_DISABLE_TERMINAL_TITLE`: skips Claude Code's hidden extra
 *   turn-1 small-model request for generating a terminal window title.
 * - `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS`: emits structured idle signals.
 */
export const CLAUDE_SESSION_HARDENING_ENV_VARS = {
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
  CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
} as const;

/**
 * Ambient Gemini / Google Cloud / Vertex AI / Antigravity variables stripped
 * inside `sanitizeAntigravityHostEnvironment` so exported API keys or GCP
 * settings cannot hijack a user's Google account Antigravity subscription, and
 * inherited browser/update/Crashpad pipes cannot interfere with `agy acp`.
 */
export const FORBIDDEN_ANTIGRAVITY_ENV_VARS = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_GEMINI_BASE_URL',
  'GEMINI_BASE_URL',
  'GOOGLE_VERTEX_BASE_URL',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_PROJECT_ID',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GCLOUD_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
  'AGY_ACP_CCPA_PROJECT',
  'AGY_ACP_ENABLE_OAUTH',
  'GEMINI_HOME',
  'AGY_ACP_FORCE_FILE_STORAGE',
  'AGY_CLI_FORCE_FILE_TOKEN_STORAGE',
  'AGY_CLI_DISABLE_AUTO_UPDATE',
  'AGY_CLI_HIDE_ACCOUNT_INFO',
  'BROWSER',
  'PYTHONUNBUFFERED',
  'CHROME_CRASHPAD_PIPE_NAME',
] as const;

/**
 * Ambient Meta API key variables stripped inside `sanitizeMuseHostEnvironment`
 * (matching T3 Code's `makeMuseEnvironment`) so the hosted `muse` CLI always
 * uses the user's `muse login` subscription rather than billing pay-as-you-go
 * API tokens.
 */
export const FORBIDDEN_MUSE_ENV_VARS = [
  'META_API_KEY',
] as const;

const LINUX_CA_BUNDLE_CANDIDATES = [
  '/etc/ssl/certs/ca-bundle.crt',
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt',
  '/etc/ssl/cert.pem',
] as const;

export interface SanitizeClaudeEnvOptions {
  /** Optional explicit CLAUDE_CONFIG_DIR; never changes HOME and omitted when equal to default ~/.claude. */
  readonly claudeConfigDir?: string | undefined;
  /** Optional extra environment variables; guardrails still strip forbidden vars. */
  readonly extraEnv?: Readonly<Record<string, string | undefined>> | undefined;
  /** Optional platform override for deterministic tests. */
  readonly platform?: NodeJS.Platform | undefined;
}

export interface SanitizeAntigravityEnvOptions {
  /** Optional explicit isolated `--gemini-dir` profile folder; enables file token storage when set. */
  readonly geminiDir?: string | undefined;
  /** Optional extra environment variables; guardrails still strip forbidden vars. */
  readonly extraEnv?: Readonly<Record<string, string | undefined>> | undefined;
  /** Optional platform override for deterministic tests. */
  readonly platform?: NodeJS.Platform | undefined;
  /** Optional file-existence probe for Linux CA bundle fallback in deterministic tests. */
  readonly fileExists?: ((path: string) => boolean) | undefined;
}

export interface SanitizeHarnessEnvOptions {
  readonly claudeConfigDir?: string | undefined;
  readonly geminiDir?: string | undefined;
  readonly extraEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly fileExists?: ((path: string) => boolean) | undefined;
}

function copyDefinedEnv(source: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'string') {
      out[key] = value;
    }
  }
  return out;
}

const STRIPPED_ENV_VAR_NAMES_UPPER: ReadonlySet<string> = new Set(
  [...CLAUDE_HOST_SESSION_ENV_VARS, ...FORBIDDEN_CLAUDE_PROXY_ENV_VARS].map((name) => name.toUpperCase()),
);

const STRIPPED_CLAUDE_AUTH_ENV_VAR_NAMES_UPPER: ReadonlySet<string> = new Set(
  [
    ...FORBIDDEN_CLAUDE_SUBSCRIPTION_AUTH_ENV_VARS,
    ...FORBIDDEN_CLAUDE_COMPACTION_OVERRIDE_ENV_VARS,
  ].map((name) => name.toUpperCase()),
);

const STRIPPED_ANTIGRAVITY_ENV_VAR_NAMES_UPPER: ReadonlySet<string> = new Set(
  FORBIDDEN_ANTIGRAVITY_ENV_VARS.map((name) => name.toUpperCase()),
);

const STRIPPED_MUSE_ENV_VAR_NAMES_UPPER: ReadonlySet<string> = new Set(
  FORBIDDEN_MUSE_ENV_VARS.map((name) => name.toUpperCase()),
);

/**
 * Strip all nested host-session variables and forbidden proxy override
 * variables case-insensitively so Windows case-variant env keys (e.g.
 * `anthropic_base_url`, `ClaudeCode`) can never slip through.
 */
function stripForbiddenEnvVars(env: Record<string, string>, stripClaudeAuth = false): void {
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      STRIPPED_ENV_VAR_NAMES_UPPER.has(upper)
      || (stripClaudeAuth && STRIPPED_CLAUDE_AUTH_ENV_VAR_NAMES_UPPER.has(upper))
    ) {
      delete env[key];
    }
  }
}

function deleteEnvKeyCaseInsensitive(env: Record<string, string>, targetUpper: string): void {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === targetUpper) {
      delete env[key];
    }
  }
}

function getEnvValueCaseInsensitive(
  env: Readonly<Record<string, string | undefined>>,
  targetUpper: string,
): string | undefined {
  if (typeof env[targetUpper] === 'string') {
    return env[targetUpper];
  }
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === targetUpper && typeof value === 'string') {
      return value;
    }
  }
  return undefined;
}

function normalizePathForComparison(pathValue: string, platform: NodeJS.Platform): string {
  const pathApi = platform === 'win32' ? win32Path : posixPath;
  const normalized = pathApi.normalize(pathValue).replace(/[\\/]+$/, '');
  return (platform === 'win32' || platform === 'darwin') ? normalized.toLowerCase() : normalized;
}

/**
 * Setting `CLAUDE_CONFIG_DIR` even to the default `~/.claude` causes Claude
 * Code to hash the path into its macOS Keychain service name and miss the
 * user's Terminal login. Leave `CLAUDE_CONFIG_DIR` unset whenever it matches
 * the default `~/.claude` folder. Relative paths are never treated as default
 * `~/.claude` so daemon `process.cwd() === $HOME` cannot silently strip a
 * workspace-relative config dir.
 */
function isDefaultClaudeConfigDir(
  configDir: string,
  homeDir: string | undefined,
  platform: NodeJS.Platform,
): boolean {
  const trimmedHome = homeDir?.trim();
  const trimmed = configDir.trim();
  if (!trimmedHome || !trimmed) return false;
  const pathApi = platform === 'win32' ? win32Path : posixPath;
  const expanded = trimmed === '~'
    ? trimmedHome
    : trimmed.startsWith('~/') || trimmed.startsWith('~\\')
      ? pathApi.join(trimmedHome, trimmed.slice(2))
      : trimmed;
  if (!pathApi.isAbsolute(trimmedHome) || !pathApi.isAbsolute(expanded)) {
    return false;
  }
  return normalizePathForComparison(expanded, platform) === normalizePathForComparison(pathApi.join(trimmedHome, '.claude'), platform);
}

function applySafeExtraEnv(
  env: Record<string, string>,
  extraEnv: Readonly<Record<string, string | undefined>> | undefined,
): void {
  if (!extraEnv) return;
  for (const [key, value] of Object.entries(extraEnv)) {
    const upper = key.toUpperCase();
    // Never allow caller extraEnv to overwrite HOME or USERPROFILE (breaks OS keyring/login).
    if (upper === 'HOME' || upper === 'USERPROFILE') continue;
    // Clear any prior case-variant so explicit extraEnv always takes precedence cleanly.
    deleteEnvKeyCaseInsensitive(env, upper);
    if (value !== undefined) {
      env[key] = value;
    }
  }
}

function restorePreservedHomeVars(
  env: Record<string, string>,
  baseEnv: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const originalHome = getEnvValueCaseInsensitive(baseEnv, 'HOME');
  const originalUserProfile = getEnvValueCaseInsensitive(baseEnv, 'USERPROFILE');
  if (originalHome !== undefined) {
    deleteEnvKeyCaseInsensitive(env, 'HOME');
    env['HOME'] = originalHome;
  }
  if (originalUserProfile !== undefined) {
    deleteEnvKeyCaseInsensitive(env, 'USERPROFILE');
    env['USERPROFILE'] = originalUserProfile;
  }
  const nonEmptyHome = originalHome?.trim() ? originalHome : undefined;
  const nonEmptyUserProfile = originalUserProfile?.trim() ? originalUserProfile : undefined;
  return nonEmptyHome ?? nonEmptyUserProfile;
}

function resolveLinuxCaBundle(
  baseEnv: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
  fileExists: (path: string) => boolean,
): string | undefined {
  if (platform !== 'linux') return undefined;
  const existingCertFile = getEnvValueCaseInsensitive(baseEnv, 'SSL_CERT_FILE')?.trim();
  const existingCertDir = getEnvValueCaseInsensitive(baseEnv, 'SSL_CERT_DIR')?.trim();
  if (existingCertFile || existingCertDir) {
    return undefined;
  }
  const nixCert = getEnvValueCaseInsensitive(baseEnv, 'NIX_SSL_CERT_FILE')?.trim();
  const candidates: string[] = [];
  if (nixCert && nixCert.startsWith('/')) {
    candidates.push(nixCert);
  }
  candidates.push(...LINUX_CA_BUNDLE_CANDIDATES);
  for (const candidate of candidates) {
    try {
      if (fileExists(candidate)) return candidate;
    } catch {
      // Ignore unreadable candidate path.
    }
  }
  return undefined;
}

/**
 * Build a ToS-safe environment for hosting the user's installed `claude` CLI
 * binary directly (or Claude-backed ACP adapters such as `claude-code-acp`).
 *
 * - Strips all 13 nested host-session variables (`CLAUDECODE`, etc. + `ELECTRON_RUN_AS_NODE`)
 *   case-insensitively.
 * - Strips `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`,
 *   cloud-redirect vars (`CLAUDE_CODE_USE_BEDROCK`/`VERTEX`/`FOUNDRY` and their
 *   base URLs), `CLAUDE_CODE_OAUTH_TOKEN*`, `CLAUDE_SECURESTORAGE_CONFIG_DIR`,
 *   and compaction-override vars (from both inherited env and `extraEnv`,
 *   case-insensitively) so the CLI never proxies or redirects traffic and
 *   always uses the user's Claude Code subscription sign-in (`claude auth login`).
 * - Preserves `HOME` and `USERPROFILE` verbatim so Keychain and vendor CLI login work.
 * - Preserves non-default `CLAUDE_CONFIG_DIR` or applies `options.claudeConfigDir`,
 *   and leaves `CLAUDE_CONFIG_DIR` unset when equal to default `~/.claude` so
 *   macOS Keychain lookup matches the user's Terminal sign-in.
 * - Applies Claude production hygiene switches (`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`,
 *   `CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1`, `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1`).
 * - Sets `CLAUDE_CODE_ENTRYPOINT` to `'goodvibes'`.
 */
export function sanitizeClaudeHostEnvironment(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  options: SanitizeClaudeEnvOptions = {},
): Record<string, string> {
  const platform = options.platform ?? process.platform;
  const env = copyDefinedEnv(baseEnv);
  applySafeExtraEnv(env, options.extraEnv);
  stripForbiddenEnvVars(env, true);
  const effectiveHome = restorePreservedHomeVars(env, baseEnv);

  const explicitConfigDir = options.claudeConfigDir?.trim();
  const inheritedConfigDir = getEnvValueCaseInsensitive(env, 'CLAUDE_CONFIG_DIR')?.trim();
  const candidateConfigDir = explicitConfigDir || inheritedConfigDir;
  deleteEnvKeyCaseInsensitive(env, 'CLAUDE_CONFIG_DIR');
  if (candidateConfigDir && !isDefaultClaudeConfigDir(candidateConfigDir, effectiveHome, platform)) {
    env['CLAUDE_CONFIG_DIR'] = candidateConfigDir;
  }

  for (const [key, value] of Object.entries(CLAUDE_SESSION_HARDENING_ENV_VARS)) {
    deleteEnvKeyCaseInsensitive(env, key.toUpperCase());
    env[key] = value;
  }

  // Always identify honestly as GoodVibes.
  deleteEnvKeyCaseInsensitive(env, 'CLAUDE_CODE_ENTRYPOINT');
  env['CLAUDE_CODE_ENTRYPOINT'] = CLAUDE_CODE_ENTRYPOINT_VALUE;
  return env;
}

/**
 * Build a ToS-safe environment for hosting the user's installed Antigravity
 * CLI (`agy acp`) on their Google account subscription.
 *
 * - Strips all ambient Gemini/Google/Vertex/GCloud API keys, base URLs, and
 *   project vars so exported keys/endpoints cannot hijack a Google subscription.
 * - Strips nested Claude/Electron/Crashpad/BROWSER vars and `ANTHROPIC_BASE_URL`.
 * - Preserves `HOME` and `USERPROFILE` verbatim so default OS keyring/login works.
 * - Sets `AGY_CLI_DISABLE_AUTO_UPDATE="true"` (must be `"true"`, never `"1"`),
 *   `AGY_CLI_HIDE_ACCOUNT_INFO="true"`, and `PYTHONUNBUFFERED="1"`.
 * - Sets `AGY_CLI_FORCE_FILE_TOKEN_STORAGE="1"` when a valid non-flag isolated
 *   `geminiDir` profile folder is configured.
 * - Sets `SSL_CERT_FILE` to a valid Linux CA bundle when unset on Linux.
 */
export function sanitizeAntigravityHostEnvironment(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  options: SanitizeAntigravityEnvOptions = {},
): Record<string, string> {
  const env = copyDefinedEnv(baseEnv);
  applySafeExtraEnv(env, options.extraEnv);

  stripForbiddenEnvVars(env, false);
  for (const key of Object.keys(env)) {
    if (STRIPPED_ANTIGRAVITY_ENV_VAR_NAMES_UPPER.has(key.toUpperCase())) {
      delete env[key];
    }
  }

  restorePreservedHomeVars(env, baseEnv);

  const caBundle = resolveLinuxCaBundle(
    env,
    options.platform ?? process.platform,
    options.fileExists ?? existsSync,
  );
  if (caBundle) {
    deleteEnvKeyCaseInsensitive(env, 'SSL_CERT_FILE');
    env['SSL_CERT_FILE'] = caBundle;
  }

  // `agy` disables self-update only for `"true"`, never `"1"`.
  env['AGY_CLI_DISABLE_AUTO_UPDATE'] = 'true';
  env['AGY_CLI_HIDE_ACCOUNT_INFO'] = 'true';
  env['PYTHONUNBUFFERED'] = '1';

  const explicitGeminiDir = options.geminiDir?.trim();
  if (explicitGeminiDir && !explicitGeminiDir.startsWith('-')) {
    env['GEMINI_HOME'] = explicitGeminiDir;
    env['AGY_ACP_FORCE_FILE_STORAGE'] = '1';
    env['AGY_CLI_FORCE_FILE_TOKEN_STORAGE'] = '1';
    // Antigravity 1.5 keeps Google sign-ins in one OS keyring entry across all
    // profiles unless SSH_CONNECTION is set, in which case it uses the isolated
    // profile's file token storage (matching T3 Code).
    const inheritedSsh = getEnvValueCaseInsensitive(baseEnv, 'SSH_CONNECTION')?.trim();
    deleteEnvKeyCaseInsensitive(env, 'SSH_CONNECTION');
    env['SSH_CONNECTION'] = inheritedSsh || '127.0.0.1 0 127.0.0.1 0';
  }

  return env;
}

/**
 * Build a sanitized environment for `agy usage --json` running against a
 * private `usage-home` containing a copied OAuth token (`agy usage` ignores
 * `GEMINI_HOME` and always reads `$HOME/.gemini/antigravity-cli/...`).
 */
export function buildAntigravityUsageEnvironment(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  usageHome: string,
  options: {
    readonly platform?: NodeJS.Platform | undefined;
    readonly fileExists?: ((path: string) => boolean) | undefined;
  } = {},
): Record<string, string> {
  const env = copyDefinedEnv(baseEnv);
  stripForbiddenEnvVars(env, false);
  for (const key of Object.keys(env)) {
    if (STRIPPED_ANTIGRAVITY_ENV_VAR_NAMES_UPPER.has(key.toUpperCase())) {
      delete env[key];
    }
  }
  const caBundle = resolveLinuxCaBundle(
    env,
    options.platform ?? process.platform,
    options.fileExists ?? existsSync,
  );
  if (caBundle) {
    deleteEnvKeyCaseInsensitive(env, 'SSL_CERT_FILE');
    env['SSL_CERT_FILE'] = caBundle;
  }
  deleteEnvKeyCaseInsensitive(env, 'HOME');
  deleteEnvKeyCaseInsensitive(env, 'USERPROFILE');
  env['HOME'] = usageHome;
  env['USERPROFILE'] = usageHome;
  const inheritedSsh = getEnvValueCaseInsensitive(baseEnv, 'SSH_CONNECTION')?.trim();
  deleteEnvKeyCaseInsensitive(env, 'SSH_CONNECTION');
  env['SSH_CONNECTION'] = inheritedSsh || '127.0.0.1 0 127.0.0.1 0';
  env['AGY_ACP_FORCE_FILE_STORAGE'] = '1';
  env['AGY_CLI_FORCE_FILE_TOKEN_STORAGE'] = '1';
  env['AGY_CLI_DISABLE_AUTO_UPDATE'] = 'true';
  return env;
}

/**
 * Build a ToS-safe environment for hosting the user's installed Muse Code CLI
 * (`muse serve`) on their Meta AI / Muse Code subscription (matching T3 Code's
 * `makeMuseEnvironment`).
 *
 * - Strips `META_API_KEY` case-insensitively so `muse` always runs on the user's
 *   `muse login` subscription instead of pay-as-you-go API billing.
 * - Strips nested Claude/Electron host-session vars and `ANTHROPIC_BASE_URL`.
 * - Preserves `HOME` and `USERPROFILE` verbatim.
 * - Sets `MUSE_NO_AUTO_UPDATE='1'` so `muse` never self-updates mid-session.
 */
export function sanitizeMuseHostEnvironment(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  options: Pick<SanitizeHarnessEnvOptions, 'extraEnv'> = {},
): Record<string, string> {
  const env = copyDefinedEnv(baseEnv);
  applySafeExtraEnv(env, options.extraEnv);
  stripForbiddenEnvVars(env, false);
  for (const key of Object.keys(env)) {
    if (STRIPPED_MUSE_ENV_VAR_NAMES_UPPER.has(key.toUpperCase())) {
      delete env[key];
    }
  }
  restorePreservedHomeVars(env, baseEnv);
  deleteEnvKeyCaseInsensitive(env, 'MUSE_NO_AUTO_UPDATE');
  env['MUSE_NO_AUTO_UPDATE'] = '1';
  return env;
}

/**
 * Build a sanitized environment for any hosted CLI harness (`claude-code`,
 * `codex`, `antigravity`, `muse`, `opencode`, `acp`).
 *
 * - `'claude-code'` and `'acp'` route through {@link sanitizeClaudeHostEnvironment}.
 * - `'antigravity'` routes through {@link sanitizeAntigravityHostEnvironment}.
 * - `'muse'` routes through {@link sanitizeMuseHostEnvironment}.
 * - `'codex'` and `'opencode'` strip nested host-session vars and
 *   `ANTHROPIC_BASE_URL` while keeping their own auth env intact.
 */
export function sanitizeHarnessEnvironment(
  harnessId: HostedHarnessId,
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  options: SanitizeHarnessEnvOptions = {},
): Record<string, string> {
  if (harnessId === 'claude-code' || harnessId === 'acp') {
    return sanitizeClaudeHostEnvironment(baseEnv, options);
  }
  if (harnessId === 'antigravity') {
    return sanitizeAntigravityHostEnvironment(baseEnv, options);
  }
  if (harnessId === 'muse') {
    return sanitizeMuseHostEnvironment(baseEnv, options);
  }

  const env = copyDefinedEnv(baseEnv);
  applySafeExtraEnv(env, options.extraEnv);
  stripForbiddenEnvVars(env, false);
  restorePreservedHomeVars(env, baseEnv);

  return env;
}

/**
 * Build a concise append-only system prompt context block for a hosted harness
 * containing only the workspace path and attached GoodVibes MCP server context.
 * Never replaces or strips the vendor's built-in system prompt preset.
 */
export function buildConciseHarnessAppendPrompt(input: {
  readonly cwd: string;
  readonly mcpServerNames?: readonly string[] | undefined;
  readonly extraAppend?: string | undefined;
}): string {
  const parts: string[] = [
    `Workspace directory: ${input.cwd}`,
  ];
  const servers = (input.mcpServerNames ?? []).map((name) => name.trim()).filter(Boolean);
  if (servers.length > 0) {
    parts.push(`GoodVibes MCP servers attached: ${servers.join(', ')}.`);
  }
  const extra = input.extraAppend?.trim();
  if (extra) {
    parts.push(extra);
  }
  const combined = parts.join('\n');
  if (combined.length <= MAX_HARNESS_APPEND_PROMPT_CHARS) {
    return combined;
  }
  return `${combined.slice(0, MAX_HARNESS_APPEND_PROMPT_CHARS - 3)}...`;
}

/**
 * Detect vendor HTTP 429 / rate-limit / quota-exhausted errors so hosted
 * adapters surface them immediately and never run aggressive retry loops.
 */
export function isRateLimitOrQuotaError(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes('429')
    || normalized.includes('rate limit')
    || normalized.includes('rate_limit')
    || normalized.includes('too many requests')
    || normalized.includes('quota exceeded')
    || normalized.includes('insufficient_quota')
    || normalized.includes('usage limit')
  );
}
