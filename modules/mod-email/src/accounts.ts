import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafePublicHttpUrlResolved, readBoundedJsonStrict } from '@goodvibes/sandbox';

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
}

const DEFAULT_GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

export class EmailAccountRegistry {
  private readonly inflightRefresh = new Map<string, Promise<string>>();

  constructor(
    private readonly db: Database,
    private readonly secretStore?: EmailSecretStorePort,
    private readonly fetchImpl: typeof fetch = fetch,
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
    const now = Date.now();
    const label = redactLocalText(input.label.trim());
    const emailAddress = redactLocalText(input.emailAddress.trim());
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
      input.imapHost?.trim() ?? null,
      input.imapPort ?? null,
      input.smtpHost?.trim() ?? null,
      input.smtpPort ?? null,
      input.tokenEndpoint?.trim() ?? null,
      input.tenantId?.trim() ?? null,
      now,
      now,
    );

    if (input.credentials && this.secretStore) {
      this.secretStore.set(`email.account.${id}`, JSON.stringify(input.credentials));
    }
    return this.getAccount(id)!;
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
    this.secretStore?.delete(`email.account.${id}`);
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
      this.inflightRefresh.delete(accountId);
    });
    this.inflightRefresh.set(accountId, task);
    return task;
  }

  private async resolveFreshAccessTokenInner(accountId: string, nowMs: number): Promise<string> {
    const account = this.getAccount(accountId);
    if (!account) throw new Error(`Unknown email account: ${accountId}`);
    const creds = this.readCredentials(accountId);
    if (!creds) throw new Error(`No credentials stored for email account "${accountId}"`);
    if (creds.accessToken && (!creds.expiresAt || creds.expiresAt - nowMs > 60_000)) {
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

    const validatedUrl = this.fetchImpl === fetch
      ? (await assertSafePublicHttpUrlResolved(tokenUrl)).toString()
      : tokenUrl;

    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: creds.refreshToken,
      client_id: creds.clientId,
    });
    if (creds.clientSecret) form.set('client_secret', creds.clientSecret);
    if (account.provider === 'msgraph-oauth') {
      form.set('scope', 'https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Send offline_access');
    }

    const resp = await this.fetchImpl(validatedUrl, {
      method: 'POST',
      redirect: 'error',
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
    const token = await this.resolveFreshAccessToken(accountId);
    const messageIds = new Set<string>();
    let nextHistoryId: string | undefined = startHistoryId;

    if (startHistoryId) {
      const histResp = await this.fetchImpl(
        `https://gmail.googleapis.com/gmail/v1/users/me/history?startHistoryId=${encodeURIComponent(startHistoryId)}&historyTypes=messageAdded&maxResults=${Math.min(50, limit)}`,
        { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) },
      );
      if (histResp.ok) {
        const data = (await readBoundedJsonStrict(histResp, 256 * 1024, 'Gmail history')) as {
          historyId?: string;
          history?: Array<{ messagesAdded?: Array<{ message?: { id?: string } }> }>;
        };
        if (data.historyId) nextHistoryId = data.historyId;
        for (const h of data.history ?? []) {
          for (const added of h.messagesAdded ?? []) {
            if (added.message?.id) messageIds.add(added.message.id);
          }
        }
      } else if (histResp.status !== 404) {
        throw new Error(`Gmail history sync failed: HTTP ${histResp.status}`);
      } else {
        // History expired (404): clear stale cursor and fall through to recent message list
        startHistoryId = undefined;
        nextHistoryId = undefined;
      }
    }

    if (!startHistoryId) {
      const listResp = await this.fetchImpl(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${Math.min(25, Math.max(1, limit))}`,
        { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) },
      );
      if (!listResp.ok) throw new Error(`Gmail message list failed: HTTP ${listResp.status}`);
      const listData = (await readBoundedJsonStrict(listResp, 256 * 1024, 'Gmail list')) as { messages?: Array<{ id?: string }> };
      for (const m of listData.messages ?? []) {
        if (m.id) messageIds.add(m.id);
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

    for (const id of [...messageIds].slice(0, limit)) {
      const msgResp = await this.fetchImpl(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=metadata`,
        { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) },
      );
      if (!msgResp.ok) continue;
      const msg = (await readBoundedJsonStrict(msgResp, 256 * 1024, 'Gmail message')) as {
        id?: string;
        threadId?: string;
        historyId?: string;
        internalDate?: string;
        snippet?: string;
        payload?: { headers?: Array<{ name?: string; value?: string }> };
      };
      if (msg.historyId && /^\d+$/.test(msg.historyId) && (!nextHistoryId || !/^\d+$/.test(nextHistoryId) || BigInt(msg.historyId) > BigInt(nextHistoryId))) {
        nextHistoryId = msg.historyId;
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
        body: msg.snippet ?? '',
        receivedAt: msg.internalDate ? Number.parseInt(msg.internalDate, 10) || Date.now() : Date.now(),
      });
    }

    return {
      messages: out,
      ...(nextHistoryId ? { nextHistoryId } : {}),
    };
  }

  /**
   * Sync recent inbox messages from Microsoft Graph `/v1.0/me/mailFolders/inbox/messages`.
   */
  async syncMicrosoftGraph(accountId: string, limit = 20): Promise<GmailDeltaSyncResult['messages']> {
    const token = await this.resolveFreshAccessToken(accountId);
    const resp = await this.fetchImpl(
      `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$top=${Math.min(25, Math.max(1, limit))}&$select=id,conversationId,internetMessageId,subject,bodyPreview,from,toRecipients,receivedDateTime`,
      { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) },
    );
    if (!resp.ok) throw new Error(`Microsoft Graph inbox sync failed: HTTP ${resp.status}`);
    const data = (await readBoundedJsonStrict(resp, 512 * 1024, 'Microsoft Graph inbox')) as {
      value?: Array<{
        id?: string;
        conversationId?: string;
        internetMessageId?: string;
        subject?: string;
        bodyPreview?: string;
        receivedDateTime?: string;
        from?: { emailAddress?: { address?: string } };
        toRecipients?: Array<{ emailAddress?: { address?: string } }>;
      }>;
    };
    return (data.value ?? []).filter((m) => Boolean(m.id)).map((m) => ({
      externalId: `msgraph:${accountId}:${m.id!}`,
      ...(m.conversationId ? { threadId: m.conversationId } : {}),
      ...(m.internetMessageId ? { messageId: m.internetMessageId } : {}),
      fromAddr: m.from?.emailAddress?.address ?? 'unknown@outlook.com',
      toAddr: m.toRecipients?.[0]?.emailAddress?.address ?? 'me@outlook.com',
      subject: m.subject ?? '(no subject)',
      body: m.bodyPreview ?? '',
      receivedAt: m.receivedDateTime ? Date.parse(m.receivedDateTime) || Date.now() : Date.now(),
    }));
  }
}
