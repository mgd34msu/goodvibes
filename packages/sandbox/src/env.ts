export const SECRET_ENV_PATTERN = /^(?:PGPASSWORD|MYSQL_PWD)$|(?:^|_)(?:API_?KEYS?|SECRETS?|TOKENS?|PASSWORDS?|PASSWD|PRIVATE_?KEYS?|ACCESS_?KEYS?|CREDENTIALS?|AUTH)(?:$|_)/i;

export const DANGEROUS_INJECTION_ENV_KEYS: ReadonlySet<string> = new Set([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'LD_DEBUG_OUTPUT',
  'LD_DYNAMIC_WEAK',
  'GLIBC_TUNABLES',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'BASH_ENV',
  'BASHOPTS',
  'ENV',
  'FPATH',
  'NODE_OPTIONS',
  'NODE_PATH',
  'BUN_OPTIONS',
  'BUN_BE_BUN',
  'HOSTALIASES',
  'CARGO_BUILD_RUSTC_WRAPPER',
  'CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER',
  'CARGO_BUILD_RUSTC',
  'CARGO_BUILD_RUSTDOC',
  'CARGO_ENCODED_RUSTFLAGS',
  'CARGO_ENCODED_RUSTDOCFLAGS',
  'CARGO_HOME',
  'RUSTC',
  'RUSTC_WRAPPER',
  'RUSTC_WORKSPACE_WRAPPER',
  'RUSTDOC',
  'RUSTFLAGS',
  'RUSTDOCFLAGS',
  'GOFLAGS',
  'GOENV',
  'GOCACHEPROG',
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
  'JDK_JAVA_OPTIONS',
  'DOTNET_STARTUP_HOOKS',
  'COMPLUS_STARTUP_HOOKS',
  'CORECLR_ENABLE_PROFILING',
  'CORECLR_PROFILER',
  'CORECLR_PROFILER_PATH',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
  'GIT_PAGER',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
  'GIT_ASKPASS',
  'GIT_PROXY_COMMAND',
  'GIT_EXTERNAL_DIFF',
  'GIT_TEMPLATE_DIR',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_DIR',
  'GIT_COMMON_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONINSPECT',
  'PYTHONUSERBASE',
  'PYTHONBREAKPOINT',
  'PYTHONPLATLIBDIR',
  'PERL5OPT',
  'PERL5LIB',
  'PERLLIB',
  'PERL5DB',
  'PERL5DB_CMD',
  'RUBYOPT',
  'RUBYLIB',
  'LUA_INIT',
  'ZDOTDIR',
  'SHELLOPTS',
  'PS4',
  'PROMPT_COMMAND',
  'IFS',
  'GCONV_PATH',
  'RIPGREP_CONFIG_PATH',
  'RSYNC_RSH',
  'RSYNC_CONNECT_PROG',
  'NPM_CONFIG_SCRIPT_SHELL',
  'NPM_CONFIG_ONLOAD_SCRIPT',
  'NPM_CONFIG_USERCONFIG',
  'LESSOPEN',
  'LESSCLOSE',
  'TAR_OPTIONS',
  'MAKEFLAGS',
  'GNUMAKEFLAGS',
  'SSH_ASKPASS',
  'SUDO_ASKPASS',
  'WGET_ASKPASS',
  'WGETRC',
  'CURL_HOME',
  'OPENSSL_CONF',
  'OPENSSL_ENGINES',
  'OPENSSL_MODULES',
  'PHPRC',
  'PHP_INI_SCAN_DIR',
  'AWKPATH',
  'AWKLIBPATH',
  'GEM_PATH',
  'GEM_HOME',
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'R_PROFILE',
  'R_PROFILE_USER',
]);

/**
 * TLS CA override variables stripped from sandboxed child process environments in
 * `buildSanitizedEnv` unless explicitly permitted via `allowDangerousEnvKeys`.
 * Kept separate from `DANGEROUS_INJECTION_ENV_KEYS` so external CLI harness sanitizers
 * that explicitly forward enterprise Linux CA bundles via `stripDynamicLinkerEnv` are
 * not silently broken.
 */
export const SANDBOX_TLS_OVERRIDE_ENV_KEYS: ReadonlySet<string> = new Set([
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
]);

/**
 * Of all these, what only names folders, a settings file or a certificate. What the person has set themselves reaches their
 * commands, as in their terminal. Git's own are missing: its settings come to a command in another way, see `git-identity.ts`.
 */
const NAMES_OF_PLACES: ReadonlySet<string> = new Set([
  'CARGO_HOME',
  'GOENV',
  'NODE_PATH',
  'NODE_EXTRA_CA_CERTS',
  'NPM_CONFIG_USERCONFIG',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'OPENSSL_CONF',
  'OPENSSL_ENGINES',
  'OPENSSL_MODULES',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONUSERBASE',
  'PYTHONPLATLIBDIR',
  'PYTHONSTARTUP',
  'PERL5LIB',
  'PERLLIB',
  'RUBYLIB',
  'GEM_HOME',
  'GEM_PATH',
  'PHPRC',
  'PHP_INI_SCAN_DIR',
  'AWKPATH',
  'AWKLIBPATH',
  'R_PROFILE',
  'R_PROFILE_USER',
  'RIPGREP_CONFIG_PATH',
  'WGETRC',
  'CURL_HOME',
  'HOSTALIASES',
  'ZDOTDIR',
  'FPATH',
]);

/** Whether the person has set this where GoodVibes runs. What a repository, a plugin or a call brings has another value there, or none. */
const isOwnPlace = (key: string, value: string): boolean => NAMES_OF_PLACES.has(key.toUpperCase()) && process.env[key] === value;

export function isDangerousEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    DANGEROUS_INJECTION_ENV_KEYS.has(upper)
    || upper.startsWith('LD_')
    || upper.startsWith('DYLD_')
    || upper.startsWith('BASH_FUNC_')
    || upper.startsWith('BUN_INSPECT')
    || upper.startsWith('BUN_JSC_')
    || upper.startsWith('JSC_')
    || upper.startsWith('NODE_INSPECT')
    || upper.startsWith('GIT_CONFIG_KEY_')
    || upper.startsWith('GIT_CONFIG_VALUE_')
    || upper.startsWith('CORECLR_PROFILER')
    || upper.startsWith('LUA_INIT_')
    || (upper.startsWith('CARGO_TARGET_') && (
      upper.endsWith('_LINKER')
      || upper.endsWith('_RUNNER')
      || upper.endsWith('_RUSTFLAGS')
    ))
  );
}

/** Strip dynamic-linker and shell-startup injection variables case-insensitively. */
export function stripDynamicLinkerEnv(
  env: Readonly<Record<string, string | undefined>>,
  allowDangerousEnvKeys: readonly string[] = [],
): Record<string, string> {
  const allowDangerous = new Set(allowDangerousEnvKeys.map((k) => k.trim().toUpperCase()).filter(Boolean));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (isDangerousEnvKey(k) && !allowDangerous.has(k.toUpperCase())) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Where the SSH agent of the person is, for a command that runs without a sandbox, as in their terminal. That is a path and no password,
 * but whoever gets there can sign in with their keys.
 */
export const sshAgentFor = (
  containment: 'active' | 'unavailable' | 'host', { SSH_AUTH_SOCK }: Readonly<Record<string, string | undefined>> = process.env,
): Readonly<Record<string, string>> => (containment !== 'active' && SSH_AUTH_SOCK ? { SSH_AUTH_SOCK } : {});

/**
 * Build a sanitized environment for child processes, stripping ambient secret keys and injection vars.
 * `allowDangerousEnvKeys` is honored ONLY for explicit `overrides` (case-insensitively), never for ambient `baseEnv`.
 * What the person has set themselves and only names a place stays (see `NAMES_OF_PLACES`), never what `overrides` say about it.
 */
export function buildSanitizedEnv(
  baseEnv: Record<string, string | undefined>,
  overrides?: Record<string, string | undefined>,
  allowSecretEnvKeys: readonly string[] = [],
  allowDangerousEnvKeys: readonly string[] = [],
): Record<string, string> {
  const allow = new Set(allowSecretEnvKeys);
  const allowDangerous = new Set(allowDangerousEnvKeys.map((k) => k.trim().toUpperCase()).filter(Boolean));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if ((isDangerousEnvKey(k) || SANDBOX_TLS_OVERRIDE_ENV_KEYS.has(upper)) && !isOwnPlace(k, v)) continue;
    if (!allow.has(k) && SECRET_ENV_PATTERN.test(k)) continue;
    out[k] = v;
  }
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      const upper = k.toUpperCase();
      if ((isDangerousEnvKey(k) || SANDBOX_TLS_OVERRIDE_ENV_KEYS.has(upper)) && !allowDangerous.has(upper)) continue;
      if (v === undefined) delete out[k];
      else out[k] = v;
    }
  }
  return out;
}
