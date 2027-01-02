/** What ties a reply to the mail it answers, so that both stay in one conversation everywhere. */
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { changedInSteps, doAtOnce } from '@goodvibes/sandbox';
import { findGmailMail, findOutlookMail, gmailMailUrl, OUTLOOK_MAILBOX, type MailApi } from './api-attachments.ts';
import { sameForAddress } from './mail-address.ts';
import { buildContainedUrl } from './pinned-transport.ts';

/** What a mail says about the conversation it belongs to, as its headers have it. */
export interface MailThread {
  readonly messageId?: string | undefined;
  readonly inReplyTo?: string | undefined;
  readonly references?: string | undefined;
  /** The conversation as the mail service knows it. */
  readonly threadId?: string | undefined;
}

/** How the number of a conversation begins that was made up here, where the mail service gave none. */
export const LOCAL_THREAD = 'thr_';

/** The conversation of the mails in one account that have this in common. */
export function localThread(accountId: string, inCommon: string): string {
  return `${LOCAL_THREAD}${createHash('sha256').update(`${accountId}:${inCommon}`).digest('base64url').slice(0, 12)}`;
}

/** The subject by which mails belong together that do not say which one they answer. Empty for a mail without one. */
export function bareSubject(subject: string): string {
  return subject.replace(/^(?:re|fwd?):\s*/i, '').replace('(no subject)', '').trim().toLowerCase();
}

/** The conversation of a mail whose service names none: that of the mail it answers, or else of those with its subject. */
export function threadOfMail(
  db: Database, accountId: string, { id, subject, inReplyTo }: { readonly id: string; readonly subject: string; readonly inReplyTo?: string | undefined },
): string {
  if (!inReplyTo) return localThread(accountId, bareSubject(subject) || id);
  return db.query<{ thread: string | null }, [string, string]>('SELECT thread_id AS thread FROM mod_emails WHERE message_id = ? AND account_id = ? LIMIT 1')
    .get(inReplyTo, accountId)?.thread ?? localThread(accountId, inReplyTo);
}

/** An older mail can come in after its answers, which then wait under its id. */
export function fetchAnswersInto(db: Database, thread: string, accountId: string, messageId: string): void {
  db.query('UPDATE mod_emails SET thread_id = ? WHERE thread_id = ? AND account_id = ?').run(thread, localThread(accountId, messageId), accountId);
}

function idsIn(header: string | undefined): readonly string[] {
  return header?.match(/<[^<>\s]+>/g) ?? [];
}

/** The headers of a reply, as RFC 5322 (3.6.4) makes them out of those of the answered mail. */
export function referenceTo(mail: MailThread): { readonly inReplyTo: string; readonly references: readonly string[] } | undefined {
  const id = idsIn(mail.messageId)[0] ?? mail.messageId?.trim();
  if (!id) return undefined;
  const listed = idsIn(mail.references);
  const answered = idsIn(mail.inReplyTo);
  const earlier = listed.length > 0 ? listed : answered.length === 1 ? answered : [];
  return { inReplyTo: id, references: [...earlier.filter((other) => other !== id), id] };
}

/** The clock of this computer may be so far away from that of the mail service. */
export const CLOCKS_APART_MS = 60 * 60_000;

function threadIn(headers: ReadonlyArray<{ readonly name?: string; readonly value?: string }> | null | undefined): MailThread {
  const value = (name: string): string | undefined => headers?.find((h) => h.name?.toLowerCase() === name)?.value?.trim() || undefined;
  return { messageId: value('message-id'), inReplyTo: value('in-reply-to'), references: value('references') };
}

/** Asks Gmail about a stored mail; undefined when it is gone. */
export async function askGmailForThread(
  api: MailApi,
  mail: { readonly receivedAt: number; readonly isSentFromHere: boolean; readonly isIt: (gmailId: string) => boolean },
): Promise<MailThread | undefined> {
  const { receivedAt, isSentFromHere, isIt } = mail;
  const id = await findGmailMail(api, isSentFromHere
    ? { until: receivedAt + CLOCKS_APART_MS, label: 'SENT', isIt }
    : { until: receivedAt, isIt });
  if (id === undefined) return undefined;
  const headers = ['Message-ID', 'In-Reply-To', 'References'].map((name) => `&metadataHeaders=${name}`).join('');
  const found = (await api.json(gmailMailUrl(id, `?format=metadata${headers}`))) as {
    readonly threadId?: string;
    readonly payload?: { readonly headers?: ReadonlyArray<{ readonly name?: string; readonly value?: string }> };
  } | undefined;
  return found && { ...threadIn(found.payload?.headers), threadId: found.threadId };
}

/** Asks Outlook about a mail it received, by its Message-ID; undefined when it is gone. */
export async function askOutlookForThread(api: MailApi, messageId: string): Promise<MailThread | undefined> {
  const id = await findOutlookMail(api, messageId);
  if (id === undefined) return undefined;
  const url = buildContainedUrl(`${OUTLOOK_MAILBOX}/messages/`, id, '?$select=internetMessageHeaders', 'Outlook messageId');
  const found = (await api.json(url)) as {
    readonly internetMessageHeaders?: ReadonlyArray<{ readonly name?: string; readonly value?: string }> | null;
  } | undefined;
  return found && threadIn(found.internetMessageHeaders);
}

/** The text of a mail as it is however its lines were broken on the way. */
export const inOneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** Who a mail goes to and what it says, by which it is known again where the mail service gave it a Message-ID of its own. */
export function* mailSaysInSteps(to: string, body: string): Generator<void, string> {
  const text = yield* changedInSteps(body, (piece) => piece.replace(/\s+/g, ' '));
  return `${(to.match(/[^\s<>,;"]+@[^\s<>,;"]+/g) ?? []).map(sameForAddress).sort().join(' ')}\n${text.trim()}`;
}

export const whatMailSays = (to: string, body: string): string => doAtOnce(mailSaysInSteps(to, body));

/**
 * The Message-ID a mail sent from here has got from Outlook, which does not tell it when it takes the mail. With `body`
 * only one that begins with the same text counts.
 */
export async function askOutlookForSentId(
  api: MailApi,
  mail: { readonly sentAt: number; readonly to: string; readonly subject: string; readonly body?: string | undefined },
): Promise<string | undefined> {
  const time = (at: number): string => new Date(at).toISOString().replace(/\.\d+Z$/, 'Z');
  const filter = `sentDateTime ge ${time(mail.sentAt - CLOCKS_APART_MS)} and sentDateTime le ${time(mail.sentAt + CLOCKS_APART_MS)}`;
  const listed = (await api.json(
    `${OUTLOOK_MAILBOX}/mailFolders/sentitems/messages?$filter=${encodeURIComponent(filter)}&$select=internetMessageId,subject,bodyPreview,toRecipients,sentDateTime&$top=100`,
  )) as {
    readonly value?: ReadonlyArray<{
      readonly internetMessageId?: string;
      readonly subject?: string | null;
      /** At most the first 255 characters of the text. */
      readonly bodyPreview?: string | null;
      readonly sentDateTime?: string;
      readonly toRecipients?: ReadonlyArray<{ readonly emailAddress?: { readonly address?: string } }>;
    }>;
  } | undefined;
  const away = (sent: { readonly sentDateTime?: string }): number => Math.abs(Date.parse(sent.sentDateTime ?? '') - mail.sentAt);
  const saysTheSame = (preview: string): boolean => {
    if (mail.body === undefined) return true;
    const [start, whole] = [inOneLine(preview), inOneLine(mail.body)];
    return preview.length < 255 ? start === whole : whole.startsWith(start);
  };
  return (listed?.value ?? [])
    .filter((sent) => sent.internetMessageId
      && sent.subject?.trim() === mail.subject.trim()
      && saysTheSame(sent.bodyPreview ?? '')
      && sent.toRecipients?.some((r) => sameForAddress(r.emailAddress?.address ?? '') === sameForAddress(mail.to)))
    .sort((a, b) => away(a) - away(b))[0]?.internetMessageId;
}
