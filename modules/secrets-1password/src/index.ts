import { createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { defineModule, whyNotSent, type GoodVibesModule } from '@goodvibes/contracts';
import { redactKnownValues } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  assertSafeServiceBaseUrlResolved,
  ensurePrivateSafeTmpCwd,
  runContained,
} from '@goodvibes/sandbox';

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

interface OpAnswer {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated?: boolean | undefined;
  readonly timedOut?: boolean | undefined;
}

export type OpCliRunner = (args: readonly string[], signal?: AbortSignal) => Promise<OpAnswer>;

/** 1Password may ask the user to unlock it, and gives up by itself when nobody does. Its program can also hang for good. */
const ANSWERS_WITHIN_MS = 120_000;

/** A name that 1Password can read in a reference. Any other stands there as its ID. */
const NAME_IN_REFERENCE_RE = /^[A-Za-z0-9 ._-]+$/;
const UNSAFE_SEG_RE = /[\r\n\0`$;&|<>]/;
const EPHEMERAL_HMAC_KEY = randomBytes(32);

/**
 * Well-known `op` CLI environment variables read via direct property access in addition to
 * `Object.entries(this.env)` so Proxy-backed env objects (e.g. `createSecretBackedEnv`) that
 * resolve vault keys lazily through `get` traps still forward credentials and config reliably.
 */
const WELL_KNOWN_OP_ENV_KEYS: readonly string[] = [
  'OP_SERVICE_ACCOUNT_TOKEN',
  'OP_CONNECT_TOKEN',
  'OP_ACCOUNT',
  'OP_VAULT',
  'OP_CONFIG_DIR',
  'OP_BIOMETRIC_UNLOCK_ENABLED',
  'OP_DEVICE',
  'OP_CACHE',
  'OP_FORMAT',
  'OP_ISO_TIMESTAMPS',
];

const REFERENCE_SHAPE = 'A 1Password reference looks like op://vault/item/field. 1Password copies it with "Copy Secret Reference".';

/** The vault, the entry, the section when there is one, and the field. What a question mark begins belongs to no name. */
const namesIn = (ref: string): readonly string[] => ref.slice('op://'.length).replace(/\?.*$/s, '').split('/').map((name) => name.trim());

const needsItsId = (name: string): string =>
  `"${name}" can't be part of a 1Password reference: only the letters A to Z, digits, spaces and - _ . can. Put its ID there instead.`;

export function validateOpSecretRef(raw: string): string {
  const ref = raw.trim();
  if (!ref.startsWith('op://')) {
    throw new Error(REFERENCE_SHAPE);
  }
  const names = namesIn(ref);
  if (names.length < 3 || names.length > 4 || names.includes('')) {
    throw new Error(REFERENCE_SHAPE);
  }
  for (const name of names) {
    if (UNSAFE_SEG_RE.test(name)) throw new Error(needsItsId(name));
    if (name === '.' || name === '..') throw new Error(`"${name}" can't be part of a 1Password reference.`);
  }
  return ref;
}

/** Why the program of 1Password failed, in its own words. */
function said({ exitCode, stdout, stderr, timedOut }: OpAnswer, secrets: readonly string[]): string {
  if (timedOut) return '1Password did not answer for two minutes. Unlock it if it is locked, and try again.';
  // Its lines begin as in a log, with the kind and the time.
  const words = redactKnownValues((stderr || stdout).replace(/^\[ERROR\] [\d/]+ [\d:]+ /gm, ''), secrets).trim();
  return words ? `1Password says: ${words}` : `The program of 1Password ended with ${exitCode} and said nothing.`;
}

export interface OnePasswordServiceOptions {
  readonly vaultSecretResolver?: ((key: string) => string | undefined) | undefined;
  readonly listVaultKeys?: (() => readonly string[]) | undefined;
  /** The server that a saved token was saved for. */
  readonly serverOfToken?: ((key: string) => string | undefined) | undefined;
}

export class OnePasswordService {
  private readonly runner: OpCliRunner;

  constructor(
    runner?: OpCliRunner,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    private readonly options?: OnePasswordServiceOptions,
  ) {
    this.runner = runner ?? (async (args, signal) => {
      if (Bun.which('op', { PATH: process.env['PATH'] ?? '' }) === null) {
        throw new Error('The program of 1Password for the terminal, op, is not installed on this computer.');
      }
      const safeConnectHost = this.validateConnectHost();
      if (safeConnectHost !== undefined) {
        await assertSafeServiceBaseUrlResolved(safeConnectHost, 'the address of 1Password Connect');
      }
      // Clear ALL ambient `process.env` OP_* credentials and config overrides (`OP_SESSION_*`,
      // `OP_ACCOUNT`, `OP_VAULT`, `OP_CONFIG_DIR`, etc.) before re-applying explicit `this.env`
      // and vault-tier values so ambient `process.env` state NEVER leaks into `op`.
      const opEnv: Record<string, string | undefined> = {
        OP_SERVICE_ACCOUNT_TOKEN: undefined,
        OP_CONNECT_TOKEN: undefined,
        OP_CONNECT_HOST: undefined,
      };
      for (const key of Object.keys(process.env)) {
        if (/^OP_/i.test(key)) {
          opEnv[key] = undefined;
        }
      }
      for (const [key, val] of Object.entries(this.env)) {
        if (!/^OP_/i.test(key) || key.toUpperCase() === 'OP_CONNECT_HOST') continue;
        if (val !== undefined && val.trim().length > 0) {
          opEnv[key] = val;
        }
      }
      for (const key of WELL_KNOWN_OP_ENV_KEYS) {
        const val = this.env[key];
        if (typeof val === 'string' && val.trim().length > 0) {
          opEnv[key] = val;
        }
      }
      if (this.options?.vaultSecretResolver) {
        for (const key of WELL_KNOWN_OP_ENV_KEYS) {
          const val = this.options.vaultSecretResolver(key);
          if (typeof val === 'string' && val.trim().length > 0) {
            opEnv[key] = val;
          }
        }
        for (const key of this.options.listVaultKeys?.() ?? []) {
          if (!/^OP_SESSION_/i.test(key)) continue;
          const val = this.options.vaultSecretResolver(key);
          if (typeof val === 'string' && val.trim().length > 0) {
            opEnv[key] = val;
          }
        }
      }
      if (safeConnectHost !== undefined) {
        opEnv['OP_CONNECT_HOST'] = safeConnectHost;
      }
      const res = await runContained(['op', ...args], {
        cwd: ensurePrivateSafeTmpCwd('goodvibes-1password'),
        env: opEnv,
        timeoutMs: ANSWERS_WITHIN_MS,
        signal,
        // Each entry in the list takes a few hundred bytes, and a vault can have many thousands.
        maxOutputBytes: 32 * 1024 * 1024,
        allowSecretEnvKeys: [],
      });
      return {
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        truncated: res.truncated,
        timedOut: res.timedOut,
      };
    });
  }

  private validateConnectHost(): string | undefined {
    const vaultConnectHost = this.options?.vaultSecretResolver?.('OP_CONNECT_HOST')?.trim();
    const envConnectHost = this.env['OP_CONNECT_HOST']?.trim();
    const vaultConnectToken = this.options?.vaultSecretResolver?.('OP_CONNECT_TOKEN')?.trim();
    const vaultServiceAccountToken = this.options?.vaultSecretResolver?.('OP_SERVICE_ACCOUNT_TOKEN')?.trim();
    const hasVaultSession = Boolean(
      this.options?.vaultSecretResolver
      && (this.options.listVaultKeys?.() ?? []).some(
        (k) => /^OP_SESSION_/i.test(k) && Boolean(this.options?.vaultSecretResolver?.(k)?.trim()),
      ),
    );
    const hasVaultAuth = Boolean(vaultConnectToken || vaultServiceAccountToken || hasVaultSession);
    if (hasVaultAuth && !vaultConnectHost && envConnectHost) {
      throw new Error(
        'The sign-in for 1Password is saved in GoodVibes, but the address of its Connect server (OP_CONNECT_HOST) is only set in the environment GoodVibes was started in. Save the address in GoodVibes too, or take it out of the environment.',
      );
    }
    const rawHost = hasVaultAuth
      ? vaultConnectHost
      : (vaultConnectHost || envConnectHost);
    if (rawHost === undefined || rawHost.length === 0) {
      return undefined;
    }
    const problem = whyNotSent(
      'OP_CONNECT_TOKEN',
      { value: vaultConnectToken || this.env['OP_CONNECT_TOKEN'], isSaved: Boolean(vaultConnectToken) },
      { value: rawHost, isSaved: Boolean(vaultConnectHost) },
      { env: this.env, savedFor: this.options?.serverOfToken },
    );
    if (problem !== undefined) throw new Error(problem);
    return assertSafeServiceBaseUrl(rawHost, 'the address of 1Password Connect');
  }

  private getRedactionSecrets(): string[] {
    const secrets: Array<string | undefined> = [
      this.env['OP_SERVICE_ACCOUNT_TOKEN'],
      this.env['OP_CONNECT_TOKEN'],
      this.options?.vaultSecretResolver?.('OP_SERVICE_ACCOUNT_TOKEN'),
      this.options?.vaultSecretResolver?.('OP_CONNECT_TOKEN'),
    ];
    for (const [key, val] of Object.entries(this.env)) {
      if (/^OP_SESSION_/i.test(key)) {
        secrets.push(val);
      }
    }
    if (this.options?.vaultSecretResolver) {
      for (const key of this.options.listVaultKeys?.() ?? []) {
        if (/^OP_SESSION_/i.test(key)) {
          secrets.push(this.options.vaultSecretResolver(key));
        }
      }
    }
    return secrets
      .map((v) => v?.trim())
      .filter((v): v is string => Boolean(v));
  }

  /** Lists item metadata ONLY (never fetches or exposes secret field values). */
  async listItems(vault?: string, signal?: AbortSignal): Promise<OnePasswordItemSummary[]> {
    this.validateConnectHost();
    const args = ['item', 'list', '--format', 'json'];
    if (vault !== undefined && vault.trim()) {
      // In one piece, so that a name that begins with a dash is no option
      args.push(`--vault=${vault.trim()}`);
    }
    const secrets = this.getRedactionSecrets();
    const res = await this.runner(args, signal);
    if (res.exitCode !== 0) {
      throw new Error(said(res, secrets));
    }
    if (res.truncated) {
      throw new Error('The list of 1Password is too long to be read at once. Enter the name of a vault.');
    }
    const trimmedOut = res.stdout.trim();
    if (!trimmedOut) return [];
    let rows: unknown;
    try {
      rows = JSON.parse(trimmedOut) as unknown;
    } catch {
      throw new Error('GoodVibes does not understand the answer of 1Password.');
    }
    return (Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : []).map((r) => {
      const v = (r['vault'] ?? {}) as Record<string, unknown>;
      return {
        id: String(r['id'] ?? ''),
        title: redactKnownValues(String(r['title'] ?? ''), secrets),
        vault: redactKnownValues(String(v['name'] ?? v['id'] ?? ''), secrets),
        category: String(r['category'] ?? ''),
      };
    });
  }

  /**
   * Server-side runtime secret resolver.
   * NEVER logs, caches on disk, or exposes plaintext over operator RPCs.
   */
  async readSecret(rawRef: string, signal?: AbortSignal): Promise<string> {
    this.validateConnectHost();
    const ref = validateOpSecretRef(rawRef);
    const secrets = this.getRedactionSecrets();
    const res = await this.runner(['read', '--no-newline', '--', ref], signal);
    if (res.exitCode !== 0) {
      const unread = namesIn(ref).find((name) => !NAME_IN_REFERENCE_RE.test(name));
      throw new Error([said({ ...res, stdout: '' }, secrets), ...(unread === undefined ? [] : [needsItsId(unread)])].join('\n'));
    }
    if (res.truncated) {
      throw new Error('What 1Password keeps there is too long for a password or key.');
    }
    return res.stdout;
  }

  /** Safe RPC verification: checks whether an op:// ref resolves without ever returning plaintext. */
  async verifyRef(rawRef: string, signal?: AbortSignal): Promise<OnePasswordRefVerification> {
    const ref = validateOpSecretRef(rawRef);
    const value = await this.readSecret(ref, signal);
    // Domain-separate by `ref` so identical secrets across different items cannot be correlated via fingerprint.
    const fingerprint = createHmac('sha256', EPHEMERAL_HMAC_KEY)
      .update(ref)
      .update('\0')
      .update(value)
      .digest('hex')
      .slice(0, 12);
    return {
      ref,
      present: value.length > 0,
      length: value.length,
      fingerprint,
    };
  }
}

export interface OnePasswordSecretRefRegistry {
  registerExternalRefResolver(
    scheme: string,
    resolver: (ref: string) => Promise<string | undefined> | string | undefined,
  ): void;
  unregisterExternalRefResolver(
    scheme: string,
    resolver?: (ref: string) => Promise<string | undefined> | string | undefined,
  ): boolean;
}

export interface OnePasswordModuleOptions {
  /**
   * Optional `EncryptedSecretsStore` (or compatible registry) to wire automatic
   * `op://` external reference resolution on module `setup()` and clean removal on `dispose()`.
   */
  readonly secretsStore?: OnePasswordSecretRefRegistry | undefined;
}

export function createOnePasswordModule(
  service = new OnePasswordService(),
  options?: OnePasswordModuleOptions,
): GoodVibesModule {
  const opResolver = async (ref: string): Promise<string> => service.readSecret(ref);
  return defineModule({
    manifest: {
      id: 'secrets-1password',
      name: '1Password Secrets',
      version: '4.4.0',
      kind: 'tool-pack',
      description: '1Password CLI (op) vault metadata lookup, safe secret-reference verification, and op:// resolver integration (zero plaintext over RPC)',
      capabilities: ['onepassword.listItems', 'onepassword.verifyRef'],
    },
    setup(ctx) {
      if (options?.secretsStore) {
        options.secretsStore.registerExternalRefResolver('op', opResolver);
      }
      ctx.registerRpc({
        method: 'onepassword.listItems',
        riskClass: 'admin',
        description: 'List 1Password vault item metadata (owner/admin only; never returns secret values)',
        inputSchema: z.object({ vault: z.string().trim().min(1).optional() }).optional(),
        handler: async (p, call) => ({ items: await service.listItems(p?.vault, call?.signal) }),
      });
      ctx.registerRpc({
        method: 'onepassword.verifyRef',
        riskClass: 'admin',
        description: 'Verify an op://vault/item/field reference resolves without returning plaintext (owner/admin only)',
        inputSchema: z.object({ ref: z.string().min(6) }),
        handler: async (p, call) => service.verifyRef(p.ref, call?.signal),
      });
    },
    dispose() {
      if (options?.secretsStore) {
        options.secretsStore.unregisterExternalRefResolver('op', opResolver);
      }
    },
  });
}
