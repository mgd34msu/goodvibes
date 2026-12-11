import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { isCloudMetadataHost, runContained } from '@goodvibes/sandbox';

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
}

export type SshRunner = (args: readonly string[], timeoutMs: number) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;

const SAFE_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/;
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

function validateSshUser(raw: string): string {
  const user = raw.trim();
  if (!SAFE_USER_RE.test(user)) {
    throw new Error(`Invalid SSH username: "${redactLocalText(user)}"`);
  }
  return user;
}

function validateIdentityFile(raw: string): string {
  const path = raw.trim();
  if (!path || path.startsWith('-') || /[\r\n\0]/.test(path)) {
    throw new Error('Invalid SSH identityFile path');
  }
  return path;
}

export class SshService {
  constructor(
    private readonly db: Database,
    private readonly runner: SshRunner = async (args, timeoutMs) => {
      const res = await runContained(['ssh', ...args], {
        cwd: process.cwd(),
        timeoutMs,
        maxOutputBytes: 512 * 1024,
      });
      return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
    },
  ) {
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

  upsertHost(input: {
    readonly id?: string | undefined;
    readonly label: string;
    readonly host: string;
    readonly port?: number | undefined;
    readonly username: string;
    readonly identityFile?: string | undefined;
  }): SshHostProfile {
    const id = input.id?.trim() || `ssh_${randomUUID().slice(0, 10)}`;
    const label = redactLocalText(input.label.trim());
    if (!label) throw new Error('SSH host label cannot be empty');
    const host = validateSshHost(input.host);
    const username = validateSshUser(input.username);
    const port = input.port ?? 22;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid SSH port: ${port}`);
    }
    const identityFile = input.identityFile !== undefined ? validateIdentityFile(input.identityFile) : undefined;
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

  deleteHost(id: string): boolean {
    return this.db.query('DELETE FROM mod_ssh_hosts WHERE id = ?').run(id).changes > 0;
  }

  async exec(input: { readonly hostId: string; readonly command: string; readonly timeoutMs?: number | undefined }): Promise<SshExecResult> {
    const r = this.db.query<
      { id: string; host: string; port: number; username: string; identity_file: string | null },
      [string]
    >('SELECT id, host, port, username, identity_file FROM mod_ssh_hosts WHERE id = ?').get(input.hostId);
    if (!r) throw new Error(`Unknown SSH host: ${input.hostId}`);
    if (/[\0]/.test(input.command) || !input.command.trim()) {
      throw new Error('SSH command cannot be empty or contain NUL bytes');
    }
    const timeoutMs = Math.max(1_000, Math.min(120_000, Math.floor(input.timeoutMs ?? 30_000)));
    const args: string[] = [
      '-F', '/dev/null',
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=10',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'PermitLocalCommand=no',
      '-o', 'ClearAllForwardings=yes',
      '-o', 'ForwardAgent=no',
      '-o', 'ForwardX11=no',
      '-p', String(r.port),
    ];
    if (r.identity_file) {
      args.push('-i', r.identity_file);
    }
    // `--` stops OpenSSH option parsing before target and remote command
    args.push('--', `${r.username}@${r.host}`, input.command);
    const res = await this.runner(args, timeoutMs);
    return {
      hostId: r.id,
      exitCode: res.exitCode,
      stdout: redactLocalText(res.stdout),
      stderr: redactLocalText(res.stderr),
    };
  }
}

export function createSshModule(db: Database, runner?: SshRunner): GoodVibesModule {
  let service: SshService | null = null;
  const getService = (): SshService => {
    if (!service) service = new SshService(db, runner);
    return service;
  };
  return defineModule({
    manifest: {
      id: 'mod-ssh',
      name: 'SSH Remote Hosts',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Registry and contained command runner for remote SSH hosts with strict option-injection protection',
      capabilities: ['ssh.hosts.upsert', 'ssh.hosts.list', 'ssh.hosts.delete', 'ssh.exec'],
    },
    setup(ctx) {
      getService();
      ctx.registerRpc({
        method: 'ssh.hosts.upsert',
        riskClass: 'admin',
        description: 'Register or update an SSH host profile',
        inputSchema: z.object({
          id: z.string().trim().min(1).optional(),
          label: z.string().trim().min(1),
          host: z.string().trim().min(1),
          port: z.number().int().min(1).max(65535).optional(),
          username: z.string().trim().min(1),
          identityFile: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => getService().upsertHost(p),
      });
      ctx.registerRpc({
        method: 'ssh.hosts.list',
        riskClass: 'read',
        description: 'List configured SSH host profiles',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ hosts: getService().listHosts() }),
      });
      ctx.registerRpc({
        method: 'ssh.hosts.delete',
        riskClass: 'admin',
        description: 'Remove an SSH host profile',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: getService().deleteHost(p.id) }),
      });
      ctx.registerRpc({
        method: 'ssh.exec',
        riskClass: 'exec',
        description: 'Execute a command on a registered SSH host via contained ssh',
        inputSchema: z.object({
          hostId: z.string().min(1),
          command: z.string().trim().min(1).max(8192),
          timeoutMs: z.number().int().min(1000).max(120000).optional(),
        }),
        handler: async (p) => getService().exec(p),
      });
      ctx.registerTool?.({
        name: 'ssh_hosts',
        description: 'List registered SSH hosts.',
        riskClass: 'read',
        inputSchema: z.object({}),
        activityLabel: () => 'Listing SSH hosts',
        execute: async () => {
          const hosts = getService().listHosts();
          return { output: hosts.map((h) => `- ${h.id}: ${h.username}@${h.host}:${h.port} (${h.label})`).join('\n') || '(no SSH hosts)', detail: `${hosts.length} hosts` };
        },
      });
    },
  });
}
