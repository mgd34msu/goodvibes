import { readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import type { PeerRecord } from '../peer-registry.js';
import type { LocalProcessBackendConfig } from '../peer-registry.js';
import {
  type Backend,
  type BackendContext,
  type BackendDispatchResult,
  type DispatchPayload,
  BackendDispatchError,
  isProgramChangingEnvName,
  resolveTimeout,
} from './types.js';
import { BackendLifetime } from './backend-lifetime.js';
import { runContained } from '../../../sandbox/contained-spawn.js';
import { inheritedEnvWithoutCredentials } from '../../../../tools/exec/credential-env.js';
import { goodVibesStateRoots } from '../../../../tools/exec/sandbox-home.js';

/** Split a command string into argv, honoring single/double quotes. */
export function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let started = false;
  for (const ch of command) {
    if (escaped) {
      current += ch;
      escaped = false;
      started = true;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      started = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n') {
      if (started) {
        tokens.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += ch;
    started = true;
  }
  if (escaped) {
    throw new BackendDispatchError('Trailing escape in command string.', 'REMOTE_BACKEND_BAD_COMMAND', 400);
  }
  if (started) tokens.push(current);
  if (quote) {
    throw new BackendDispatchError('Unterminated quote in command string.', 'REMOTE_BACKEND_BAD_COMMAND', 400);
  }
  return tokens;
}

const BLOCKED_REMOTE_CWD_SUBTREES: readonly string[] = [
  '/etc',
  '/private/etc',
  '/var/run',
  '/private/var/run',
  '/var/log',
  '/private/var/log',
  '/var/lib',
  '/var/spool',
  '/var/db',
  '/var/cache',
  '/private/var/db',
  '/private/var/root',
  '/run',
  '/dev',
  '/proc',
  '/sys',
  '/root',
  '/usr',
  '/bin',
  '/sbin',
  '/boot',
  '/lib',
  '/lib64',
  '/System',
  '/Library',
];

const BLOCKED_REMOTE_CWD_EXACT: ReadonlySet<string> = new Set([
  '/',
  '/var',
  '/private/var',
  '/private',
  '/tmp',
  '/var/tmp',
  '/private/tmp',
  '/private/var/tmp',
]);

const ISOLATED_REMOTE_TEMP_ROOTS: readonly string[] = ['/tmp', '/var/tmp', '/private/tmp', '/private/var/tmp'];

const REMOTE_PROCESS_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const REMOTE_HIJACK_ENV_RE = /^(?:LD_|DYLD_|GCONV_PATH$|LOCPATH$|GETCONF_DIR$|HOSTALIASES$|RES_OPTIONS$|NLSPATH$|GLIBC_TUNABLES$|RESOLV_HOST_CONF$|LOCALDOMAIN$|TZDIR$)/i;

function isWithinDir(target: string, root: string): boolean {
  return target === root || target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

function canonicalExistingDir(rawPath: string): string | null {
  try {
    const canonical = realpathSync(resolve(rawPath));
    return statSync(canonical).isDirectory() ? canonical : null;
  } catch {
    return null;
  }
}

const MAX_REMOTE_DIR_SCAN_DEPTH = 4;
const MAX_REMOTE_DIR_SCAN_ENTRIES = 1024;

function dirHasSpecialNodes(dir: string): boolean {
  let visited = 0;
  const walk = (current: string, depth: number): boolean => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return true;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > MAX_REMOTE_DIR_SCAN_ENTRIES) return true;
      if (entry.isSocket() || entry.isFIFO() || entry.isCharacterDevice() || entry.isBlockDevice()) {
        return true;
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        if (depth >= MAX_REMOTE_DIR_SCAN_DEPTH) return true;
        if (walk(resolve(current, entry.name), depth + 1)) return true;
      }
    }
    return false;
  };
  return walk(dir, 0);
}

function isDangerousRemoteCwd(canonicalPath: string, workspaceRoot: string): boolean {
  if (BLOCKED_REMOTE_CWD_EXACT.has(canonicalPath)) return true;
  if (BLOCKED_REMOTE_CWD_SUBTREES.some((root) => isWithinDir(canonicalPath, root))) return true;
  const inWorkspace = isWithinDir(canonicalPath, workspaceRoot);
  // Block host `/tmp` and `/var/tmp` subtrees outside the workspace (preventing tmux/X11/ssh-agent socket binds),
  // permitting only clean sibling dirs inside a workspace that itself lives under a dedicated temp root.
  for (const tmpRoot of ISOLATED_REMOTE_TEMP_ROOTS) {
    if (isWithinDir(canonicalPath, tmpRoot) && !inWorkspace) {
      const wsParent = dirname(workspaceRoot);
      const allowSibling = wsParent !== tmpRoot
        && isWithinDir(workspaceRoot, tmpRoot)
        && isWithinDir(canonicalPath, wsParent);
      if (!allowSibling) return true;
    }
  }
  const lexicalHome = resolve(homedir());
  const realHome = canonicalExistingDir(lexicalHome) ?? lexicalHome;
  // Never allow `$HOME` itself or any ancestor of `$HOME` (e.g. `/home`, `/Users`),
  // which would overmount bubblewrap's `--tmpfs $HOME` or Seatbelt's home deny rule.
  if (isWithinDir(lexicalHome, canonicalPath) || isWithinDir(realHome, canonicalPath)) return true;
  // Any directory inside `$HOME` outside the registered workspace is protected.
  const insideHome = isWithinDir(canonicalPath, lexicalHome) || isWithinDir(canonicalPath, realHome);
  if (insideHome && !inWorkspace) return true;
  // Reject symlinked targets (and ancestors of targets) of strictly sensitive `$HOME` directories unconditionally.
  for (const sensitive of ['.goodvibes', '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.config', 'Library/Keychains']) {
    const target = canonicalExistingDir(resolve(realHome, sensitive));
    if (target && (isWithinDir(canonicalPath, target) || isWithinDir(target, canonicalPath))) return true;
  }
  // Reject relocated GOODVIBES_HOME / GOODVIBES_DAEMON_HOME state roots (and ancestors/subdirectories).
  for (const stateRoot of goodVibesStateRoots(process.env, realHome, { includeAbsent: true })) {
    const resolvedState = canonicalExistingDir(stateRoot) ?? resolve(stateRoot);
    if (isWithinDir(canonicalPath, resolvedState) || isWithinDir(resolvedState, canonicalPath)) return true;
  }
  // Reject personal user folders unless the registered workspace itself lives inside them.
  if (!inWorkspace) {
    for (const userFolder of ['Documents', 'Desktop', 'Downloads']) {
      const target = canonicalExistingDir(resolve(realHome, userFolder));
      if (target && (isWithinDir(canonicalPath, target) || isWithinDir(target, canonicalPath))) return true;
    }
    // Reject any outside-workspace directory containing Unix sockets, FIFOs, or device nodes (recursively).
    if (dirHasSpecialNodes(canonicalPath)) return true;
  }
  return false;
}

function resolveExecutable(executable: string, registeredCwd: string | undefined): string | null {
  if (isAbsolute(executable)) return executable;
  if (executable.includes('/')) return resolve(registeredCwd ?? process.cwd(), executable);
  return Bun.which(executable, registeredCwd !== undefined ? { cwd: registeredCwd } : undefined);
}

/**
 * Local-process backend: spawns the command directly on the daemon host. This is
 * the lowest-friction backend, used for self-hosted peers. An optional
 * allowlist on backendConfig restricts which executables may run.
 */
export function createLocalProcessBackend(ctx: BackendContext): Backend {
  const lifetime = new BackendLifetime();
  return {
    kind: 'local-process',
    dispatch(
      peer: PeerRecord,
      command: string,
      payload?: DispatchPayload,
    ): Promise<BackendDispatchResult> {
      return lifetime.run(async (signal) => {
        if (peer.backendConfig.kind !== 'local-process') {
          throw new BackendDispatchError(
            `Peer '${peer.peerId}' is not a local-process peer.`,
            'REMOTE_BACKEND_KIND_MISMATCH',
          );
        }
        const config = peer.backendConfig as { kind: 'local-process' } & LocalProcessBackendConfig;
        const tokens = tokenizeCommand(command);
        if (tokens.length === 0 || tokens[0]!.length === 0) {
          throw new BackendDispatchError('Empty command.', 'REMOTE_BACKEND_BAD_COMMAND', 400);
        }
        const executable = tokens[0]!;
        if (config.allowedCommands !== undefined) {
          if (!config.allowedCommands.includes(executable)) {
            throw new BackendDispatchError(
              `Command '${executable}' is not in the peer allowlist.`,
              'REMOTE_BACKEND_COMMAND_DENIED',
              403,
            );
          }
        }
        // The program is found here, from the daemon's own PATH and the
        // registered directory, before the payload's directory or environment
        // apply, so neither can put a different program under an allowed name.
        const program = resolveExecutable(executable, config.cwd);
        if (program === null) {
          throw new BackendDispatchError(`Command '${executable}' was not found on this host.`, 'REMOTE_BACKEND_BAD_COMMAND', 400);
        }
        const workspaceRoot = canonicalExistingDir(config.cwd ?? process.cwd());
        if (workspaceRoot === null) {
          throw new BackendDispatchError('Registered peer working directory does not exist.', 'REMOTE_BACKEND_BAD_COMMAND', 400);
        }
        let effectiveCwd = workspaceRoot;
        let payloadReadOnlyDir: string | undefined;
        if (payload?.cwd !== undefined) {
          const candidate = isAbsolute(payload.cwd) ? payload.cwd : resolve(workspaceRoot, payload.cwd);
          const canonical = canonicalExistingDir(candidate);
          if (canonical === null) {
            throw new BackendDispatchError('Payload working directory does not exist.', 'REMOTE_BACKEND_BAD_PAYLOAD', 400);
          }
          if (isDangerousRemoteCwd(canonical, workspaceRoot)) {
            throw new BackendDispatchError(
              'Payload working directory targets a protected host path.',
              'REMOTE_BACKEND_CWD_OUTSIDE_WORKSPACE',
              403,
            );
          }
          effectiveCwd = canonical;
          if (!isWithinDir(canonical, workspaceRoot)) {
            payloadReadOnlyDir = canonical;
          }
        }
        const args = [program, ...tokens.slice(1), ...(payload?.args ?? [])];
        const writableDirs = isWithinDir(effectiveCwd, workspaceRoot) ? [effectiveCwd] : [workspaceRoot];
        const readOnlyPaths = [
          ...(workspaceRoot !== effectiveCwd ? [workspaceRoot] : []),
          ...(payloadReadOnlyDir ? [payloadReadOnlyDir] : []),
        ];
        const env: Record<string, string> = {};
        for (const [k, v] of Object.entries(inheritedEnvWithoutCredentials())) {
          if (v !== undefined) env[k] = v;
        }
        if (payload?.env) {
          for (const [k, v] of Object.entries(payload.env)) {
            if (REMOTE_HIJACK_ENV_RE.test(k)) continue;
            if (config.allowedCommands !== undefined && isProgramChangingEnvName(k)) continue;
            env[k] = v;
          }
        }
        const timeoutMs = resolveTimeout(payload);
        const runAbort = new AbortController();
        let timedOut = false;
        const onOuterAbort = () => { runAbort.abort(signal.reason); };
        if (signal.aborted) onOuterAbort();
        else signal.addEventListener('abort', onOuterAbort, { once: true });
        const timer = setTimeout(() => {
          timedOut = true;
          runAbort.abort(new Error('Remote local-process command timed out.'));
        }, timeoutMs);
        timer.unref?.();
        ctx.logger.info('remote local-process dispatch', { peerId: peer.peerId, executable });
        try {
          const result = await runContained({
            argv: args,
            workspaceDir: workspaceRoot,
            cwd: effectiveCwd,
            env,
            ...(payload?.stdin !== undefined ? { stdin: payload.stdin } : {}),
            signal: runAbort.signal,
            maxOutputBytes: REMOTE_PROCESS_MAX_OUTPUT_BYTES,
            origin: 'project',
            containment: {
              boundary: 'host-allowed',
              network: 'on',
              writable: writableDirs,
              ...(readOnlyPaths.length > 0 ? { readOnly: readOnlyPaths } : {}),
              reason: `remote local-process peer "${peer.peerId}" executes inside its workspace boundary`,
            },
          });
          if (timedOut) {
            return {
              exitCode: 124,
              stdout: result.stdout,
              stderr: `${result.stderr}\n[remote] command timed out`,
            };
          }
          if (signal.aborted) {
            throw new DOMException('Process execution aborted.', 'AbortError');
          }
          return {
            exitCode: result.exitCode ?? -1,
            stdout: result.stdout,
            stderr: result.stderr,
          };
        } finally {
          clearTimeout(timer);
          signal.removeEventListener('abort', onOuterAbort);
        }
      });
    },
    teardown: () => lifetime.close(async () => {}),
  };
}
