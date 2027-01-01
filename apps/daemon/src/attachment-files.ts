/**
 * What is attached to a message, by the user or by a tool of a reply, for the one who is to read it: Claude Code, Codex
 * and other outside programs get files they can open, GoodVibes' own agent the text of each file in the message, as much
 * of it as its model has room for, and its tool for reading and its commands get to the rest.
 */
import { createHash } from 'node:crypto';
import { constants, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { copyFile, link, mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileSizeText, lastChars, type AttachmentRecord, type MessageRecord, type SessionRecord } from '@goodvibes/contracts';
import { REMARK_CHARS, remarkAtEnd } from '@goodvibes/documents';
import { isLost, notesOnLostPages } from '@goodvibes/documents/pages';
import { pictureFiles, picturePage, withoutPageEnding } from '@goodvibes/documents/picture-files';
import { picturesWithin, type PictureLimits } from '@goodvibes/documents/pictures';
import { COMMON_PICTURES, mediaTypeOf, orientationOf, pictureTypeOf } from '@goodvibes/documents/picture-types';
import { officeTextFile, renewOfficeTexts } from '@goodvibes/documents/text-file';
import { removeUnfinished, unfinishedPath, writeWhole } from '@goodvibes/documents/atomic-files';
import { attachedText, newestWithin, whoAttached, withAttachmentPaths, type DriverSessionOptions } from '@goodvibes/driver-core';
import type { EventSink } from '@goodvibes/kernel';
import type { LongText } from '@goodvibes/mod-contracts';
import { doInSteps, freeMemory, realPath, removeTree } from '@goodvibes/sandbox';
import { ATTACHMENT_PATH, bytesOfFile, countLines, countTokens, readTextPart, type AttachedFile, type FileOfConversation } from '@goodvibes/tools-core';
import { heldFilePath, withContent, withContents } from './tool-output-files.ts';
import { asFileText, CHARS_PER_TOKEN, partShown, roomForTexts, withinRoom, type FileText } from './file-text-budget.ts';
import { workingCopy } from './working-copies.ts';

/** Up to this size an outside program gets a text in the message too, and need not open the file. */
const SHORT_TEXT_BYTES = 16_000;
/** The most pixels a side of a picture in the chat has: enough for a whole screen, and little to send. */
const SHOWN_SIDE = 2048;
/** What the models of outside programs take of a picture that is drawn anew; they have the path of the file too. */
const SMALLER_PICTURE: PictureLimits = { maxSide: 8_000, maxBytes: 3.75 * 1024 * 1024 };
const MODEL_PDF_BYTES = 20 * 1024 * 1024;
/** Reading a picture takes about this many times the size of its file. */
const PICTURE_MEMORY = 4;

interface MessageWithFiles {
  /** Missing for what the user writes now. */
  readonly role?: string | undefined;
  readonly content: string;
  readonly attachments?: readonly AttachmentRecord[] | undefined;
}

/** As the end of a file's name, with room for what is put around it: most drives take 255 bytes. */
function fileSafe(text: string): string {
  const letters = [...lastChars(text.replace(/[^\p{L}\p{N}._-]+/gu, '_'), 120)];
  while (Buffer.byteLength(letters.join('')) > 180) letters.shift();
  return letters.join('');
}

const filesPath = (dataDir: string, sessionId: string): string => join(dataDir, 'attachments', `s-${fileSafe(sessionId)}`);

/** Where the pages in the browser download to, for a session or, without one, for the pages that none has opened. It goes with the session. */
export const browserDownloadsDir = (dataDir: string, sessionId: string): string =>
  join(sessionId === '' ? join(dataDir, 'attachments') : filesPath(dataDir, sessionId), 'browser');

/** The folder a session's attachments are kept in, made if it is not there. */
export function attachmentFilesDir(dataDir: string, sessionId: string): string {
  const dir = filesPath(dataDir, sessionId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Keeps the notes about the user in a file for the outside program of a session, and gives its path. Without notes the
 * file goes: nothing of them stays where the session isn't told them any more.
 */
export function keepNotesFile(dataDir: string, sessionId: string, notes: string | undefined): string | undefined {
  const path = join(filesPath(dataDir, sessionId), 'notes-about-the-user.txt');
  if (notes === undefined) {
    rmSync(path, { force: true });
    return undefined;
  }
  attachmentFilesDir(dataDir, sessionId);
  if (statSync(path, { throwIfNoEntry: false }) === undefined || readFileSync(path, 'utf8') !== notes) {
    writeFileSync(unfinishedPath(path), notes, { mode: 0o600 });
    renameSync(unfinishedPath(path), path);
  }
  return path;
}

/** How the hash of a file begins in its name. */
const shortHash = (hash: string): string => hash.slice(0, 16);

const keptPath = (dataDir: string, sessionId: string, name: string, hash: string): string =>
  join(attachmentFilesDir(dataDir, sessionId), `${shortHash(hash)}-${fileSafe(name)}`);

const hashOf = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

const keeping = new Map<string, Promise<string>>();

/** Makes a file, but only once at a time: the same one can be attached twice to a message. */
function keepOnce(path: string, make: () => Promise<void>): Promise<string> {
  const known = keeping.get(path);
  if (known) return known;
  const kept = make().then(() => path).finally(() => keeping.delete(path));
  keeping.set(path, kept);
  return kept;
}

/** The file with this content, written if it is not there. */
function keep(dataDir: string, sessionId: string, name: string, bytes: Buffer): Promise<string> {
  const path = keptPath(dataDir, sessionId, name, hashOf(bytes));
  return keepOnce(path, async () => {
    const file = await stat(path).catch(() => undefined);
    if (file?.size !== bytes.length) await writeWhole(path, bytes);
  });
}

/** A file that came in pieces, under its name; `undefined` when it is not there any more. */
async function keepStored(dataDir: string, sessionId: string, name: string, storedAs: string): Promise<string | undefined> {
  const content = heldFilePath(dataDir, sessionId, storedAs);
  if (content === undefined) return undefined;
  const path = keptPath(dataDir, sessionId, name, storedAs);
  return keepOnce(path, async () => {
    if (await stat(path).then(() => true, () => false)) return;
    // Not every drive has links.
    await link(content, path).catch(async () => {
      await copyFile(content, unfinishedPath(path), constants.COPYFILE_FICLONE);
      await rename(unfinishedPath(path), path);
    });
  });
}

/** The file an attachment is kept in; `undefined` when its content is gone. */
async function keptFile(dataDir: string, sessionId: string, { name, dataBase64, storedAs }: AttachmentRecord): Promise<string | undefined> {
  if (dataBase64 !== undefined) return keep(dataDir, sessionId, name, Buffer.from(dataBase64, 'base64'));
  return storedAs === undefined ? undefined : keepStored(dataDir, sessionId, name, storedAs);
}

const hasContent = ({ dataBase64, storedAs }: AttachmentRecord): boolean => dataBase64 !== undefined || storedAs !== undefined;

/** By what its copy for commands is called: the beginning of its hash, and its name. */
export function copyNameOf({ name, dataBase64, storedAs }: AttachmentRecord): { readonly hash: string; readonly name: string } | undefined {
  const hash = storedAs ?? (dataBase64 === undefined ? undefined : hashOf(Buffer.from(dataBase64, 'base64')));
  return hash === undefined ? undefined : { hash: shortHash(hash), name: fileSafe(name) };
}

/** Makes the copy of a file that what the model was told names already. */
export async function copyForCommands(dataDir: string, sessionId: string, file: AttachmentRecord): Promise<void> {
  const path = await keptFile(dataDir, sessionId, file);
  if (path !== undefined) await workingCopy(dataDir, sessionId, path);
}

/** Keeps a file with the session, or takes the one it is stored as, and gives where commands and outside programs find a copy. */
export async function placeForCommands(dataDir: string, sessionId: string, name: string, content: Buffer | { readonly storedAs: string }): Promise<string> {
  const path = 'storedAs' in content ? await keepStored(dataDir, sessionId, name, content.storedAs) : await keep(dataDir, sessionId, name, content);
  if (path === undefined) throw new Error(`"${name}" is not here any more.`);
  return workingCopy(dataDir, sessionId, path);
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

async function neededFile(dataDir: string, sessionId: string, file: AttachmentRecord): Promise<string> {
  const path = await keptFile(dataDir, sessionId, file);
  if (path === undefined) throw new Error(`"${file.name}" is not here any more.`);
  return path;
}

/** The file an attachment is kept in, for a viewer. */
export const shownFile = (dataDir: string, sessionId: string, id: string, find: () => AttachmentRecord): Promise<string> =>
  shown(`${dataDir}\n${sessionId}\n${id}`, async () => neededFile(dataDir, sessionId, find()));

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
  if (!ids) return removeTree(dir);
  const names = new Set(ids.map(fileSafe));
  await Promise.all(ids.map((id) => Promise.allSettled(mailFilesInUse.get(mailFileKey(dataDir, id)) ?? [])));
  for (const id of ids) shownFiles.delete(mailFileKey(dataDir, id));
  const kept = await readdir(dir).catch(() => []);
  await Promise.all(kept.filter((name) => names.has(withoutPageEnding(name))).map((name) => rm(join(dir, name), { force: true })));
}

/** Whether a model is to look at the file itself. A drawing in SVG is a text, and browsers do not know every picture. */
export function isPictureOrPdf({ mimeType, dataBase64 = '' }: AttachmentRecord): boolean {
  const type = mimeType.split(';', 1)[0]!.trim().toLowerCase();
  if (type === 'image/svg+xml') return false;
  return type === 'application/pdf' || type.startsWith('image/') || mediaTypeOf(Buffer.from(dataBase64.slice(0, 172), 'base64')) !== undefined;
}

interface SavedFile {
  /** More than one for a picture with pages. */
  readonly files: readonly AttachmentRecord[];
  /** Which of its pages can't be shown or that its text can't be read, and why. */
  readonly notes?: readonly string[] | undefined;
  /** Why a picture can't be shown at all. */
  readonly problem?: string | undefined;
}

const asSentence = (text: string): string => text.replace(/\.?$/, '.');

/**
 * An attachment with the file it is kept in. The same content is kept once. A picture of a kind that not every model
 * reads, that is to be turned first or is too large, comes as the PNG or JPEG made of it, one for each of its pages.
 */
async function savedFile(dataDir: string, sessionId: string, given: AttachmentRecord, signal: AbortSignal | undefined): Promise<SavedFile> {
  if (!hasContent(given)) return { files: [given] };
  const path = await keptFile(dataDir, sessionId, given);
  if (path === undefined) return { files: [given] };
  const attachment = await withContent(dataDir, sessionId, given);
  const bytes = attachment.dataBase64 === undefined ? undefined : Buffer.from(attachment.dataBase64, 'base64');
  const office = await officeTextFile(path, signal);
  const file = { ...attachment, path, ...(office?.path ? { textPath: office.path } : {}) };
  if (office?.problem !== undefined) return { files: [file], notes: [`The text of "${file.name}" can't be read: ${asSentence(office.problem)}`] };
  if (!bytes && !isPictureOrPdf(attachment)) return { files: [file] };
  if (!bytes && attachment.mimeType === 'application/pdf') {
    return { files: [attachment.sizeBytes > MODEL_PDF_BYTES ? file : { ...file, dataBase64: (await readFile(path)).toString('base64') }] };
  }
  const picture = bytes ? pictureTypeOf(bytes) : attachment.mimeType;
  if (!picture) return { files: [file] };
  const isCommon = COMMON_PICTURES.has(picture);
  if (bytes && isCommon && orientationOf(picture, bytes) === 1) return { files: [{ ...file, mimeType: picture }] };
  try {
    // Drawn anew, a picture can become larger than it was.
    const pages = await (bytes ? pictureFiles(path, bytes, SMALLER_PICTURE) : smallerPictures(path, attachment.sizeBytes));
    return {
      files: pages.flatMap((page, i) => (isLost(page) ? [] : [{
        ...file,
        ...(i > 0 ? { id: `${file.id}_${i + 1}` } : {}),
        name: pages.length > 1 ? `${file.name}, page ${i + 1}` : file.name,
        mimeType: page.mimeType,
        sizeBytes: page.bytes.length,
        dataBase64: Buffer.from(page.bytes).toString('base64'),
        path: page.path,
        originalPath: path,
      }])),
      notes: notesOnLostPages(file.name, pages),
    };
  } catch (err) {
    // It is still there for the program to open.
    return { files: [isCommon ? { ...file, mimeType: picture } : file], problem: err instanceof Error ? err.message : String(err) };
  }
}

function smallerPictures(path: string, sizeBytes: number): ReturnType<typeof pictureFiles> {
  if (sizeBytes * PICTURE_MEMORY > freeMemory()) throw new Error('There is not enough free memory to open this picture.');
  return pictureFiles(path, undefined, SMALLER_PICTURE);
}

/** What there is to do once after a start with the files that are kept. */
export async function tidyAttachmentFiles(dataDir: string, isStopped: () => boolean): Promise<void> {
  const folder = join(dataDir, 'attachments');
  await removeUnfinished(folder);
  if (!isStopped()) await renewOfficeTexts(folder);
}

/** The attachments for an outside program: with copies it can work with, outside of GoodVibes' own data. */
async function filesForProgram(dataDir: string, sessionId: string, attachments: readonly AttachmentRecord[], signal?: AbortSignal): Promise<{
  readonly files: AttachmentRecord[];
  /** What is to stand with them in the message. */
  readonly notes: readonly string[];
}> {
  const saved = await Promise.all(attachments.map((file) => savedFile(dataDir, sessionId, file, signal)));
  const copy = (path: string): Promise<string> => workingCopy(dataDir, sessionId, path);
  const files = await Promise.all(saved.flatMap((one) => one.files).map(async (file) => (file.path === undefined ? file : {
    ...file,
    path: await copy(file.path),
    ...(file.textPath === undefined ? {} : { textPath: await copy(file.textPath) }),
    ...(file.originalPath === undefined ? {} : { originalPath: await copy(file.originalPath) }),
  })));
  const notes = saved.flatMap(({ notes: own = [], problem }, i) => (
    problem === undefined ? own : [...own, `"${attachments[i]!.name}" can't be shown: ${asSentence(problem)}`]
  ));
  return { files, notes: notes.map((note) => `[${note}]`) };
}

function textBlock(name: string, text: string): string {
  return `<attachment name="${name}">\n${text}\n</attachment>`;
}

interface AboutText {
  /** How many lines it has. */
  readonly totalLines: number;
  /** What its last line says of the whole. */
  readonly remark: string | undefined;
}

/** What there is to say of the kept texts of Office files. Those files stay as they are. */
const keptTexts = new Map<string, Promise<AboutText>>();

async function lookAt(path: string): Promise<AboutText> {
  const { size } = await stat(path);
  const end = await bytesOfFile(path, Math.max(0, size - REMARK_CHARS), size);
  return { totalLines: await countLines(path), remark: remarkAtEnd(end.toString()) };
}

function aboutKept(path: string): Promise<AboutText> {
  const known = keptTexts.get(path);
  if (known) return known;
  const about = lookAt(path);
  about.catch(() => keptTexts.delete(path));
  keptTexts.set(path, about);
  return about;
}

const NO_TEXT = 'It holds no text that can be read.';

/** The text a file begins with, or why there is none, as a sentence. */
async function textOf(dataDir: string, sessionId: string, file: AttachmentRecord, maxChars: number, signal: AbortSignal | undefined): Promise<FileText | string> {
  const text = file.dataBase64 === undefined ? undefined : attachedText(file.dataBase64);
  if (text !== undefined) return { text, isWhole: true, isLineCut: false, lines: text.split('\n').length };
  const path = await keptFile(dataDir, sessionId, file);
  if (path === undefined) return NO_TEXT;
  const office = await officeTextFile(path, signal);
  if (office?.problem !== undefined) return `Its text can't be read: ${asSentence(office.problem)}`;
  if (!office && file.storedAs === undefined) return NO_TEXT;
  const place = realPath(office?.path ?? path);
  const part = await readTextPart(place, { maxChars });
  if (!part) return NO_TEXT;
  const about = office && await aboutKept(place);
  return asFileText(part, part.total ?? about?.totalLines, about?.remark);
}

const pathForAgent = ({ id, name }: AttachmentRecord): string => `${ATTACHMENT_PATH}${id}/${name}`;

/**
 * A message for GoodVibes' own agent: the text of every attached file is in it, or its beginning with how to get at the
 * rest, and only pictures and PDFs stay attached. `window` is how much its model takes, in tokens. Fails as soon as `signal`
 * says stop.
 */
export async function withAttachedTexts<M extends MessageWithFiles>(
  dataDir: string,
  sessionId: string,
  given: M,
  window?: number,
  signal?: AbortSignal,
): Promise<M> {
  const message = await withContents(dataDir, sessionId, given);
  const attachments = message.attachments ?? [];
  const isToRead = (file: AttachmentRecord): boolean => hasContent(file) && !isPictureOrPdf(file);
  const isStoredMedia = (file: AttachmentRecord): boolean => file.dataBase64 === undefined && file.storedAs !== undefined && isPictureOrPdf(file);
  const files = attachments.filter(isToRead);
  if (files.length === 0 && !attachments.some(isStoredMedia)) return message;

  const attached = (file: AttachmentRecord): string => `${whoAttached(message.role)} the file "${file.name}" (${fileSizeText(file.sizeBytes)})`;
  /** What the model is told of a file it can't be given. */
  const without = async (file: AttachmentRecord, why: string): Promise<string> => {
    const path = await keptFile(dataDir, sessionId, file);
    if (path === undefined) return `[${attached(file)}, but it is not here any more.]`;
    return `[${attached(file)}. ${why} Commands find it at "${await workingCopy(dataDir, sessionId, path)}".]`;
  };

  // The message can hold the texts of files it names, which leave at least half of the room.
  const room = files.length === 0 ? 0 : Math.max(roomForTexts(window) / 2, roomForTexts(window) - await doInSteps(countTokens(message.content)));
  const texts = await Promise.all(files.map((file) => textOf(dataDir, sessionId, file, room * CHARS_PER_TOKEN, signal)));
  const blocks = await Promise.all(withinRoom(texts, room).map(async (given, i) => {
    const file = files[i]!;
    if (typeof given === 'string') return without(file, given);
    const block = textBlock(file.name, given.text);
    if (given.isWhole) return block;
    const { shown, next } = partShown(given);
    const rows = !given.isLineCut && /\.xlsx$/i.test(file.name) ? ', one for each row' : '';
    const remark = given.remark === undefined ? '' : ` Its last line says: ${given.remark}`;
    return `${block}\n\n${await without(file, `These are only ${shown}${rows}. \`read\` gives more of it: path "${pathForAgent(file)}", ${next}.${remark}`)}`;
  }));

  const media = await Promise.all(attachments.filter((file) => !isToRead(file)).map(async (file): Promise<{ readonly files?: AttachmentRecord[]; readonly note?: string }> => {
    if (!isStoredMedia(file)) return { files: [file] };
    if (file.mimeType === 'application/pdf') {
      const path = await keptFile(dataDir, sessionId, file);
      return path === undefined ? { note: await without(file, '') } : { files: [{ ...file, path }] };
    }
    const { files: saved, notes = [], problem = '' } = await savedFile(dataDir, sessionId, file, signal);
    const pictures = saved.filter((picture) => picture.dataBase64 !== undefined);
    if (pictures.length === 0) return { note: await without(file, `It can't be shown. ${problem}`.trim()) };
    return { files: pictures, ...(notes.length > 0 ? { note: `[${notes.join(' ')}]` } : {}) };
  }));
  return {
    ...message,
    content: [message.content, ...blocks, ...media.flatMap(({ note }) => note ?? [])].filter(Boolean).join('\n\n'),
    attachments: media.flatMap(({ files: shownToModel = [] }) => shownToModel),
  };
}

const attachedFile = (sink: EventSink, sessionId: string, idAndName: string): AttachmentRecord | undefined =>
  sink.findAttachment(sessionId, idAndName.split('/', 1)[0]!) ?? sink.findAttachment(sessionId, idAndName.replace(/^[^/]*\/(?=.)/, ''));

/** A file of the conversation as it was attached, for a tool that passes it on, by the ID and the name a message has it under. */
export function fileOfConversation(sink: EventSink, dataDir: string, sessionId: string, idAndName: string): FileOfConversation | undefined {
  const file = attachedFile(sink, sessionId, idAndName);
  return file && { name: file.name, sizeBytes: file.sizeBytes, path: async () => realPath(await neededFile(dataDir, sessionId, file)) };
}

/** The same for the agent's own tool for reading. */
export async function readAttachment(sink: EventSink, dataDir: string, sessionId: string, idAndName: string, signal: AbortSignal | undefined): Promise<AttachedFile | undefined> {
  const given = attachedFile(sink, sessionId, idAndName);
  if (!given) return undefined;
  const file = await withContent(dataDir, sessionId, given);
  if (file.dataBase64 !== undefined) {
    if (isPictureOrPdf(file)) return { bytes: Buffer.from(file.dataBase64, 'base64') };
    const text = attachedText(file.dataBase64);
    if (text !== undefined) return { bytes: Buffer.from(file.dataBase64, 'base64'), text };
  }
  const path = await neededFile(dataDir, sessionId, given);
  const textPath = (await officeTextFile(path, signal))?.path;
  const forCommands = await workingCopy(dataDir, sessionId, path);
  if (textPath === undefined) return { file: realPath(path), forCommands };
  const place = realPath(textPath);
  return { file: place, forCommands, ...await aboutKept(place) };
}

/** A page, or why it can't be shown. */
export type ShownPicture = { readonly pageCount: number } & ({ readonly mimeType: string; readonly dataBase64: string } | { readonly problem: string });

/** One page of the picture kept at `path`, counted from 1, as a PNG or JPEG that every browser shows. */
async function pageToShow(path: string, bytes: Uint8Array | undefined, page: number, limits?: PictureLimits): Promise<ShownPicture> {
  const { picture, pageCount } = await picturePage(path, bytes, page, limits);
  if (!picture) throw new Error(`It has only ${pageCount} ${pageCount === 1 ? 'page' : 'pages'}.`);
  const [shown = picture] = isLost(picture) ? [] : await picturesWithin(picture.bytes, { alsoTakes: ['image/webp', 'image/gif'], maxSide: SHOWN_SIDE });
  return isLost(shown) ? { problem: shown.problem, pageCount } : { mimeType: shown.mimeType, dataBase64: Buffer.from(shown.bytes).toString('base64'), pageCount };
}

export async function pictureToShow(dataDir: string, sessionId: string, given: AttachmentRecord, page: number): Promise<ShownPicture> {
  const file = await withContent(dataDir, sessionId, given);
  if (file.dataBase64 === undefined) return pageToShow(await neededFile(dataDir, sessionId, file), undefined, page, SMALLER_PICTURE);
  const bytes = Buffer.from(file.dataBase64, 'base64');
  return pageToShow(keptPath(dataDir, sessionId, file.name, hashOf(bytes)), bytes, page, SMALLER_PICTURE);
}

export const mailPictureToShow = (dataDir: string, id: string, fetchFile: () => Promise<Uint8Array>, page: number): Promise<ShownPicture> =>
  fromMailFile(dataDir, id, fetchFile, async (path) => pageToShow(path, await readFile(path), page));

/** A message for an outside program: it names the file of everything attached, and holds the short texts. */
export async function withAttachedFiles(
  dataDir: string,
  sessionId: string,
  text: string,
  attachments: readonly AttachmentRecord[],
  signal: AbortSignal | undefined,
): Promise<{ readonly text: string; readonly files: readonly AttachmentRecord[] }> {
  const { files, notes } = await filesForProgram(dataDir, sessionId, attachments, signal);
  // Older messages hold the text of a file in their own, and only its name beside it.
  const named = files.filter((file) => file.path !== undefined || !text.includes(`<attachment name="${file.name}">`));
  const texts = files.flatMap((file) => {
    if (file.dataBase64 === undefined || file.sizeBytes > SHORT_TEXT_BYTES || isPictureOrPdf(file)) return [];
    const short = attachedText(file.dataBase64);
    return short === undefined ? [] : [textBlock(file.name, short)];
  });
  return { files, text: [withAttachmentPaths(text, named), ...notes, ...texts].filter(Boolean).join('\n\n') };
}

/** A prompt that names long texts it does not hold, with where each is: a file for an outside program, a tool for GoodVibes' own agent. */
export async function withLongTexts(
  dataDir: string,
  chat: Pick<SessionRecord, 'id' | 'driverId'>,
  prompt: string,
  texts: readonly LongText[],
): Promise<string> {
  const { files } = chat.driverId === 'native' ? { files: [] } : await filesForProgram(dataDir, chat.id, texts.map(({ name, text }) => {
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
  signal: AbortSignal,
): Promise<Pick<DriverSessionOptions, 'history' | 'historyTokens'>> {
  const history = await Promise.all(messages.slice(newestWithin(messages, historyTokens).from).map(async ({ role, content, attachments }) => {
    const { files, notes } = await filesForProgram(dataDir, sessionId, (attachments ?? []).filter(hasContent), signal);
    return { role, content: files.length === 0 ? content : [withAttachmentPaths('', files, role), ...notes, content].filter(Boolean).join('\n\n') };
  }));
  return { history, historyTokens };
}

export async function removeAttachmentFiles(dataDir: string, sessionId: string): Promise<void> {
  await removeTree(filesPath(dataDir, sessionId));
}
