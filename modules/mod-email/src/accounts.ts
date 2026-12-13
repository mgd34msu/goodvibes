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
import { stripHtmlToText, type MimeAttachmentSpec } from './mime.ts';

export type EmailAccountProvider = 'imap-smtp' | 'gmail-oauth' | 'msgraph-oauth';

export interface EmailSecretStorePort {
  get(key: string): string | undefined;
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
  }>;
  readonly nextHistoryId?: string | undefined;
  readonly historyReset?: boolean | undefined;
}

const DEFAULT_GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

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

export function extractGmailBody(payload?: GmailMessagePart, snippet?: string): string {
  let plain = '';
  let html = '';
  const walk = (part?: GmailMessagePart): void => {
    if (!part) return;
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
      for (const child of part.parts) walk(child);
    }
  };
  walk(payload);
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

export class EmailAccountRegistry {
  private readonly inflightRefresh = new Map<string, Promise<string>>();
  private readonly accountGen = new Map<string, number>();

  constructor(
    private readonly db: Database,
    private readonly secretStore?: EmailSecretStorePort,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly dnsLookupFn?: DnsLookupFn,
    private readonly getExtraSecrets?: (() => readonly string[]) | undefined,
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
    const normalizedTenantId = input.tenantId?.trim() || null;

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
      ),
    );
    if (retargeted) {
      this.purgeAccountCursors(id);
    }

    if (input.credentials) {
      this.secretStore!.set(`email.account.${id}`, JSON.stringify(input.credentials));
    }
    this.accountGen.set(id, (this.accountGen.get(id) ?? 0) + 1);
    this.inflightRefresh.delete(id);
    return this.getAccount(id)!;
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
    this.inflightRefresh.delete(id);
    this.secretStore?.delete(`email.account.${id}`);
    this.purgeAccountCursors(id);
    return this.db.query('DELETE FROM mod_email_accounts WHERE id = ?').run(id).changes > 0;
  }

  readCredentials(id: string): EmailAccountCredentials | null {
    const raw = this.secretStore?.get(`email.account.${id}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as EmailAccountCredentials;
    } catch {
      return null;
    }
  }

  /**
   * Refresh an expiring OAuth2 access token for `gmail-oauth` or `msgraph-oauth` accounts
   * and persist the rotated credentials back into the encrypted secret store.
   */
  async resolveFreshAccessToken(accountId: string, nowMs = Date.now()): Promise<string> {
    const existing = this.inflightRefresh.get(accountId);
    if (existing) return existing;
    const task = this.resolveFreshAccessTokenInner(accountId, nowMs).finally(() => {
      if (this.inflightRefresh.get(accountId) === task) {
        this.inflightRefresh.delete(accountId);
      }
    });
    this.inflightRefresh.set(accountId, task);
    return task;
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

  private async resolveFreshAccessTokenInner(accountId: string, nowMs: number): Promise<string> {
    const gen = this.accountGen.get(accountId) ?? 0;
    const account = this.getAccount(accountId);
    if (!account) throw new Error(`Unknown email account: ${accountId}`);
    const creds = this.readCredentials(accountId);
    if (!creds) throw new Error(`No credentials stored for email account "${accountId}"`);
    if (creds.accessToken && (creds.expiresAt === undefined || creds.expiresAt - nowMs > 60_000)) {
      return creds.accessToken;
    }
    if (!creds.refreshToken || !creds.clientId) {
      if (creds.accessToken) return creds.accessToken;
      throw new Error(`Email account "${accountId}" OAuth token expired and no refresh_token/client_id is configured`);
    }

    const tokenUrl = account.tokenEndpoint
      ?? (account.provider === 'msgraph-oauth'
        ? `https://login.microsoftonline.com/${encodeURIComponent(account.tenantId ?? 'common')}/oauth2/v2.0/token`
        : DEFAULT_GOOGLE_TOKEN_URL);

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
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) {
      throw new Error(`OAuth token refresh failed for account "${accountId}": HTTP ${resp.status}`);
    }
    const payload = (await readBoundedJsonStrict(resp, 64 * 1024, 'email OAuth refresh')) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!payload.access_token) {
      throw new Error(`OAuth token refresh returned no access_token for account "${accountId}"`);
    }
    if ((this.accountGen.get(accountId) ?? 0) !== gen || !this.getAccount(accountId)) {
      throw new Error(`Account "${accountId}" was removed or rotated during OAuth token refresh`);
    }
    const updated: EmailAccountCredentials = {
      ...creds,
      accessToken: payload.access_token,
      refreshToken: payload.refresh_token ?? creds.refreshToken,
      expiresAt: nowMs + Math.max(60, payload.expires_in ?? 3600) * 1000,
    };
    this.secretStore?.set(`email.account.${accountId}`, JSON.stringify(updated));
    return updated.accessToken!;
  }

  /**
   * Incremental Gmail delta sync via `users.history.list` (falls back to full list on 404/first sync).
   */
  async syncGmailDelta(accountId: string, startHistoryId?: string, limit = 20): Promise<GmailDeltaSyncResult> {
    const MAX_HISTORY_PAGES = 5;
    const token = await this.resolveFreshAccessToken(accountId);
    const orderedMessageIds: string[] = [];
    const seenMessageIds = new Set<string>();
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

    if (startHistoryId) {
      let pageToken: string | undefined;
      const seenPageTokens = new Set<string>();
      for (let page = 0; page < MAX_HISTORY_PAGES; page += 1) {
        const pageParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
        const histResp = await this.publicHttpsRequest(
          `https://gmail.googleapis.com/gmail/v1/users/me/history?startHistoryId=${encodeURIComponent(startHistoryId)}&historyTypes=messageAdded&maxResults=${Math.min(50, Math.max(1, limit))}${pageParam}`,
          { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) },
        );
        if (histResp.ok) {
          usedHistoryApi = true;
          const data = (await readBoundedJsonStrict(histResp, 256 * 1024, 'Gmail history')) as {
            historyId?: string;
            nextPageToken?: string;
            history?: Array<{ id?: string; messagesAdded?: Array<{ message?: { id?: string } }> }>;
          };
          if (data.historyId) candidateHistoryId = maxHistoryId(candidateHistoryId, data.historyId);
          for (const h of data.history ?? []) {
            const recIds: string[] = [];
            for (const added of h.messagesAdded ?? []) {
              const id = added.message?.id;
              if (id) {
                recIds.push(id);
                if (!seenMessageIds.has(id)) {
                  seenMessageIds.add(id);
                  orderedMessageIds.push(id);
                }
              }
            }
            historyRecords.push({ id: h.id, messageIds: recIds });
          }
          if (data.nextPageToken) {
            if (
              orderedMessageIds.length >= limit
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
          throw new Error(`Gmail history sync failed: HTTP ${histResp.status}`);
        } else {
          // History expired (404): clear stale cursor and fall through to recent message list
          startHistoryId = undefined;
          nextHistoryId = undefined;
          candidateHistoryId = undefined;
          historyReset = true;
          break;
        }
      }
      if (orderedMessageIds.length > limit) truncated = true;
    }

    if (!startHistoryId) {
      const listResp = await this.publicHttpsRequest(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${Math.min(25, Math.max(1, limit))}`,
        { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) },
      );
      if (!listResp.ok) throw new Error(`Gmail message list failed: HTTP ${listResp.status}`);
      const listData = (await readBoundedJsonStrict(listResp, 256 * 1024, 'Gmail list')) as { messages?: Array<{ id?: string }> };
      for (const m of listData.messages ?? []) {
        if (m.id && !seenMessageIds.has(m.id)) {
          seenMessageIds.add(m.id);
          orderedMessageIds.push(m.id);
        }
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
    }> = [];
    const fetchedOk = new Set<string>();

    for (const id of orderedMessageIds.slice(0, limit)) {
      const msgResp = await this.publicHttpsRequest(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=full`,
        { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) },
      );
      if (!msgResp.ok) {
        failedFetches += 1;
        continue;
      }
      const msg = (await readBoundedJsonStrict(msgResp, 512 * 1024, 'Gmail message')) as {
        id?: string;
        threadId?: string;
        historyId?: string;
        internalDate?: string;
        snippet?: string;
        payload?: GmailMessagePart & { headers?: Array<{ name?: string; value?: string }> };
      };
      fetchedOk.add(id);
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
      out.push({
        externalId: `gmail:${accountId}:${id}`,
        ...(msg.threadId ? { threadId: msg.threadId } : {}),
        ...(hdr('message-id') ? { messageId: hdr('message-id') } : {}),
        ...(hdr('in-reply-to') ? { inReplyTo: hdr('in-reply-to') } : {}),
        ...(hdr('references') ? { references: hdr('references') } : {}),
        fromAddr: hdr('from') ?? 'unknown@gmail.com',
        toAddr: hdr('to') ?? 'me@gmail.com',
        subject: hdr('subject') ?? '(no subject)',
        body: extractGmailBody(msg.payload, msg.snippet),
        receivedAt: msg.internalDate ? Number.parseInt(msg.internalDate, 10) || Date.now() : Date.now(),
      });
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

    return {
      messages: out,
      ...(nextHistoryId ? { nextHistoryId } : {}),
      ...(historyReset ? { historyReset: true } : {}),
    };
  }

  /**
   * Sync recent inbox messages from Microsoft Graph `/v1.0/me/mailFolders/inbox/messages`.
   */
  async syncMicrosoftGraph(accountId: string, limit = 20): Promise<GmailDeltaSyncResult['messages']> {
    const token = await this.resolveFreshAccessToken(accountId);
    const resp = await this.publicHttpsRequest(
      `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$top=${Math.min(25, Math.max(1, limit))}&$select=id,conversationId,internetMessageId,subject,body,bodyPreview,from,toRecipients,receivedDateTime`,
      { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) },
    );
    if (!resp.ok) throw new Error(`Microsoft Graph inbox sync failed: HTTP ${resp.status}`);
    const data = (await readBoundedJsonStrict(resp, 512 * 1024, 'Microsoft Graph inbox')) as {
      value?: Array<{
        id?: string;
        conversationId?: string;
        internetMessageId?: string;
        subject?: string;
        body?: { contentType?: string; content?: string };
        bodyPreview?: string;
        receivedDateTime?: string;
        from?: { emailAddress?: { address?: string } };
        toRecipients?: Array<{ emailAddress?: { address?: string } }>;
      }>;
    };
    return (data.value ?? []).filter((m) => Boolean(m.id)).map((m) => {
      const rawBody = m.body?.content ?? '';
      const body = rawBody
        ? (m.body?.contentType?.toLowerCase() === 'html' ? stripHtmlToText(rawBody) : rawBody)
        : (m.bodyPreview ?? '');
      return {
        externalId: `msgraph:${accountId}:${m.id!}`,
        ...(m.conversationId ? { threadId: m.conversationId } : {}),
        ...(m.internetMessageId ? { messageId: m.internetMessageId } : {}),
        fromAddr: m.from?.emailAddress?.address ?? 'unknown@outlook.com',
        toAddr: m.toRecipients?.[0]?.emailAddress?.address ?? 'me@outlook.com',
        subject: m.subject ?? '(no subject)',
        body,
        receivedAt: m.receivedDateTime ? Date.parse(m.receivedDateTime) || Date.now() : Date.now(),
      };
    });
  }

  /** Send a message via Microsoft Graph `/v1.0/me/sendMail` using a registered `msgraph-oauth` account. */
  async sendViaMicrosoftGraph(accountId: string, params: {
    readonly to: string;
    readonly subject: string;
    readonly body: string;
    readonly inReplyTo?: string | undefined;
    readonly references?: readonly string[] | undefined;
    readonly attachments?: readonly MimeAttachmentSpec[] | undefined;
  }): Promise<{ readonly messageId: string }> {
    const assertNoControlChars = (value: string, label: string): string => {
      if (/[\r\n\0]/.test(value)) {
        throw new Error(`Invalid control character in email ${label}`);
      }
      return value.trim();
    };
    const safeTo = assertNoControlChars(params.to, 'to');
    const safeSubject = assertNoControlChars(params.subject, 'subject');
    const safeInReplyTo = params.inReplyTo !== undefined
      ? assertNoControlChars(params.inReplyTo, 'inReplyTo')
      : undefined;
    const safeReferences = params.references !== undefined
      ? params.references.map((r) => assertNoControlChars(r, 'references')).filter(Boolean)
      : undefined;
    const extra = this.getExtraSecrets?.();
    const attachments = (params.attachments ?? []).map((att) => ({
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: redactLocalText(assertNoControlChars(att.filename, 'attachment filename'), extra),
      contentType: assertNoControlChars(att.contentType || 'application/octet-stream', 'attachment content-type'),
      contentBytes: att.contentBase64.replace(/\s+/g, ''),
    }));
    const token = await this.resolveFreshAccessToken(accountId);
    const internetMessageHeaders: Array<{ readonly name: string; readonly value: string }> = [];
    if (safeInReplyTo) {
      internetMessageHeaders.push({ name: 'In-Reply-To', value: safeInReplyTo });
    }
    if (safeReferences && safeReferences.length > 0) {
      internetMessageHeaders.push({ name: 'References', value: safeReferences.join(' ') });
    }
    const resp = await this.publicHttpsRequest('https://graph.microsoft.com/v1.0/me/sendMail', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        message: {
          subject: redactLocalText(safeSubject, extra),
          body: { contentType: 'Text', content: redactLocalText(params.body, extra) },
          toRecipients: [{ emailAddress: { address: safeTo } }],
          ...(internetMessageHeaders.length > 0 ? { internetMessageHeaders } : {}),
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
