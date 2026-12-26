import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import {
  defineModule, fileSizeText, firstChars, MAIL_IS_INCOMPLETE, mailTextWithFiles, PDF_QUESTION, textPiece, type FoundFile, type GoodVibesModule, type OpenedFile,
} from '@goodvibes/contracts';
import type { ExposureTracker } from '@goodvibes/policy';
import type {
  EmailAccountCredentials,
  EmailAccountProvider,
  EmailAccountRecord,
} from './accounts.ts';
import type { NamedFile } from './added-files.ts';
import { attachmentView } from './attachment-view.ts';
import { FileOpenings, OF_AN_OPENING } from './file-openings.ts';
import {
  EMAIL_FOLDERS,
  normalizeEmailSessionId,
  type EmailFolder,
  type EmailSenderFn,
  type EmailTransportOptions,
} from './headers-and-attachments.ts';
import { MailEndUnknownError } from './mail-handover.ts';
import { EmailService } from './service.ts';

/** So much of a mail goes into one answer. The middle of a longer answer is left out of what a model gets. */
const MAIL_PIECE_CHARS = 192 * 1024;

/** The files of an email that is written. */
const CHANGED_FILES = {
  /** Added with `email.files.add` before, or files of any email. The names are for what is said of one that is not here any more. */
  files: z.array(z.object({ id: z.string().min(1), name: z.string() })).optional(),
  /** The ids of files of the draft that are not to go with it any more. */
  takenOff: z.array(z.string().min(1)).optional(),
};

const MAIL_FILE_ID = /^att_[\w-]+$/;

/** As in "2026-12-25 19:14". */
const mailDate = (at: number): string => new Date(at).toLocaleString('sv-SE', { dateStyle: 'short', timeStyle: 'short' });

export function createEmailModule(
  db: Database,
  exposure?: ExposureTracker,
  sender?: EmailSenderFn,
  transport?: EmailTransportOptions,
): GoodVibesModule {
  let service: EmailService | null = null;
  let disposed = true;
  const getService = (): EmailService => {
    if (disposed) throw new Error('mod-email module has been disposed');
    if (!service) service = new EmailService(db, exposure, sender, transport);
    return service;
  };
  const fileInMail = (id: string): FoundFile | undefined => (MAIL_FILE_ID.test(id) ? getService().fileInMail(id) : undefined);
  const tellAccounts = (): void => transport?.onAccounts?.(getService().accounts.listAccounts());
  const openings = new FileOpenings(transport?.device ?? (() => 'owner'), (id, others) => getService().filesOfSameMail(id, others));
  return defineModule({
    manifest: {
      id: 'mod-email',
      name: 'Email (IMAP/SMTP/Gmail)',
      version: '4.4.0',
      kind: 'channel',
      description: 'Read, sync (IMAP/Gmail), and send (SMTP TLS/STARTTLS/Gmail) email with inbound exposure tainting',
      capabilities: [
        'email.ingest', 'email.sync', 'email.list', 'email.older', 'email.read', 'email.send', 'email.files.add',
        'email.thread.get', 'email.drafts.save', 'email.drafts.sync', 'email.drafts.delete', 'email.drafts.gone',
        'email.attachments.list', 'email.attachments.get', 'email.attachments.pdf', 'email.attachments.picture', 'email.attachments.close',
        'email.accounts.register', 'email.accounts.list', 'email.accounts.remove', 'email.accounts.sync',
        'email.expectations.add', 'email.expectations.list', 'email.expectations.remove', 'email.diagnoseRefusal', 'email.styleProfile',
      ],
    },
    setup(ctx) {
      const storageNs = ctx.getStorageNamespace?.();
      storageNs?.registerOwnedTables([
        'mod_emails',
        'mod_emails_fts',
        'mod_email_attachments',
        'mod_email_file_pieces',
        'mod_email_accounts',
        'mod_email_former_accounts',
        'mod_email_cursors',
        'mod_email_walks',
        'mod_email_gone_drafts',
        'mod_email_expectations',
      ]);
      disposed = false;
      tellAccounts();
      transport?.onOpenings?.(openings);
      const assertOwnerSession = (method: string, sessionId?: string): string | undefined => {
        if (sessionId !== undefined && sessionId.trim().length === 0) {
          throw new Error(`Refused ${method}: sessionId cannot be empty or whitespace-only.`);
        }
        const normalized = normalizeEmailSessionId(sessionId);
        const callerSessionId = normalizeEmailSessionId(transport?.resolveCallerSessionId?.());
        if (callerSessionId !== undefined && normalized !== undefined && normalized !== callerSessionId) {
          throw new Error(
            `Refused ${method}: sessionId "${normalized}" does not match caller session "${callerSessionId}".`,
          );
        }
        const effectiveSessionId = normalized ?? callerSessionId;
        // Fail closed: ALWAYS invoke isNonOwnerSession even when sessionId is omitted.
        if (transport?.isNonOwnerSession?.(effectiveSessionId ?? '')) {
          throw new Error(
            `Refused ${method}: non-owner / peer-exposed session${effectiveSessionId ? ` "${effectiveSessionId}"` : ''} cannot access private owner email.`,
          );
        }
        if (effectiveSessionId && getService().hasSessionVerifier() && !getService().isVerifiedSession(effectiveSessionId)) {
          throw new Error(`Refused ${method}: unknown or closed sessionId "${effectiveSessionId}".`);
        }
        return effectiveSessionId;
      };
      /** The session a tool runs in, or why it does not run there. */
      const toolSession = (
        tool: string,
        toolCtx: { readonly sessionId?: string } | undefined,
        what = 'read private owner data',
      ): { readonly sessionId?: string | undefined; readonly refused?: { readonly output: string; readonly isError: true } } => {
        const refused = (why: string) => ({ refused: { output: `Refused ${tool}: ${why}`, isError: true as const } });
        const toolSessionId = normalizeEmailSessionId(toolCtx?.sessionId);
        const callerSessionId = normalizeEmailSessionId(transport?.resolveCallerSessionId?.());
        if (callerSessionId !== undefined && toolSessionId !== undefined && toolSessionId !== callerSessionId) {
          return refused(`sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`);
        }
        const sessionId = toolSessionId ?? callerSessionId;
        if (transport?.isNonOwnerSession?.(sessionId ?? '')) return refused(`non-owner / peer-exposed session cannot ${what}.`);
        if (sessionId && getService().hasSessionVerifier() && !getService().isVerifiedSession(sessionId)) {
          return refused(`unknown or closed sessionId "${sessionId}".`);
        }
        return { sessionId };
      };
      ctx.registerRpc({
        method: 'email.ingest',
        riskClass: 'admin',
        description: 'Ingest an inbound email message into the inbox',
        inputSchema: z.object({
          fromAddr: z.string().trim().min(1),
          toAddr: z.string().trim().min(1),
          subject: z.string().trim().min(1),
          body: z.string(),
        }),
        handler: async (p) => {
          assertOwnerSession('email.ingest');
          return getService().ingestInbound(p);
        },
      });
      ctx.registerRpc({
        method: 'email.sync',
        riskClass: 'admin',
        description: 'Fetch new mail for every connected email account and for the mailbox set up in the settings',
        inputSchema: z.object({ limit: z.number().int().min(1).max(25).optional() }).optional(),
        handler: async (p, call) => {
          assertOwnerSession('email.sync');
          return getService().syncAll(p?.limit ?? 10, call?.signal);
        },
      });
      ctx.registerRpc({
        method: 'email.list',
        riskClass: 'admin',
        description: 'List one page of the emails of a folder, the newest first, and how many there are in all (taints session on exposure to received mail). query: only those that hold every word of it in the sender, recipient, subject, file names or text; previewChars gives only the start of each text. missing tells which older ones are still only on the mail server; email.older fetches them',
        inputSchema: z.object({
          folder: z.enum(EMAIL_FOLDERS).optional(),
          query: z.string().max(2_000).optional(),
          limit: z.number().int().positive().max(1_000).optional(),
          offset: z.number().int().nonnegative().optional(),
          previewChars: z.number().int().nonnegative().optional(),
          sessionId: z.string().trim().min(1).optional(),
        }).optional(),
        handler: async (p) => {
          const sessionId = assertOwnerSession('email.list', p?.sessionId);
          return { ...getService().page({ ...p, limit: p?.limit ?? 50, sessionId }), missing: getService().older.missingIn({ ...p }) };
        },
      });
      ctx.registerRpc({
        method: 'email.older',
        riskClass: 'admin',
        description: 'Fetch the next older emails of a folder, or with query those that hold its words, from their mail server, up to 25 of a mailbox. Read email.list again afterwards. retry also asks the mailboxes that did not answer before',
        inputSchema: z.object({
          folder: z.enum(EMAIL_FOLDERS).optional(),
          query: z.string().max(2_000).optional(),
          retry: z.boolean().optional(),
        }).optional(),
        handler: async (p, call) => {
          assertOwnerSession('email.older');
          return { fetched: await getService().older.fetchNext({ ...p }, { retry: p?.retry, signal: call?.signal }) };
        },
      });
      ctx.registerRpc({
        method: 'email.read',
        riskClass: 'admin',
        description: 'Read a single email (taints reading session on inbound mail); with complete, what its mail server has not sent yet is asked for first',
        inputSchema: z.object({ id: z.string().min(1), complete: z.boolean().optional(), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p, call) => {
          const sessionId = assertOwnerSession('email.read', p.sessionId);
          if (p.complete) await getService().completeMail(p.id, call?.signal);
          return getService().read(p.id, sessionId);
        },
      });
      ctx.registerRpc({
        method: 'email.send',
        riskClass: 'admin',
        description: 'Send an outbound email via SMTP/Gmail/relay (supports threading & attachments) and store in Sent folder. With stillIn the draft it was sent from is still being deleted there; email.drafts.gone waits for it',
        inputSchema: z.object({
          to: z.string().trim().min(1),
          subject: z.string().trim().min(1),
          body: z.string(),
          fromAddr: z.string().trim().optional(),
          accountId: z.string().trim().min(1).optional(),
          repliesTo: z.string().trim().min(1).optional(),
          inReplyTo: z.string().trim().optional(),
          references: z.array(z.string()).optional(),
          attachments: z.array(z.object({
            filename: z.string().trim().min(1).max(255),
            contentType: z.string().trim().min(1).max(128),
            contentBase64: z.string().min(1),
          })).optional(),
          ...CHANGED_FILES,
          draftId: z.string().trim().min(1).optional(),
        }),
        handler: async (p, call) => {
          assertOwnerSession('email.send');
          return getService().send(p, { signal: call?.signal, onLastStep: call?.goesThrough });
        },
      });
      ctx.registerRpc({
        method: 'email.files.add',
        riskClass: 'admin',
        description: 'Add one piece of a file that is to go with an email, however large it is; email.send and email.drafts.save then name it in files. The answer says from where the next piece goes on. A file that no email takes is deleted after 30 days',
        inputSchema: z.object({
          /** Made up by the caller, and the same for all pieces of the file. */
          fileId: z.string().regex(/^att_[\w-]{8,64}$/),
          name: z.string().trim().min(1).max(512),
          sizeBytes: z.number().int().nonnegative(),
          offset: z.number().int().nonnegative(),
          /** Left out, what came of the file is deleted: it is not to go with an email after all. */
          dataBase64: z.string().optional(),
          /** The account the email is to go out from. A file larger than its mail service takes is refused at once. */
          accountId: z.string().trim().min(1).optional(),
        }),
        handler: async ({ dataBase64, accountId, ...piece }) => {
          assertOwnerSession('email.files.add');
          const svc = getService();
          if (dataBase64 !== undefined) return svc.addFilePiece({ ...piece, bytes: Buffer.from(dataBase64, 'base64') }, accountId);
          svc.addedFiles.drop([piece.fileId]);
          return { received: 0, isWhole: false };
        },
      });
      ctx.registerTool?.({
        name: 'email_list',
        description: 'List emails in inbox, sent, drafts, or archive (received Gmail mail that is not in its inbox), or with query those that hold all its words, newest first; offset goes on after those already seen, and older ones come from the mail server. Reading received mail marks session externally exposed.',
        riskClass: 'read',
        inputSchema: z.object({
          folder: z.enum(EMAIL_FOLDERS).optional(),
          query: z.string().max(2_000).optional().describe('Words from the addresses, subject, file names or text'),
          limit: z.number().int().min(1).max(50).optional(),
          offset: z.number().int().nonnegative().optional(),
        }),
        activityLabel: (input) => {
          const { folder, query } = input as { folder?: string; query?: string };
          return query ? `Searching ${folder ?? 'all'} emails for "${firstChars(query, 120)}"` : `Listing ${folder ?? 'all'} emails`;
        },
        execute: async (input, toolCtx) => {
          const { sessionId, refused } = toolSession('email_list', toolCtx);
          if (refused) return refused;
          const { offset = 0, limit = 20, ...wanted } = input as { folder?: EmailFolder; query?: string; limit?: number; offset?: number };
          const { messages, total, hasOlder, problems } = await getService().wholePage({ ...wanted, offset, limit, previewChars: 0, sessionId }, toolCtx?.signal);
          const notAsked = problems.map(({ mailbox, error }) => (
            `${wanted.query?.trim() ? `${mailbox} could not be searched on its mail server` : `Older emails of ${mailbox} could not be fetched`}: ${error}.`
          ));
          if (messages.length === 0) {
            return {
              output: [total > 0 ? `No more emails, there are ${total}.` : wanted.query?.trim() ? 'No email holds all these words.' : '(no messages)', ...notAsked].join('\n'),
              detail: '0 emails',
            };
          }
          const next = offset + messages.length;
          const goOn = next < total || hasOlder ? ` The next ones: offset ${next}.` : '';
          return {
            output: [
              `Emails ${offset + 1}-${next} of ${hasOlder ? `${total} fetched so far, older ones are on the mail server` : total}, newest first.${goOn} Times are in ${Intl.DateTimeFormat().resolvedOptions().timeZone}.`,
              ...notAsked,
              ...messages.map((m) => {
                const names = m.attachments?.map((a) => a.filename).join(', ');
                const isOwn = m.folder === 'sent' || m.folder === 'drafts';
                return `[${m.id}] (${m.folder}) ${mailDate(m.receivedAt)} | From: ${m.fromAddr}${isOwn ? ` | To: ${m.toAddr}` : ''}${m.replyTo ? ` | Reply to: ${m.replyTo}` : ''} | Subject: ${m.subject}${names ? ` | Attachments: ${names}` : ''}`;
              }),
            ].join('\n'),
            detail: hasOlder ? `${offset + 1}-${next} of ${total}+ emails` : messages.length === total ? `${total} emails` : `${offset + 1}-${next} of ${total} emails`,
          };
        },
      });
      ctx.registerTool?.({
        name: 'email_read',
        description: 'Read the full body of an email by ID (marks session exposed for inbound mail).',
        riskClass: 'read',
        inputSchema: z.object({
          id: z.string().min(1),
          offset: z.number().int().nonnegative().optional().describe('Where to go on in a long text'),
        }),
        activityLabel: (input) => `Reading email ${(input as { id?: string }).id ?? ''}`,
        execute: async (input, toolCtx) => {
          const { sessionId, refused } = toolSession('email_read', toolCtx);
          if (refused) return refused;
          const svc = getService();
          const p = input as { id: string; offset?: number };
          if (!p.offset) await svc.completeMail(p.id, toolCtx?.signal);
          const m = svc.read(p.id, sessionId);
          const account = svc.accountOf(m);
          const head = [
            `From: ${m.fromAddr}`,
            `To: ${m.toAddr}`,
            ...(m.replyTo ? [`Reply to: ${m.replyTo}`] : []),
            ...(account ? [`Account: ${account}`] : []),
            `Date: ${mailDate(m.receivedAt)} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`,
            `Subject: ${m.subject}`,
            ...(m.isIncomplete ? [MAIL_IS_INCOMPLETE] : []),
            ...(m.attachments ? ['Attachments:'] : []),
            ...(m.attachments ?? []).map((a) => (a.link
              ? `- ${a.filename} (not in the mail but kept online: ${a.link})`
              : `- [${a.id}] ${a.filename} (${a.contentType}, ${fileSizeText(a.sizeBytes)})`)),
          ];
          return { output: `${head.join('\n')}\n\n${textPiece(mailTextWithFiles(m.body, m.attachments ?? []), p.offset ?? 0, MAIL_PIECE_CHARS)}`, detail: m.subject };
        },
      });
      ctx.registerTool?.({
        name: 'email_open_attachment',
        description: 'Look at a file attached to an email: the text of a document, or the picture or PDF itself. Takes the ID that email_read lists (marks session exposed).',
        riskClass: 'read',
        inputSchema: z.object({
          id: z.string().min(1).describe('ID of the attachment'),
          offset: z.number().int().nonnegative().optional().describe('Where to go on in a long text'),
        }),
        activityLabel: () => 'Opening an email attachment',
        execute: async (input, toolCtx) => {
          const { sessionId, refused } = toolSession('email_open_attachment', toolCtx);
          if (refused) return refused;
          const { id, offset = 0 } = input as { id: string; offset?: number };
          const file = await getService().openAttachment(id, sessionId, toolCtx?.signal);
          return { ...(await attachmentView(file, offset, transport?.officeText, toolCtx?.signal)), detail: file.filename };
        },
      });
      ctx.registerTool?.({
        name: 'email_save_attachment',
        description: 'Save a file attached to an email as a new file in the project. Takes the ID that email_read lists (marks session exposed).',
        riskClass: 'write',
        writesPath: true,
        inputSchema: z.object({
          id: z.string().min(1).describe('ID of the attachment'),
          path: z.string().min(1).describe('File path inside workspace; nothing may be there yet'),
        }),
        activityLabel: (input) => `Saving an email attachment as ${(input as { path?: string }).path ?? ''}`,
        execute: async (input, toolCtx) => {
          const { sessionId, refused } = toolSession('email_save_attachment', toolCtx);
          if (refused) return refused;
          if (!toolCtx?.saveFile) return { output: 'Files cannot be saved from here.', isError: true };
          const { id, path } = input as { id: string; path: string };
          const { filename, bytes } = await getService().openAttachment(id, sessionId, toolCtx.signal);
          const saved = toolCtx.saveFile(path, bytes);
          return saved.ok
            ? { output: `Saved ${filename} (${fileSizeText(bytes.length)}) as ${path}`, detail: path }
            : { output: saved.error, isError: true };
        },
      });
      ctx.registerTool?.({
        name: 'email_send',
        description: 'Send an outbound email message through a connected email account.',
        riskClass: 'network',
        inputSchema: z.object({
          to: z.string().min(1)
            .describe('Address, or several with commas between them. An answer goes to all of what the mail has as "Reply to", and to its sender only where it has none.'),
          subject: z.string().min(1),
          body: z.string(),
          from: z.string().min(1).optional()
            .describe('Address or label of the connected account to send from. Needed when several are connected; answer a mail from the account it came to.'),
          repliesTo: z.string().min(1).optional()
            .describe('When this answers a mail: the ID of that mail from email_list, so that both stay in one conversation.'),
          files: z.array(z.string().min(1)).optional()
            .describe('Files to attach: paths in the project, "attachment:<id>/<name>" as a message of this conversation names a file, or IDs of attachments from email_read to pass those on.'),
        }),
        activityLabel: (input, findFile) => {
          const { to = '', from, files = [] } = input as { to?: string; from?: string; files?: readonly string[] };
          const named = [...new Set(files)].map((path) => {
            const file = fileInMail(path) ?? findFile(path);
            return file ? `${file.name} (${fileSizeText(file.sizeBytes)})` : path;
          });
          return `Sending email to ${to}${from ? ` from ${from}` : ''}${named.length > 0 ? ` with ${named.join(', ')}` : ''}`;
        },
        execute: async (input, toolCtx) => {
          const { refused } = toolSession('email_send', toolCtx, 'send email on behalf of the owner');
          if (refused) return refused;
          const svc = getService();
          const { from, files: paths = [], ...mail } = input as {
            to: string; subject: string; body: string; from?: string; repliesTo?: string; files?: readonly string[];
          };
          const accountId = from ? await svc.senderNamed(from) : undefined;
          const files: Array<NamedFile | OpenedFile> = [];
          try {
            for (const path of new Set(paths)) {
              const known = fileInMail(path);
              if (known) {
                files.push({ id: path, name: known.name });
                continue;
              }
              const file = await toolCtx?.openFile?.(path) ?? { error: 'Files cannot be sent from here.' };
              if ('error' in file) return { output: MAIL_FILE_ID.test(path) ? `No email has an attachment with the ID ${path}.` : file.error, isError: true };
              files.push(file);
            }
            const sent = await svc.send({ ...mail, files, ...(accountId ? { accountId } : {}) }, { signal: toolCtx?.signal });
            const withFiles = files.length === 0 ? '' : ` with ${files.length} ${files.length === 1 ? 'file' : 'files'}`;
            return { output: `Sent email ${sent.id} from ${sent.fromAddr} to ${sent.toAddr} (subject: ${sent.subject})${withFiles}`, detail: sent.toAddr };
          } catch (err) {
            if (!(err instanceof MailEndUnknownError)) throw err;
            return { output: err.message, detail: mail.to };
          } finally {
            for (const file of files) if ('close' in file) file.close();
          }
        },
      });
      ctx.registerRpc({
        method: 'email.thread.get',
        riskClass: 'admin',
        description: 'Read all messages in an email thread ordered chronologically',
        inputSchema: z.object({ threadId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const sessionId = assertOwnerSession('email.thread.get', p.sessionId);
          return { messages: getService().getThread(p.threadId, sessionId) };
        },
      });
      ctx.registerRpc({
        method: 'email.drafts.save',
        riskClass: 'admin',
        description: 'Create or update a local email draft (and sync to IMAP \\Drafts when an IMAP accountId is configured)',
        inputSchema: z.object({
          id: z.string().optional(),
          // Whoever keeps a draft may not know yet who it goes to
          toAddr: z.string(),
          subject: z.string(),
          body: z.string(),
          fromAddr: z.string().optional(),
          repliesTo: z.string().trim().min(1).optional(),
          inReplyTo: z.string().optional(),
          references: z.string().optional(),
          accountId: z.string().optional(),
          ...CHANGED_FILES,
          syncRemote: z.boolean().optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('email.drafts.save');
          return getService().saveDraftAndSync(p);
        },
      });
      ctx.registerRpc({
        method: 'email.drafts.sync',
        riskClass: 'admin',
        description: 'Sync a local email draft to the remote IMAP \\Drafts folder via APPEND',
        inputSchema: z.object({
          draftId: z.string().min(1),
          accountId: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('email.drafts.sync');
          return getService().syncDraftToImap(p.draftId, p.accountId);
        },
      });
      ctx.registerRpc({
        method: 'email.drafts.delete',
        riskClass: 'admin',
        description: 'Delete an email draft, in Gmail as well when it came from there (stillIn says when that failed; it is tried again with the next syncs)',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          assertOwnerSession('email.drafts.delete');
          return getService().discardDraft(p.id);
        },
      });
      ctx.registerRpc({
        method: 'email.drafts.gone',
        riskClass: 'admin',
        description: 'Wait until Gmail was asked to delete a draft that was sent or deleted here; stillIn says when it still has it',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          assertOwnerSession('email.drafts.gone');
          return getService().leftOfDraft(p.id);
        },
      });
      ctx.registerRpc({
        method: 'email.attachments.list',
        riskClass: 'admin',
        description: 'List attachments associated with an email (records untrusted exposure for inbound emails)',
        inputSchema: z.object({ emailId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const sessionId = assertOwnerSession('email.attachments.list', p.sessionId);
          return { attachments: getService().listEmailAttachments(p.emailId, sessionId) };
        },
      });
      ctx.registerRpc({
        method: 'email.attachments.get',
        riskClass: 'admin',
        description: 'Download an email attachment, from the mail account when it was received (records untrusted exposure); a very large one comes in pieces, go on with offset = nextOffset',
        inputSchema: z.object({
          attachmentId: z.string().min(1),
          offset: z.number().int().nonnegative().optional(),
          sessionId: z.string().trim().min(1).optional(),
          ...OF_AN_OPENING,
        }),
        handler: async (p, call) => {
          const sessionId = assertOwnerSession('email.attachments.get', p.sessionId);
          const piece = await getService().getAttachment(p.attachmentId, sessionId, p.offset, call?.signal);
          return { ...piece, ...openings.given(p, { next: piece.nextOffset }) };
        },
      });
      ctx.registerRpc({
        method: 'email.attachments.pdf',
        riskClass: 'admin',
        description: 'Say how large the pages of a PDF attached to an email are, or draw one of them, or fetch the words on some with their places',
        inputSchema: z.object({ attachmentId: z.string().min(1), ...PDF_QUESTION, ...OF_AN_OPENING }),
        handler: async (p) => {
          assertOwnerSession('email.attachments.pdf');
          return { ...await getService().aboutPdf(p.attachmentId, p), ...openings.given(p) };
        },
      });
      ctx.registerRpc({
        method: 'email.attachments.picture',
        riskClass: 'admin',
        description: 'Fetch one page of a picture attached to an email as PNG or JPEG, for clients that cannot show its kind',
        inputSchema: z.object({ attachmentId: z.string().min(1), page: z.number().int().positive().optional(), ...OF_AN_OPENING }),
        handler: async (p) => {
          assertOwnerSession('email.attachments.picture');
          return { ...await getService().pictureToShow(p.attachmentId, p.page ?? 1), ...openings.given(p) };
        },
      });
      ctx.registerRpc({
        method: 'email.attachments.close',
        riskClass: 'admin',
        description: 'End an opening of email attachments, by the name that came with its first answer: what is asked for next needs the passkey again where one is needed',
        inputSchema: z.object({ opening: z.string().min(1) }),
        handler: async (p) => {
          assertOwnerSession('email.attachments.close');
          return { closed: openings.close(p.opening) };
        },
      });
      ctx.registerRpc({
        method: 'email.accounts.register',
        riskClass: 'admin',
        description: 'Register an IMAP/SMTP, Gmail OAuth, or Microsoft Graph OAuth email account',
        inputSchema: z.object({
          id: z.string().optional(),
          label: z.string().min(1),
          provider: z.enum(['imap-smtp', 'gmail-oauth', 'msgraph-oauth']),
          emailAddress: z.string().min(1),
          imapHost: z.string().optional(),
          imapPort: z.number().int().min(1).max(65535).optional(),
          smtpHost: z.string().optional(),
          smtpPort: z.number().int().min(1).max(65535).optional(),
          tokenEndpoint: z.string().optional(),
          tenantId: z.string().optional(),
          credentials: z.object({
            username: z.string().optional(),
            password: z.string().optional(),
            accessToken: z.string().optional(),
            refreshToken: z.string().optional(),
            clientId: z.string().optional(),
            clientSecret: z.string().optional(),
            expiresAt: z.number().optional(),
          }).optional(),
        }),
        handler: async (p): Promise<EmailAccountRecord> => {
          assertOwnerSession('email.accounts.register');
          const account = getService().accounts.registerAccount({
            ...p,
            provider: p.provider as EmailAccountProvider,
            ...(p.credentials ? { credentials: p.credentials as EmailAccountCredentials } : {}),
          });
          tellAccounts();
          getService().mailboxConnected(account.id);
          getService().mailsChanged();
          return account;
        },
      });
      ctx.registerRpc({
        method: 'email.accounts.list',
        riskClass: 'admin',
        description: 'List the connected mailboxes, without their credentials. `problem` says why the last sync of one failed; `configuredSender` is the mailbox set up in the settings',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          assertOwnerSession('email.accounts.list');
          const service = getService();
          const withProblem = <T extends object>(mailbox: T, id: string): T & { readonly problem?: string } => {
            const problem = service.problemOf(id);
            return problem === undefined ? mailbox : { ...mailbox, problem };
          };
          const configuredSender = await service.configuredSender();
          return {
            accounts: service.accounts.listAccounts().map((account) => withProblem(account, account.id)),
            ...(configuredSender ? { configuredSender: withProblem(configuredSender, 'default') } : {}),
          };
        },
      });
      ctx.registerRpc({
        method: 'email.accounts.remove',
        riskClass: 'admin',
        description: 'Remove an email account and its encrypted credentials',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          assertOwnerSession('email.accounts.remove');
          const removed = getService().removeAccount(p.id);
          tellAccounts();
          getService().mailsChanged();
          return { removed };
        },
      });
      ctx.registerRpc({
        method: 'email.accounts.sync',
        riskClass: 'admin',
        description: 'Sync inbox delta for a registered multi-account email provider (Gmail historyId / MS Graph / IMAP)',
        inputSchema: z.object({ accountId: z.string().min(1), limit: z.number().int().min(1).max(50).optional() }),
        handler: async (p, call) => {
          assertOwnerSession('email.accounts.sync');
          return getService().syncAccount(p.accountId, p.limit ?? 20, call?.signal);
        },
      });
      ctx.registerRpc({
        method: 'email.expectations.add',
        riskClass: 'admin',
        description: 'Register an inbound email triage expectation (record-before-notice)',
        inputSchema: z.object({
          label: z.string().min(1),
          fromPattern: z.string().optional(),
          subjectPattern: z.string().optional(),
          ttlMs: z.number().int().positive().optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('email.expectations.add');
          const expectation = getService().supervisor.addExpectation(p);
          getService().mailsChanged();
          return expectation;
        },
      });
      ctx.registerRpc({
        method: 'email.expectations.list',
        riskClass: 'admin',
        description: 'List inbound email triage expectations',
        inputSchema: z.object({ includeMatched: z.boolean().optional() }).optional(),
        handler: async (p) => {
          assertOwnerSession('email.expectations.list');
          return { expectations: getService().supervisor.listExpectations(p?.includeMatched ?? false) };
        },
      });
      ctx.registerRpc({
        method: 'email.expectations.remove',
        riskClass: 'admin',
        description: 'Stop waiting for a mail, or take one that has arrived or did not come off the list',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async ({ id }) => {
          assertOwnerSession('email.expectations.remove');
          const removed = getService().supervisor.removeExpectation(id);
          if (removed) getService().mailsChanged();
          return { removed };
        },
      });
      ctx.registerRpc({
        method: 'email.diagnoseRefusal',
        riskClass: 'admin',
        description: 'Diagnose an IMAP/SMTP server refusal line',
        inputSchema: z.object({ responseLine: z.string().min(1) }),
        handler: async (p) => {
          assertOwnerSession('email.diagnoseRefusal');
          return getService().diagnoseImapRefusal(p.responseLine);
        },
      });
      ctx.registerRpc({
        method: 'email.styleProfile',
        riskClass: 'admin',
        description: 'Classify the owner preferred email reply register from recent sent messages',
        inputSchema: z.object({ sampleLimit: z.number().int().min(1).max(20).optional() }).optional(),
        handler: async (p) => {
          assertOwnerSession('email.styleProfile');
          return getService().classifyStyleProfile(p?.sampleLimit ?? 5);
        },
      });
    },
    dispose() {
      disposed = true;
      service?.dispose();
      service = null;
      openings.forget(() => true);
      transport?.onAccounts?.([]);
    },
  });
}
