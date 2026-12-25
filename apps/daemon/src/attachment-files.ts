/**
 * What is attached to a message, by the user or by a tool of a reply, for the one who is to read it: Claude Code, Codex
 * and other outside programs get files they can open, GoodVibes' own agent the text of each file in the message.
 */
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AttachmentRecord, MessageRecord } from '@goodvibes/contracts';
import { pictureFiles } from '@goodvibes/documents/picture-files';
import { COMMON_PICTURES, mediaTypeOf, pictureTypeOf } from '@goodvibes/documents/pictures';
import { officeTextFile } from '@goodvibes/documents/text-file';
import { attachedText, newestWithin, whoAttached, withAttachmentPaths, type DriverSessionOptions } from '@goodvibes/driver-core';
import type { EventSink } from '@goodvibes/kernel';
import type { ToolFile } from '@goodvibes/tools-core';

/** Up to this size an outside program gets a text in the message too, and need not open the file. */
const SHORT_TEXT_BYTES = 16_000;

interface MessageWithFiles {
  /** Missing for what the user writes now. */
  readonly role?: string | undefined;
  readonly content: string;
  readonly attachments?: readonly AttachmentRecord[] | undefined;
}

const fileSafe = (text: string): string => text.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(-120);

/** The folder a session's attachments are kept in, made if it is not there. */
export function attachmentFilesDir(dataDir: string, sessionId: string): string {
  const dir = join(dataDir, 'attachments', `s-${fileSafe(sessionId)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * The attachments, each with the file it is kept in. The same content is kept once. A picture of a kind that not every
 * model reads comes as the PNG or JPEG made of it, one for each of its pages.
 */
async function saveAttachmentFiles(
  dataDir: string,
  sessionId: string,
  attachments: readonly AttachmentRecord[],
): Promise<AttachmentRecord[]> {
  return (await Promise.all(attachments.map(async (attachment) => {
    if (attachment.dataBase64 === undefined) return [attachment];
    const bytes = Buffer.from(attachment.dataBase64, 'base64');
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
    const path = join(attachmentFilesDir(dataDir, sessionId), `${hash}-${fileSafe(attachment.name)}`);
    const kept = await stat(path).catch(() => undefined);
    if (kept?.size !== bytes.length) await writeFile(path, bytes, { mode: 0o600 });
    const textPath = await officeTextFile(path);
    const file = { ...attachment, path, ...(textPath ? { textPath } : {}) };
    const picture = pictureTypeOf(bytes);
    if (!picture) return [file];
    if (COMMON_PICTURES.has(picture)) return [{ ...file, mimeType: picture }];
    // One that cannot be read is still there for the program to open.
    const made = await pictureFiles(path, bytes).catch(() => []);
    return made.length === 0 ? [file] : made.map((page, i) => ({
      ...file,
      ...(i > 0 ? { id: `${file.id}_${i + 1}` } : {}),
      name: made.length > 1 ? `${file.name}, page ${i + 1}` : file.name,
      mimeType: page.mimeType,
      sizeBytes: page.bytes.length,
      dataBase64: Buffer.from(page.bytes).toString('base64'),
      path: page.path,
      originalPath: path,
    }));
  }))).flat();
}

/** Puts a file a tool brought beside the attachments of the session, where an outside program can open it, and gives its path. */
export async function keepForProgram(dataDir: string, sessionId: string, { name, mimeType, dataBase64 }: ToolFile): Promise<string | undefined> {
  const [kept] = await saveAttachmentFiles(dataDir, sessionId, [{ id: name, name, mimeType, sizeBytes: Buffer.byteLength(dataBase64, 'base64'), dataBase64 }]);
  return kept?.path;
}

/** Whether a model is to look at the file itself. A drawing in SVG is a text, and browsers do not know every picture. */
function isPictureOrPdf({ mimeType, dataBase64 = '' }: AttachmentRecord): boolean {
  const type = mimeType.split(';', 1)[0]!.trim().toLowerCase();
  if (type === 'image/svg+xml') return false;
  return type === 'application/pdf' || type.startsWith('image/') || mediaTypeOf(Buffer.from(dataBase64.slice(0, 172), 'base64')) !== undefined;
}

function textBlock(name: string, text: string): string {
  return `<attachment name="${name}">\n${text}\n</attachment>`;
}

/** A message for GoodVibes' own agent: the text of every attached file is in it, only pictures and PDFs stay attached. */
export async function withAttachedTexts<M extends MessageWithFiles>(dataDir: string, sessionId: string, message: M): Promise<M> {
  const attachments = message.attachments ?? [];
  const isToRead = (a: AttachmentRecord): boolean => a.dataBase64 !== undefined && !isPictureOrPdf(a);
  const files = attachments.filter(isToRead);
  if (files.length === 0) return message;
  const blocks = await Promise.all(files.map(async (file) => {
    const text = attachedText(file.dataBase64 ?? '') ?? await officeText(dataDir, sessionId, file);
    return text === undefined
      ? `[${whoAttached(message.role)} the file "${file.name}", but it holds no text that can be read.]`
      : textBlock(file.name, text);
  }));
  return {
    ...message,
    content: [message.content, ...blocks].filter(Boolean).join('\n\n'),
    attachments: attachments.filter((a) => !isToRead(a)),
  };
}

/** A file of the conversation for the agent's own tool for reading, by the ID and the name a message has it under. */
export async function readAttachment(
  sink: EventSink,
  dataDir: string,
  sessionId: string,
  idAndName: string,
): Promise<{ readonly bytes: Buffer; readonly text?: string | undefined } | undefined> {
  const file = sink.findAttachment(sessionId, idAndName.split('/', 1)[0]!) ?? sink.findAttachment(sessionId, idAndName.replace(/^[^/]*\/(?=.)/, ''));
  if (!file?.dataBase64) return undefined;
  const text = isPictureOrPdf(file) ? undefined : attachedText(file.dataBase64) ?? await officeText(dataDir, sessionId, file);
  return { bytes: Buffer.from(file.dataBase64, 'base64'), ...(text === undefined ? {} : { text }) };
}

async function officeText(dataDir: string, sessionId: string, file: AttachmentRecord): Promise<string | undefined> {
  const [saved] = await saveAttachmentFiles(dataDir, sessionId, [file]);
  return saved?.textPath ? readFile(saved.textPath, 'utf8') : undefined;
}

/** A message for an outside program: it names the file of everything attached, and holds the short texts. */
export async function withAttachedFiles(
  dataDir: string,
  sessionId: string,
  text: string,
  attachments: readonly AttachmentRecord[],
): Promise<{ readonly text: string; readonly files: readonly AttachmentRecord[] }> {
  const files = await saveAttachmentFiles(dataDir, sessionId, attachments);
  // Older messages hold the text of a file in their own, and only its name beside it.
  const named = files.filter((file) => file.path !== undefined || !text.includes(`<attachment name="${file.name}">`));
  const texts = files.flatMap((file) => {
    if (file.dataBase64 === undefined || file.sizeBytes > SHORT_TEXT_BYTES || isPictureOrPdf(file)) return [];
    const short = attachedText(file.dataBase64);
    return short === undefined ? [] : [textBlock(file.name, short)];
  });
  return { files, text: [withAttachmentPaths(text, named), ...texts].filter(Boolean).join('\n\n') };
}

/**
 * What an outside program that did not get these messages is told of them: the newest that fit into `historyTokens`.
 * The files of a message come before its text, since a long message is cut at its end.
 */
export async function earlierMessages(
  dataDir: string,
  sessionId: string,
  messages: readonly MessageRecord[],
  historyTokens: number,
): Promise<Pick<DriverSessionOptions, 'history' | 'historyTokens'>> {
  const history = await Promise.all(messages.slice(newestWithin(messages, historyTokens).from).map(async ({ role, content, attachments }) => {
    const files = await saveAttachmentFiles(dataDir, sessionId, (attachments ?? []).filter((a) => a.dataBase64 !== undefined));
    return { role, content: files.length === 0 ? content : [withAttachmentPaths('', files, role), content].filter(Boolean).join('\n\n') };
  }));
  return { history, historyTokens };
}

export async function removeAttachmentFiles(dataDir: string, sessionId: string): Promise<void> {
  await rm(join(dataDir, 'attachments', `s-${fileSafe(sessionId)}`), { recursive: true, force: true });
}
