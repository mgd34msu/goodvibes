import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafePublicHttpsUrl,
  assertSafeServiceBaseUrl,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafePublicDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { gmailFolder, gmailFolderLabels, type GmailMailChange, type GmailRequest } from './gmail.ts';
import type { EmailFolder } from './headers-and-attachments.ts';
import { sanitizeMimeContentType, sanitizeMimeFilename, stripHtmlToText, type MimeAttachmentSpec } from './mime.ts';

export type EmailAccountProvider = 'imap-smtp' | 'gmail-oauth' | 'msgraph-oauth';

export interface EmailSecretStorePort {
  get(key: string): string | undefined;
  getAsync?(key: string): Promise<string | undefined>;
  set(key: string, value: string): void;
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

export interface GmailDeltaSyncResult {
  readonly messages: ReadonlyArray<{
    readonly externalId: string;
    readonly threadId?: string | undefined;
    readonly messageId?: string | undefined;
    readonly inReplyTo?: string | undefined;
    readonly references?: string | undefined;
    readonly fromAddr: string;
    readonly toAddr: string;
    readonly subject: string;
    readonly body: string;
    readonly receivedAt: number;
    /** Where Gmail has the mail, and the labels that say so. */
    readonly folder?: EmailFolder | undefined;
    readonly flags?: readonly string[] | undefined;
  }>;
  /** Moves and removals of mails in Gmail, oldest first. */
  readonly changes?: readonly GmailMailChange[] | undefined;
  readonly nextHistoryId?: string | undefined;
  readonly historyReset?: boolean | undefined;
}

interface GraphInboxMessage {
  readonly id?: string;
  readonly conversationId?: string;
  readonly internetMessageId?: string;
  readonly subject?: string;
  readonly body?: { readonly contentType?: string; readonly content?: string };
  readonly bodyPreview?: string;
  readonly receivedDateTime?: string;
  readonly from?: { readonly emailAddress?: { readonly address?: string } };
  readonly toRecipients?: ReadonlyArray<{ readonly emailAddress?: { readonly address?: string } }>;
}

/** When a mail came in, in milliseconds; 0 when Graph does not say. */
function graphReceivedAt(m: GraphInboxMessage): number {
  return m.receivedDateTime ? Date.parse(m.receivedDateTime) || 0 : 0;
}

/** Time for fetching mails in one sync; it lies below the deadline of the sync, so what was fetched is always kept. */
const GRAPH_SYNC_BUDGET_MS = 35_000;

const DEFAULT_GOOGLE_TOKEN_URL ='https://oauth2.googleapis.com/token';
const SINGLE_EMAIL_ADDR_RE = /^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+\.[^\s@<>(),;:"\\]+$/;
const SAFE_TENANT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_GRAPH_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_GRAPH_ATTACHMENTS_PER_EMAIL = 10;
const MAX_GRAPH_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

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

function isSafeRemotePathSegment(raw: string): boolean {
  const trimmed = raw.trim();
  if (
    !trimmed
    || trimmed === '.'
    || trimmed === '..'
    || trimmed.length > 512
    || /[/\\?#@%\x00-\x1f\x7f\s]/.test(trimmed)
  ) {
    return false;
  }
  return true;
}

function buildContainedUrl(baseOriginAndPrefix: string, rawSegment: string, suffix: string, label: string): string {
  if (!isSafeRemotePathSegment(rawSegment)) {
    throw new Error(`Invalid ${label}: disallowed path-traversal or control characters`);
  }
  const encoded = encodeURIComponent(rawSegment.trim());
  const full = `${baseOriginAndPrefix}${encoded}${suffix}`;
  const parsed = new URL(full);
  const expectedPrefix = new URL(baseOriginAndPrefix).pathname;
  if (!parsed.pathname.startsWith(expectedPrefix) || parsed.pathname === expectedPrefix) {
    throw new Error(`Invalid ${label}: resolved URL escaped expected API prefix`);
  }
  return parsed.toString();
}

function combineAbortSignals(timeoutMs: number, ...signals: Array<AbortSignal | undefined>): AbortSignal {
  const active: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
  for (const s of signals) {
    if (s) active.push(s);
  }
  return active.length === 1 ? active[0]! : AbortSignal.any(active);
}

export interface GmailMessagePart {
  readonly mimeType?: string | undefined;
  readonly filename?: string | undefined;
  readonly body?: { readonly data?: string | undefined; readonly size?: number | undefined; readonly attachmentId?: string | undefined } | undefined;
  readonly parts?: readonly GmailMessagePart[] | undefined;
}

function decodeBase64UrlUtf8(raw: string): string {
  const normalized = raw.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(normalized, 'base64').toString('utf8');
}

const MAX_GMAIL_PART_DEPTH = 32;
const MAX_GMAIL_PART_NODES = 2_000;

export function extractGmailBody(payload?: GmailMessagePart, snippet?: string): string {
  let plain = '';
  let html = '';
  let visitedNodes = 0;
  const walk = (part?: GmailMessagePart, depth = 0): void => {
    if (!part || depth > MAX_GMAIL_PART_DEPTH || visitedNodes >= MAX_GMAIL_PART_NODES) return;
    visitedNodes += 1;
    const mime = (part.mimeType ?? '').toLowerCase();
    if (part.body?.data && !part.filename) {
      if (mime === 'text/plain' && !plain) {
        plain = decodeBase64UrlUtf8(part.body.data);
      } else if (mime === 'text/html' && !html) {
        html = decodeBase64UrlUtf8(part.body.data);
      } else if (!mime && !plain) {
        plain = decodeBase64UrlUtf8(part.body.data);
      }
    }
    if (Array.isArray(part.parts)) {
      for (const child of part.parts) walk(child, depth + 1);
    }
  };
  walk(payload, 0);
  if (plain.trim()) return plain.trim();
  if (html.trim()) return stripHtmlToText(html);
  return snippet ?? '';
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

export class EmailAccountRegistry {
  private readonly inflightRefresh = new Map<string, SingleFlightEntry<string>>();
  private readonly accountGen = new Map<string, number>();

  constructor(
    private readonly db: Database,
    private readonly secretStore?: EmailSecretStorePort,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly dnsLookupFn?: DnsLookupFn,
    private readonly getExtraSecrets?: (() => readonly string[]) | undefined,
    private readonly secretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined,
    private readonly disposeSignal?: AbortSignal | undefined,
  ) {
    this.db.exec(`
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
    `);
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

  registerAccount(input: {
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
      if ((existing.imapPort ?? null) !== validatedImapPort) changed.push('imapPort');
      if (normalizeMailHost(existing.smtpHost) !== normalizeMailHost(validatedSmtpHost)) changed.push('smtpHost');
      if ((existing.smtpPort ?? null) !== validatedSmtpPort) changed.push('smtpPort');
      if ((existing.tokenEndpoint ?? null) !== validatedTokenEndpoint) changed.push('tokenEndpoint');
      if ((existing.tenantId?.trim() || null) !== normalizedTenantId) changed.push('tenantId');
      if (changed.length > 0) {
        throw new Error(
          `Refused updating email account "${id}": changing credential-bearing destination (${changed.join(', ')}) requires explicitly re-supplying credentials.`,
        );
      }
    }

    const now = Date.now();
    const extra = this.getExtraSecrets?.();
    const label = redactLocalText(input.label.trim(), extra);
    const emailAddress = redactLocalText(input.emailAddress.trim(), extra);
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
          || (existing.imapPort ?? null) !== validatedImapPort
          || (existing.tokenEndpoint ?? null) !== validatedTokenEndpoint
          || (existing.tenantId?.trim() || null) !== normalizedTenantId
        ),
      );
      if (retargeted) {
        this.purgeAccountCursors(id);
      }

      // Persist new credentials INSIDE the SQLite savepoint so any secretStore failure rolls back
      // the SQLite host/endpoint/cursor changes and never retargets old credentials to a new host.
      if (input.credentials) {
        this.secretStore!.set(`email.account.${id}`, JSON.stringify(input.credentials));
      }
      this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } catch { /* ignore rollback cleanup error */ }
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
        try { entry.controller.abort(new Error(`Account "${accountId}" was removed or rotated`)); } catch { /* ignore */ }
      }
    }
  }

  getAccountGeneration(id: string): number {
    return this.accountGen.get(id) ?? 0;
  }

  private purgeAccountCursors(accountId: string): void {
    const tableExists = this.db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mod_email_cursors'",
    ).get();
    if (!tableExists) return;
    this.db.query('DELETE FROM mod_email_cursors WHERE account_id = ?').run(accountId);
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
    this.purgeAccountCursors(id);
    return this.db.query('DELETE FROM mod_email_accounts WHERE id = ?').run(id).changes > 0;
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

  private readRawCredentials(id: string): EmailAccountCredentials | null {
    const raw = this.secretStore?.get(`email.account.${id}`);
    if (!raw) return null;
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
    const gen = this.accountGen.get(accountId) ?? 0;
    const key = `${accountId}:${gen}`;
    return runSingleFlight(
      this.inflightRefresh,
      key,
      (sharedSignal) => this.resolveFreshAccessTokenInner(accountId, nowMs, sharedSignal),
      signal,
    );
  }

  private async publicHttpsRequest(
    rawUrl: string,
    init: {
      readonly method?: string | undefined;
      readonly headers?: Record<string, string> | undefined;
      readonly body?: string | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<Response> {
    const parsed = assertSafePublicHttpsUrl(rawUrl);
    const shouldResolve = this.fetchImpl === fetch || this.dnsLookupFn !== undefined;
    const dest = shouldResolve
      ? await resolveSafePublicDestination(parsed.toString(), this.dnsLookupFn, { requireHttps: true })
      : { url: parsed, addresses: [] as readonly string[] };
    if (this.fetchImpl === fetch && dest.addresses.length > 0) {
      const resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, init);
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`Unexpected redirect rejected (HTTP ${resp.status})`);
      }
      return resp;
    }
    return this.fetchImpl(dest.url.toString(), {
      ...(init.method ? { method: init.method } : {}),
      redirect: 'error',
      ...(init.headers ? { headers: init.headers } : {}),
      ...(init.body !== undefined ? { body: init.body } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
    });
  }

  private async resolveFreshAccessTokenInner(accountId: string, nowMs: number, signal?: AbortSignal): Promise<string> {
    const gen = this.accountGen.get(accountId) ?? 0;
    const account = this.getAccount(accountId);
    if (!account) throw new Error(`Unknown email account: ${accountId}`);
    if (account.provider !== 'gmail-oauth' && account.provider !== 'msgraph-oauth') {
      throw new Error(`Email account "${accountId}" is not an OAuth account (provider="${account.provider}")`);
    }
    const { credentials: creds, unresolvedFields } = await this.readCredentialsStrictAsync(accountId);
    if ((this.accountGen.get(accountId) ?? 0) !== gen || !this.getAccount(accountId)) {
      throw new Error(`Account "${accountId}" was removed or rotated while reading OAuth credentials`);
    }
    if (!creds) throw new Error(`No credentials stored for email account "${accountId}"`);
    if (unresolvedFields.includes('accessToken')) {
      throw new Error(`Refused OAuth token use for email account "${accountId}": unresolved secret reference for accessToken.`);
    }
    if (creds.accessToken && (creds.expiresAt === undefined || creds.expiresAt - nowMs > 60_000)) {
      return creds.accessToken;
    }
    const refreshUnresolved = unresolvedFields.filter((f) =>
      f === 'refreshToken' || f === 'clientId' || f === 'clientSecret',
    );
    if (refreshUnresolved.length > 0) {
      throw new Error(
        `Refused OAuth token refresh for email account "${accountId}": unresolved secret reference(s) for ${refreshUnresolved.join(', ')}.`,
      );
    }
    if (!creds.refreshToken || !creds.clientId) {
      if (creds.accessToken) return creds.accessToken;
      throw new Error(`Email account "${accountId}" OAuth token expired and no refresh_token/client_id is configured`);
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
      signal: combineAbortSignals(15_000, this.disposeSignal, signal),
    });
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`OAuth token refresh failed for account "${accountId}": HTTP ${resp.status}`);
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
    this.secretStore?.set(`email.account.${accountId}`, JSON.stringify(updated));
    return updated.accessToken!;
  }

  /** Asks Gmail in the name of an account. */
  async gmailRequest(accountId: string, signal?: AbortSignal): Promise<GmailRequest> {
    const token = await this.resolveFreshAccessToken(accountId, Date.now(), 'gmail-oauth', signal);
    return (url) => this.publicHttpsRequest(
      url,
      { headers: { authorization: `Bearer ${token}` }, signal: combineAbortSignals(15_000, this.disposeSignal, signal) },
    );
  }

  /**
   * Incremental Gmail delta sync via `users.history.list` (falls back to full list on 404/first sync).
   * Every mail comes with the folder Gmail has it in; spam and trash are left out.
   *
   * When `options.isAlreadyIngested` is provided, message IDs already persisted locally are
   * credited toward contiguous watermark advancement without re-fetching them or consuming
   * the per-sync `limit` budget, eliminating livelock when a single Gmail `history` record
   * contains more than `limit` added messages.
   */
  async syncGmailDelta(
    accountId: string,
    startHistoryId?: string,
    limit = 20,
    options?: {
      readonly isAlreadyIngested?: ((gmailMessageId: string) => boolean) | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<GmailDeltaSyncResult> {
    const MAX_HISTORY_PAGES = 20;
    const token = await this.resolveFreshAccessToken(accountId, Date.now(), 'gmail-oauth', options?.signal);
    const orderedMessageIds: string[] = [];
    const seenMessageIds = new Set<string>();
    const pendingMessageIds: string[] = [];
    const fetchedOk = new Set<string>();
    const changes: GmailMailChange[] = [];
    const deletedIds = new Set<string>();
    const historyRecords: Array<{ readonly id?: string | undefined; readonly messageIds: readonly string[] }> = [];
    let nextHistoryId: string | undefined = startHistoryId;
    let candidateHistoryId: string | undefined = startHistoryId;
    let usedHistoryApi = false;
    let historyReset = false;
    let truncated = false;
    let failedFetches = 0;

    const maxHistoryId = (a: string | undefined, b: string | undefined): string | undefined => {
      if (!b) return a;
      if (!a) return b;
      if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
        return BigInt(b) > BigInt(a) ? b : a;
      }
      return b;
    };

    const enqueueCandidateId = (id: string): void => {
      if (seenMessageIds.has(id)) return;
      seenMessageIds.add(id);
      orderedMessageIds.push(id);
      if (!isSafeRemotePathSegment(id)) {
        // Poison / path-traversal remote ID: skip without wedging watermark advancement
        fetchedOk.add(id);
        return;
      }
      if (options?.isAlreadyIngested?.(id)) {
        fetchedOk.add(id);
      } else {
        pendingMessageIds.push(id);
      }
    };

    if (startHistoryId) {
      let pageToken: string | undefined;
      const seenPageTokens = new Set<string>();
      for (let page = 0; page < MAX_HISTORY_PAGES; page += 1) {
        const pageParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
        const histResp = await this.publicHttpsRequest(
          `https://gmail.googleapis.com/gmail/v1/users/me/history?startHistoryId=${encodeURIComponent(startHistoryId)}&historyTypes=messageAdded&historyTypes=messageDeleted&historyTypes=labelAdded&historyTypes=labelRemoved&maxResults=${Math.min(100, Math.max(50, limit))}${pageParam}`,
          { headers: { authorization: `Bearer ${token}` }, signal: combineAbortSignals(15_000, this.disposeSignal, options?.signal) },
        );
        if (histResp.ok) {
          usedHistoryApi = true;
          type HistoryMessage = { message?: { id?: string; labelIds?: string[] }; labelIds?: string[] };
          const data = (await readBoundedJsonStrict(histResp, 1024 * 1024, 'Gmail history')) as {
            historyId?: string;
            nextPageToken?: string;
            history?: Array<{
              id?: string;
              messagesAdded?: HistoryMessage[];
              messagesDeleted?: HistoryMessage[];
              labelsAdded?: HistoryMessage[];
              labelsRemoved?: HistoryMessage[];
            }>;
          };
          if (data.historyId) candidateHistoryId = maxHistoryId(candidateHistoryId, data.historyId);
          for (const h of data.history ?? []) {
            const recIds: string[] = [];
            for (const added of h.messagesAdded ?? []) {
              const id = added.message?.id;
              const labels = added.message?.labelIds ?? [];
              if (id && !labels.includes('SPAM') && !labels.includes('TRASH')) {
                recIds.push(id);
                enqueueCandidateId(id);
              }
            }
            for (const [entries, isAdded] of [[h.labelsRemoved, false], [h.labelsAdded, true]] as const) {
              for (const entry of entries ?? []) {
                const id = entry.message?.id;
                const labels = gmailFolderLabels(entry.labelIds);
                if (!id || labels.length === 0) continue;
                changes.push({ id, added: isAdded ? labels : [], removed: isAdded ? [] : labels });
                // Taken out of spam, or put back into the inbox, before it was ever fetched
                if (isAdded && labels.includes('INBOX')) {
                  recIds.push(id);
                  enqueueCandidateId(id);
                }
              }
            }
            for (const gone of h.messagesDeleted ?? []) {
              const id = gone.message?.id;
              if (!id) continue;
              changes.push({ id, added: [], removed: [], deleted: true });
              deletedIds.add(id);
            }
            historyRecords.push({ id: h.id, messageIds: recIds });
          }
          if (data.nextPageToken) {
            if (
              pendingMessageIds.length >= limit
              || page === MAX_HISTORY_PAGES - 1
              || seenPageTokens.has(data.nextPageToken)
            ) {
              truncated = true;
              break;
            }
            seenPageTokens.add(data.nextPageToken);
            pageToken = data.nextPageToken;
          } else {
            break;
          }
        } else if (histResp.status !== 404 || page > 0) {
          await histResp.body?.cancel().catch(() => {});
          throw new Error(`Gmail history sync failed: HTTP ${histResp.status}`);
        } else {
          await histResp.body?.cancel().catch(() => {});
          // History expired (404): clear stale cursor and fall through to recent message list
          startHistoryId = undefined;
          nextHistoryId = undefined;
          candidateHistoryId = undefined;
          historyReset = true;
          break;
        }
      }
      // A draft gets a new id each time Gmail saves it; versions that are gone again need no fetching.
      for (let i = pendingMessageIds.length - 1; i >= 0; i -= 1) {
        const id = pendingMessageIds[i]!;
        if (!deletedIds.has(id)) continue;
        fetchedOk.add(id);
        pendingMessageIds.splice(i, 1);
      }
      if (pendingMessageIds.length > limit) truncated = true;
    }

    if (!startHistoryId) {
      const listResp = await this.publicHttpsRequest(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${Math.min(25, Math.max(1, limit))}`,
        { headers: { authorization: `Bearer ${token}` }, signal: combineAbortSignals(15_000, this.disposeSignal, options?.signal) },
      );
      if (!listResp.ok) {
        await listResp.body?.cancel().catch(() => {});
        throw new Error(`Gmail message list failed: HTTP ${listResp.status}`);
      }
      const listData = (await readBoundedJsonStrict(listResp, 256 * 1024, 'Gmail list')) as { messages?: Array<{ id?: string }> };
      for (const m of listData.messages ?? []) {
        if (m.id) enqueueCandidateId(m.id);
      }
    }

    const out: Array<{
      externalId: string;
      threadId?: string | undefined;
      messageId?: string | undefined;
      inReplyTo?: string | undefined;
      references?: string | undefined;
      fromAddr: string;
      toAddr: string;
      subject: string;
      body: string;
      receivedAt: number;
      folder: EmailFolder;
      flags: readonly string[];
    }> = [];

    type GmailMessageJson = {
      id?: string;
      threadId?: string;
      labelIds?: string[];
      historyId?: string;
      internalDate?: string;
      snippet?: string;
      payload?: GmailMessagePart & { headers?: Array<{ name?: string; value?: string }> };
    };

    const isOversizeOrParseError = (err: unknown): boolean => {
      if (err instanceof SyntaxError) return true;
      const errMsg = err instanceof Error ? err.message : String(err);
      return /exceeded \d+ byte limit/i.test(errMsg);
    };
    const isAborted = (): boolean => Boolean(this.disposeSignal?.aborted || options?.signal?.aborted);
    let abortedMidLoop = false;

    for (const id of pendingMessageIds.slice(0, limit)) {
      if (isAborted()) {
        abortedMidLoop = true;
        truncated = true;
        break;
      }
      let msgUrl: string;
      try {
        msgUrl = buildContainedUrl('https://gmail.googleapis.com/gmail/v1/users/me/messages/', id, '?format=full', 'Gmail messageId');
      } catch {
        fetchedOk.add(id);
        continue;
      }
      const msgResp = await this.publicHttpsRequest(
        msgUrl,
        { headers: { authorization: `Bearer ${token}` }, signal: combineAbortSignals(15_000, this.disposeSignal, options?.signal) },
      );
      if (msgResp.status === 404) {
        await msgResp.body?.cancel().catch(() => {});
        // Permanently deleted message: mark resolved so delta watermark advances instead of livelocking
        fetchedOk.add(id);
        continue;
      }
      if (!msgResp.ok) {
        await msgResp.body?.cancel().catch(() => {});
        failedFetches += 1;
        continue;
      }
      let msg: GmailMessageJson | null = null;
      let bodyTruncatedByFallback = false;
      let transientFailure = false;
      try {
        msg = (await readBoundedJsonStrict(msgResp, 512 * 1024, 'Gmail message')) as GmailMessageJson;
      } catch (fullErr) {
        if (isAborted() || !isOversizeOrParseError(fullErr)) {
          // Transient mid-stream network reset, timeout, or abort: never quarantine-skip or advance watermark
          transientFailure = true;
          if (isAborted()) {
            abortedMidLoop = true;
            truncated = true;
          }
        } else {
          // Poison-pill / oversized message (>512 KiB on format=full, e.g. large HTML newsletter):
          // fall back to bounded format=metadata so this single email never wedges inbound sync!
          try {
            const metaUrl = buildContainedUrl(
              'https://gmail.googleapis.com/gmail/v1/users/me/messages/',
              id,
              '?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Message-ID&metadataHeaders=In-Reply-To&metadataHeaders=References',
              'Gmail messageId',
            );
            const metaResp = await this.publicHttpsRequest(
              metaUrl,
              { headers: { authorization: `Bearer ${token}` }, signal: combineAbortSignals(15_000, this.disposeSignal, options?.signal) },
            );
            if (metaResp.status === 404) {
              await metaResp.body?.cancel().catch(() => {});
              // Permanently deleted between list and metadata fallback
              msg = null;
            } else if (metaResp.ok) {
              msg = (await readBoundedJsonStrict(metaResp, 128 * 1024, 'Gmail message metadata')) as GmailMessageJson;
              bodyTruncatedByFallback = true;
            } else {
              await metaResp.body?.cancel().catch(() => {});
              // Transient HTTP failure (429/500/503/etc.): retry on next sync instead of advancing watermark
              transientFailure = true;
            }
          } catch (metaErr) {
            if (!isAborted() && isOversizeOrParseError(metaErr)) {
              // Even metadata fallback exceeded size/parse bounds; quarantine-skip so watermark still advances.
              msg = null;
            } else {
              // Transient network/timeout/abort error during metadata fallback: retry on next sync
              transientFailure = true;
              if (isAborted()) {
                abortedMidLoop = true;
                truncated = true;
              }
            }
          }
        }
      }
      if (transientFailure) {
        failedFetches += 1;
        if (abortedMidLoop) break;
        continue;
      }
      fetchedOk.add(id);
      if (!msg || typeof msg !== 'object') {
        continue;
      }
      if (
        msg.historyId
        && /^\d+$/.test(msg.historyId)
        && (!candidateHistoryId || !/^\d+$/.test(candidateHistoryId) || BigInt(msg.historyId) > BigInt(candidateHistoryId))
      ) {
        candidateHistoryId = msg.historyId;
      }
      const headers = msg.payload?.headers ?? [];
      const hdr = (name: string): string | undefined =>
        headers.find((h) => h.name?.toLowerCase() === name)?.value?.trim() || undefined;
      const flags = gmailFolderLabels(msg.labelIds);
      const folder = gmailFolder(flags, { from: hdr('from') ?? '', to: hdr('to') ?? '' });
      if (!folder) continue;
      const isOwn = folder === 'sent' || folder === 'drafts';
      let extractedBody: string;
      if (bodyTruncatedByFallback) {
        extractedBody = msg.snippet
          ? `${msg.snippet}\n\n[Truncated: full message exceeded 512 KiB sync limit]`
          : '[Truncated: full message exceeded 512 KiB sync limit]';
      } else {
        try {
          extractedBody = extractGmailBody(msg.payload, msg.snippet);
        } catch {
          extractedBody = msg.snippet ?? '';
        }
      }
      out.push({
        externalId: `gmail:${accountId}:${id}`,
        ...(msg.threadId ? { threadId: msg.threadId } : {}),
        ...(hdr('message-id') ? { messageId: hdr('message-id') } : {}),
        ...(hdr('in-reply-to') ? { inReplyTo: hdr('in-reply-to') } : {}),
        ...(hdr('references') ? { references: hdr('references') } : {}),
        fromAddr: hdr('from') ?? 'unknown@gmail.com',
        toAddr: hdr('to') ?? (isOwn ? '' : 'me@gmail.com'),
        subject: hdr('subject') ?? '(no subject)',
        body: extractedBody,
        receivedAt: msg.internalDate ? Number.parseInt(msg.internalDate, 10) || Date.now() : Date.now(),
        folder,
        flags,
      });
    }

    if (!abortedMidLoop && !isAborted()) {
      // If initial sync or 404 history reset yielded no newly fetched messages with a historyId
      // (e.g., all listed messages were already ingested or mailbox is empty), re-seed the
      // watermark via Gmail users/me/profile so history_id is not stuck at NULL across polls.
      if (!startHistoryId && !candidateHistoryId && !truncated && failedFetches === 0) {
        try {
          const profResp = await this.publicHttpsRequest(
            'https://gmail.googleapis.com/gmail/v1/users/me/profile',
            { headers: { authorization: `Bearer ${token}` }, signal: combineAbortSignals(15_000, this.disposeSignal, options?.signal) },
          );
          if (profResp.ok) {
            const profData = (await readBoundedJsonStrict(profResp, 64 * 1024, 'Gmail profile')) as { historyId?: unknown };
            if (typeof profData.historyId === 'string' && /^\d+$/.test(profData.historyId)) {
              candidateHistoryId = maxHistoryId(candidateHistoryId, profData.historyId);
            }
          } else {
            await profResp.body?.cancel().catch(() => {});
          }
        } catch {
          // Best-effort watermark seed; leave cursor unset if profile call is unavailable
        }
      }
      if (!truncated && failedFetches === 0 && candidateHistoryId) {
        nextHistoryId = candidateHistoryId;
      } else if (usedHistoryApi) {
        // Advance safely to the highest contiguous history record ID whose messages (and all
        // preceding messages) succeeded, avoiding livelock on pagination/limit truncation while
        // never skipping failed or unfetched messages.
        let safeWatermark: string | undefined;
        for (const rec of historyRecords) {
          if (rec.messageIds.some((mid) => !fetchedOk.has(mid))) {
            break;
          }
          if (rec.id) {
            safeWatermark = maxHistoryId(safeWatermark, rec.id);
          }
        }
        if (safeWatermark) {
          nextHistoryId = maxHistoryId(nextHistoryId, safeWatermark);
        }
      }
    }

    return {
      messages: out,
      ...(changes.length > 0 ? { changes } : {}),
      ...(nextHistoryId ? { nextHistoryId } : {}),
      ...(historyReset ? { historyReset: true } : {}),
    };
  }

  private async listGraphInbox(
    url: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<{ readonly messages: readonly GraphInboxMessage[]; readonly nextLink?: string | undefined }> {
    const resp = await this.publicHttpsRequest(
      url,
      { headers: { authorization: `Bearer ${token}` }, signal: combineAbortSignals(15_000, this.disposeSignal, signal) },
    );
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`Microsoft Graph inbox sync failed: HTTP ${resp.status}`);
    }
    const data = (await readBoundedJsonStrict(resp, 2 * 1024 * 1024, 'Microsoft Graph inbox')) as {
      value?: GraphInboxMessage[];
      '@odata.nextLink'?: unknown;
    };
    const next = data['@odata.nextLink'];
    // Oldest first, so that a sync that stops early has everything up to where it stopped.
    const messages = [...(data.value ?? [])].sort((a, b) => graphReceivedAt(a) - graphReceivedAt(b));
    return {
      messages,
      ...(typeof next === 'string' && next.startsWith('https://graph.microsoft.com/v1.0/') ? { nextLink: next } : {}),
    };
  }

  /** The text of one mail. `retry` tells that only a passing fault kept it from being read; the preview stands in. */
  private async readGraphBody(
    m: GraphInboxMessage,
    token: string,
    signal?: AbortSignal,
  ): Promise<{ readonly body: string; readonly retry: boolean }> {
    let rawBody = m.body?.content ?? '';
    let contentType = m.body?.contentType?.toLowerCase() ?? '';
    let retry = false;
    if (!rawBody) {
      try {
        const itemUrl = buildContainedUrl(
          'https://graph.microsoft.com/v1.0/me/messages/',
          m.id!,
          '?$select=body',
          'Microsoft Graph messageId',
        );
        const itemResp = await this.publicHttpsRequest(
          itemUrl,
          { headers: { authorization: `Bearer ${token}` }, signal: combineAbortSignals(15_000, this.disposeSignal, signal) },
        );
        if (itemResp.ok) {
          const itemData = (await readBoundedJsonStrict(itemResp, 512 * 1024, 'Microsoft Graph message body')) as {
            body?: { contentType?: string; content?: string };
          };
          rawBody = itemData.body?.content ?? '';
          contentType = itemData.body?.contentType?.toLowerCase() ?? '';
        } else {
          await itemResp.body?.cancel().catch(() => {});
          retry = itemResp.status === 429 || itemResp.status >= 500;
        }
      } catch (err) {
        // An oversized body never gets smaller; anything else may work the next time.
        rawBody = '';
        retry = !(err instanceof SyntaxError) && !/exceeded \d+ byte limit/i.test(err instanceof Error ? err.message : String(err));
      }
    }
    if (!rawBody) return { body: m.bodyPreview ?? '', retry };
    return { body: contentType === 'html' ? stripHtmlToText(rawBody) : rawBody, retry: false };
  }

  /**
   * Sync the inbox from Microsoft Graph `/v1.0/me/mailFolders/inbox/messages`.
   * The newest mails are looked at every time. When more came in since the last sync than that, all of them are
   * fetched page by page, oldest first. `syncedUntil` is the time up to which nothing is missing; the next sync
   * goes on from there.
   */
  async syncMicrosoftGraph(
    accountId: string,
    limit = 20,
    options?: {
      readonly syncedUntil?: string | undefined;
      readonly isAlreadyIngested?: ((graphMessageId: string) => boolean) | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<{ readonly messages: GmailDeltaSyncResult['messages']; readonly syncedUntil?: string | undefined }> {
    const deadlineAt = Date.now() + GRAPH_SYNC_BUDGET_MS;
    const token = await this.resolveFreshAccessToken(accountId, Date.now(), 'msgraph-oauth', options?.signal);
    const inboxUrl = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages';
    const select = '$select=id,conversationId,internetMessageId,subject,bodyPreview,from,toRecipients,receivedDateTime';
    const results: Array<GmailDeltaSyncResult['messages'][number]> = [];
    const taken = new Set<string>();
    const isAborted = (): boolean => Boolean(this.disposeSignal?.aborted || options?.signal?.aborted);

    /** Takes one mail in. False: it has to wait for the next sync, and so has everything after it. */
    const take = async (m: GraphInboxMessage): Promise<boolean> => {
      if (isAborted()) return false;
      if (!m.id || !isSafeRemotePathSegment(m.id) || taken.has(m.id) || options?.isAlreadyIngested?.(m.id)) return true;
      if (results.length > 0 && Date.now() > deadlineAt) return false;
      const { body, retry } = await this.readGraphBody(m, token, options?.signal);
      if (isAborted() || (retry && results.length > 0)) return false;
      taken.add(m.id);
      results.push({
        externalId: `msgraph:${accountId}:${m.id}`,
        ...(m.conversationId ? { threadId: m.conversationId } : {}),
        ...(m.internetMessageId ? { messageId: m.internetMessageId } : {}),
        fromAddr: m.from?.emailAddress?.address ?? 'unknown@outlook.com',
        toAddr: m.toRecipients?.[0]?.emailAddress?.address ?? 'me@outlook.com',
        subject: m.subject ?? '(no subject)',
        body,
        receivedAt: graphReceivedAt(m) || Date.now(),
      });
      return true;
    };

    const top = Math.min(25, Math.max(1, limit));
    const newest = await this.listGraphInbox(`${inboxUrl}?$top=${top}&${select}`, token, options?.signal);
    const since = options?.syncedUntil ? Date.parse(options.syncedUntil) || 0 : undefined;
    const oldestListed = newest.messages.map(graphReceivedAt).find((at) => at > 0);
    const moreCameIn = since !== undefined
      && oldestListed !== undefined
      && oldestListed >= since
      && (newest.nextLink !== undefined || newest.messages.length >= top);

    let until = since;
    if (until === undefined && newest.messages.length === 0) until = 0;
    for (const m of newest.messages) {
      if (!(await take(m))) break;
      if (!moreCameIn) until = Math.max(until ?? 0, graphReceivedAt(m));
    }

    if (moreCameIn) {
      const from = `${new Date(since).toISOString().slice(0, 19)}Z`;
      let link: string | undefined = `${inboxUrl}?$filter=receivedDateTime%20ge%20${from}&$orderby=receivedDateTime%20asc&$top=50&${select}`;
      const seenLinks = new Set<string>();
      paging: while (link !== undefined && !seenLinks.has(link) && !isAborted() && Date.now() <= deadlineAt) {
        seenLinks.add(link);
        let page: Awaited<ReturnType<EmailAccountRegistry['listGraphInbox']>>;
        try {
          page = await this.listGraphInbox(link, token, options?.signal);
        } catch (err) {
          if (results.length === 0) throw err;
          break;
        }
        for (const m of page.messages) {
          if (!(await take(m))) break paging;
          until = Math.max(until ?? 0, graphReceivedAt(m));
        }
        link = page.nextLink;
      }
    }
    return { messages: results, ...(until !== undefined ? { syncedUntil: new Date(until).toISOString() } : {}) };
  }

  /** Send a message via Microsoft Graph `/v1.0/me/sendMail` using a registered `msgraph-oauth` account. */
  async sendViaMicrosoftGraph(accountId: string, params: {
    readonly to: string;
    readonly toName?: string | undefined;
    readonly subject: string;
    readonly body: string;
    readonly inReplyTo?: string | undefined;
    readonly references?: readonly string[] | undefined;
    readonly attachments?: readonly MimeAttachmentSpec[] | undefined;
    /** Send it word for word: the person wrote it. Otherwise everything secret is taken out. */
    readonly asWritten?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<{ readonly messageId: string }> {
    const assertNoControlChars = (value: string, label: string): string => {
      if (/[\r\n\0]/.test(value)) {
        throw new Error(`Invalid control character in email ${label}`);
      }
      return value.trim();
    };
    const extra = this.getExtraSecrets?.();
    const safeTo = assertNoControlChars(params.to, 'to');
    if (!SINGLE_EMAIL_ADDR_RE.test(safeTo)) {
      throw new Error(`Invalid recipient email: "${redactLocalText(safeTo, extra)}"`);
    }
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
    const rawAttachments = params.attachments ?? [];
    if (rawAttachments.length > MAX_GRAPH_ATTACHMENTS_PER_EMAIL) {
      throw new Error(`Too many email attachments (${rawAttachments.length}; maximum allowed is ${MAX_GRAPH_ATTACHMENTS_PER_EMAIL})`);
    }
    let totalAttachmentBytes = 0;
    const maxBase64Chars = Math.ceil((MAX_GRAPH_ATTACHMENT_BYTES * 4) / 3) + 4;
    const attachments = rawAttachments.map((att) => {
      const rawFilename = assertNoControlChars(att.filename, 'attachment filename');
      const safeFilename = sanitizeMimeFilename(redactLocalText(rawFilename, extra));
      const safeContentType = sanitizeMimeContentType(assertNoControlChars(att.contentType || 'application/octet-stream', 'attachment content-type'));
      if (/\0/.test(att.contentBase64)) {
        throw new Error(`Email attachment "${safeFilename}" contains invalid control characters in base64 content`);
      }
      const cleanB64 = att.contentBase64.replace(/\s+/g, '');
      if (cleanB64.length > 0 && (cleanB64.length % 4 !== 0 || !STRICT_BASE64_RE.test(cleanB64))) {
        throw new Error(`Email attachment "${safeFilename}" contains invalid base64 content`);
      }
      if (cleanB64.length > maxBase64Chars) {
        throw new Error(`Email attachment "${safeFilename}" exceeds maximum allowed size (${MAX_GRAPH_ATTACHMENT_BYTES} bytes)`);
      }
      const sizeBytes = Buffer.from(cleanB64, 'base64').byteLength;
      if (sizeBytes > MAX_GRAPH_ATTACHMENT_BYTES) {
        throw new Error(`Email attachment "${safeFilename}" exceeds maximum allowed size (${MAX_GRAPH_ATTACHMENT_BYTES} bytes)`);
      }
      totalAttachmentBytes += sizeBytes;
      if (totalAttachmentBytes > MAX_GRAPH_TOTAL_ATTACHMENT_BYTES) {
        throw new Error(`Aggregate email attachments exceed maximum allowed total size (${MAX_GRAPH_TOTAL_ATTACHMENT_BYTES} bytes)`);
      }
      return {
        '@odata.type': '#microsoft.graph.fileAttachment',
        name: params.asWritten ? sanitizeMimeFilename(rawFilename) : safeFilename,
        contentType: safeContentType,
        contentBytes: cleanB64,
      };
    });
    const token = await this.resolveFreshAccessToken(accountId, Date.now(), 'msgraph-oauth', params.signal);
    // Microsoft Graph `/v1.0/me/sendMail` restricts `internetMessageHeaders` strictly to `x-`/`X-` headers;
    // standard RFC 5322 threading headers (`In-Reply-To`, `References`) must use MAPI `singleValueExtendedProperties`.
    const singleValueExtendedProperties: Array<{ readonly id: string; readonly value: string }> = [];
    if (safeInReplyTo) {
      singleValueExtendedProperties.push({ id: 'String 0x1042', value: safeInReplyTo });
    }
    if (safeReferences && safeReferences.length > 0) {
      singleValueExtendedProperties.push({ id: 'String 0x1039', value: safeReferences.join(' ') });
    }
    const resp = await this.publicHttpsRequest('https://graph.microsoft.com/v1.0/me/sendMail', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      signal: combineAbortSignals(15_000, this.disposeSignal, params.signal),
      body: JSON.stringify({
        message: {
          subject: params.asWritten ? safeSubject : redactLocalText(safeSubject, extra),
          body: { contentType: 'Text', content: params.asWritten ? params.body : redactLocalText(params.body, extra) },
          toRecipients: [{ emailAddress: { address: safeTo, ...(params.toName ? { name: assertNoControlChars(params.toName, 'to') } : {}) } }],
          ...(singleValueExtendedProperties.length > 0 ? { singleValueExtendedProperties } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        },
        saveToSentItems: true,
      }),
    });
    await resp.body?.cancel().catch(() => {});
    if (!resp.ok) throw new Error(`Microsoft Graph sendMail failed: HTTP ${resp.status}`);
    return { messageId: `msgraph-${randomUUID().slice(0, 12)}` };
  }
}
