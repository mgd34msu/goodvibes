import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { ExposureTracker } from '@goodvibes/policy-jev';
import { redactLocalText } from '@goodvibes/redaction';

export type EmailFolder = 'inbox' | 'sent' | 'drafts';

export interface EmailMessageRecord {
  readonly id: string;
  readonly folder: EmailFolder;
  readonly fromAddr: string;
  readonly toAddr: string;
  readonly subject: string;
  readonly body: string;
  readonly receivedAt: number;
  readonly relayMessageId?: string | undefined;
}

export type EmailSenderFn = (msg: { readonly to: string; readonly subject: string; readonly body: string }) => Promise<{ readonly messageId: string }>;

const VALID_FOLDERS = new Set<EmailFolder>(['inbox', 'sent', 'drafts']);
const SINGLE_EMAIL_RE = /^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+\.[^\s@<>(),;:"\\]+$/;

function assertNoHeaderInjection(value: string, label: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Invalid control character in email ${label}`);
  }
  return value.trim();
}

export class EmailService {
  constructor(
    private readonly db: Database,
    private readonly exposure?: ExposureTracker,
    private readonly sender?: EmailSenderFn,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_emails (
        id TEXT PRIMARY KEY,
        folder TEXT NOT NULL,
        from_addr TEXT NOT NULL,
        to_addr TEXT NOT NULL,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        received_at INTEGER NOT NULL
      );
    `);
  }

  ingestInbound(input: {
    readonly fromAddr: string;
    readonly toAddr: string;
    readonly subject: string;
    readonly body: string;
    readonly receivedAt?: number | undefined;
  }): EmailMessageRecord {
    const id = `mail_${randomUUID().slice(0, 10)}`;
    const fromAddr = redactLocalText(assertNoHeaderInjection(input.fromAddr, 'fromAddr'));
    const toAddr = redactLocalText(assertNoHeaderInjection(input.toAddr, 'toAddr'));
    const subject = redactLocalText(assertNoHeaderInjection(input.subject, 'subject'));
    const body = redactLocalText(input.body);
    const receivedAt = input.receivedAt ?? Date.now();
    this.db.query(
      'INSERT INTO mod_emails (id, folder, from_addr, to_addr, subject, body, received_at) VALUES (?, \'inbox\', ?, ?, ?, ?, ?)',
    ).run(id, fromAddr, toAddr, subject, body, receivedAt);
    return { id, folder: 'inbox', fromAddr, toAddr, subject, body, receivedAt };
  }

  /** Listing inbox messages records external exposure for the calling session. */
  list(folder?: EmailFolder, limit = 50, sessionId?: string): EmailMessageRecord[] {
    if (folder !== undefined && !VALID_FOLDERS.has(folder)) {
      throw new Error(`Invalid email folder: "${String(folder)}"`);
    }
    const clampedLimit = Math.max(1, Math.min(200, Math.floor(Number.isFinite(limit) ? limit : 50)));
    const rows = this.db.query<
      { id: string; folder: string; from_addr: string; to_addr: string; subject: string; body: string; received_at: number },
      [string | null, string | null, number]
    >('SELECT * FROM mod_emails WHERE (? IS NULL OR folder = ?) ORDER BY received_at DESC LIMIT ?')
      .all(folder ?? null, folder ?? null, clampedLimit);
    return rows.map((r) => {
      if (sessionId && r.folder === 'inbox') {
        this.exposure?.record(sessionId, 'email', r.from_addr);
      }
      return {
        id: r.id,
        folder: r.folder as EmailFolder,
        fromAddr: r.from_addr,
        toAddr: r.to_addr,
        subject: r.subject,
        body: r.body,
        receivedAt: r.received_at,
      };
    });
  }

  /** Reading an inbound email marks the reading session as externally exposed (prompt-injection defense). */
  read(id: string, sessionId?: string): EmailMessageRecord {
    const r = this.db.query<
      { id: string; folder: string; from_addr: string; to_addr: string; subject: string; body: string; received_at: number },
      [string]
    >('SELECT * FROM mod_emails WHERE id = ?').get(id);
    if (!r) throw new Error(`Email not found: ${id}`);
    if (sessionId && r.folder === 'inbox') {
      this.exposure?.record(sessionId, 'email', r.from_addr);
    }
    return {
      id: r.id,
      folder: r.folder as EmailFolder,
      fromAddr: r.from_addr,
      toAddr: r.to_addr,
      subject: r.subject,
      body: r.body,
      receivedAt: r.received_at,
    };
  }

  async send(input: { readonly to: string; readonly subject: string; readonly body: string; readonly fromAddr?: string | undefined }): Promise<EmailMessageRecord> {
    const rawTo = assertNoHeaderInjection(input.to, 'to');
    if (!SINGLE_EMAIL_RE.test(rawTo)) {
      throw new Error(`Invalid recipient email: "${redactLocalText(rawTo)}"`);
    }
    const rawFrom = input.fromAddr !== undefined ? assertNoHeaderInjection(input.fromAddr, 'fromAddr') : 'operator@local';
    const rawSubject = assertNoHeaderInjection(input.subject, 'subject');
    if (!rawSubject) throw new Error('Email subject cannot be empty');

    const safeTo = redactLocalText(rawTo);
    const safeFrom = redactLocalText(rawFrom || 'operator@local');
    const safeSubject = redactLocalText(rawSubject);
    const safeBody = redactLocalText(input.body);

    const result = this.sender
      ? await this.sender({ to: safeTo, subject: safeSubject, body: safeBody })
      : undefined;

    // Use a collision-safe DB row ID even if an external relay returns a non-unique messageId
    const rowId = `sent_${randomUUID().slice(0, 10)}`;
    const receivedAt = Date.now();
    this.db.query(
      'INSERT INTO mod_emails (id, folder, from_addr, to_addr, subject, body, received_at) VALUES (?, \'sent\', ?, ?, ?, ?, ?)',
    ).run(rowId, safeFrom, safeTo, safeSubject, safeBody, receivedAt);
    return {
      id: rowId,
      folder: 'sent',
      fromAddr: safeFrom,
      toAddr: safeTo,
      subject: safeSubject,
      body: safeBody,
      receivedAt,
      ...(result?.messageId ? { relayMessageId: redactLocalText(result.messageId) } : {}),
    };
  }
}

export function createEmailModule(db: Database, exposure?: ExposureTracker, sender?: EmailSenderFn): GoodVibesModule {
  let service: EmailService | null = null;
  const getService = (): EmailService => {
    if (!service) service = new EmailService(db, exposure, sender);
    return service;
  };
  return defineModule({
    manifest: {
      id: 'mod-email',
      name: 'Email (IMAP/SMTP)',
      version: '4.0.0-alpha.1',
      kind: 'channel',
      description: 'Read, search, and send email with automatic inbound exposure tainting and card/secret redaction',
      capabilities: ['email.ingest', 'email.list', 'email.read', 'email.send'],
    },
    setup(ctx) {
      getService();
      ctx.registerRpc({
        method: 'email.ingest',
        riskClass: 'write',
        description: 'Ingest an inbound email message into the inbox',
        inputSchema: z.object({
          fromAddr: z.string().trim().min(1),
          toAddr: z.string().trim().min(1),
          subject: z.string().trim().min(1),
          body: z.string(),
        }),
        handler: async (p) => getService().ingestInbound(p),
      });
      ctx.registerRpc({
        method: 'email.list',
        riskClass: 'read',
        description: 'List email messages by folder (taints session on inbox exposure)',
        inputSchema: z.object({
          folder: z.enum(['inbox', 'sent', 'drafts']).optional(),
          limit: z.number().int().positive().max(200).optional(),
          sessionId: z.string().optional(),
        }).optional(),
        handler: async (p) => ({ messages: getService().list(p?.folder, p?.limit ?? 50, p?.sessionId) }),
      });
      ctx.registerRpc({
        method: 'email.read',
        riskClass: 'read',
        description: 'Read a single email (taints reading session on inbound mail)',
        inputSchema: z.object({ id: z.string().min(1), sessionId: z.string().optional() }),
        handler: async (p) => getService().read(p.id, p.sessionId),
      });
      ctx.registerRpc({
        method: 'email.send',
        riskClass: 'network',
        description: 'Send an outbound email',
        inputSchema: z.object({ to: z.string().trim().min(3), subject: z.string().trim().min(1), body: z.string(), fromAddr: z.string().optional() }),
        handler: async (p) => getService().send(p),
      });
      ctx.registerTool?.({
        name: 'email_list',
        description: 'List emails in inbox, sent, or drafts (taints session on inbound mail).',
        riskClass: 'read',
        inputSchema: z.object({ folder: z.enum(['inbox', 'sent', 'drafts']).optional(), limit: z.number().int().min(1).max(50).optional() }),
        activityLabel: (i) => `Listing ${(i as { folder?: string }).folder ?? 'all'} emails`,
        execute: async (i, tctx) => {
          const p = i as { folder?: 'inbox' | 'sent' | 'drafts'; limit?: number };
          const msgs = getService().list(p.folder, p.limit ?? 20, tctx.sessionId);
          return { output: msgs.map((m) => `- [${m.id}] ${m.fromAddr}: ${m.subject}`).join('\n') || '(no emails)', detail: `${msgs.length} emails` };
        },
      });
      ctx.registerTool?.({
        name: 'email_send',
        description: 'Send an outbound email message.',
        riskClass: 'network',
        inputSchema: z.object({ to: z.string().min(3), subject: z.string().min(1), body: z.string() }),
        activityLabel: (i) => `Sending email to ${(i as { to?: string }).to ?? ''}`,
        execute: async (i) => {
          const sent = await getService().send(i as { to: string; subject: string; body: string });
          return { output: `Sent email ${sent.id} to ${sent.toAddr}`, detail: sent.id };
        },
      });
    },
  });
}
