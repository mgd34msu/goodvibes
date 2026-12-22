import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertNotGoodVibesProductHome,
  ensurePrivateSafeTmpCwd,
  isCloudMetadataHost,
  resolveSafeServiceDestination,
  runContained,
  type DnsLookupFn,
} from '@goodvibes/sandbox';

export interface SshHostProfile {
  readonly id: string;
  readonly label: string;
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly identityFile?: string | undefined;
  readonly createdAt: number;
}

export interface SshExecResult {
  readonly hostId: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean | undefined;
  readonly truncated?: boolean | undefined;
}

export type SshRunner = (
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean | undefined;
  readonly truncated?: boolean | undefined;
}>;

export interface SshExposurePort {
  record(sessionId: string, source: string, detail?: string): void;
  isExposed?(sessionId: string): boolean;
  hasAnyExposed?(): boolean;
}

export interface SshTaintLedgerPort {
  recordRead(sessionId: string, source: string, origin: string, text: string): unknown;
}

export interface SshServiceOptions {
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly exposure?: SshExposurePort | undefined;
  readonly isSessionExposed?: ((sessionId: string) => boolean) | undefined;
  readonly hasAnyExposedSession?: (() => boolean) | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
  readonly taintLedger?: SshTaintLedgerPort | undefined;
  readonly homeDir?: string | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
}

const SAFE_HOST_RE = /^(?:[A-Za-z0-9][A-Za-z0-9._:-]{0,252}|:[A-Fa-f0-9:.]{1,44})$/;
const SAFE_USER_RE = /^[A-Za-z_][A-Za-z0-9._-]{0,63}$/;

function validateSshHost(raw: string): string {
  const host = raw.trim();
  if (!SAFE_HOST_RE.test(host) || host.startsWith('-')) {
    throw new Error(`Invalid SSH hostname: "${redactLocalText(host)}"`);
  }
  const urlHostInput = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  let canonical: string;
  try {
    canonical = new URL(`http://${urlHostInput}/`).hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  } catch {
    throw new Error(`Invalid SSH hostname: "${redactLocalText(host)}"`);
  }
  if (isCloudMetadataHost(canonical)) {
    throw new Error(`Blocked cloud metadata SSH host: ${canonical}`);
  }
  return host;
}

async function resolveSafeSshTarget(
  host: string,
  port: number,
  dnsLookupFn?: DnsLookupFn,
): Promise<{ readonly connectHosts: readonly string[]; readonly hostKeyAlias?: string | undefined }> {
  const urlHostInput = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const dest = await resolveSafeServiceDestination(`http://${urlHostInput}:${port}/`, 'SSH host', {
    ...(dnsLookupFn ? { dnsLookupFn } : {}),
  });
  // Defense in depth: verify every resolved IP against cloud metadata blocks.
  const uniqueAddrs: string[] = [];
  const seen = new Set<string>();
  for (const addr of dest.addresses) {
    if (isCloudMetadataHost(addr)) {
      throw new Error(`Blocked SSH host "${host}" resolving to cloud metadata IP ${addr}`);
    }
    const key = addr.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      uniqueAddrs.push(addr);
    }
  }
  if (uniqueAddrs.length === 0) {
    throw new Error(`Blocked SSH host "${host}": DNS resolution returned no addresses`);
  }
  const normalizedHost = host.replace(/^\[|\]$/g, '');
  if (uniqueAddrs.length === 1 && uniqueAddrs[0]!.toLowerCase() === normalizedHost.toLowerCase()) {
    return { connectHosts: uniqueAddrs };
  }
  return { connectHosts: uniqueAddrs, hostKeyAlias: normalizedHost };
}

const SSH_CONNECT_FALLBACK_ERR_RE = /(?:Connection refused|Network is unreachable|No route to host|Connection timed out|Operation timed out|Address family not supported|Can(?:not|'t) assign requested address)/i;

function isRetryableSshConnectFailure(res: {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}): boolean {
  return res.exitCode === 255
    && res.stdout.length === 0
    && SSH_CONNECT_FALLBACK_ERR_RE.test(res.stderr);
}

function validateSshUser(raw: string): string {
  const user = raw.trim();
  if (!SAFE_USER_RE.test(user)) {
    throw new Error(`Invalid SSH username: "${redactLocalText(user)}"`);
  }
  return user;
}

function escapesDir(rel: string): boolean {
  return !rel || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel);
}

function validateIdentityFile(raw: string, homeDir?: string): string {
  const path = raw.trim();
  if (!path || path.startsWith('-') || /[\r\n\0]/.test(path)) {
    throw new Error('Invalid SSH identityFile path');
  }
  if (!path.startsWith('/') && !path.startsWith('~/')) {
    throw new Error('SSH identityFile must be an absolute path or start with "~/"');
  }
  const segments = path.split(/[\\/]/);
  if (segments.includes('..')) {
    throw new Error('SSH identityFile path must not contain ".." traversal segments');
  }
  const rawHome = resolve(homeDir ?? (process.env['HOME']?.trim() || homedir()));
  let realHome = rawHome;
  try {
    realHome = realpathSync(rawHome);
  } catch {
    // Keep lexical home if it does not exist yet
  }
  const lexicalPath = path.startsWith('~/')
    ? resolve(rawHome, path.slice(2))
    : resolve(path);
  assertNotGoodVibesProductHome(lexicalPath, 'SSH identityFile');
  const candidateSshDirs = rawHome === realHome
    ? [resolve(rawHome, '.ssh')]
    : [resolve(rawHome, '.ssh'), resolve(realHome, '.ssh')];
  let matchedSshDir: string | undefined;
  let relFromSsh = '';
  for (const candidate of candidateSshDirs) {
    const rel = relative(candidate, lexicalPath);
    if (!escapesDir(rel)) {
      matchedSshDir = candidate;
      relFromSsh = rel;
      break;
    }
  }
  if (!matchedSshDir) {
    throw new Error('SSH identityFile must reside inside ~/.ssh');
  }
  const sshDir = matchedSshDir;
  let sshDirReal: string;
  try {
    const dirStat = lstatSync(sshDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error('SSH directory ~/.ssh must be a regular directory (symlinks are not permitted)');
    }
    sshDirReal = realpathSync(sshDir);
  } catch (err) {
    if (err instanceof Error && err.message.includes('symlinks are not permitted')) throw err;
    throw new Error('SSH identityFile requires an accessible ~/.ssh directory');
  }
  // Walk every component inside ~/.ssh to reject symlinks anywhere in the path
  let cur = sshDir;
  const relParts = relFromSsh.split(/[\\/]/).filter(Boolean);
  for (let i = 0; i < relParts.length; i += 1) {
    cur = join(cur, relParts[i]!);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch {
      throw new Error('SSH identityFile must exist as a regular file inside ~/.ssh');
    }
    if (st.isSymbolicLink()) {
      throw new Error('SSH identityFile must not traverse or reference symbolic links');
    }
    if (i < relParts.length - 1) {
      if (!st.isDirectory()) {
        throw new Error('SSH identityFile parent path is not a directory');
      }
    } else if (!st.isFile()) {
      throw new Error('SSH identityFile must be a regular file inside ~/.ssh');
    }
  }
  let realPath: string;
  try {
    realPath = realpathSync(lexicalPath);
  } catch {
    throw new Error('SSH identityFile must exist as a regular file inside ~/.ssh');
  }
  assertNotGoodVibesProductHome(realPath, 'SSH identityFile');
  const relReal = relative(sshDirReal, realPath);
  if (escapesDir(relReal)) {
    throw new Error('SSH identityFile resolves outside ~/.ssh');
  }
  return realPath;
}

export class SshService {
  private disposed = false;
  private readonly activeControllers = new Set<AbortController>();
  private readonly runner: SshRunner;
  private readonly isDefaultRunner: boolean;

  constructor(
    private readonly db: Database,
    runner?: SshRunner,
    private readonly options?: SshServiceOptions,
  ) {
    this.isDefaultRunner = runner === undefined;
    this.runner = runner ?? (async (args, timeoutMs, signal) => {
      const res = await runContained(['ssh', ...args], {
        cwd: ensurePrivateSafeTmpCwd('goodvibes-ssh'),
        timeoutMs,
        maxOutputBytes: 512 * 1024,
        ...(signal ? { signal } : {}),
      });
      return {
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        timedOut: res.timedOut,
        truncated: res.truncated,
      };
    });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_ssh_hosts (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        username TEXT NOT NULL,
        identity_file TEXT,
        created_at INTEGER NOT NULL
      );
    `);
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('SSH service disposed');
    }
  }

  private extraSecrets(): readonly string[] | undefined {
    return this.options?.getExtraSecrets?.();
  }

  hasSessionsTable(): boolean {
    try {
      const row = this.db.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions' LIMIT 1",
      ).get();
      return row !== null;
    } catch {
      return false;
    }
  }

  hasSessionVerifier(): boolean {
    return this.options?.isKnownSession !== undefined || this.hasSessionsTable();
  }

  isVerifiedSession(sessionId: string): boolean {
    if (this.options?.isKnownSession) {
      return Boolean(this.options.isKnownSession(sessionId));
    }
    if (this.hasSessionsTable()) {
      try {
        const row = this.db.query<{ status: string }, [string]>(
          'SELECT status FROM sessions WHERE id = ?',
        ).get(sessionId);
        return row !== null && row.status !== 'closed';
      } catch {
        return false;
      }
    }
    return false;
  }

  private assertNotExposed(method: string, sessionId?: string): string | undefined {
    const normalized = sessionId !== undefined ? sessionId.trim() : undefined;
    if (sessionId !== undefined && !normalized) {
      throw new Error('sessionId cannot be empty or whitespace-only.');
    }
    const callerSessionId = this.options?.resolveCallerSessionId?.()?.trim() || undefined;
    if (callerSessionId !== undefined && normalized !== undefined && normalized !== callerSessionId) {
      throw new Error(
        `Refused ${method}: sessionId "${normalized}" does not match caller session "${callerSessionId}".`,
      );
    }
    const effectiveSessionId = normalized ?? callerSessionId;
    const checkSessionExposed =
      this.options?.isSessionExposed
      ?? (this.options?.exposure?.isExposed ? (sid: string) => this.options!.exposure!.isExposed!(sid) : undefined);
    const checkAnyExposed =
      this.options?.hasAnyExposedSession
      ?? (this.options?.exposure?.hasAnyExposed ? () => this.options!.exposure!.hasAnyExposed!() : undefined);
    if (effectiveSessionId) {
      if (checkSessionExposed?.(effectiveSessionId) || this.options?.isNonOwnerSession?.(effectiveSessionId)) {
        throw new Error(
          `Refused ${method}: session "${effectiveSessionId}" has been exposed to untrusted external content; refusing SSH operation.`,
        );
      }
      if (checkAnyExposed?.() && !this.isVerifiedSession(effectiveSessionId)) {
        throw new Error(
          `Refused ${method}: unverified sessionId "${effectiveSessionId}" cannot bypass active untrusted exposure.`,
        );
      }
      if (this.hasSessionVerifier() && !this.isVerifiedSession(effectiveSessionId)) {
        throw new Error(`Refused ${method}: unknown or closed sessionId "${effectiveSessionId}".`);
      }
      return effectiveSessionId;
    }
    if (this.options?.isNonOwnerSession?.('')) {
      throw new Error(
        `Refused ${method}: non-owner / peer-exposed session "(unattributed)" cannot perform SSH operation.`,
      );
    }
    if (checkSessionExposed?.('')) {
      throw new Error(
        `Refused ${method}: unattributed call refused by exposed-session policy; supply a clean sessionId.`,
      );
    }
    if (checkAnyExposed?.()) {
      throw new Error(
        `Refused ${method}: unattributed call while another session is exposed to untrusted external content; supply a clean sessionId.`,
      );
    }
    return undefined;
  }

  dispose(): void {
    this.disposed = true;
    for (const controller of this.activeControllers) {
      controller.abort(new Error('SSH service disposed'));
    }
    this.activeControllers.clear();
  }

  upsertHost(input: {
    readonly id?: string | undefined;
    readonly label: string;
    readonly host: string;
    readonly port?: number | undefined;
    readonly username: string;
    readonly identityFile?: string | undefined;
    readonly sessionId?: string | undefined;
  }): SshHostProfile {
    this.assertNotDisposed();
    this.assertNotExposed('ssh.hosts.upsert', input.sessionId);
    const id = input.id?.trim() || `ssh_${randomUUID().slice(0, 10)}`;
    const label = redactLocalText(input.label.trim(), this.extraSecrets());
    if (!label) throw new Error('SSH host label cannot be empty');
    const host = validateSshHost(input.host);
    const username = validateSshUser(input.username);
    const port = input.port ?? 22;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid SSH port: ${port}`);
    }
    const identityFile = input.identityFile !== undefined ? validateIdentityFile(input.identityFile, this.options?.homeDir) : undefined;
    const now = Date.now();
    const row = this.db.query<{ created_at: number }, [string, string, string, number, string, string | null, number]>(`
      INSERT INTO mod_ssh_hosts (id, label, host, port, username, identity_file, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        label = excluded.label,
        host = excluded.host,
        port = excluded.port,
        username = excluded.username,
        identity_file = excluded.identity_file
      RETURNING created_at
    `).get(id, label, host, port, username, identityFile ?? null, now)!;
    return {
      id,
      label,
      host,
      port,
      username,
      ...(identityFile !== undefined ? { identityFile } : {}),
      createdAt: row.created_at,
    };
  }

  listHosts(limit = 200): SshHostProfile[] {
    this.assertNotDisposed();
    const clamped = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 200)));
    return this.db.query<
      { id: string; label: string; host: string; port: number; username: string; identity_file: string | null; created_at: number },
      [number]
    >('SELECT * FROM mod_ssh_hosts ORDER BY created_at DESC LIMIT ?').all(clamped).map((r) => ({
      id: r.id,
      label: r.label,
      host: r.host,
      port: r.port,
      username: r.username,
      ...(r.identity_file !== null ? { identityFile: r.identity_file } : {}),
      createdAt: r.created_at,
    }));
  }

  deleteHost(id: string, sessionId?: string): boolean {
    this.assertNotDisposed();
    this.assertNotExposed('ssh.hosts.delete', sessionId);
    return this.db.query('DELETE FROM mod_ssh_hosts WHERE id = ?').run(id).changes > 0;
  }

  async exec(input: {
    readonly hostId: string;
    readonly command: string;
    readonly timeoutMs?: number | undefined;
    readonly acceptNewHostKey?: boolean | undefined;
    readonly sessionId?: string | undefined;
  }): Promise<SshExecResult> {
    this.assertNotDisposed();
    const cleanSessionId = this.assertNotExposed('ssh.exec', input.sessionId);
    const r = this.db.query<
      { id: string; host: string; port: number; username: string; identity_file: string | null },
      [string]
    >('SELECT id, host, port, username, identity_file FROM mod_ssh_hosts WHERE id = ?').get(input.hostId);
    if (!r) throw new Error(`Unknown SSH host: ${input.hostId}`);
    if (/[\0]/.test(input.command) || !input.command.trim()) {
      throw new Error('SSH command cannot be empty or contain NUL bytes');
    }
    const host = validateSshHost(r.host);
    const username = validateSshUser(r.username);
    if (!Number.isInteger(r.port) || r.port < 1 || r.port > 65535) {
      throw new Error(`Invalid persisted SSH port: ${r.port}`);
    }
    const identityFile = r.identity_file !== null ? validateIdentityFile(r.identity_file, this.options?.homeDir) : undefined;
    const rawTimeoutMs = input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs) ? input.timeoutMs : 30_000;
    const timeoutMs = Math.max(1_000, Math.min(120_000, Math.floor(rawTimeoutMs)));
    const hostKeyChecking = input.acceptNewHostKey === true ? 'accept-new' : 'yes';

    // Fail-closed DNS resolution & IP pinning whenever executing real `ssh` or when a custom dnsLookupFn is provided.
    let targetHosts: readonly string[] = [host];
    let hostKeyAlias: string | undefined;
    if (this.isDefaultRunner || this.options?.dnsLookupFn) {
      const resolved = await resolveSafeSshTarget(host, r.port, this.options?.dnsLookupFn);
      if (this.disposed) {
        throw new Error('SSH service disposed');
      }
      targetHosts = resolved.connectHosts;
      hostKeyAlias = resolved.hostKeyAlias;
    }

    const baseArgs: string[] = [
      '-F', '/dev/null',
      '-T',
      '-n',
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=10',
      '-o', `StrictHostKeyChecking=${hostKeyChecking}`,
      '-o', 'UpdateHostKeys=no',
      '-o', 'CanonicalizeHostname=no',
      '-o', 'ControlMaster=no',
      '-o', 'ControlPath=none',
      '-o', 'IdentitiesOnly=yes',
      '-o', 'PermitLocalCommand=no',
      '-o', 'ClearAllForwardings=yes',
      '-o', 'ForwardAgent=no',
      '-o', 'ForwardX11=no',
      '-p', String(r.port),
    ];
    if (hostKeyAlias !== undefined) {
      baseArgs.push('-o', `HostKeyAlias=${hostKeyAlias}`);
    }
    if (identityFile) {
      baseArgs.push('-i', identityFile);
    }
    const controller = new AbortController();
    this.activeControllers.add(controller);
    const deadlineMs = Date.now() + timeoutMs;
    let res: {
      readonly exitCode: number;
      readonly stdout: string;
      readonly stderr: string;
      readonly timedOut?: boolean | undefined;
      readonly truncated?: boolean | undefined;
    } | undefined;
    try {
      for (let i = 0; i < targetHosts.length; i += 1) {
        if (this.disposed || controller.signal.aborted) {
          throw new Error('SSH service disposed');
        }
        const remainingMs = Math.max(1_000, deadlineMs - Date.now());
        // `--` stops OpenSSH option parsing before target and remote command
        const attemptArgs = [...baseArgs, '--', `${username}@${targetHosts[i]!}`, input.command];
        res = await this.runner(attemptArgs, remainingMs, controller.signal);
        if (this.disposed || controller.signal.aborted) {
          throw new Error('SSH service disposed');
        }
        const hasMore = i + 1 < targetHosts.length;
        if (!hasMore || !isRetryableSshConnectFailure(res) || Date.now() >= deadlineMs) {
          break;
        }
      }
    } finally {
      this.activeControllers.delete(controller);
    }
    if (this.disposed || controller.signal.aborted || !res) {
      throw new Error('SSH service disposed');
    }
    const extra = this.extraSecrets();
    const stdout = redactLocalText(res.stdout, extra);
    const stderr = redactLocalText(res.stderr, extra);
    const combinedOutput = [stdout, stderr].filter(Boolean).join('\n');
    if (cleanSessionId && combinedOutput && (!this.hasSessionVerifier() || this.isVerifiedSession(cleanSessionId))) {
      const origin = `ssh:${r.id}:${username}@${host}:${r.port}`;
      this.options?.exposure?.record(cleanSessionId, 'ssh', origin);
      this.options?.taintLedger?.recordRead(cleanSessionId, 'ssh', origin, combinedOutput);
    }
    return {
      hostId: r.id,
      exitCode: res.exitCode,
      stdout,
      stderr,
      ...(res.timedOut !== undefined ? { timedOut: res.timedOut } : {}),
      ...(res.truncated !== undefined ? { truncated: res.truncated } : {}),
    };
  }
}

export function createSshModule(db: Database, runner?: SshRunner, options?: SshServiceOptions): GoodVibesModule {
  let service: SshService | null = null;
  let disposed = false;
  let generation = 0;
  const getService = (): SshService => {
    if (!service) service = new SshService(db, runner, options);
    return service;
  };
  return defineModule({
    manifest: {
      id: 'mod-ssh',
      name: 'SSH Remote Hosts',
      version: '4.2.2',
      kind: 'tool-pack',
      description: 'Registry and contained command runner for remote SSH hosts with strict option-injection protection',
      capabilities: ['ssh.hosts.upsert', 'ssh.hosts.list', 'ssh.hosts.delete', 'ssh.exec'],
    },
    setup(ctx) {
      disposed = false;
      generation += 1;
      const gen = generation;
      const ns = ctx.getStorageNamespace?.();
      ns?.registerOwnedTables(['mod_ssh_hosts']);
      const activeService = getService();
      const assertActive = (): SshService => {
        if (disposed || gen !== generation || !service) {
          throw new Error('SSH module disposed');
        }
        return activeService;
      };
      const assertOwnerSession = (method: string, sessionId?: string): string | undefined => {
        const normalized = sessionId !== undefined ? sessionId.trim() : undefined;
        if (sessionId !== undefined && !normalized) {
          throw new Error('sessionId cannot be empty or whitespace-only.');
        }
        const callerSessionId = options?.resolveCallerSessionId?.()?.trim() || undefined;
        if (callerSessionId !== undefined && normalized !== undefined && normalized !== callerSessionId) {
          throw new Error(
            `Refused ${method}: sessionId "${normalized}" does not match caller session "${callerSessionId}".`,
          );
        }
        const effectiveSessionId = normalized ?? callerSessionId;
        if (options?.isNonOwnerSession?.(effectiveSessionId ?? '')) {
          throw new Error(
            `Refused ${method}: non-owner / peer-exposed session "${effectiveSessionId || '(unattributed)'}" cannot access private owner SSH hosts.`,
          );
        }
        const active = assertActive();
        if (effectiveSessionId && active.hasSessionVerifier() && !active.isVerifiedSession(effectiveSessionId)) {
          throw new Error(`Refused ${method}: unknown or closed sessionId "${effectiveSessionId}".`);
        }
        return effectiveSessionId;
      };
      ctx.registerRpc({
        method: 'ssh.hosts.upsert',
        riskClass: 'admin',
        description: 'Register or update an SSH host profile',
        inputSchema: z.object({
          id: z.string().trim().min(1).max(128).optional(),
          label: z.string().trim().min(1).max(200),
          host: z.string().trim().min(1).max(255),
          port: z.number().int().min(1).max(65535).optional(),
          username: z.string().trim().min(1).max(64),
          identityFile: z.string().trim().min(1).max(1024).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sid = assertOwnerSession('ssh.hosts.upsert', p.sessionId);
          return assertActive().upsertHost({ ...p, ...(sid !== undefined ? { sessionId: sid } : {}) });
        },
      });
      ctx.registerRpc({
        method: 'ssh.hosts.list',
        riskClass: 'admin',
        description: 'List configured SSH host profiles',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).max(256).optional() }).optional(),
        handler: async (p) => {
          assertOwnerSession('ssh.hosts.list', p?.sessionId);
          return { hosts: assertActive().listHosts() };
        },
      });
      ctx.registerRpc({
        method: 'ssh.hosts.delete',
        riskClass: 'admin',
        description: 'Remove an SSH host profile',
        inputSchema: z.object({ id: z.string().min(1), sessionId: z.string().trim().min(1).max(256).optional() }),
        handler: async (p) => {
          const sid = assertOwnerSession('ssh.hosts.delete', p.sessionId);
          return { deleted: assertActive().deleteHost(p.id, sid) };
        },
      });
      ctx.registerRpc({
        method: 'ssh.exec',
        riskClass: 'exec',
        description: 'Execute a command on a registered SSH host via contained ssh',
        inputSchema: z.object({
          hostId: z.string().min(1),
          command: z.string().trim().min(1).max(8192),
          timeoutMs: z.number().int().min(1000).max(120000).optional(),
          acceptNewHostKey: z.boolean().optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sid = assertOwnerSession('ssh.exec', p.sessionId);
          return assertActive().exec({ ...p, ...(sid !== undefined ? { sessionId: sid } : {}) });
        },
      });
      ctx.registerTool?.({
        name: 'ssh_hosts',
        description: 'List registered SSH hosts.',
        riskClass: 'read',
        inputSchema: z.object({}),
        activityLabel: () => 'Listing SSH hosts',
        execute: async (_input, toolCtx) => {
          const active = assertActive();
          const toolSessionId = toolCtx?.sessionId?.trim() ?? '';
          const callerSessionId = options?.resolveCallerSessionId?.()?.trim() ?? '';
          if (callerSessionId && toolSessionId && toolSessionId !== callerSessionId) {
            return {
              output: `Refused ssh_hosts: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`,
              isError: true,
            };
          }
          const effectiveSessionId = toolSessionId || callerSessionId;
          if (options?.isNonOwnerSession?.(effectiveSessionId)) {
            return {
              output: 'Refused ssh_hosts: non-owner / peer-exposed session cannot inspect owner SSH hosts.',
              isError: true,
            };
          }
          if (effectiveSessionId && active.hasSessionVerifier() && !active.isVerifiedSession(effectiveSessionId)) {
            return {
              output: `Refused ssh_hosts: unknown or closed sessionId "${effectiveSessionId}".`,
              isError: true,
            };
          }
          const hosts = active.listHosts();
          return { output: hosts.map((h) => `- ${h.id}: ${h.username}@${h.host}:${h.port} (${h.label})`).join('\n') || '(no SSH hosts)', detail: `${hosts.length} hosts` };
        },
      });
    },
    dispose() {
      disposed = true;
      generation += 1;
      service?.dispose();
      service = null;
    },
  });
}
