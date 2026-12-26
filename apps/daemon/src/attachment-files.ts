/**
 * What is attached to a message, by the user or by a tool of a reply, for the one who is to read it: Claude Code, Codex
 * and other outside programs get files they can open, GoodVibes' own agent the text of each file in the message.
 */
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { AttachmentRecord, MessageRecord, SessionRecord } from '@goodvibes/contracts';
import { pictureFiles, picturePage } from '@goodvibes/documents/picture-files';
import { picturesWithin } from '@goodvibes/documents/pictures';
import { COMMON_PICTURES, mediaTypeOf, orientationOf, pictureTypeOf } from '@goodvibes/documents/picture-types';
import { officeTextFile, renewOfficeTexts } from '@goodvibes/documents/text-file';
import { removeUnfinished, writeWhole } from '@goodvibes/documents/whole-files';
import { attachedText, newestWithin, whoAttached, withAttachmentPaths, type DriverSessionOptions } from '@goodvibes/driver-core';
import type { EventSink } from '@goodvibes/kernel';
import type { LongText } from '@goodvibes/mod-contracts';
import type { ToolFile } from '@goodvibes/tools-core';

/** Up to this size an outside program gets a text in the message too, and need not open the file. */
const SHORT_TEXT_BYTES = 16_000;
/** The most pixels a side of a picture in the chat has: enough for a whole screen, and little to send. */
const SHOWN_SIDE = 2048;

interface MessageWithFiles {
  /** Missing for what the user writes now. */
  readonly role?: string | undefined;
  readonly content: string;
  readonly attachments?: readonly AttachmentRecord[] | undefined;
}

/** As the end of a file's name, with room for what is put around it: most drives take 255 bytes. */
function fileSafe(text: string): string {
  const letters = [...text.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(-120)];
  while (Buffer.byteLength(letters.join('')) > 180) letters.shift();
  return letters.join('');
}

/** The folder a session's attachments are kept in, made if it is not there. */
export function attachmentFilesDir(dataDir: string, sessionId: string): string {
  const dir = join(dataDir, 'attachments', `s-${fileSafe(sessionId)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function keptPath(dataDir: string, sessionId: string, name: string, bytes: Buffer): string {
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  return join(attachmentFilesDir(dataDir, sessionId), `${hash}-${fileSafe(name)}`);
}

const keeping = new Map<string, Promise<string>>();

/** The file with this content, written if it is not there. */
function keep(dataDir: string, sessionId: string, name: string, bytes: Buffer): Promise<string> {
  const path = keptPath(dataDir, sessionId, name, bytes);
  // The same file can be attached twice to a message.
  const known = keeping.get(path);
  if (known) return known;
  const kept = stat(path).catch(() => undefined).then(async (file) => {
    if (file?.size !== bytes.length) await writeWhole(path, bytes);
    return path;
  }).finally(() => keeping.delete(path));
  keeping.set(path, kept);
  return kept;
}

/** The files of what was looked at, so that not every page takes the whole message out of the store. */
const shownFiles = new Map<string, Promise<string>>();

/** The file with this name for a viewer that asks for one part of it after the other; it is made when it is not there. */
async function shown(key: string, make: () => Promise<string>): Promise<string> {
  const known = shownFiles.get(key);
  if (known && await known.then((path) => stat(path)).then((file) => file.size > 0, () => false)) return known;
  // Somebody else can be making it by now.
  if (shownFiles.get(key) !== known) return shown(key, make);
  const made = make();
  shownFiles.set(key, made);
  return made;
}

/** The file an attachment is kept in, for a viewer. */
export const shownFile = (dataDir: string, sessionId: string, id: string, find: () => AttachmentRecord): Promise<string> =>
  shown(`${dataDir}\n${sessionId}\n${id}`, async () => {
    const { name, dataBase64 = '' } = find();
    return keep(dataDir, sessionId, name, Buffer.from(dataBase64, 'base64'));
  });

const mailFilesDir = (dataDir: string): string => join(dataDir, 'attachments', 'mail');
const mailFileKey = (dataDir: string, id: string): string => `${dataDir}\nmail\n${id}`;
/** What is being read from files of mails. A file goes only after that. */
const mailFilesInUse = new Map<string, Set<Promise<unknown>>>();

/** The same for a file that came with a mail. It is fetched once, and stays until its mail goes or the service ends. */
export async function fromMailFile<T>(dataDir: string, id: string, fetchFile: () => Promise<Uint8Array>, read: (path: string) => Promise<T>): Promise<T> {
  const key = mailFileKey(dataDir, id);
  const answer = shown(key, async () => {
    const path = join(mailFilesDir(dataDir), fileSafe(id));
    const bytes = await fetchFile();
    await mkdir(mailFilesDir(dataDir), { recursive: true, mode: 0o700 });
    await writeWhole(path, bytes);
    return path;
  }).then(read);
  const inUse = mailFilesInUse.get(key) ?? new Set();
  mailFilesInUse.set(key, inUse.add(answer));
  try {
    return await answer;
  } finally {
    inUse.delete(answer);
    if (inUse.size === 0) mailFilesInUse.delete(key);
  }
}

/** Removes the kept files of mails, and the pictures made of them: these, or all. */
export async function removeMailFiles(dataDir: string, ids?: readonly string[]): Promise<void> {
  const dir = mailFilesDir(dataDir);
  if (!ids) return rm(dir, { recursive: true, force: true });
  const names = new Set(ids.map(fileSafe));
  await Promise.all(ids.map((id) => Promise.allSettled(mailFilesInUse.get(mailFileKey(dataDir, id)) ?? [])));
  for (const id of ids) shownFiles.delete(mailFileKey(dataDir, id));
  const kept = await readdir(dir).catch(() => []);
  await Promise.all(kept.filter((name) => names.has(name.replace(/\.\d+\.(?:png|jpg)$/, ''))).map((name) => rm(join(dir, name), { force: true })));
}

/**
 * The attachments, each with the file it is kept in. The same content is kept once. A picture of a kind that not every
 * model reads, or that is to be turned first, comes as the PNG or JPEG made of it, one for each of its pages.
 */
async function saveAttachmentFiles(
  dataDir: string,
  sessionId: string,
  attachments: readonly AttachmentRecord[],
): Promise<AttachmentRecord[]> {
  return (await Promise.all(attachments.map(async (attachment) => {
    if (attachment.dataBase64 === undefined) return [attachment];
    const bytes = Buffer.from(attachment.dataBase64, 'base64');
    const path = await keep(dataDir, sessionId, attachment.name, bytes);
    const textPath = await officeTextFile(path);
    const file = { ...attachment, path, ...(textPath ? { textPath } : {}) };
    const picture = pictureTypeOf(bytes);
    if (!picture) return [file];
    const isCommon = COMMON_PICTURES.has(picture);
    if (isCommon && orientationOf(picture, bytes) === 1) return [{ ...file, mimeType: picture }];
    // One that cannot be read is still there for the program to open.
    const made = await pictureFiles(path, bytes).catch(() => []);
    return made.length === 0 ? [isCommon ? { ...file, mimeType: picture } : file] : made.map((page, i) => ({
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

/** What there is to do once after a start with the files that are kept. */
export async function tidyAttachmentFiles(dataDir: string): Promise<void> {
  const folder = join(dataDir, 'attachments');
  await removeUnfinished(folder);
  await renewOfficeTexts(folder);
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

export interface ShownPicture {
  readonly mimeType: string;
  readonly dataBase64: string;
  readonly pageCount: number;
}

/** One page of the picture kept at `path`, counted from 1, as a PNG or JPEG that every browser shows. */
async function pageToShow(path: string, bytes: Uint8Array, page: number): Promise<ShownPicture> {
  const { picture, pageCount } = await picturePage(path, bytes, page);
  if (!picture) throw new Error(`It has only ${pageCount} ${pageCount === 1 ? 'page' : 'pages'}.`);
  const [shown] = await picturesWithin(picture.bytes, { alsoTakes: ['image/webp', 'image/gif'], maxSide: SHOWN_SIDE });
  return { mimeType: shown!.mimeType, dataBase64: Buffer.from(shown!.bytes).toString('base64'), pageCount };
}

export async function pictureToShow(dataDir: string, sessionId: string, { name, dataBase64 }: AttachmentRecord, page: number): Promise<ShownPicture> {
  const bytes = Buffer.from(dataBase64 ?? '', 'base64');
  return pageToShow(keptPath(dataDir, sessionId, name, bytes), bytes, page);
}

export const mailPictureToShow = (dataDir: string, id: string, fetchFile: () => Promise<Uint8Array>, page: number): Promise<ShownPicture> =>
  fromMailFile(dataDir, id, fetchFile, async (path) => pageToShow(path, await readFile(path), page));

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
