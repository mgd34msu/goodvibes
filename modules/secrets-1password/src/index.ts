import { createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { runContained } from '@goodvibes/sandbox';

export interface OnePasswordItemSummary {
  readonly id: string;
  readonly title: string;
  readonly vault: string;
  readonly category: string;
}

export interface OnePasswordRefVerification {
  readonly ref: string;
  readonly present: boolean;
  readonly length: number;
  /** Ephemeral per-process HMAC-SHA256 prefix (never an unsalted hash of the secret). */
  readonly fingerprint: string;
}

export type OpCliRunner = (args: readonly string[]) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;

const SAFE_VAULT_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,127}$/;
const UNSAFE_SEG_RE = /[\r\n\0`$;&|<>]/;
const EPHEMERAL_HMAC_KEY = randomBytes(32);

export function validateOpSecretRef(raw: string): string {
  const ref = raw.trim();
  if (!ref.startsWith('op://')) {
    throw new Error('1Password reference must start with op://');
  }
  const rest = ref.slice('op://'.length);
  const parts = rest.split('/');
  if (parts.length < 3 || parts.length > 4) {
    throw new Error('1Password reference must have shape op://<vault>/<item>/[section/]<field>');
  }
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.startsWith('-') || UNSAFE_SEG_RE.test(part)) {
      throw new Error('Invalid segment in 1Password op:// reference');
    }
  }
  return ref;
}

function validateVaultName(raw: string): string {
  const vault = raw.trim();
  if (!SAFE_VAULT_RE.test(vault)) {
    throw new Error(`Invalid 1Password vault name: "${redactLocalText(vault)}"`);
  }
  return vault;
}

export class OnePasswordService {
  private readonly runner: OpCliRunner;

  constructor(
    runner?: OpCliRunner,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
  ) {
    this.runner = runner ?? (async (args) => {
      const opEnv: Record<string, string | undefined> = {};
      for (const key of ['OP_SERVICE_ACCOUNT_TOKEN', 'OP_CONNECT_TOKEN', 'OP_CONNECT_HOST'] as const) {
        const val = this.env[key];
        if (val !== undefined) opEnv[key] = val;
      }
      const res = await runContained(['op', ...args], {
        cwd: process.cwd(),
        env: opEnv,
        timeoutMs: 15_000,
        maxOutputBytes: 512 * 1024,
        allowSecretEnvKeys: ['OP_SERVICE_ACCOUNT_TOKEN', 'OP_CONNECT_TOKEN', 'OP_CONNECT_HOST'],
      });
      return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
    });
  }

  private getRedactionSecrets(): string[] {
    return [this.env['OP_SERVICE_ACCOUNT_TOKEN'], this.env['OP_CONNECT_TOKEN']]
      .map((v) => v?.trim())
      .filter((v): v is string => Boolean(v));
  }

  /** Lists item metadata ONLY (never fetches or exposes secret field values). */
  async listItems(vault?: string): Promise<OnePasswordItemSummary[]> {
    const args = ['item', 'list', '--format', 'json'];
    if (vault !== undefined && vault.trim()) {
      args.push('--vault', validateVaultName(vault));
    }
    const secrets = this.getRedactionSecrets();
    const res = await this.runner(args);
    if (res.exitCode !== 0) {
      throw new Error(`1Password item list failed (${res.exitCode}): ${redactLocalText(res.stderr || res.stdout, secrets).trim()}`);
    }
    const trimmedOut = res.stdout.trim();
    if (!trimmedOut) return [];
    const rows = JSON.parse(trimmedOut) as Array<Record<string, unknown>>;
    return (Array.isArray(rows) ? rows : []).map((r) => {
      const v = (r['vault'] ?? {}) as Record<string, unknown>;
      return {
        id: String(r['id'] ?? ''),
        title: redactLocalText(String(r['title'] ?? ''), secrets),
        vault: redactLocalText(String(v['name'] ?? v['id'] ?? ''), secrets),
        category: String(r['category'] ?? ''),
      };
    });
  }

  /**
   * Server-side runtime secret resolver.
   * NEVER logs, caches on disk, or exposes plaintext over operator RPCs.
   */
  async readSecret(rawRef: string): Promise<string> {
    const ref = validateOpSecretRef(rawRef);
    const secrets = this.getRedactionSecrets();
    const res = await this.runner(['read', '--no-newline', '--', ref]);
    if (res.exitCode !== 0) {
      throw new Error(`1Password read failed (${res.exitCode}): ${redactLocalText(res.stderr, secrets).trim()}`);
    }
    return res.stdout;
  }

  /** Safe RPC verification: checks whether an op:// ref resolves without ever returning plaintext. */
  async verifyRef(rawRef: string): Promise<OnePasswordRefVerification> {
    const ref = validateOpSecretRef(rawRef);
    const value = await this.readSecret(ref);
    const fingerprint = createHmac('sha256', EPHEMERAL_HMAC_KEY).update(value).digest('hex').slice(0, 12);
    return {
      ref,
      present: value.length > 0,
      length: value.length,
      fingerprint,
    };
  }
}

export function createOnePasswordModule(service = new OnePasswordService()): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'secrets-1password',
      name: '1Password Secrets',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: '1Password CLI (op) vault metadata lookup and safe secret-reference verification (zero plaintext over RPC)',
      capabilities: ['onepassword.listItems', 'onepassword.verifyRef'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'onepassword.listItems',
        riskClass: 'read',
        description: 'List 1Password vault item metadata (never returns secret values)',
        inputSchema: z.object({ vault: z.string().trim().min(1).optional() }).optional(),
        handler: async (p) => ({ items: await service.listItems(p?.vault) }),
      });
      ctx.registerRpc({
        method: 'onepassword.verifyRef',
        riskClass: 'read',
        description: 'Verify an op://vault/item/field reference resolves without returning plaintext',
        inputSchema: z.object({ ref: z.string().min(6) }),
        handler: async (p) => service.verifyRef(p.ref),
      });
    },
  });
}
