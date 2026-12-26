/** Hands a mail over to Gmail or Outlook, a large one in pieces. How large it may be is up to them. */
import { fileSizeText, readableErrorBody, StoppedError } from '@goodvibes/contracts';
import { Pace, readBoundedJsonStrict, readBoundedTextStream } from '@goodvibes/sandbox';
import { base64Of, sizeAsText, type ComposedMail, type OutgoingFile } from './mime.ts';
import { AnswerLostError, type MailRequestInit } from './pinned-transport.ts';

/** How the sending of a mail can be stopped. */
export interface Sending {
  readonly signal?: AbortSignal | undefined;
  /** Comes before the step with which the mail goes out, which waits for it. Stopping comes too late from then on. */
  readonly onLastStep?: (() => void | Promise<void>) | undefined;
}

/** What it takes to send a mail with the service of an account. */
export interface MailLine extends Sending {
  /** Asks in the name of the account. */
  readonly ask: (url: string, init: MailRequestInit) => Promise<Response>;
  /** Asks at an address that the service gave for one upload, which needs no authorization. */
  readonly askOpenly: (url: string, init: MailRequestInit) => Promise<Response>;
}

const bytesOf = (files: readonly OutgoingFile[]): number => files.reduce((sum, { bytes }) => sum + bytes.length, 0);

/** Throws when a mail is larger than `who` takes. `limit` is for the mail as it travels, with its files written as text. */
export function assertFits(who: string, { files, sizeBytes }: ComposedMail, limit: number): void {
  if (sizeBytes <= limit) return;
  const textBytes = sizeBytes - files.reduce((sum, { bytes }) => sum + sizeAsText(bytes.length), 0);
  // 57 bytes of a file take 78 characters.
  const forFiles = Math.floor((limit - textBytes) * (57 / 78));
  if (files.length > 0 && forFiles > 0) throw tooLarge(who, files, forFiles);
  throw new Error(`The text of this mail is ${fileSizeText(textBytes)}. ${who} takes mails of up to ${fileSizeText(limit)}.`);
}

function tooLarge(who: string, files: readonly OutgoingFile[], limit: number): Error {
  const [file, ...others] = files;
  const what = file && others.length === 0
    ? `"${file.filename}" is ${fileSizeText(file.bytes.length)}`
    : `The files of this mail are ${fileSizeText(bytesOf(files))} together`;
  return new Error(`${what}. ${who} takes up to ${fileSizeText(limit)} of files in one mail.`);
}

/** The reason that an answer gives why something was not done. */
async function reasonOf(resp: Response): Promise<string> {
  const { text } = await readBoundedTextStream(resp, 64 * 1024).catch(() => ({ text: '' }));
  const reason = readableErrorBody(text)?.replace(/\.$/, '');
  return reason ? `${reason} (HTTP ${resp.status})` : `HTTP ${resp.status}`;
}

const refusal = async (who: string, what: string, resp: Response): Promise<Error> => (
  new Error(`${who} did not take ${what}: ${await reasonOf(resp)}`)
);

/** The mail was handed over, and whether it went out is not known. It must not count as failed, or it is sent twice. */
export class MailEndUnknownError extends Error {
  constructor(reason: string, advice: string) {
    super(`It is not known whether the mail went out: ${reason.replace(/\.$/, '')}. ${advice}`);
  }
}

/** The request with which a mail goes out. Only a clear refusal says that it did not. */
async function askAtLast(who: string, line: MailLine, request: () => Promise<Response>): Promise<Response> {
  const unknown = (reason: string): Error => new MailEndUnknownError(reason, `Look among the sent mails in ${who} before you send it again.`);
  await line.onLastStep?.();
  const resp = await request().catch((err: unknown) => {
    throw err instanceof AnswerLostError ? unknown(err.message) : err;
  });
  if (resp.status >= 500) throw unknown(`${who} has a fault of its own at the moment: ${await reasonOf(resp)}`);
  return resp;
}

const letGo = async (resp: Response): Promise<void> => {
  await resp.body?.cancel().catch(() => {});
};

const post = (value: unknown, signal?: AbortSignal): MailRequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(value),
  signal,
});

/** Gmail takes only multiples of 256 KB, and Outlook wants less than 4 MB. */
const PIECE_BYTES = 2 * 1024 * 1024;

/** Uploads `total` bytes piece by piece. Gives the answer to the last piece, or the one that refused another. */
async function uploadInPieces({ who, what, url, contentType, total, source, line, isMail = false, goesOnAt }: {
  readonly who: string;
  readonly what: string;
  readonly url: string;
  readonly contentType: string;
  readonly total: number;
  readonly source: Iterable<Uint8Array>;
  readonly line: MailLine;
  /** It is the mail itself, which goes out with its last piece. */
  readonly isMail?: boolean | undefined;
  /** How many bytes the service has after a piece that ends at `end`, or undefined when it has all of them. */
  readonly goesOnAt: (resp: Response, end: number) => number | undefined | Promise<number | undefined>;
}): Promise<Response> {
  const rest = source[Symbol.iterator]();
  const pace = new Pace();
  let waiting: Uint8Array = new Uint8Array();
  for (let at = 0; ;) {
    const parts = [waiting];
    for (let size = waiting.length; size < Math.min(PIECE_BYTES, total - at);) {
      const next = rest.next();
      if (next.done) throw new Error(`${what} ended before all of it was uploaded`);
      parts.push(next.value);
      size += next.value.length;
      if (pace.isDue()) await pace.rest();
    }
    if (parts.length > 1) waiting = Buffer.concat(parts);
    const piece = waiting.subarray(0, PIECE_BYTES);
    const end = at + piece.length;
    const headers = {
      'content-type': contentType,
      'content-length': String(piece.length),
      'content-range': `bytes ${at}-${end - 1}/${total}`,
    };
    const send = (): Promise<Response> => line.askOpenly(url, { method: 'PUT', headers, body: piece, signal: line.signal });
    const resp = await (isMail && end === total ? askAtLast(who, line, send) : send());
    if (!resp.ok && resp.status !== 308) return resp;
    const next = await goesOnAt(resp, end);
    if (next === undefined) return resp;
    await letGo(resp);
    if (next <= at || next > end || next === total) {
      throw new Error(`${who} did not take ${what}: nothing of it arrives any more after ${fileSizeText(at)}`);
    }
    waiting = waiting.subarray(next - at);
    at = next;
  }
}

// --- Gmail ---

/** What the API of Gmail lets a mail have that is sent (`maxSize` in its description). About 25 MB of files fit in. */
const GMAIL_MAIL_BYTES = 36_700_160;
const GMAIL_SEND = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
const GMAIL_UPLOAD = 'https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=resumable';

interface Conversation {
  readonly threadId?: string;
}

/** Sends a mail with Gmail, into the conversation it belongs to there. */
export async function sendWithGmail(line: MailLine, mail: ComposedMail, threadId: string | undefined): Promise<Conversation & { readonly id?: string }> {
  assertFits('Gmail', mail, GMAIL_MAIL_BYTES);
  const send = mail.sizeBytes <= PIECE_BYTES ? sendWhole : sendInPieces;
  let resp = await send(line, mail, threadId === undefined ? {} : { threadId });
  if (threadId !== undefined && (resp.status === 404 || resp.status === 400)) {
    // The conversation was deleted there, so nothing was sent.
    await letGo(resp);
    resp = await send(line, mail, {});
  }
  if (!resp.ok) throw await refusal('Gmail', 'the mail', resp);
  // It is out, also when the rest of the answer gets lost.
  return (await readBoundedJsonStrict(resp, 64 * 1024, 'Gmail send').catch(() => ({}))) as Conversation & { id?: string };
}

function sendWhole(line: MailLine, mail: ComposedMail, conversation: Conversation): Promise<Response> {
  const raw = Buffer.from([...mail.pieces()].join('')).toString('base64url');
  return askAtLast('Gmail', line, () => line.ask(GMAIL_SEND, post({ raw, ...conversation }, line.signal)));
}

async function sendInPieces(line: MailLine, mail: ComposedMail, conversation: Conversation): Promise<Response> {
  const start = await line.ask(GMAIL_UPLOAD, {
    method: 'POST',
    headers: {
      'content-type': 'application/json; charset=UTF-8',
      'x-upload-content-type': 'message/rfc822',
      'x-upload-content-length': String(mail.sizeBytes),
    },
    body: JSON.stringify(conversation),
    signal: line.signal,
  });
  if (!start.ok) return start;
  await letGo(start);
  const url = start.headers.get('location');
  if (!url) throw new Error('Gmail did not say where the mail goes');
  return uploadInPieces({
    who: 'Gmail',
    what: 'the mail',
    url,
    contentType: 'message/rfc822',
    total: mail.sizeBytes,
    source: asBytes(mail.pieces()),
    line,
    isMail: true,
    goesOnAt: ({ status, headers }) => {
      if (status !== 308) return undefined;
      const last = /^bytes=0-(\d+)$/.exec(headers.get('range') ?? '')?.[1];
      return last === undefined ? 0 : Number(last) + 1;
    },
  });
}

function* asBytes(texts: Iterable<string>): Generator<Uint8Array> {
  for (const text of texts) yield Buffer.from(text);
}

// --- Outlook ---

const OUTLOOK = 'https://graph.microsoft.com/v1.0/me';
/** One request to Microsoft Graph holds 4 MB. */
const OUTLOOK_REQUEST_BYTES = 3.5 * 1024 * 1024;
/** From this size on a file has to come in pieces, and a smaller one may not. */
const OUTLOOK_WHOLE_BYTES = 3 * 1024 * 1024;
/** The largest file that Microsoft Graph takes. */
const OUTLOOK_FILE_BYTES = 150 * 1024 * 1024;

const asAttachment = ({ filename, contentType, bytes }: OutgoingFile): object => ({
  '@odata.type': '#microsoft.graph.fileAttachment',
  name: filename,
  contentType,
  contentBytes: base64Of(bytes),
});

/** How large a mail may be in the organization of a mailbox, or undefined when Outlook does not say. */
async function largestMailOf(line: MailLine, address: string | undefined): Promise<number | undefined> {
  if (address === undefined) return undefined;
  try {
    const resp = await line.ask(`${OUTLOOK}/getMailTips`, post({ EmailAddresses: [address], MailTipsOptions: 'maxMessageSize' }, line.signal));
    const { value } = (await readBoundedJsonStrict(resp, 256 * 1024, 'Outlook mail tips')) as { value?: ReadonlyArray<{ readonly maxMessageSize?: unknown }> };
    const size = value?.[0]?.maxMessageSize;
    return typeof size === 'number' && size > 0 ? size : undefined;
  } catch {
    line.signal?.throwIfAborted();
    return undefined;
  }
}

/** Sends a mail with Outlook from the mailbox `address`. `message` is the mail as Microsoft Graph takes it, without its files. */
export async function sendWithOutlook(line: MailLine, address: string | undefined, message: object, files: readonly OutgoingFile[]): Promise<void> {
  if (files.length === 0 || JSON.stringify(message).length + bytesOf(files) * (4 / 3) < OUTLOOK_REQUEST_BYTES) {
    const attachments = files.length > 0 ? { attachments: files.map(asAttachment) } : {};
    const whole = post({ message: { ...message, ...attachments }, saveToSentItems: true }, line.signal);
    const resp = await askAtLast('Outlook', line, () => line.ask(`${OUTLOOK}/sendMail`, whole));
    if (!resp.ok) throw await refusal('Outlook', 'the mail', resp);
    return letGo(resp);
  }
  const larger = files.find(({ bytes }) => bytes.length > OUTLOOK_FILE_BYTES);
  if (larger) throw tooLarge('Outlook', [larger], OUTLOOK_FILE_BYTES);
  const limit = await largestMailOf(line, address);
  if (limit !== undefined && bytesOf(files) > limit) throw tooLarge('This mailbox', files, limit);

  // A mail with large files is put together among the drafts there and sent from them. Even when it is stopped, its id is
  // waited for, or it would stay there.
  const created = await line.ask(`${OUTLOOK}/messages`, post(message));
  if (!created.ok) throw await refusal('Outlook', 'the mail', created);
  const { id } = (await readBoundedJsonStrict(created, 32 * 1024 * 1024, 'Outlook draft')) as { id?: unknown };
  if (typeof id !== 'string' || !id) throw new Error('Outlook did not say where the mail goes');
  const draft = `${OUTLOOK}/messages/${encodeURIComponent(id)}`;
  try {
    line.signal?.throwIfAborted();
    for (const file of files) await attachToDraft(line, draft, file);
    const headers = { 'content-length': '0' };
    const resp = await askAtLast('Outlook', line, () => line.ask(`${draft}/send`, { method: 'POST', headers, signal: line.signal }));
    if (!resp.ok) throw await refusal('Outlook', 'the mail', resp);
    await letGo(resp);
  } catch (err) {
    if (err instanceof MailEndUnknownError || await isDeleted(line, draft)) throw err;
    const reason = err instanceof Error ? err.message : String(err);
    const Ended = line.signal?.aborted ? StoppedError : Error;
    throw new Ended(`${reason.replace(/\.$/, '')}. The unfinished mail is still among the drafts in Outlook.`, { cause: err });
  }
}

/** Also asks when the sending was stopped, so it does without the signal of the line. */
async function isDeleted(line: MailLine, draft: string): Promise<boolean> {
  try {
    const resp = await line.ask(draft, { method: 'DELETE' });
    await letGo(resp);
    return resp.ok || resp.status === 404;
  } catch {
    return false;
  }
}

async function attachToDraft(line: MailLine, draft: string, file: OutgoingFile): Promise<void> {
  const { filename, contentType, bytes } = file;
  const what = `"${filename}"`;
  const total = bytes.length;
  if (total < OUTLOOK_WHOLE_BYTES) {
    const resp = await line.ask(`${draft}/attachments`, post(asAttachment(file), line.signal));
    if (!resp.ok) throw await refusal('Outlook', what, resp);
    return letGo(resp);
  }
  const start = await line.ask(`${draft}/attachments/createUploadSession`, post({
    AttachmentItem: { attachmentType: 'file', name: filename, contentType, size: total },
  }, line.signal));
  if (!start.ok) throw await refusal('Outlook', what, start);
  const { uploadUrl } = (await readBoundedJsonStrict(start, 256 * 1024, 'Outlook upload')) as { uploadUrl?: unknown };
  if (typeof uploadUrl !== 'string') throw new Error(`Outlook did not say where ${what} goes`);
  const last = await uploadInPieces({
    who: 'Outlook',
    what,
    url: uploadUrl,
    contentType: 'application/octet-stream',
    total,
    source: slicesOf(bytes),
    line,
    goesOnAt: async (resp, end) => {
      if (resp.status === 201) return undefined;
      const { nextExpectedRanges } = (await readBoundedJsonStrict(resp, 256 * 1024, 'Outlook upload')) as { nextExpectedRanges?: readonly unknown[] };
      const next = Number.parseInt(String(nextExpectedRanges?.[0]), 10);
      if (!Number.isNaN(next)) return next;
      return end === total ? undefined : end;
    },
  });
  if (!last.ok) throw await refusal('Outlook', what, last);
  await letGo(last);
}

function* slicesOf(bytes: Uint8Array): Generator<Uint8Array> {
  for (let at = 0; at < bytes.length; at += PIECE_BYTES) yield bytes.subarray(at, at + PIECE_BYTES);
}
