/** Finds mails in Gmail and Outlook, what they have attached, and the files themselves. */
import { unrefTimer } from '@goodvibes/contracts';
import { readBoundedJsonStrict } from '@goodvibes/sandbox';
import type { GmailMessagePart } from './gmail.ts';
import { readMailContent, type MailPart, type WrittenText } from './mail-content.ts';
import { buildContainedUrl } from './pinned-transport.ts';
import { placedAttachments, receivedAttachment, type AttachmentPlace, type ReceivedAttachment } from './received-attachments.ts';

/** Asks a mail service for one URL, with the authorization of the account it is for. */
export type AccountRequest = (url: string, signal: AbortSignal) => Promise<Response>;

export interface MailApi {
  /** A short answer; undefined when there is nothing at this address. */
  readonly json: (url: string) => Promise<unknown>;
  /** An answer of any size. */
  readonly bytes: (url: string) => Promise<Buffer | undefined>;
}

const SHORT_ANSWER_MS = 15_000;
const SHORT_ANSWER_BYTES = 2 * 1024 * 1024;
/** A file may take as long as it needs; when nothing at all comes for this long, the connection counts as broken. */
const SILENCE_MS = 60_000;

export function mailApi(service: 'Gmail' | 'Outlook', request: AccountRequest, signal: AbortSignal): MailApi {
  const ask = async (url: string, within: AbortSignal): Promise<Response | undefined> => {
    const resp = await request(url, AbortSignal.any([within, signal]));
    if (resp.ok) return resp;
    await resp.body?.cancel().catch(() => {});
    if (resp.status === 404 || resp.status === 410) return undefined;
    throw new Error(`${service} did not send it: HTTP ${resp.status}`);
  };
  return {
    json: async (url) => {
      const resp = await ask(url, AbortSignal.timeout(SHORT_ANSWER_MS));
      return resp && readBoundedJsonStrict(resp, SHORT_ANSWER_BYTES, `${service} attachments`);
    },
    bytes: async (url) => {
      const silence = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const heard = (): void => {
        clearTimeout(timer);
        timer = setTimeout(() => silence.abort(new Error(`${service} stopped sending the file`)), SILENCE_MS);
        unrefTimer(timer);
      };
      heard();
      try {
        const resp = await ask(url, silence.signal);
        if (!resp) return undefined;
        const pieces: Uint8Array[] = [];
        const reader = resp.body?.getReader();
        for (let piece = await reader?.read(); piece && !piece.done; piece = await reader!.read()) {
          heard();
          pieces.push(piece.value);
        }
        return Buffer.concat(pieces);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

// --- Gmail ---

const GMAIL_MESSAGES = 'https://gmail.googleapis.com/gmail/v1/users/me/messages';
/** How deep parts of a mail are looked for in each other. */
const MAX_DEPTH = 12;
const PART_FIELDS = 'partId,mimeType,filename,headers,body(attachmentId,size)';

/** Everything about the parts of a mail but what is in them, as the answer that is asked for. */
function partFields(depth = MAX_DEPTH): string {
  return depth === 0 ? PART_FIELDS : `${PART_FIELDS},parts(${partFields(depth - 1)})`;
}

export function gmailMailUrl(gmailId: string, query: string): string {
  return buildContainedUrl(`${GMAIL_MESSAGES}/`, gmailId, query, 'Gmail messageId');
}

async function gmailParts(api: MailApi, gmailId: string, fields: string): Promise<GmailMessagePart | undefined> {
  const mail = (await api.json(gmailMailUrl(gmailId, `?format=full&fields=${encodeURIComponent(`payload(${fields})`)}`))) as
    { readonly payload?: GmailMessagePart } | undefined;
  return mail && (mail.payload ?? {});
}

/**
 * The id Gmail has a stored mail under, which the mail itself does not hold; `isIt` tells whether one is right.
 * Undefined when it is gone. The newest mails up to `until` are looked through: up to 4.3.0 a mail could be stored with
 * the time it was fetched at, when it was among the newest.
 */
export async function findGmailMail(
  api: MailApi,
  mail: { readonly until: number; readonly isIt: (gmailId: string) => boolean; readonly label?: 'SENT' },
): Promise<string | undefined> {
  const before = Math.floor(mail.until / 1000) + 2;
  const listed = (await api.json(
    `${GMAIL_MESSAGES}?maxResults=100&includeSpamTrash=true${mail.label ? `&labelIds=${mail.label}` : ''}&q=before:${before}`,
  )) as { readonly messages?: ReadonlyArray<{ readonly id?: string }> } | undefined;
  return listed?.messages?.map((m) => m.id).find((found) => found !== undefined && mail.isIt(found));
}

function findPart(part: GmailMessagePart, partId: string): GmailMessagePart | undefined {
  if ((part.partId ?? '') === partId) return part;
  for (const child of part.parts ?? []) {
    const found = findPart(child, partId);
    if (found) return found;
  }
  return undefined;
}

export async function fetchGmailFile(api: MailApi, place: Extract<AttachmentPlace, { in: 'gmail' }>): Promise<Buffer | undefined> {
  // The id a file is fetched with is a new one each time the mail is asked for.
  const payload = await gmailParts(api, place.mail, partFields());
  const part = payload && findPart(payload, place.part);
  if (!part) return undefined;
  let data: string | undefined;
  if (part.body?.attachmentId) {
    const answer = await api.bytes(buildContainedUrl(`${gmailMailUrl(place.mail, '')}/attachments/`, part.body.attachmentId, '', 'Gmail attachmentId'));
    data = answer && (JSON.parse(answer.toString('utf8')) as GmailMessagePart['body'])?.data;
  } else {
    // What is in a small part comes with the mail.
    const answer = await api.bytes(gmailMailUrl(place.mail, '?format=full&fields=payload'));
    const mail = answer && (JSON.parse(answer.toString('utf8')) as { readonly payload?: GmailMessagePart });
    data = mail?.payload && findPart(mail.payload, place.part)?.body?.data;
  }
  return data === undefined ? undefined : Buffer.from(data, 'base64url');
}

// --- Outlook ---

export const OUTLOOK_MAILBOX = 'https://graph.microsoft.com/v1.0/me';
const OUTLOOK_MESSAGES = `${OUTLOOK_MAILBOX}/messages`;

interface OutlookAttachment {
  readonly '@odata.type'?: string;
  readonly id?: string;
  readonly name?: string | null;
  readonly contentType?: string | null;
  readonly contentId?: string | null;
  readonly size?: number;
}

/** The text of a mail in Outlook, or a file with what is kept about it. */
export interface OutlookPart extends MailPart {
  readonly file?: ReceivedAttachment;
}

function webAddress(raw: string | undefined): string | null {
  const url = URL.parse(raw ?? '');
  return url && /^https?:$/.test(url.protocol) ? url.href : null;
}

/**
 * Where a file is that a mail only points to. Outlook tells it only through the part of its interface that Microsoft
 * may still change; without an answer it is the mail in Outlook on the web, where the file can be opened from.
 */
async function outlookLink(api: MailApi, outlookId: string, attachmentId: string): Promise<string | null> {
  const attachments = buildContainedUrl('https://graph.microsoft.com/beta/me/messages/', outlookId, '/attachments/', 'Outlook messageId');
  const attachment = (await api.json(buildContainedUrl(attachments, attachmentId, '', 'Outlook attachmentId')).catch(() => undefined)) as
    { readonly sourceUrl?: string } | undefined;
  const link = webAddress(attachment?.sourceUrl);
  if (link) return link;
  const mail = (await api.json(buildContainedUrl(`${OUTLOOK_MESSAGES}/`, outlookId, '?$select=webLink', 'Outlook messageId'))) as
    { readonly webLink?: string } | undefined;
  return webAddress(mail?.webLink);
}

/** What a mail has attached; undefined when there is no mail with this id. */
export async function outlookAttachments(api: MailApi, outlookId: string): Promise<OutlookPart[] | undefined> {
  const ask = (more: string): Promise<unknown> => api.json(
    buildContainedUrl(`${OUTLOOK_MESSAGES}/`, outlookId, `/attachments?$select=id,name,contentType,size,isInline${more}`, 'Outlook messageId'),
  );
  // Only files have a contentId. Without it a picture is found in the text by its name.
  const listed = (await ask(',microsoft.graph.fileAttachment/contentId').catch(() => ask(''))) as
    { readonly value?: readonly OutlookAttachment[] } | undefined;
  if (!listed) return undefined;
  const parts: OutlookPart[] = [];
  for (const [index, a] of (listed.value ?? []).entries()) {
    if (!a.id) continue;
    // A mail attached to a mail comes with its subject as name and no type.
    const isMail = a['@odata.type'] === '#microsoft.graph.itemAttachment';
    const isLink = a['@odata.type'] === '#microsoft.graph.referenceAttachment';
    const file = receivedAttachment({
      filename: isMail ? `${a.name || 'mail'}.eml` : a.name ?? undefined,
      contentType: a.contentType || (isMail ? 'message/rfc822' : 'application/octet-stream'),
      sizeBytes: a.size ?? 0,
      place: { in: 'outlook', mail: outlookId, attachment: a.id, index, ...(isLink ? { link: await outlookLink(api, outlookId, a.id) } : {}) },
    });
    parts.push({ type: file.contentType, filename: file.filename, ...(a.contentId ? { contentId: a.contentId } : {}), file });
  }
  return parts;
}

/** Whether there are pictures in the text. Outlook does not count them when it says whether a mail has attachments. */
export function showsPictures(body: { readonly text: string; readonly isHtml: boolean }): boolean {
  return body.isHtml && /["'(=]cid:/i.test(body.text);
}

/** A mail in Outlook, which gives all its texts as one, with its files where that one shows them. */
export async function outlookContent(
  body: WrittenText & { readonly isHtml: boolean },
  files: readonly OutlookPart[],
): Promise<{ readonly text: string; readonly attachments: readonly ReceivedAttachment[] }> {
  const mail: OutlookPart = { type: 'multipart/mixed', parts: [{ type: body.isHtml ? 'text/html' : 'text/plain' }, ...files] };
  const content = await readMailContent(mail, async () => body);
  return { text: content.text, attachments: placedAttachments(content, (part) => part.file!) };
}

/** The mail Outlook has with this Message-ID: it gets another id when it is moved to another folder. */
export async function findOutlookMail(api: MailApi, messageId: string): Promise<string | undefined> {
  const filter = `internetMessageId eq '${messageId.replaceAll("'", "''")}'`;
  const listed = (await api.json(`${OUTLOOK_MESSAGES}?$filter=${encodeURIComponent(filter)}&$select=id&$top=1`)) as
    { readonly value?: ReadonlyArray<{ readonly id?: string }> } | undefined;
  return listed?.value?.[0]?.id;
}

export async function fetchOutlookFile(
  api: MailApi,
  file: {
    readonly place: Extract<AttachmentPlace, { in: 'outlook' }>;
    readonly filename: string;
    readonly messageId: string | null;
  },
): Promise<Buffer | undefined> {
  const load = (mail: string, attachment: string): Promise<Buffer | undefined> => {
    const url = buildContainedUrl(`${OUTLOOK_MESSAGES}/`, mail, '/attachments/', 'Outlook messageId');
    return api.bytes(buildContainedUrl(url, attachment, '/$value', 'Outlook attachmentId'));
  };
  const found = await load(file.place.mail, file.place.attachment);
  if (found || !file.messageId) return found;
  const mail = await findOutlookMail(api, file.messageId);
  if (mail === undefined || mail === file.place.mail) return undefined;
  const alike = ((await outlookAttachments(api, mail)) ?? []).flatMap(({ file: f }) => (
    f?.filename === file.filename && f.place.in === 'outlook' ? [f.place] : []
  ));
  const same = alike.find((place) => place.index === file.place.index) ?? alike[0];
  return same && load(mail, same.attachment);
}
