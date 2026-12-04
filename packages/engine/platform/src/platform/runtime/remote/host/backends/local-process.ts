import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, resolve, sep } from 'node:path';
import type { PeerRecord } from '../peer-registry.js';
import type { LocalProcessBackendConfig } from '../peer-registry.js';
import {
  type Backend,
  type BackendContext,
  type BackendDispatchResult,
  type DispatchPayload,
  BackendDispatchError,
  resolveTimeout,
} from './types.js';
import { BackendLifetime } from './backend-lifetime.js';
import { runContained } from '../../../sandbox/contained-spawn.js';
import { inheritedEnvWithoutCredentials } from '../../../../tools/exec/credential-env.js';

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

const BLOCKED_REMOTE_CWD_ROOTS: ReadonlySet<string> = new Set([
  '/',
  '/etc',
  '/var',
  '/var/run',
  '/run',
  '/dev',
  '/proc',
  '/sys',
  '/root',
  '/usr',
  '/bin',
  '/sbin',
]);

const REMOTE_PROCESS_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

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

function isDangerousRemoteCwd(canonicalPath: string): boolean {
  if (BLOCKED_REMOTE_CWD_ROOTS.has(canonicalPath)) return true;
  if (canonicalPath.startsWith('/etc/') || canonicalPath.startsWith('/var/run/') || canonicalPath.startsWith('/run/')) {
    return true;
  }
  const home = canonicalExistingDir(homedir()) ?? resolve(homedir());
  if (canonicalPath === home) return true;
  for (const sensitive of ['.goodvibes', '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', 'Documents', 'Desktop', 'Downloads', 'Library/Keychains']) {
    const blocked = resolve(home, sensitive);
    if (isWithinDir(canonicalPath, blocked)) return true;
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
          if (isDangerousRemoteCwd(canonical)) {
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
