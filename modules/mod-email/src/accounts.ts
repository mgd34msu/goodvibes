import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import type { KeyPlaces } from '@goodvibes/contracts';
import {
  assertSafePublicHttpsUrl,
  assertSafeServiceBaseUrl,
  readBoundedJsonStrict,
  runStatements,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import type { AccountRequest } from './api-attachments.ts';
import { connectFormer, isSameMailbox, keepFormer, type Mailbox } from './former-accounts.ts';
import { parseRecipients } from './headers-and-attachments.ts';
import { sendWithOutlook, type MailLine, type Sending } from './mail-handover.ts';
import { dropWalks, MAIL_WALKS_DDL, openGap } from './mail-walks.ts';
import type { OutgoingFile } from './mime.ts';
import { buildContainedUrl, orLost, pinnedEmailHttpsFetch, type MailRequestInit } from './pinned-transport.ts';

export type EmailAccountProvider = 'imap-smtp' | 'gmail-oauth' | 'msgraph-oauth';

export interface EmailSecretStorePort extends KeyPlaces {
  get(key: string): string | undefined;
  getAsync?(key: string): Promise<string | undefined>;
  set(key: string, value: string, isFor?: string): void;
  delete(key: string): boolean;
}

export interface EmailAccountRecord {
  readonly id: string;
  readonly label: string;
  readonly provider: EmailAccountProvider;
  readonly emailAddress: string;
  readonly imapHost?: string | undefined;
  readonly imapPort?: number | undefined;
  readonly smtpHost?: string | undefined;
  readonly smtpPort?: number | undefined;
  readonly tokenEndpoint?: string | undefined;
  readonly tenantId?: string | undefined;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface EmailAccountCredentials {
  readonly username?: string | undefined;
  readonly password?: string | undefined;
  readonly accessToken?: string | undefined;
  readonly refreshToken?: string | undefined;
  readonly clientId?: string | undefined;
  readonly clientSecret?: string | undefined;
  readonly expiresAt?: number | undefined;
}

/** The ones that count where an account names none. */
const USUAL_PORTS = { imap: 993, smtp: 587 } as const;

/**
 * Where the sign-in of an account is sent. It is stored with it, for the account itself is stored elsewhere: when the
 * service ends between the two, the new password stands there with the former server, and is not sent to that one.
 */
function destinationOf(account: Omit<EmailAccountRecord, 'id' | 'label' | 'emailAddress' | 'createdAt' | 'updatedAt'>): string {
  const { provider, imapHost, imapPort = USUAL_PORTS.imap, smtpHost, smtpPort = USUAL_PORTS.smtp, tokenEndpoint, tenantId } = account;
  return JSON.stringify([provider, normalizeMailHost(imapHost), imapPort, normalizeMailHost(smtpHost), smtpPort, tokenEndpoint, tenantId?.trim()]);
}

const DEFAULT_GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SIGN_IN_AT = { 'gmail-oauth': 'Google', 'msgraph-oauth': 'Microsoft' } as const;

/** A mailbox is not signed in any more, and only the person can change that. The message says how. */
export class SignInOverError extends Error {}

const SAFE_TENANT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function assertSafeTenantId(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed
    || trimmed === '.'
    || trimmed === '..'
    || trimmed.includes('..')
    || !SAFE_TENANT_ID_RE.test(trimmed)
  ) {
    throw new Error('Invalid Microsoft OAuth tenantId: must be a safe path segment (no ".", "..", slashes, or control chars)');
  }
  return trimmed;
}

export function validateMailHost(raw: string, label: string): string {
  const clean = raw.trim();
  if (!clean || /[\s/\\@:?#]/.test(clean)) {
    throw new Error(`Invalid ${label} host: "${raw}"`);
  }
  assertSafeServiceBaseUrl(`https://${clean}`, `${label} host`);
  return clean;
}

function normalizeMailHost(raw?: string | null): string | null {
  const clean = raw?.trim().toLowerCase();
  return clean || null;
}

const isOtherPort = (kind: 'imap' | 'smtp', before: number | undefined, now: number | null): boolean =>
  (before ?? USUAL_PORTS[kind]) !== (now ?? USUAL_PORTS[kind]);

function validateMailPort(port: number | undefined, label: string): number | null {
  if (port === undefined) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid ${label} port: must be an integer between 1 and 65535 (got ${String(port)})`);
  }
  return port;
}

export interface SingleFlightEntry<T> {
  readonly promise: Promise<T>;
  readonly controller: AbortController;
  activeCallers: number;
}

/**
 * Deduplicates concurrent async operations by key while isolating each caller's AbortSignal.
 * The shared underlying work is only aborted when ALL attached callers abort (or externally via dispose).
 */
export function runSingleFlight<T>(
  map: Map<string, SingleFlightEntry<T>>,
  key: string,
  startFn: (sharedSignal: AbortSignal) => Promise<T>,
  callerSignal?: AbortSignal,
): Promise<T> {
  if (callerSignal?.aborted) {
    const reason = callerSignal.reason;
    return Promise.reject(reason instanceof Error ? reason : new Error('Operation aborted'));
  }
  let entry = map.get(key);
  if (entry && entry.controller.signal.aborted) {
    map.delete(key);
    entry = undefined;
  }
  if (!entry) {
    const controller = new AbortController();
    let resolvePromise!: (p: Promise<T>) => void;
    const outerPromise = new Promise<T>((res, rej) => {
      resolvePromise = (p) => {
        p.then(res, rej);
      };
    });
    // Prevent unhandled rejection if every caller aborts before the shared promise settles
    outerPromise.catch(() => {});
    const storedEntry: SingleFlightEntry<T> = {
      promise: outerPromise,
      controller,
      activeCallers: 0,
    };
    map.set(key, storedEntry);
    let rawPromise: Promise<T>;
    try {
      rawPromise = startFn(controller.signal);
    } catch (syncErr) {
      rawPromise = Promise.reject(syncErr);
    }
    const inner = rawPromise.finally(() => {
      if (map.get(key) === storedEntry) {
        map.delete(key);
      }
    });
    resolvePromise(inner);
    entry = storedEntry;
  }
  const target = entry;
  target.activeCallers += 1;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      if (settled) return;
      settled = true;
      if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
    };
    const onCallerAbort = (): void => {
      if (settled) return;
      cleanup();
      target.activeCallers -= 1;
      if (target.activeCallers <= 0) {
        if (map.get(key) === target) {
          map.delete(key);
        }
        try {
          target.controller.abort(callerSignal?.reason ?? new Error('All callers aborted'));
        } catch { /* ignore */ }
      }
      const reason = callerSignal?.reason;
      reject(reason instanceof Error ? reason : new Error('Operation aborted'));
    };
    if (callerSignal) {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    target.promise.then(
      (value) => {
        if (settled) return;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        cleanup();
        reject(err);
      },
    );
  });
}

/** `mod_email_former_accounts`: see former-accounts.ts. */
export const EMAIL_ACCOUNTS_DDL = `
  CREATE TABLE IF NOT EXISTS mod_email_accounts (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    provider TEXT NOT NULL,
    email_address TEXT NOT NULL,
    imap_host TEXT,
    imap_port INTEGER,
    smtp_host TEXT,
    smtp_port INTEGER,
    token_endpoint TEXT,
    tenant_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mod_email_former_accounts (
    id TEXT PRIMARY KEY,
    provider TEXT,
    email_address TEXT,
    imap_host TEXT,
    account_id TEXT
  );
`;

export class EmailAccountRegistry {
  private readonly inflightRefresh = new Map<string, SingleFlightEntry<string>>();
  private readonly accountGen = new Map<string, number>();

  constructor(
    private readonly db: Database,
    private readonly secretStore?: EmailSecretStorePort,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly dnsLookupFn?: DnsLookupFn,
    private readonly secretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined,
    private readonly disposeSignal?: AbortSignal | undefined,
  ) {
    runStatements(this.db, EMAIL_ACCOUNTS_DDL);
    this.db.exec(MAIL_WALKS_DDL);
    this.secretStore?.noteFor?.(Object.fromEntries(this.listAccounts().map((account) => [`email.account.${account.id}`, destinationOf(account)])));
  }

  private mapRow(r: {
    id: string; label: string; provider: string; email_address: string;
    imap_host: string | null; imap_port: number | null; smtp_host: string | null; smtp_port: number | null;
    token_endpoint: string | null; tenant_id: string | null; created_at: number; updated_at: number;
  }): EmailAccountRecord {
    return {
      id: r.id,
      label: r.label,
      provider: r.provider as EmailAccountProvider,
      emailAddress: r.email_address,
      ...(r.imap_host ? { imapHost: r.imap_host } : {}),
      ...(r.imap_port !== null ? { imapPort: r.imap_port } : {}),
      ...(r.smtp_host ? { smtpHost: r.smtp_host } : {}),
      ...(r.smtp_port !== null ? { smtpPort: r.smtp_port } : {}),
      ...(r.token_endpoint ? { tokenEndpoint: r.token_endpoint } : {}),
      ...(r.tenant_id ? { tenantId: r.tenant_id } : {}),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  registerAccount(given: {
    readonly id?: string | undefined;
    readonly label: string;
    readonly provider: EmailAccountProvider;
    readonly emailAddress: string;
    readonly imapHost?: string | undefined;
    readonly imapPort?: number | undefined;
    readonly smtpHost?: string | undefined;
    readonly smtpPort?: number | undefined;
    readonly tokenEndpoint?: string | undefined;
    readonly tenantId?: string | undefined;
    readonly credentials?: EmailAccountCredentials | undefined;
  }): EmailAccountRecord {
    // Connecting a mailbox again, with a new password for instance, makes no second account. What is left out stays.
    const connected = given.id?.trim() ? undefined : this.accountOf(given);
    const input = connected === undefined ? given : {
      ...given,
      id: connected.id,
      imapPort: given.imapPort ?? connected.imapPort,
      smtpHost: given.smtpHost ?? connected.smtpHost,
      smtpPort: given.smtpPort ?? connected.smtpPort,
      tokenEndpoint: given.tokenEndpoint ?? connected.tokenEndpoint,
      tenantId: given.tenantId ?? connected.tenantId,
    };
    const id = input.id?.trim() || `eacc_${randomUUID().slice(0, 10)}`;
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(id)) {
      throw new Error('Invalid email account identifier');
    }
    if (input.credentials && !this.secretStore) {
      throw new Error('Encrypted secret store is not configured; refusing to drop email account credentials.');
    }
    const validatedImapHost = input.imapHost !== undefined
      ? validateMailHost(input.imapHost, 'IMAP')
      : null;
    const validatedImapPort = validateMailPort(input.imapPort, 'IMAP');
    const validatedSmtpHost = input.smtpHost !== undefined
      ? validateMailHost(input.smtpHost, 'SMTP')
      : null;
    const validatedSmtpPort = validateMailPort(input.smtpPort, 'SMTP');
    const trimmedTokenEndpoint = input.tokenEndpoint?.trim();
    const validatedTokenEndpoint = trimmedTokenEndpoint
      ? assertSafePublicHttpsUrl(trimmedTokenEndpoint).toString()
      : null;
    const rawTenantId = input.tenantId?.trim();
    const normalizedTenantId = rawTenantId ? assertSafeTenantId(rawTenantId) : null;

    if (input.credentials) {
      EmailAccountRegistry.assertSafeCredentialsInput(
        id,
        input.provider,
        input.credentials,
        validatedTokenEndpoint !== null,
      );
    }

    const existing = this.getAccount(id);
    if (existing && input.credentials === undefined) {
      const changed: string[] = [];
      if (existing.provider !== input.provider) changed.push('provider');
      if (normalizeMailHost(existing.imapHost) !== normalizeMailHost(validatedImapHost)) changed.push('imapHost');
      if (isOtherPort('imap', existing.imapPort, validatedImapPort)) changed.push('imapPort');
      if (normalizeMailHost(existing.smtpHost) !== normalizeMailHost(validatedSmtpHost)) changed.push('smtpHost');
      if (isOtherPort('smtp', existing.smtpPort, validatedSmtpPort)) changed.push('smtpPort');
      if ((existing.tokenEndpoint ?? null) !== validatedTokenEndpoint) changed.push('tokenEndpoint');
      if ((existing.tenantId?.trim() || null) !== normalizedTenantId) changed.push('tenantId');
      if (changed.length > 0) {
        throw new Error(
          `Refused updating email account "${id}": changing credential-bearing destination (${changed.join(', ')}) requires explicitly re-supplying credentials.`,
        );
      }
    }

    const now = Date.now();
    const label = input.label.trim();
    const emailAddress = input.emailAddress.trim();
    const formerKeys = this.secretStore?.get(`email.account.${id}`);
    const formerPlace = this.secretStore?.savedFor?.(`email.account.${id}`);
    let hasNewKeys = false;
    const savepoint = `sp_reg_email_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    this.db.exec(`SAVEPOINT ${savepoint}`);
    try {
      this.db.query(
        `INSERT INTO mod_email_accounts
         (id, label, provider, email_address, imap_host, imap_port, smtp_host, smtp_port, token_endpoint, tenant_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           label = excluded.label,
           provider = excluded.provider,
           email_address = excluded.email_address,
           imap_host = excluded.imap_host,
           imap_port = excluded.imap_port,
           smtp_host = excluded.smtp_host,
           smtp_port = excluded.smtp_port,
           token_endpoint = excluded.token_endpoint,
           tenant_id = excluded.tenant_id,
           updated_at = excluded.updated_at`,
      ).run(
        id,
        label,
        input.provider,
        emailAddress,
        validatedImapHost,
        validatedImapPort,
        validatedSmtpHost,
        validatedSmtpPort,
        validatedTokenEndpoint,
        normalizedTenantId,
        now,
        now,
      );

      const retargeted = Boolean(
        existing && (
          existing.provider !== input.provider
          || existing.emailAddress.trim().toLowerCase() !== emailAddress.trim().toLowerCase()
          || normalizeMailHost(existing.imapHost) !== normalizeMailHost(validatedImapHost)
          || isOtherPort('imap', existing.imapPort, validatedImapPort)
          || (existing.tokenEndpoint ?? null) !== validatedTokenEndpoint
          || (existing.tenantId?.trim() || null) !== normalizedTenantId
        ),
      );
      const mailbox: Mailbox = { provider: input.provider, emailAddress, imapHost: validatedImapHost };
      if (existing && !isSameMailbox(existing, mailbox)) dropWalks(this.db, id);
      if (existing && retargeted) this.forgetPosition(id, isSameMailbox(existing, mailbox) ? existing.provider : undefined);
      if (!existing) connectFormer(this.db, { id, ...mailbox });

      // Persist new credentials INSIDE the SQLite savepoint so any secretStore failure rolls back
      // the SQLite host/endpoint/cursor changes and never retargets old credentials to a new host.
      if (input.credentials) {
        this.storeCredentials(id, input.credentials);
        hasNewKeys = true;
      }
      this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } catch { /* ignore rollback cleanup error */ }
      try {
        // The account keeps its former server, so the new password must not be sent there.
        if (hasNewKeys && formerKeys !== undefined) this.secretStore!.set(`email.account.${id}`, formerKeys, formerPlace);
        else if (hasNewKeys) this.secretStore!.delete(`email.account.${id}`);
      } catch { /* what went wrong first is told */ }
      throw err;
    }
    this.accountGen.set(id, (this.accountGen.get(id) ?? 0) + 1);
    this.evictInflightRefreshes(id);
    return this.getAccount(id)!;
  }

  private evictInflightRefreshes(accountId: string): void {
    const prefix = `${accountId}:`;
    for (const [key, entry] of this.inflightRefresh.entries()) {
      if (key.startsWith(prefix)) {
        this.inflightRefresh.delete(key);
        try { entry.controller.abort(new Error(`Account "${accountId}" was removed or rotated during OAuth token refresh`)); } catch { /* ignore */ }
      }
    }
  }

  getAccountGeneration(id: string): number {
    return this.accountGen.get(id) ?? 0;
  }

  /**
   * The next sync begins anew. What is fetched from Outlook then goes back to where this one ended; the others look for
   * themselves what is missing.
   */
  private forgetPosition(accountId: string, provider: EmailAccountProvider | undefined): void {
    const tableExists = this.db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mod_email_cursors'",
    ).get();
    if (!tableExists) return;
    const cursors = this.db.query<{ historyId: string | null }, [string]>(
      'DELETE FROM mod_email_cursors WHERE account_id = ? RETURNING history_id AS historyId',
    ).all(accountId);
    const syncedUntil = provider === 'msgraph-oauth' ? Date.parse(cursors[0]?.historyId ?? '') : Number.NaN;
    if (syncedUntil >= 0) openGap(this.db, accountId, syncedUntil);
  }

  getAccount(id: string): EmailAccountRecord | null {
    const row = this.db.query<
      {
        id: string; label: string; provider: string; email_address: string;
        imap_host: string | null; imap_port: number | null; smtp_host: string | null; smtp_port: number | null;
        token_endpoint: string | null; tenant_id: string | null; created_at: number; updated_at: number;
      },
      [string]
    >('SELECT * FROM mod_email_accounts WHERE id = ?').get(id);
    return row ? this.mapRow(row) : null;
  }

  listAccounts(): EmailAccountRecord[] {
    return this.db.query<
      {
        id: string; label: string; provider: string; email_address: string;
        imap_host: string | null; imap_port: number | null; smtp_host: string | null; smtp_port: number | null;
        token_endpoint: string | null; tenant_id: string | null; created_at: number; updated_at: number;
      },
      []
    >('SELECT * FROM mod_email_accounts ORDER BY created_at ASC').all().map((r) => this.mapRow(r));
  }

  removeAccount(id: string): boolean {
    this.accountGen.set(id, (this.accountGen.get(id) ?? 0) + 1);
    this.evictInflightRefreshes(id);
    this.secretStore?.delete(`email.account.${id}`);
    const account = this.getAccount(id);
    this.forgetPosition(id, account?.provider);
    if (!account) return false;
    this.db.transaction(() => {
      this.db.query('DELETE FROM mod_email_accounts WHERE id = ?').run(id);
      keepFormer(this.db, account, this.accountOf(account)?.id);
    })();
    return true;
  }

  /** The account a mailbox is connected as. */
  private accountOf(mailbox: Mailbox): EmailAccountRecord | undefined {
    return this.listAccounts().find((account) => isSameMailbox(account, mailbox));
  }

  private static readonly UNRESOLVED_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
  private static readonly DISALLOWED_INTERNAL_OR_LOCAL_REF_RE = /(?:^|[\s=,;:'"])(?:(?:secret|goodvibes):\/\/|(?:env|file):)/i;
  private static readonly ALLOWED_OP_REF_RE = /^op:\/\//i;
  private static readonly AUTH_PREFIXED_OP_REF_RE = /^([A-Za-z][A-Za-z0-9._-]*\s+)(op:\/\/.*)$/i;

  private static assertSafeCredentialsInput(
    accountId: string,
    provider: EmailAccountProvider,
    credentials: EmailAccountCredentials,
    hasCustomTokenEndpoint: boolean,
  ): void {
    const fields: ReadonlyArray<readonly [string, string | undefined]> = [
      ['username', credentials.username],
      ['password', credentials.password],
      ['accessToken', credentials.accessToken],
      ['refreshToken', credentials.refreshToken],
      ['clientId', credentials.clientId],
      ['clientSecret', credentials.clientSecret],
    ];
    for (const [name, raw] of fields) {
      if (raw === undefined) continue;
      if (/[\r\n\0]/.test(raw)) {
        throw new Error(`Refused registering email account "${accountId}": credential field "${name}" contains invalid control characters.`);
      }
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (EmailAccountRegistry.DISALLOWED_INTERNAL_OR_LOCAL_REF_RE.test(trimmed)) {
        throw new Error(
          `Refused registering email account "${accountId}": credential field "${name}" must not reference internal vault or local URIs (secret://, goodvibes://, env:, file:).`,
        );
      }
      if (EmailAccountRegistry.isUnresolvedSecretRef(trimmed)) {
        const isOpRef =
          EmailAccountRegistry.ALLOWED_OP_REF_RE.test(trimmed)
          || EmailAccountRegistry.AUTH_PREFIXED_OP_REF_RE.test(trimmed);
        if (!isOpRef) {
          throw new Error(
            `Refused registering email account "${accountId}": credential field "${name}" contains an unsupported secret reference URI.`,
          );
        }
        if (provider === 'imap-smtp' || hasCustomTokenEndpoint) {
          throw new Error(
            `Refused registering email account "${accountId}": external secret references in "${name}" are not permitted for IMAP/SMTP or custom tokenEndpoint accounts.`,
          );
        }
      }
    }
  }

  private static isUnresolvedSecretRef(value: string | undefined): boolean {
    if (value === undefined) return false;
    const trimmed = value.trim();
    if (!trimmed) return false;
    return EmailAccountRegistry.UNRESOLVED_SECRET_REF_RE.test(trimmed);
  }

  private storeCredentials(id: string, credentials: EmailAccountCredentials): void {
    const account = this.getAccount(id);
    this.secretStore?.set(`email.account.${id}`, JSON.stringify(credentials), account ? destinationOf(account) : undefined);
  }

  private isForAccount(id: string): boolean {
    const savedFor = this.secretStore?.savedFor?.(`email.account.${id}`);
    const account = savedFor === undefined ? undefined : this.getAccount(id);
    return !account || savedFor === destinationOf(account);
  }

  private readRawCredentials(id: string): EmailAccountCredentials | null {
    const raw = this.secretStore?.get(`email.account.${id}`);
    if (!raw || !this.isForAccount(id)) return null;
    try {
      return JSON.parse(raw) as EmailAccountCredentials;
    } catch {
      return null;
    }
  }

  private sanitizeSyncCredentialField(value: string | undefined): string | undefined {
    if (value === undefined) return undefined;
    const trimmed = value.trim();
    if (!trimmed || /[\r\n\0]/.test(trimmed) || EmailAccountRegistry.isUnresolvedSecretRef(trimmed)) return undefined;
    return trimmed;
  }

  readCredentials(id: string): EmailAccountCredentials | null {
    const parsed = this.readRawCredentials(id);
    if (!parsed) return null;
    const username = this.sanitizeSyncCredentialField(parsed.username);
    const password = this.sanitizeSyncCredentialField(parsed.password);
    const accessToken = this.sanitizeSyncCredentialField(parsed.accessToken);
    const refreshToken = this.sanitizeSyncCredentialField(parsed.refreshToken);
    const clientId = this.sanitizeSyncCredentialField(parsed.clientId);
    const clientSecret = this.sanitizeSyncCredentialField(parsed.clientSecret);
    return {
      ...(username !== undefined ? { username } : {}),
      ...(password !== undefined ? { password } : {}),
      ...(accessToken !== undefined ? { accessToken } : {}),
      ...(refreshToken !== undefined ? { refreshToken } : {}),
      ...(clientId !== undefined ? { clientId } : {}),
      ...(clientSecret !== undefined ? { clientSecret } : {}),
      ...(parsed.expiresAt !== undefined ? { expiresAt: parsed.expiresAt } : {}),
    };
  }

  private async resolveCredentialFieldAsync(
    value: string | undefined,
    allowExternalRefs = true,
  ): Promise<string | undefined> {
    if (value === undefined) return undefined;
    const trimmed = value.trim();
    if (!trimmed || /[\r\n\0]/.test(trimmed)) return undefined;
    // Never dereference internal vault URIs (secret://, goodvibes://) or env:/file: references.
    if (EmailAccountRegistry.DISALLOWED_INTERNAL_OR_LOCAL_REF_RE.test(trimmed)) {
      return undefined;
    }
    if (EmailAccountRegistry.ALLOWED_OP_REF_RE.test(trimmed)) {
      if (!allowExternalRefs || !this.secretResolverAsync) return undefined;
      const resolved = (await this.secretResolverAsync(trimmed))?.trim();
      if (!resolved || /[\r\n\0]/.test(resolved) || EmailAccountRegistry.isUnresolvedSecretRef(resolved)) return undefined;
      return resolved;
    }
    const authPrefixed = EmailAccountRegistry.AUTH_PREFIXED_OP_REF_RE.exec(trimmed);
    if (authPrefixed) {
      if (!allowExternalRefs || !this.secretResolverAsync) return undefined;
      const resolved = (await this.secretResolverAsync(authPrefixed[2]!))?.trim();
      if (!resolved || /[\r\n\0]/.test(resolved) || EmailAccountRegistry.isUnresolvedSecretRef(resolved)) return undefined;
      return `${authPrefixed[1]!}${resolved}`;
    }
    if (EmailAccountRegistry.isUnresolvedSecretRef(trimmed)) return undefined;
    return trimmed;
  }

  private async readRawCredentialsAsync(id: string): Promise<EmailAccountCredentials | null> {
    const key = `email.account.${id}`;
    const raw = this.secretStore?.getAsync
      ? (await this.secretStore.getAsync(key)) ?? this.secretStore.get(key)
      : (this.secretStore?.get(key) ?? (this.secretResolverAsync ? await this.secretResolverAsync(key) : undefined));
    if (!raw) return null;
    if (!this.isForAccount(id)) {
      throw new SignInOverError(`The sign-in of "${this.getAccount(id)?.label ?? id}" was saved for another server. Connect the account again to enter it.`);
    }
    try {
      return JSON.parse(raw) as EmailAccountCredentials;
    } catch {
      return null;
    }
  }

  private assertAccountProvider(accountId: string, expectedProvider: EmailAccountProvider): EmailAccountRecord {
    const account = this.getAccount(accountId);
    if (!account) throw new Error(`Unknown email account: ${accountId}`);
    if (account.provider !== expectedProvider) {
      throw new Error(
        `Email account "${accountId}" has provider "${account.provider}", expected "${expectedProvider}"`,
      );
    }
    return account;
  }

  private static validateRefreshedOAuthToken(raw: unknown, fieldName: string, accountId: string): string {
    if (typeof raw !== 'string') {
      throw new Error(`OAuth token refresh returned non-string ${fieldName} for account "${accountId}"`);
    }
    if (/[\r\n\0]/.test(raw)) {
      throw new Error(`OAuth token refresh returned ${fieldName} with invalid control characters for account "${accountId}"`);
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new Error(`OAuth token refresh returned empty ${fieldName} for account "${accountId}"`);
    }
    if (EmailAccountRegistry.isUnresolvedSecretRef(trimmed)) {
      throw new Error(`OAuth token refresh returned ${fieldName} containing an unresolved secret reference for account "${accountId}"`);
    }
    return trimmed;
  }

  async readCredentialsStrictAsync(id: string): Promise<{
    readonly credentials: EmailAccountCredentials | null;
    readonly unresolvedFields: readonly string[];
  }> {
    const parsed = await this.readRawCredentialsAsync(id);
    if (!parsed) return { credentials: null, unresolvedFields: [] };
    const account = this.getAccount(id);
    const allowExternalRefs = account !== null && account.provider !== 'imap-smtp' && !account.tokenEndpoint;
    const [username, password, accessToken, refreshToken, clientId, clientSecret] = await Promise.all([
      this.resolveCredentialFieldAsync(parsed.username, allowExternalRefs),
      this.resolveCredentialFieldAsync(parsed.password, allowExternalRefs),
      this.resolveCredentialFieldAsync(parsed.accessToken, allowExternalRefs),
      this.resolveCredentialFieldAsync(parsed.refreshToken, allowExternalRefs),
      this.resolveCredentialFieldAsync(parsed.clientId, allowExternalRefs),
      this.resolveCredentialFieldAsync(parsed.clientSecret, allowExternalRefs),
    ]);
    const unresolvedFields: string[] = [];
    const check = (name: string, rawVal: unknown, resolvedVal: string | undefined): void => {
      if (typeof rawVal === 'string' && rawVal.trim().length > 0 && resolvedVal === undefined) {
        unresolvedFields.push(name);
      } else if (rawVal !== undefined && typeof rawVal !== 'string') {
        unresolvedFields.push(name);
      }
    };
    check('username', parsed.username, username);
    check('password', parsed.password, password);
    check('accessToken', parsed.accessToken, accessToken);
    check('refreshToken', parsed.refreshToken, refreshToken);
    check('clientId', parsed.clientId, clientId);
    check('clientSecret', parsed.clientSecret, clientSecret);
    return {
      credentials: {
        ...(username !== undefined ? { username } : {}),
        ...(password !== undefined ? { password } : {}),
        ...(accessToken !== undefined ? { accessToken } : {}),
        ...(refreshToken !== undefined ? { refreshToken } : {}),
        ...(clientId !== undefined ? { clientId } : {}),
        ...(clientSecret !== undefined ? { clientSecret } : {}),
        ...(typeof parsed.expiresAt === 'number' ? { expiresAt: parsed.expiresAt } : {}),
      },
      unresolvedFields,
    };
  }

  async readCredentialsAsync(id: string): Promise<EmailAccountCredentials | null> {
    const { credentials } = await this.readCredentialsStrictAsync(id);
    return credentials;
  }

  /**
   * Refresh an expiring OAuth2 access token for `gmail-oauth` or `msgraph-oauth` accounts
   * and persist the rotated credentials back into the encrypted secret store.
   */
  async resolveFreshAccessToken(
    accountId: string,
    nowMs = Date.now(),
    expectedProvider?: 'gmail-oauth' | 'msgraph-oauth',
    signal?: AbortSignal,
  ): Promise<string> {
    if (expectedProvider) {
      this.assertAccountProvider(accountId, expectedProvider);
    }
    const { creds, unresolvedFields } = await this.readOAuthCredentials(accountId);
    if (unresolvedFields.includes('accessToken')) {
      throw new Error(`Refused OAuth token use for email account "${accountId}": unresolved secret reference for accessToken.`);
    }
    const { accessToken, expiresAt } = creds;
    const canRenew = Boolean(creds.refreshToken && creds.clientId);
    // Without a known end the token can have run out already. What can't be renewed is tried in any case.
    if (accessToken && (!canRenew || (expiresAt !== undefined && expiresAt - nowMs > 60_000))) return accessToken;
    return this.renewAccessToken(accountId, accessToken, nowMs, signal);
  }

  /** A new access token in place of `spent`. All that need one at the same time share it. */
  private renewAccessToken(accountId: string, spent: string | undefined, nowMs: number, signal?: AbortSignal): Promise<string> {
    return runSingleFlight(
      this.inflightRefresh,
      `${accountId}:${this.accountGen.get(accountId) ?? 0}`,
      (sharedSignal) => this.renewOnce(accountId, spent, nowMs, sharedSignal),
      signal,
    );
  }

  /**
   * Sends requests in the name of an account. An answer of 401 says that the token is not good any more and that nothing
   * was done: the token is renewed once, and the same is asked again.
   */
  private async signedIn(
    accountId: string,
    provider: 'gmail-oauth' | 'msgraph-oauth',
    signal?: AbortSignal,
  ): Promise<(url: string, init: MailRequestInit) => Promise<Response>> {
    let token = await this.resolveFreshAccessToken(accountId, Date.now(), provider, signal);
    return async (url, init) => {
      const askWith = async (accessToken: string): Promise<Response | null> => {
        const resp = await orLost(this.publicHttpsRequest(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${accessToken}` } }));
        if (resp.status !== 401) return resp;
        await resp.body?.cancel().catch(() => {});
        return null;
      };
      const used = token;
      const first = await askWith(used);
      if (first) return first;
      token = await this.renewAccessToken(accountId, used, Date.now(), init.signal);
      const second = await askWith(token);
      if (second) return second;
      throw new SignInOverError(`${SIGN_IN_AT[provider]} does not accept the sign-in of this mailbox, not even with a new access token. Sign in again.`);
    };
  }

  private publicHttpsRequest(rawUrl: string, init: MailRequestInit): Promise<Response> {
    const signals = [this.disposeSignal, init.signal].filter((s) => s !== undefined);
    return pinnedEmailHttpsFetch(rawUrl, this.fetchImpl, this.dnsLookupFn, {
      ...init,
      signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
    });
  }

  private async readOAuthCredentials(accountId: string): Promise<{
    readonly provider: 'gmail-oauth' | 'msgraph-oauth';
    readonly account: EmailAccountRecord;
    readonly creds: EmailAccountCredentials;
    readonly unresolvedFields: readonly string[];
  }> {
    const gen = this.accountGen.get(accountId) ?? 0;
    const account = this.getAccount(accountId);
    if (!account) throw new Error(`Unknown email account: ${accountId}`);
    const { provider } = account;
    if (provider !== 'gmail-oauth' && provider !== 'msgraph-oauth') {
      throw new Error(`Email account "${accountId}" is not an OAuth account (provider="${provider}")`);
    }
    const { credentials: creds, unresolvedFields } = await this.readCredentialsStrictAsync(accountId);
    if ((this.accountGen.get(accountId) ?? 0) !== gen || !this.getAccount(accountId)) {
      throw new Error(`Account "${accountId}" was removed or rotated while reading OAuth credentials`);
    }
    if (!creds) throw new Error(`No credentials stored for email account "${accountId}"`);
    return { provider, account, creds, unresolvedFields };
  }

  private async renewOnce(accountId: string, spent: string | undefined, nowMs: number, signal?: AbortSignal): Promise<string> {
    const gen = this.accountGen.get(accountId) ?? 0;
    const { provider, account, creds, unresolvedFields } = await this.readOAuthCredentials(accountId);
    // Renewed meanwhile by another request.
    if (creds.accessToken && creds.accessToken !== spent) return creds.accessToken;
    const refreshUnresolved = unresolvedFields.filter((f) =>
      f === 'refreshToken' || f === 'clientId' || f === 'clientSecret',
    );
    if (refreshUnresolved.length > 0) {
      throw new Error(
        `Refused OAuth token refresh for email account "${accountId}": unresolved secret reference(s) for ${refreshUnresolved.join(', ')}.`,
      );
    }
    if (!creds.refreshToken || !creds.clientId) {
      throw new SignInOverError(`The access token of ${SIGN_IN_AT[provider]} for this mailbox has run out. Sign in again with a refresh token and its client ID: they keep it signed in.`);
    }

    let tokenUrl: string;
    if (account.tokenEndpoint) {
      tokenUrl = account.tokenEndpoint;
    } else if (account.provider === 'msgraph-oauth') {
      const safeTenant = assertSafeTenantId(account.tenantId ?? 'common');
      tokenUrl = buildContainedUrl(
        'https://login.microsoftonline.com/',
        safeTenant,
        '/oauth2/v2.0/token',
        'Microsoft OAuth tenantId',
      );
    } else {
      tokenUrl = DEFAULT_GOOGLE_TOKEN_URL;
    }

    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: creds.refreshToken,
      client_id: creds.clientId,
    });
    if (creds.clientSecret) form.set('client_secret', creds.clientSecret);
    if (account.provider === 'msgraph-oauth') {
      form.set('scope', 'https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Send offline_access');
    }

    const resp = await this.publicHttpsRequest(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal,
    });
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      if (resp.status === 400 || resp.status === 401) {
        throw new SignInOverError(`${SIGN_IN_AT[provider]} does not accept the refresh token of this mailbox, or its client (HTTP ${resp.status}). Sign in again with a new one.`);
      }
      throw new Error(`${SIGN_IN_AT[provider]} did not renew the sign-in of this mailbox: HTTP ${resp.status}`);
    }
    const rawPayload: unknown = await readBoundedJsonStrict(resp, 64 * 1024, 'email OAuth refresh');
    if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
      throw new Error(`OAuth token refresh returned invalid payload for account "${accountId}"`);
    }
    const payload = rawPayload as {
      access_token?: unknown;
      refresh_token?: unknown;
      expires_in?: unknown;
    };
    if (payload.access_token === undefined || payload.access_token === null) {
      throw new Error(`OAuth token refresh returned no access_token for account "${accountId}"`);
    }
    const validatedAccessToken = EmailAccountRegistry.validateRefreshedOAuthToken(
      payload.access_token,
      'access_token',
      accountId,
    );
    let validatedRefreshToken: string | undefined;
    if (payload.refresh_token !== undefined && payload.refresh_token !== null) {
      if (typeof payload.refresh_token !== 'string') {
        throw new Error(`OAuth token refresh returned non-string refresh_token for account "${accountId}"`);
      }
      if (/[\r\n\0]/.test(payload.refresh_token)) {
        throw new Error(`OAuth token refresh returned refresh_token with invalid control characters for account "${accountId}"`);
      }
      const trimmedRefresh = payload.refresh_token.trim();
      if (trimmedRefresh) {
        if (EmailAccountRegistry.isUnresolvedSecretRef(trimmedRefresh)) {
          throw new Error(`OAuth token refresh returned refresh_token containing an unresolved secret reference for account "${accountId}"`);
        }
        validatedRefreshToken = trimmedRefresh;
      }
    }
    const rawExpiresIn = typeof payload.expires_in === 'number'
      ? payload.expires_in
      : (typeof payload.expires_in === 'string' && /^\d+(?:\.\d+)?$/.test(payload.expires_in.trim())
        ? Number(payload.expires_in.trim())
        : 3600);
    const expiresInSec = Number.isFinite(rawExpiresIn)
      ? Math.min(86_400 * 365, Math.max(60, rawExpiresIn))
      : 3600;
    if ((this.accountGen.get(accountId) ?? 0) !== gen || !this.getAccount(accountId)) {
      throw new Error(`Account "${accountId}" was removed or rotated during OAuth token refresh`);
    }
    const rawCreds = await this.readRawCredentialsAsync(accountId);
    if ((this.accountGen.get(accountId) ?? 0) !== gen || !this.getAccount(accountId)) {
      throw new Error(`Account "${accountId}" was removed or rotated during OAuth token refresh`);
    }
    const preserveRef = (rawVal: string | undefined, resolvedVal: string | undefined): string | undefined =>
      rawVal && EmailAccountRegistry.isUnresolvedSecretRef(rawVal) ? rawVal : resolvedVal;
    const nextUsername = preserveRef(rawCreds?.username, creds.username);
    const nextPassword = preserveRef(rawCreds?.password, creds.password);
    const refreshRotated = validatedRefreshToken !== undefined && validatedRefreshToken !== creds.refreshToken;
    const nextRefreshToken = refreshRotated
      ? validatedRefreshToken
      : preserveRef(rawCreds?.refreshToken, validatedRefreshToken ?? creds.refreshToken);
    const nextClientId = preserveRef(rawCreds?.clientId, creds.clientId);
    const nextClientSecret = preserveRef(rawCreds?.clientSecret, creds.clientSecret);
    const updated: EmailAccountCredentials = {
      ...(nextUsername !== undefined ? { username: nextUsername } : {}),
      ...(nextPassword !== undefined ? { password: nextPassword } : {}),
      accessToken: validatedAccessToken,
      ...(nextRefreshToken !== undefined ? { refreshToken: nextRefreshToken } : {}),
      ...(nextClientId !== undefined ? { clientId: nextClientId } : {}),
      ...(nextClientSecret !== undefined ? { clientSecret: nextClientSecret } : {}),
      expiresAt: nowMs + expiresInSec * 1000,
    };
    this.storeCredentials(accountId, updated);
    return updated.accessToken!;
  }

  /** Asks a mail service in the name of an account. */
  async accountRequest(accountId: string, provider: 'gmail-oauth' | 'msgraph-oauth', signal?: AbortSignal): Promise<AccountRequest> {
    const request = await this.signedIn(accountId, provider, signal);
    return (url, within, method) => request(url, { method, signal: within });
  }

  /** For handing a mail to the service of an account. */
  async mailLine(accountId: string, provider: 'gmail-oauth' | 'msgraph-oauth', { signal, onLastStep }: Sending): Promise<MailLine> {
    return {
      ask: await this.signedIn(accountId, provider, signal),
      askOpenly: (url, init) => orLost(this.publicHttpsRequest(url, init)),
      signal,
      onLastStep,
    };
  }

  /** Sends a mail with Outlook from a registered `msgraph-oauth` account. */
  async sendViaMicrosoftGraph(accountId: string, params: Sending & {
    /** One or several addresses, with or without names. */
    readonly to: string;
    readonly subject: string;
    readonly body: string;
    readonly inReplyTo?: string | undefined;
    readonly references?: readonly string[] | undefined;
    readonly files?: readonly OutgoingFile[] | undefined;
  }): Promise<{ readonly messageId: string }> {
    const assertNoControlChars = (value: string, label: string): string => {
      if (/[\r\n\0]/.test(value)) {
        throw new Error(`Invalid control character in email ${label}`);
      }
      return value.trim();
    };
    const toRecipients = parseRecipients(assertNoControlChars(params.to, 'to')).mailboxes
      .map(({ name, address }) => ({ emailAddress: { address, ...(name ? { name } : {}) } }));
    const safeSubject = assertNoControlChars(params.subject, 'subject');
    if (!safeSubject) {
      throw new Error('Email subject cannot be empty');
    }
    const safeInReplyTo = params.inReplyTo !== undefined
      ? assertNoControlChars(params.inReplyTo, 'inReplyTo')
      : undefined;
    const safeReferences = params.references !== undefined
      ? params.references.map((r) => assertNoControlChars(r, 'references')).filter(Boolean)
      : undefined;
    const line = await this.mailLine(accountId, 'msgraph-oauth', params);
    // Microsoft Graph `/v1.0/me/sendMail` restricts `internetMessageHeaders` strictly to `x-`/`X-` headers;
    // standard RFC 5322 threading headers (`In-Reply-To`, `References`) must use MAPI `singleValueExtendedProperties`.
    const singleValueExtendedProperties: Array<{ readonly id: string; readonly value: string }> = [];
    if (safeInReplyTo) {
      singleValueExtendedProperties.push({ id: 'String 0x1042', value: safeInReplyTo });
    }
    if (safeReferences && safeReferences.length > 0) {
      singleValueExtendedProperties.push({ id: 'String 0x1039', value: safeReferences.join(' ') });
    }
    await sendWithOutlook(line, this.getAccount(accountId)?.emailAddress, {
      subject: safeSubject,
      body: { contentType: 'Text', content: params.body },
      toRecipients,
      ...(singleValueExtendedProperties.length > 0 ? { singleValueExtendedProperties } : {}),
    }, params.files ?? []);
    return { messageId: `msgraph-${randomUUID().slice(0, 12)}` };
  }
}
