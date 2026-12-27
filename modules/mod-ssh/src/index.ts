import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { chatsOf, defineModule, firstChars, type GoodVibesModule } from '@goodvibes/contracts';
import type { SshHostInList, SshHostKey, SshRun, SshRunOutput } from '@goodvibes/contracts/ssh-runs';
import {
  assertNotGoodVibesProductHome,
  isCloudMetadataHost,
  resolveSafeServiceDestination,
  sessionFolder,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { SshCommands, type SshRunner, type SshTarget } from './commands.ts';
import { HostKeys, nameInSsh } from './host-keys.ts';

export type { SshRunner } from './commands.ts';

export interface SshHostProfile extends SshHostInList {
  readonly createdAt: number;
}

export interface SshExecResult {
  readonly hostId: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean | undefined;
  readonly truncated?: boolean | undefined;
  /** The id by which `ssh.output` gives all of the output, until GoodVibes ends. */
  readonly runId: string;
  /** How it ended, as a sentence. */
  readonly ending: string;
}

export interface SshCommandInput {
  readonly hostId: string;
  readonly command: string;
  /** Without one, it runs until it is done or stopped. */
  readonly timeoutMs?: number | undefined;
  readonly sessionId?: string | undefined;
}

export interface SshExposurePort {
  record(sessionId: string, source: string, detail?: string): void;
}

export interface SshTaintLedgerPort {
  recordRead(sessionId: string, source: string, origin: string, text: string): unknown;
}

export interface SshServiceOptions {
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly exposure?: SshExposurePort | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
  readonly taintLedger?: SshTaintLedgerPort | undefined;
  readonly homeDir?: string | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  /** For the outputs of commands. */
  readonly dataDir?: string | undefined;
  /** Each time a command begins, ends or goes from the list. */
  readonly onRuns?: ((areRunning: boolean) => void) | undefined;
}

/** What `ssh.exec` shows of each stream when it waits for the end. */
const SHOWN_OF_EACH = 512 * 1024;
const LONGEST_TIMER_MS = 2_147_483_647;
/** So long `ssh.output` waits for something new, before it is asked again. */
const LONGEST_WAIT_MS = 20_000;

/** As long as a program's argument can be. */
const commandSchema = z.string().trim().min(1).max(120_000);

const stateOf = ({ state, ending = 'ended' }: SshRun): string => (state === 'ended' ? ending : state);

/** For the agent, which can't do anything about the key of a host. */
const keyNote = ({ hostKey }: SshRun): string =>
  hostKey ? '\nOnly the user can trust the key, in GoodVibes under SSH Hosts. Tell them. Then the command can be run again.' : '';

const SAFE_HOST_RE = /^(?:[A-Za-z0-9][A-Za-z0-9._:-]{0,252}|:[A-Fa-f0-9:.]{1,44})$/;
const SAFE_USER_RE = /^[A-Za-z_][A-Za-z0-9._-]{0,63}$/;

function validateSshHost(raw: string): string {
  const host = raw.trim();
  if (!SAFE_HOST_RE.test(host) || host.startsWith('-')) {
    throw new Error(`Invalid SSH hostname: "${host}"`);
  }
  const urlHostInput = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  let canonical: string;
  try {
    canonical = new URL(`http://${urlHostInput}/`).hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  } catch {
    throw new Error(`Invalid SSH hostname: "${host}"`);
  }
  if (isCloudMetadataHost(canonical)) {
    throw new Error(`Blocked cloud metadata SSH host: ${canonical}`);
  }
  return host;
}

async function resolveSafeSshTarget(host: string, port: number, dnsLookupFn?: DnsLookupFn, signal?: AbortSignal): Promise<readonly string[]> {
  const urlHostInput = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const dest = await resolveSafeServiceDestination(`http://${urlHostInput}:${port}/`, 'SSH host', {
    ...(dnsLookupFn ? { dnsLookupFn } : {}),
    signal,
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
  return uniqueAddrs;
}

function validateSshUser(raw: string): string {
  const user = raw.trim();
  if (!SAFE_USER_RE.test(user)) {
    throw new Error(`Invalid SSH username: "${user}"`);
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
  readonly commands: SshCommands;
  private readonly keys: HostKeys;
  private readonly isDefaultRunner: boolean;
  /** Which chats may use the hosts. */
  readonly chats: ReturnType<typeof chatsOf>;
  /** The keys that hosts have shown and nobody has trusted, by the name of the host in ssh, so that every window shows them. */
  private readonly unknownKeys = new Map<string, SshHostKey>();
  /** Counts how often one was trusted or forgotten. */
  private keyDecisions = 0;
  onListChanged: (() => void) | undefined;

  constructor(
    private readonly db: Database,
    runner?: SshRunner,
    private readonly options?: SshServiceOptions,
  ) {
    this.isDefaultRunner = runner === undefined;
    this.chats = chatsOf({ ...options, isKnownSession: (id) => this.isKnown(id) }, 'your SSH hosts');
    this.keys = new HostKeys(runner, options?.homeDir);
    this.commands = new SshCommands(
      runner,
      () => options?.onRuns?.(this.commands.areRunning),
      (target, address, signal) => this.keys.unknownAt(target, address, signal),
    );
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

  private hasSessionsTable(): boolean {
    try {
      const row = this.db.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions' LIMIT 1",
      ).get();
      return row !== null;
    } catch {
      return false;
    }
  }

  private isKnown(sessionId: string): boolean {
    if (this.options?.isKnownSession) return this.options.isKnownSession(sessionId);
    if (!this.hasSessionsTable()) return true;
    try {
      const row = this.db.query<{ status: string }, [string]>(
        'SELECT status FROM sessions WHERE id = ?',
      ).get(sessionId);
      return row !== null && row.status !== 'closed';
    } catch {
      return false;
    }
  }

  /** Ends the commands that still run. */
  async dispose(): Promise<void> {
    this.disposed = true;
    await this.commands.dispose();
    this.options?.onRuns?.(false);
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
    this.chats.ofCall(input.sessionId);
    const id = input.id?.trim() || `ssh_${randomUUID().slice(0, 10)}`;
    const label = input.label.trim();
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
    this.onListChanged?.();
    return this.withKey({
      id,
      label,
      host,
      port,
      username,
      ...(identityFile !== undefined ? { identityFile } : {}),
      createdAt: row.created_at,
    });
  }

  private withKey(host: SshHostProfile): SshHostProfile {
    const hostKey = this.unknownKeys.get(nameInSsh(host.host, host.port));
    return hostKey ? { ...host, hostKey } : host;
  }

  listHosts(): SshHostProfile[] {
    this.assertNotDisposed();
    return this.db.query<
      { id: string; label: string; host: string; port: number; username: string; identity_file: string | null; created_at: number },
      []
    >('SELECT * FROM mod_ssh_hosts ORDER BY created_at DESC').all().map((r) => this.withKey({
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
    this.chats.ofCall(sessionId);
    const isDeleted = this.db.query('DELETE FROM mod_ssh_hosts WHERE id = ?').run(id).changes > 0;
    if (isDeleted) this.onListChanged?.();
    return isDeleted;
  }

  /** Runs a command until it is done, or until `signal` stops it. */
  async exec(input: SshCommandInput, signal?: AbortSignal): Promise<SshExecResult> {
    const { id, hostId, sessionId } = await this.start(input, signal, SHOWN_OF_EACH);
    const stop = (): void => void this.commands.stop(id).catch(() => {});
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
    const { exitCode, ending = '' } = await this.commands.ended(id).finally(() => signal?.removeEventListener('abort', stop));
    this.assertNotDisposed();
    const result = this.commands.resultOf(id, `All of it can be read with ssh.output and the id ${id}`);
    // For callers that show only the output: why there is no exit code of the command
    const stderr = result.stderr || (exitCode === undefined ? ending : '');
    this.remember(id, [result.stdout, stderr].filter(Boolean).join('\n'), sessionId);
    return { hostId, ...result, stderr, runId: id, ending };
  }

  /** What a conversation has read of an output. */
  remember(id: string, text: string, sessionId: string | undefined): void {
    if (!sessionId || !text || !this.isKnown(sessionId)) return;
    const origin = this.commands.originOf(id);
    this.options?.exposure?.record(sessionId, 'ssh', origin);
    this.options?.taintLedger?.recordRead(sessionId, 'ssh', origin, text);
  }

  /** The key a host shows, when it is not one that is known for it. Fails when the host can't be reached. */
  async unknownKeyOf(hostId: string, signal?: AbortSignal): Promise<SshHostKey | undefined> {
    this.assertNotDisposed();
    this.chats.ofCall();
    const target = await this.targetOf(hostId, signal);
    let key: SshHostKey | undefined;
    // What was compared with the keys that were known before is worth nothing after one was trusted or forgotten
    for (let before = -1; before !== this.keyDecisions;) {
      before = this.keyDecisions;
      key = await this.keys.check(target, signal);
    }
    this.putKey(target.knownAs, key);
    return key;
  }

  private putKey(knownAs: string, key: SshHostKey | undefined): void {
    if (key) this.unknownKeys.set(knownAs, key);
    else this.unknownKeys.delete(knownAs);
    this.onListChanged?.();
  }

  /** The hosts with the keys that nobody has trusted. That can also have been done in a terminal since they were shown. */
  async hostsWithKeys(): Promise<SshHostProfile[]> {
    await Promise.all(this.listHosts().map(async ({ label, host, port, hostKey }) => {
      if (!hostKey) return;
      const now = await this.keys.compareAgain({ host: label, knownAs: hostKey.name, port }, hostKey.key);
      // One that was trusted, forgotten or shown meanwhile is newer
      if (this.unknownKeys.get(hostKey.name) !== hostKey || JSON.stringify(now) === JSON.stringify(hostKey)) return;
      this.putKey(hostKey.name, now);
    }));
    return this.listHosts();
  }

  /** From now on a host is known by this key, which the person has seen. */
  async trustKey(hostId: string, { name, key }: Pick<SshHostKey, 'name' | 'key'>): Promise<void> {
    this.assertNotDisposed();
    this.chats.ofCall();
    const host = this.hostKnownAs(hostId);
    if (name !== host.knownAs) throw new Error(`The address of ${host.host} has changed since it showed this key.`);
    await this.keys.trust(host, key);
    this.keyDecisions += 1;
    this.commands.updateHostKeys(host.knownAs, () => undefined);
    this.putKey(host.knownAs, undefined);
  }

  /** Forgets the keys that are known for a host, which is a new one then. */
  async forgetKeys(hostId: string): Promise<void> {
    this.assertNotDisposed();
    this.chats.ofCall();
    const host = this.hostKnownAs(hostId);
    await this.keys.forget(host);
    this.keyDecisions += 1;
    this.commands.updateHostKeys(host.knownAs, (key) => ({ ...key, known: [] }));
    const shown = this.unknownKeys.get(host.knownAs);
    this.putKey(host.knownAs, shown && { ...shown, known: [] });
  }

  /** What the person calls a host. */
  labelOf(hostId: string): string | undefined {
    return this.db.query<{ label: string }, [string]>('SELECT label FROM mod_ssh_hosts WHERE id = ?').get(hostId)?.label;
  }

  private hostKnownAs(hostId: string): { readonly host: string; readonly knownAs: string } {
    const row = this.db.query<{ label: string; host: string; port: number }, [string]>('SELECT label, host, port FROM mod_ssh_hosts WHERE id = ?').get(hostId);
    if (!row) throw new Error(`Unknown SSH host: ${hostId}`);
    return { host: row.label, knownAs: nameInSsh(row.host, row.port) };
  }

  /** Starts a command, which runs until it is done or stopped. `stop` ends only the way to its start. */
  async start(input: SshCommandInput, stop?: AbortSignal, shownOfEach?: number): Promise<SshRun> {
    this.assertNotDisposed();
    const sessionId = this.chats.ofCall(input.sessionId);
    if (/[\0]/.test(input.command) || !input.command.trim()) {
      throw new Error('SSH command cannot be empty or contain NUL bytes');
    }
    const target = await this.targetOf(input.hostId, stop);
    const { dataDir } = this.options ?? {};
    // The commands and tools of the conversation can read what is in there. Without one, it goes with the next start.
    const folder = dataDir === undefined ? undefined : sessionFolder(sessionId ?? 'no-session', dataDir);
    const { timeoutMs } = input;
    return this.commands.start(target, input.command, {
      sessionId,
      folder: folder && join(folder, 'tmp'),
      timeoutMs: timeoutMs !== undefined && Number.isFinite(timeoutMs) ? Math.max(1_000, Math.min(LONGEST_TIMER_MS, Math.floor(timeoutMs))) : undefined,
      shownOfEach,
    });
  }

  /** How a host is reached now, with nothing in it that was not checked. */
  private async targetOf(hostId: string, stop: AbortSignal | undefined): Promise<SshTarget> {
    const r = this.db.query<
      { id: string; label: string; host: string; port: number; username: string; identity_file: string | null },
      [string]
    >('SELECT id, label, host, port, username, identity_file FROM mod_ssh_hosts WHERE id = ?').get(hostId);
    if (!r) throw new Error(`Unknown SSH host: ${hostId}`);
    const host = validateSshHost(r.host);
    const username = validateSshUser(r.username);
    if (!Number.isInteger(r.port) || r.port < 1 || r.port > 65535) {
      throw new Error(`Invalid persisted SSH port: ${r.port}`);
    }
    const identityFile = r.identity_file !== null ? validateIdentityFile(r.identity_file, this.options?.homeDir) : undefined;

    // Fail-closed DNS resolution & IP pinning whenever executing real `ssh` or when a custom dnsLookupFn is provided.
    let addresses: readonly string[] = [host];
    if (this.isDefaultRunner || this.options?.dnsLookupFn) {
      addresses = await resolveSafeSshTarget(host, r.port, this.options?.dnsLookupFn, stop);
    }
    const hostKeyAlias = await this.keys.nameFor(host, r.port);
    this.assertNotDisposed();

    const options: string[] = [
      '-F', '/dev/null',
      '-T',
      '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=yes',
      // It is reached by its address, and known by its name.
      '-o', `HostKeyAlias=${hostKeyAlias}`,
      '-o', 'UpdateHostKeys=no',
      '-o', 'CanonicalizeHostname=no',
      '-o', 'IdentitiesOnly=yes',
      '-o', 'PermitLocalCommand=no',
      '-o', 'ClearAllForwardings=yes',
      '-o', 'ForwardAgent=no',
      '-o', 'ForwardX11=no',
      '-p', String(r.port),
    ];
    if (identityFile) {
      options.push('-i', identityFile);
    }
    return {
      hostId: r.id,
      host: r.label,
      origin: `ssh:${r.id}:${username}@${host}:${r.port}`,
      username,
      port: r.port,
      knownAs: nameInSsh(host, r.port),
      addresses,
      options,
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
      version: '4.4.0',
      kind: 'tool-pack',
      description: 'Registry and contained command runner for remote SSH hosts with strict option-injection protection',
      capabilities: ['ssh.hosts.upsert', 'ssh.hosts.list', 'ssh.hosts.delete', 'ssh.hosts.check', 'ssh.hosts.trust', 'ssh.hosts.forgetKey', 'ssh.exec', 'ssh.runs', 'ssh.output', 'ssh.stop', 'ssh.forget'],
    },
    setup(ctx) {
      disposed = false;
      generation += 1;
      const gen = generation;
      const ns = ctx.getStorageNamespace?.();
      ns?.registerOwnedTables(['mod_ssh_hosts']);
      const activeService = getService();
      activeService.onListChanged = () => ctx.listChanged?.('sshHosts');
      const assertActive = (): SshService => {
        if (disposed || gen !== generation || !service) {
          throw new Error('SSH module disposed');
        }
        return activeService;
      };
      const { chats } = activeService;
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
          const sid = chats.ofCall(p.sessionId);
          return assertActive().upsertHost({ ...p, ...(sid !== undefined ? { sessionId: sid } : {}) });
        },
      });
      ctx.registerRpc({
        method: 'ssh.hosts.list',
        riskClass: 'admin',
        description: 'List configured SSH host profiles',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).max(256).optional() }).optional(),
        handler: async (p) => {
          chats.ofCall(p?.sessionId);
          return { hosts: await assertActive().hostsWithKeys() };
        },
      });
      ctx.registerRpc({
        method: 'ssh.hosts.delete',
        riskClass: 'admin',
        description: 'Remove an SSH host profile',
        inputSchema: z.object({ id: z.string().min(1), sessionId: z.string().trim().min(1).max(256).optional() }),
        handler: async (p) => {
          const sid = chats.ofCall(p.sessionId);
          return { deleted: assertActive().deleteHost(p.id, sid) };
        },
      });
      ctx.registerRpc({
        method: 'ssh.hosts.check',
        riskClass: 'read',
        description: 'Connect to an SSH host and see whether it shows a key that is known for it. Gives back the key when it is not',
        inputSchema: z.object({ hostId: z.string().min(1) }),
        handler: async ({ hostId }, call): Promise<{ readonly hostKey?: SshHostKey }> => {
          const hostKey = await assertActive().unknownKeyOf(hostId, call?.signal);
          return hostKey ? { hostKey } : {};
        },
      });
      ctx.registerRpc({
        method: 'ssh.hosts.trust',
        riskClass: 'admin',
        description: 'Trust the key that ssh.hosts.check or a command has shown for an SSH host, when none is known for it',
        inputSchema: z.object({ hostId: z.string().min(1), name: z.string().min(1).max(300), key: z.string().min(1).max(20_000).regex(/^\S+ \S+$/) }),
        handler: async ({ hostId, ...shown }): Promise<{ readonly trusted: true }> => {
          await assertActive().trustKey(hostId, shown);
          return { trusted: true };
        },
      });
      ctx.registerRpc({
        method: 'ssh.hosts.forgetKey',
        riskClass: 'admin',
        description: 'Forget the key that is known for an SSH host, for one that was set up anew',
        inputSchema: z.object({ hostId: z.string().min(1) }),
        handler: async ({ hostId }): Promise<{ readonly forgotten: true }> => {
          await assertActive().forgetKeys(hostId);
          return { forgotten: true };
        },
      });
      ctx.registerRpc({
        method: 'ssh.exec',
        riskClass: 'exec',
        description: 'Run a command on a registered SSH host until it is done, or with wait: false start it and follow it with ssh.output',
        inputSchema: z.object({
          hostId: z.string().min(1),
          command: commandSchema,
          timeoutMs: z.number().int().min(1000).max(LONGEST_TIMER_MS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
          wait: z.boolean().optional(),
        }),
        handler: async ({ wait = true, ...p }, call): Promise<SshExecResult | { readonly run: SshRun }> => {
          const sessionId = chats.ofCall(p.sessionId);
          const active = assertActive();
          return wait ? active.exec({ ...p, sessionId }, call?.signal) : { run: await active.start({ ...p, sessionId }, call?.signal) };
        },
      });
      const runSchema = z.object({ runId: z.string().min(1).max(64), sessionId: z.string().trim().min(1).max(256).optional() });
      /** The command, if the conversation that asks may know of it: only of its own. Without a conversation it is the person. */
      const runFor = ({ runId, sessionId }: z.infer<typeof runSchema>): SshRun => {
        const caller = chats.ofCall(sessionId);
        const run = assertActive().commands.get(runId);
        if (caller !== undefined && run.sessionId !== caller) throw new Error(`${runId} was started in another chat.`);
        return run;
      };
      ctx.registerRpc({
        method: 'ssh.runs',
        riskClass: 'read',
        description: 'List the commands on SSH hosts that run or have ended since GoodVibes started',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).max(256).optional() }).optional(),
        handler: async (p): Promise<{ readonly runs: readonly SshRun[] }> => {
          const caller = chats.ofCall(p?.sessionId);
          return { runs: assertActive().commands.list(caller) };
        },
      });
      ctx.registerRpc({
        method: 'ssh.output',
        riskClass: 'read',
        description: 'Read what a command on an SSH host has written, from a byte on or the last bytes, and wait up to waitMs for more',
        inputSchema: runSchema.extend({ from: z.number().int().optional(), waitMs: z.number().int().min(0).max(LONGEST_WAIT_MS).optional() }),
        handler: async ({ from = 0, waitMs = 0, ...p }, call): Promise<SshRunOutput> => {
          const { id } = runFor(p);
          const part = await assertActive().commands.read(id, from, waitMs, call?.signal);
          const reader = chats.ofCall(p.sessionId);
          if (reader) assertActive().remember(id, Buffer.concat(part.pieces.map(({ base64 }) => Buffer.from(base64, 'base64'))).toString('utf8'), reader);
          return part;
        },
      });
      ctx.registerRpc({
        method: 'ssh.stop',
        riskClass: 'exec',
        description: 'End a command on an SSH host with everything it has started there',
        inputSchema: runSchema,
        handler: async (p): Promise<{ readonly run: SshRun }> => ({ run: await assertActive().commands.stop(runFor(p).id) }),
      });
      ctx.registerRpc({
        method: 'ssh.forget',
        riskClass: 'write',
        description: 'Take a command that has ended out of the list, with its output',
        inputSchema: runSchema,
        handler: async (p): Promise<{ readonly forgotten: true }> => {
          assertActive().commands.forget(runFor(p).id);
          return { forgotten: true };
        },
      });
      ctx.registerTool?.({
        name: 'ssh_exec',
        description: 'Run a command on a registered SSH host (ssh_hosts lists them). action="run" waits until it is done, however long that takes. "start" lets it run on by itself, for servers and other things that don\'t end. Then "output" shows what it has written, "list" what runs or has ended, and "stop" ends it with everything it started.',
        riskClass: 'exec',
        inputSchema: z.object({
          action: z.enum(['run', 'start', 'list', 'output', 'stop']).describe('What to do'),
          hostId: z.string().min(1).optional().describe('The host, for "run" and "start"'),
          command: commandSchema.optional().describe('The command, for "run" and "start"'),
          id: z.string().min(1).max(64).optional().describe('Which command, for "output" and "stop"'),
        }),
        activityLabel: (input) => {
          const { action, hostId, id, command = '' } = input as { readonly action?: string; readonly hostId?: string; readonly id?: string; readonly command?: string };
          const { commands } = activeService;
          const host = id !== undefined ? commands.find(id)?.host : hostId === undefined ? undefined : activeService.labelOf(hostId);
          const on = host === undefined || action === 'list' ? 'on an SSH host' : `on ${host}`;
          if (action === 'list') return `Listing commands ${on}`;
          if (action === 'output') return `Reading the output of a command ${on}`;
          if (action === 'stop') return `Stopping a command ${on}`;
          return `Running ${on}: ${firstChars(command.replace(/\s+/g, ' ').trim(), 120)}`;
        },
        execute: async (input, toolCtx) => {
          const { action, hostId, command, id } = input as {
            readonly action: 'run' | 'start' | 'list' | 'output' | 'stop';
            readonly hostId?: string;
            readonly command?: string;
            readonly id?: string;
          };
          const failed = (output: string) => ({ output, isError: true });
          try {
            const sessionId = chats.ofCall(toolCtx?.sessionId);
            const active = assertActive();
            const { commands } = active;
            if (action === 'list') {
              const runs = commands.list(sessionId);
              return { output: runs.map((run) => `- ${run.id} on ${run.host} [${stateOf(run)}] ${run.command}`).join('\n') || '(no commands)', detail: `${runs.length} commands` };
            }
            if (action === 'output' || action === 'stop') {
              if (!id) return failed(`"${action}" needs the id of the command.`);
              const run = runFor({ runId: id, sessionId });
              const now = action === 'stop' ? await commands.stop(run.id) : run;
              const text = await commands.textOf(run.id);
              active.remember(run.id, text, sessionId);
              return { output: `[${stateOf(now)}]${keyNote(now)}\n${text || '(no output)'}`, detail: stateOf(now) };
            }
            if (!hostId || !command) return failed(`"${action}" needs a hostId and a command.`);
            const { id: runId } = await active.start({ hostId, command, sessionId }, toolCtx?.signal);
            if (action === 'start') return { output: `It runs as ${runId}.`, detail: runId };
            const stop = (): void => void commands.stop(runId).catch(() => {});
            if (toolCtx?.signal?.aborted) stop();
            else toolCtx?.signal?.addEventListener('abort', stop, { once: true });
            const run = await commands.ended(runId).finally(() => toolCtx?.signal?.removeEventListener('abort', stop));
            const text = await commands.textOf(runId);
            active.remember(runId, text, sessionId);
            return run.exitCode === 0
              ? { output: text || '(no output)', detail: stateOf(run) }
              : { output: `${text}${text && !text.endsWith('\n') ? '\n' : ''}[${stateOf(run)}]${keyNote(run)}`, detail: stateOf(run), isError: true };
          } catch (err) {
            return failed(err instanceof Error ? err.message : String(err));
          }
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
          const { refusal } = chats.ofTool(toolCtx?.sessionId);
          if (refusal !== undefined) return { output: refusal, isError: true };
          const hosts = active.listHosts();
          return { output: hosts.map((h) => `- ${h.id}: ${h.username}@${h.host}:${h.port} (${h.label})`).join('\n') || '(no SSH hosts)', detail: `${hosts.length} hosts` };
        },
      });
    },
    async dispose() {
      disposed = true;
      generation += 1;
      const ending = service?.dispose();
      service = null;
      await ending;
    },
  });
}
