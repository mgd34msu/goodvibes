/**
 * What is attached to a message, by the user or by a tool of a reply, for the one who is to read it: Claude Code, Codex
 * and other outside programs get files they can open, GoodVibes' own agent the text of each file in the message.
 */
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AttachmentRecord, MessageRecord, SessionRecord } from '@goodvibes/contracts';
import { officeTextFile } from '@goodvibes/documents/text-file';
import { attachedText, newestWithin, whoAttached, withAttachmentPaths, type DriverSessionOptions } from '@goodvibes/driver-core';
import type { LongText } from '@goodvibes/mod-contracts';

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

/** The attachments, each with the file it is kept in. The same content is kept once. */
export async function saveAttachmentFiles(
  dataDir: string,
  sessionId: string,
  attachments: readonly AttachmentRecord[],
): Promise<AttachmentRecord[]> {
  return Promise.all(attachments.map(async (attachment) => {
    if (attachment.dataBase64 === undefined) return attachment;
    const bytes = Buffer.from(attachment.dataBase64, 'base64');
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
    const path = join(attachmentFilesDir(dataDir, sessionId), `${hash}-${fileSafe(attachment.name)}`);
    const kept = await stat(path).catch(() => undefined);
    if (kept?.size !== bytes.length) await writeFile(path, bytes, { mode: 0o600 });
    const textPath = await officeTextFile(path);
    return { ...attachment, path, ...(textPath ? { textPath } : {}) };
  }));
}

/** Whether a model takes the file itself. A drawing in SVG is a text. */
function isPictureOrPdf({ mimeType }: AttachmentRecord): boolean {
  const type = mimeType.split(';', 1)[0]!.trim().toLowerCase();
  return type === 'application/pdf' || (type.startsWith('image/') && type !== 'image/svg+xml');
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

/** A prompt that names long texts it does not hold, with where each is: a file for an outside program, a tool for GoodVibes' own agent. */
export async function withLongTexts(
  dataDir: string,
  chat: Pick<SessionRecord, 'id' | 'driverId'>,
  prompt: string,
  texts: readonly LongText[],
): Promise<string> {
  const files = chat.driverId === 'native' ? [] : await saveAttachmentFiles(dataDir, chat.id, texts.map(({ name, text }) => {
    const bytes = Buffer.from(text);
    return { id: name, name, mimeType: 'text/plain', sizeBytes: bytes.length, dataBase64: bytes.toString('base64') };
  }));
  return `${prompt}\n\n${texts.map(({ name, readWith }, i) => `"${name}": ${files[i]?.path ?? readWith}`).join('\n')}`;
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
