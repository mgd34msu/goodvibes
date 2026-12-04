import type { RemoteHostCredentialStore, RemoteHostLogger } from '../context.js';
import type { PeerRecord } from '../peer-registry.js';

/**
 * Payload accepted alongside a command on remote.peers.invoke. All fields are
 * optional; backends interpret what they support.
 */
export interface DispatchPayload {
  /** Positional args appended to the command (already tokenized). */
  args?: string[];
  /** Data piped to the process stdin. */
  stdin?: string;
  /**
   * Per-invocation environment for the command that runs (never includes
   * secrets). Names that change which program runs or how it loads are
   * refused when the payload is read. The shell-style backends set it inside
   * the remote shell; it never reaches the local docker, ssh or cloud CLI.
   */
  env?: Record<string, string>;
  /** Hard timeout for synchronous execution, in milliseconds. */
  timeoutMs?: number;
  /** Working directory of the command that runs (the shell-style backends change to it in the remote shell). */
  cwd?: string;
}

export interface BackendDispatchResult {
  exitCode?: number;
  workId?: string;
  stdout: string;
  stderr: string;
}

export interface BackendContext {
  credentials: RemoteHostCredentialStore;
  logger: RemoteHostLogger;
  /** Daemon home dir, used for ephemeral key material under a 0700 subdir. */
  homeDirectory: string;
}

/**
 * A remote execution backend. Each backend dispatches a single command for a
 * given peer and returns the captured stdout/stderr plus an exit code.
 *
 * Backends must NEVER place raw credentials in the returned stdout/stderr or in
 * any thrown error message. Credentials are resolved internally from the daemon
 * credential store via secret references on the peer's backendConfig.
 */
export interface Backend {
  readonly kind: PeerRecord['backendKind'];
  dispatch(
    peer: PeerRecord,
    command: string,
    payload?: DispatchPayload,
  ): Promise<BackendDispatchResult>;
  /**
   * Best-effort cleanup of any on-disk material the backend created (ephemeral
   * key/credential files and their containing dirs). Called from the surface
   * teardown so secrets do not outlive the daemon process. Optional: backends
   * that write nothing to disk omit it.
   */
  teardown?(): Promise<void>;
  /**
   * Remove what the backend holds for one peer (a pooled key file and its
   * connection), when that peer is removed or replaced. Optional: backends
   * that keep nothing per peer omit it.
   */
  forget?(peerId: string): Promise<void>;
}

export const DEFAULT_SYNC_TIMEOUT_MS = 120_000;
export const MAX_SYNC_TIMEOUT_MS = 600_000;

export function resolveTimeout(payload?: DispatchPayload): number {
  const requested = payload?.timeoutMs;
  if (typeof requested === 'number' && Number.isFinite(requested) && requested > 0) {
    return Math.min(requested, MAX_SYNC_TIMEOUT_MS);
  }
  return DEFAULT_SYNC_TIMEOUT_MS;
}

/**
 * A refused or failed backend run. `status` is set when the caller's request is
 * what was wrong (400 bad input, 404 no such backend, 409 a name already taken),
 * so a route answers with it; a failure of the backend itself carries none.
 */
export class BackendDispatchError extends Error {
  readonly code: string;
  readonly status?: number | undefined;
  constructor(message: string, code = 'REMOTE_BACKEND_DISPATCH_FAILED', status?: number) {
    super(message);
    this.name = 'BackendDispatchError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

/**
 * Compose the remote-shell command line for the shell-style backends
 * (docker `sh -c`, ssh remote command, cloud-CLI `--command`/`--scripts`).
 *
 * REMOTE-SHELL SEMANTICS (intentional, documented asymmetry vs local-process):
 * positional `payload.args` are joined onto the command with a single space and
 * are NOT shell-escaped, because these backends hand a single command STRING to
 * a remote shell, the operator's `command` may itself contain pipes, redirects,
 * globs, or quoting that must survive the hop verbatim. The local-process
 * backend, by contrast, never invokes a shell and passes args as discrete argv.
 *
 * The route is admin-only and a model's call is judged by the permission gate
 * on its `command` before it is sent, so callers that need literal arguments
 * pre-quote them inside `command` or `args`.
 *
 * `payload.env` and `payload.cwd` are applied inside the remote shell, quoted,
 * ahead of the command, so they reach the command that runs and never the
 * local CLI that carries it (where a variable such as DOCKER_HOST would send
 * the command somewhere else).
 */
export function buildRemoteShellCommand(command: string, payload?: DispatchPayload): string {
  const line = payload?.args && payload.args.length > 0 ? `${command} ${payload.args.join(' ')}` : command;
  const exports = Object.entries(payload?.env ?? {}).map(([name, value]) => `export ${name}=${quoteShell(value)}; `).join('');
  const cd = payload?.cwd !== undefined ? `cd ${quoteShell(payload.cwd)} && ` : '';
  return `${exports}${cd}${line}`;
}

function quoteShell(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** An environment variable name a shell accepts. */
export const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Whether a payload environment variable would change which program runs or
 * what it loads, so a command allowed by name could run something else.
 */
export function isProgramChangingEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  if (PROGRAM_CHANGING_ENV_NAMES.has(upper)) return true;
  return PROGRAM_CHANGING_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
    || upper.endsWith('_PROXY')
    || TARGET_TOOLCHAIN_ENV_RE.test(upper);
}

const TARGET_TOOLCHAIN_ENV_RE =
  /^(?:(?:HOST|TARGET)_(?:(?:CC|CXX|AR|RANLIB|LD|CFLAGS|CXXFLAGS|CPPFLAGS|LDFLAGS)(?:$|_)|PKG_CONFIG(?:$|_PATH$|_LIBDIR$|_SYSROOT_DIR$))|(?:CC|CXX|AR|RANLIB|CFLAGS|CXXFLAGS|CPPFLAGS|LDFLAGS|PKG_CONFIG(?:_PATH|_LIBDIR|_SYSROOT_DIR)?)_(?:X86_64|AARCH64|ARM[A-Z0-9]*|THUMB[A-Z0-9]*|I[356]86|RISCV(?:32|64)[A-Z0-9]*|POWERPC[A-Z0-9]*|S390X|WASM(?:32|64)|MIPS[A-Z0-9]*|SPARC[A-Z0-9]*|LOONGARCH64)_)/;

const PROGRAM_CHANGING_ENV_NAMES = new Set([
  'PATH', 'HOME', 'SHELL', 'ENV', 'BASH_ENV', 'IFS', 'CDPATH', 'ZDOTDIR', 'PROMPT_COMMAND', 'SHELLOPTS', 'PS4', 'FPATH',
  'XDG_CONFIG_HOME', 'XDG_CONFIG_DIRS', 'XDG_DATA_HOME', 'XDG_DATA_DIRS', 'XDG_CACHE_HOME',
  'NODE_OPTIONS', 'NODE_PATH', 'NODE_COMPILE_CACHE', 'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'ESBUILD_BINARY_PATH',
  'DENO_CERT', 'DENO_TLS_CA_STORE', 'DENO_DIR',
  'PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONHOME', 'PYTHONUSERBASE', 'PYTHONPLATLIBDIR', 'PYTHONPYCACHEPREFIX', 'VIRTUAL_ENV',
  'PYTEST_ADDOPTS', 'PYTEST_PLUGINS',
  'NPM_EXECPATH',
  'PERL5LIB', 'PERL5OPT', 'PERLLIB',
  'RUBYOPT', 'RUBYLIB', 'GEM_HOME', 'GEM_PATH', 'GEM_VENDOR', 'GEMRC', 'RUBYGEMS_GEMDEPS', 'RAKEOPT',
  'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS', 'JAVA_HOME', 'JAVACMD', 'JAVA_OPTS', 'CLASSPATH',
  'M2_HOME', 'MVNW_REPOURL', 'GRADLE_OPTS', 'GRADLE_USER_HOME', 'SBT_OPTS', 'ANT_OPTS', 'ANT_HOME', 'ANT_ARGS', 'ANT_LIB',
  'CSCTOOLPATH', 'CSCTOOLEXE', 'VBCTOOLPATH', 'VBCTOOLEXE', 'FSCTOOLPATH', 'FSCTOOLEXE', 'ROSLYNTARGETSPATH',
  'LANGUAGETARGETS', 'CSHARPTARGETSPATH', 'FSHARPTARGETSPATH', 'VISUALBASICTARGETSPATH',
  'CSHARPCORETARGETSPATH', 'VISUALBASICCORETARGETSPATH', 'COMMONTARGETSPATH', 'BASEINTERMEDIATEOUTPUTPATH',
  'BEFOREMICROSOFTNETSDKTARGETS', 'AFTERMICROSOFTNETSDKTARGETS',
  'BEFORETARGETFRAMEWORKINFERENCETARGETS', 'AFTERTARGETFRAMEWORKINFERENCETARGETS',
  'PREBUILDEVENT', 'POSTBUILDEVENT', 'RUNCOMMAND', 'RUNARGUMENTS', 'DOTNETHOSTPATH',
  'RESTORECONFIGFILE', 'RESTORESOURCES', 'RESTOREADDITIONALPROJECTSOURCES',
  'RESTOREPACKAGESPATH', 'RESTOREFALLBACKFOLDERS', 'RESTOREADDITIONALPROJECTFALLBACKFOLDERS',
  'PHPRC', 'PHP_INI_SCAN_DIR', 'COMPOSER', 'COMPOSER_HOME', 'COMPOSER_CAFILE', 'COMPOSER_DISABLE_TLS',
  'COMPOSER_VENDOR_DIR', 'COMPOSER_BIN_DIR', 'AWKPATH', 'AWKLIBPATH',
  'CARGO_HOME', 'RUSTC_WRAPPER', 'RUSTC_WORKSPACE_WRAPPER', 'RUSTC', 'RUSTFLAGS', 'RUSTDOCFLAGS', 'RUSTDOC',
  'GOFLAGS', 'GOROOT', 'GOENV', 'GOTOOLCHAIN', 'GOPROXY', 'GOPATH', 'GOINSECURE', 'GOSUMDB', 'GONOSUMDB',
  'GOCACHEPROG', 'GOCACHE', 'GOWORK', 'GOAUTH', 'GOMODCACHE', 'GOPRIVATE', 'GONOPROXY', 'GCCGO', 'GCCGOTOOLDIR', 'GOVCS',
  'MAKEFLAGS', 'GNUMAKEFLAGS', 'MAKEFILES', 'MAKE', 'CC', 'CXX', 'CPP', 'FC', 'AR', 'RANLIB', 'AS', 'LD', 'RM',
  'CFLAGS', 'CXXFLAGS', 'CPPFLAGS', 'LDFLAGS', 'LDLIBS', 'LOADLIBES', 'ASMFLAGS', 'FFLAGS', 'CUDAFLAGS',
  'CPATH', 'C_INCLUDE_PATH', 'CPLUS_INCLUDE_PATH', 'OBJC_INCLUDE_PATH', 'OBJCPLUS_INCLUDE_PATH',
  'PKG_CONFIG', 'PKG_CONFIG_PATH', 'PKG_CONFIG_LIBDIR', 'PKG_CONFIG_SYSROOT_DIR', 'PKG_CONFIG_PRELOADED_FILES',
  'GCC_EXEC_PREFIX', 'COMPILER_PATH', 'LIBRARY_PATH', 'CCC_OVERRIDE_OPTIONS',
  'CCACHE_PREFIX', 'CCACHE_PREFIX_CPP', 'CCACHE_CONFIGPATH', 'CCACHE_COMPILER', 'CCACHE_COMPILERCHECK',
  'CCACHE_PATH', 'CCACHE_DIR', 'CCACHE_REMOTE_STORAGE', 'CCACHE_SECONDARY_STORAGE',
  'GIT_EXEC_PATH', 'GIT_PROXY_COMMAND', 'GIT_EXTERNAL_DIFF', 'GIT_EDITOR', 'GIT_SEQUENCE_EDITOR', 'GIT_TEMPLATE_DIR',
  'GIT_ASKPASS', 'GIT_PAGER', 'GIT_DIR', 'GIT_COMMON_DIR', 'GIT_ALLOW_PROTOCOL', 'GIT_SSL_CAINFO', 'GIT_SSL_CAPATH', 'GIT_SSL_NO_VERIFY',
  'EDITOR', 'VISUAL', 'PAGER', 'MANPAGER', 'MANOPT', 'BROWSER', 'LESSOPEN', 'LESSCLOSE', 'CURL_HOME', 'WGETRC', 'GNUPGHOME',
  'GH_CONFIG_DIR', 'GH_PAGER', 'GH_EDITOR', 'GH_BROWSER',
  'TAR_OPTIONS', 'RSYNC_RSH', 'RSYNC_CONNECT_PROG', 'RIPGREP_CONFIG_PATH',
  'PSQLRC', 'PSQL_PAGER', 'PSQL_WATCH_PAGER', 'PSQL_EDITOR', 'PGSSLMODE', 'PGSSLROOTCERT', 'PGSERVICEFILE', 'PGSYSCONFDIR',
  'LIBMYSQL_PLUGINS', 'LIBMYSQL_PLUGIN_DIR', 'MARIADB_PLUGIN_DIR', 'MYSQL_HOME', 'MARIADB_HOME',
  'OPENSSL_CONF', 'OPENSSL_ENGINES', 'OPENSSL_MODULES',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
  'GCONV_PATH', 'LOCPATH', 'GETCONF_DIR', 'HOSTALIASES', 'RES_OPTIONS', 'NLSPATH', 'GLIBC_TUNABLES',
  'RESOLV_HOST_CONF', 'LOCALDOMAIN', 'TZDIR',
  'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY',
  'DOCKER_CONTENT_TRUST', 'DOCKER_CONTENT_TRUST_SERVER', 'COMPOSE_FILE', 'COMPOSE_ENV_FILES', 'BUILDX_BUILDER', 'BUILDX_CONFIG',
  'CONTAINER_HOST', 'CONTAINER_CONNECTION', 'STORAGE_OPTS', 'PODMAN_CONNECTIONS_CONF',
  'CONTAINERS_CONF', 'CONTAINERS_CONF_OVERRIDE', 'CONTAINERS_REGISTRIES_CONF', 'CONTAINERS_POLICY',
  'CONTAINERS_STORAGE_CONF', 'CONTAINERS_HELPER_BINARY_DIR',
  'SSH_AUTH_SOCK', 'SSH_ASKPASS', 'KUBECONFIG', 'KUBECTL_EXTERNAL_DIFF', 'KUBE_EDITOR', 'KUBERC',
  'HELM_PLUGINS', 'HELM_KUBEINSECURE_SKIP_TLS_VERIFY', 'HELM_KUBECAFILE', 'HELM_KUBECONFIG', 'HELM_KUBEAPISERVER', 'HELM_KUBECONTEXT',
  'HELM_REPOSITORY_CONFIG', 'HELM_REPOSITORY_CACHE', 'HELM_REGISTRY_CONFIG', 'HELM_CONFIG_HOME', 'HELM_DATA_HOME', 'HELM_CACHE_HOME',
  'TF_CLI_CONFIG_FILE', 'TERRAFORM_CONFIG', 'TF_PLUGIN_CACHE_DIR', 'TF_DATA_DIR', 'TF_REATTACH_PROVIDERS', 'TF_CLI_ARGS',
  'NIX_CONFIG', 'NIX_USER_CONF_FILES', 'NIX_CONF_DIR', 'NIX_PATH', 'NIX_SSL_CERT_FILE', 'NIX_SSHOPTS', 'NIX_REMOTE', 'NIX_PAGER',
]);

const PROGRAM_CHANGING_ENV_PREFIXES = [
  'LD_', 'DYLD_', 'BUN_', 'NPM_CONFIG_', 'YARN_', 'PNPM_', 'COREPACK_', 'PIP_', 'BUNDLE_', 'BUNDLER_',
  'MAVEN_', 'CMAKE_', 'CARGO_', 'RUSTUP_', 'RUSTC_', 'CGO_', 'UV_',
  'CORECLR_', 'DOTNET_', 'COMPLUS_', 'NUGET', 'MSBUILD', 'VSTEST', 'CUSTOMBEFOREMICROSOFT', 'CUSTOMAFTERMICROSOFT',
  'DIRECTORYBUILD', '_DIRECTORYBUILD', 'DIRECTORYPACKAGES', '_DIRECTORYPACKAGES',
  'TF_CLI_ARGS_', 'ANSIBLE_', 'LUA_INIT', 'LUA_PATH', 'LUA_CPATH', 'OPENSSL_',
  'GIT_SSH', 'GIT_CONFIG', 'CLOUDSDK_', 'AWS_', 'AZURE_', 'GOOGLE_',
];
