/**
 * Hard Anti-Ban Environment & Prompt Guardrails for Hosted CLI Harnesses.
 *
 * Enforces T3 Code's official-protocol hosting invariants:
 * - Never reads or extracts vendor OAuth credentials (~/.claude/.credentials.json,
 *   macOS Keychain Claude tokens, ~/.codex/auth.json).
 * - Never sets ANTHROPIC_BASE_URL to a proxy or MITM endpoint, and strips any
 *   injected ANTHROPIC_BASE_URL override from the hosted Claude process env.
 * - Strips inherited nested host-session variables so a hosted CLI never
 *   impersonates or attaches to a parent Claude Code or Electron host session.
 * - Identifies honestly via CLAUDE_CODE_ENTRYPOINT='goodvibes' and never
 *   mutates HOME (preserves CLAUDE_CONFIG_DIR when set so Keychain/login work).
 * - Keeps system-prompt append concise (workspace + attached MCP server context).
 */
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
 * Anthropic API/Bearer token variables stripped inside `sanitizeClaudeHostEnvironment`
 * (`claude-code` and `acp`) so the hosted `claude` CLI always uses the user's
 * Claude Code subscription sign-in (`claude auth login`) rather than accidentally
 * billing an API key. Multi-provider harnesses like `opencode` keep their own env.
 */
export const FORBIDDEN_CLAUDE_SUBSCRIPTION_AUTH_ENV_VARS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
] as const;

export interface SanitizeClaudeEnvOptions {
  /** Optional explicit CLAUDE_CONFIG_DIR; never changes HOME. */
  readonly claudeConfigDir?: string | undefined;
  /** Optional extra environment variables; guardrails still strip forbidden vars. */
  readonly extraEnv?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface SanitizeHarnessEnvOptions {
  readonly claudeConfigDir?: string | undefined;
  readonly extraEnv?: Readonly<Record<string, string | undefined>> | undefined;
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
  FORBIDDEN_CLAUDE_SUBSCRIPTION_AUTH_ENV_VARS.map((name) => name.toUpperCase()),
);

/**
 * Strip all nested host-session variables and forbidden proxy override
 * variables case-insensitively so Windows case-variant env keys (e.g.
 * `anthropic_base_url`, `ClaudeCode`) can never slip through.
 */
function stripForbiddenEnvVars(env: Record<string, string>, stripClaudeAuth = false): void {
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (STRIPPED_ENV_VAR_NAMES_UPPER.has(upper) || (stripClaudeAuth && STRIPPED_CLAUDE_AUTH_ENV_VAR_NAMES_UPPER.has(upper))) {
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

/**
 * Build a ToS-safe environment for hosting the user's installed `claude` CLI
 * binary directly (or Claude-backed ACP adapters such as `claude-code-acp`).
 *
 * - Strips all 13 nested host-session variables (`CLAUDECODE`, etc. + `ELECTRON_RUN_AS_NODE`)
 *   case-insensitively.
 * - Strips `ANTHROPIC_BASE_URL` and `ANTHROPIC_API_KEY` (from both inherited env
 *   and `extraEnv`, case-insensitively) so the CLI never proxies traffic and
 *   always uses the user's Claude Code subscription sign-in (`claude auth login`)
 *   rather than accidentally burning API credits.
 * - Preserves `HOME` verbatim so Keychain and vendor CLI login work.
 * - Preserves inherited `CLAUDE_CONFIG_DIR` or applies `options.claudeConfigDir`.
 * - Sets `CLAUDE_CODE_ENTRYPOINT` to `'goodvibes'`.
 */
export function sanitizeClaudeHostEnvironment(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  options: SanitizeClaudeEnvOptions = {},
): Record<string, string> {
  const originalHome = typeof baseEnv['HOME'] === 'string' ? baseEnv['HOME'] : undefined;
  const env = copyDefinedEnv(baseEnv);

  if (options.extraEnv) {
    for (const [key, value] of Object.entries(options.extraEnv)) {
      // Never allow caller extraEnv to overwrite HOME (breaks macOS Keychain login).
      if (key.toUpperCase() === 'HOME') continue;
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }
  }

  stripForbiddenEnvVars(env, true);

  if (originalHome !== undefined) {
    env['HOME'] = originalHome;
  }

  const explicitConfigDir = options.claudeConfigDir?.trim();
  if (explicitConfigDir) {
    deleteEnvKeyCaseInsensitive(env, 'CLAUDE_CONFIG_DIR');
    env['CLAUDE_CONFIG_DIR'] = explicitConfigDir;
  }

  // Always identify honestly as GoodVibes.
  deleteEnvKeyCaseInsensitive(env, 'CLAUDE_CODE_ENTRYPOINT');
  env['CLAUDE_CODE_ENTRYPOINT'] = CLAUDE_CODE_ENTRYPOINT_VALUE;
  return env;
}

/**
 * Build a sanitized environment for any hosted CLI harness (`claude-code`,
 * `codex`, `antigravity`, `opencode`, `acp`).
 *
 * Unconditionally strips `FORBIDDEN_CLAUDE_PROXY_ENV_VARS` (`ANTHROPIC_BASE_URL`)
 * and nested host-session variables case-insensitively for all harnesses.
 * Both `'claude-code'` and `'acp'` (which may host `claude-code-acp`) route
 * through {@link sanitizeClaudeHostEnvironment}.
 */
export function sanitizeHarnessEnvironment(
  harnessId: HostedHarnessId,
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  options: SanitizeHarnessEnvOptions = {},
): Record<string, string> {
  if (harnessId === 'claude-code' || harnessId === 'acp') {
    return sanitizeClaudeHostEnvironment(baseEnv, options);
  }

  const originalHome = typeof baseEnv['HOME'] === 'string' ? baseEnv['HOME'] : undefined;
  const env = copyDefinedEnv(baseEnv);

  if (options.extraEnv) {
    for (const [key, value] of Object.entries(options.extraEnv)) {
      if (key.toUpperCase() === 'HOME') continue;
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }
  }

  stripForbiddenEnvVars(env, true);

  if (originalHome !== undefined) {
    env['HOME'] = originalHome;
  }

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
