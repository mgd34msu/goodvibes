/**
 * The files that somebody names with an `@` in a message: their texts go to the agent behind it. Pictures, PDFs and Office
 * files go as if they had been attached.
 */
import { lstatSync } from 'node:fs';
import { eachMention, fileAttached, fileInMessage, fileLeftOut, NAMED_FILE, sentParts, type AttachmentRecord } from '@goodvibes/contracts';
import { doInSteps, Pace } from '@goodvibes/sandbox';
import {
  asAttachment,
  attachedAs,
  countTokens,
  findNamedFile,
  isSensitiveByOtherName,
  isSensitiveWorkspaceFilePath,
  readTextPart,
  sameFileAs,
  tokensOfText,
  whyUnreadable,
  type NamedFile,
} from '@goodvibes/tools-core';
import { isPictureOrPdf } from './attachment-files.ts';
import { asFileText, CHARS_PER_TOKEN, partShown, sharesOf, withinRoom, type FileText } from './texts-in-window.ts';

/** A beginning that is shorter says nothing. */
const LEAST_TOKENS = 50;
const NO_ROOM = 'no room left for it in this message';

export interface MessageToSend {
  readonly content: string;
  readonly attachments: readonly AttachmentRecord[];
}

export interface MentionedFilesOptions {
  /** The folder the agent works in, where the names begin. */
  readonly folder: string;
  /** Whether the agent may read this file without asking for it. */
  readonly mayRead: (name: string) => Promise<boolean>;
  /** How many tokens the texts can take, given how many bytes there are. */
  readonly roomFor: (bytes: number) => Promise<number>;
  /** Puts the file at this real path into its attachment. `others` are in the message already. */
  readonly attach: (file: AttachmentRecord, path: string, others: readonly AttachmentRecord[]) => Promise<AttachmentRecord>;
  /** GoodVibes' own agent has `read` for the rest of a long file. */
  readonly isOwnAgent: boolean;
  /** The files are on the computer of the user, and the agent works on another one. */
  readonly isElsewhere?: boolean | undefined;
}

async function find(folder: string, name: string): Promise<NamedFile | string | undefined> {
  const found = findNamedFile(folder, name);
  if (typeof found !== 'object') return found;
  const file = lstatSync(found.path, { throwIfNoEntry: false });
  const isSecret = isSensitiveWorkspaceFilePath(found.place) || (file && await isSensitiveByOtherName(folder, found.path, file));
  return isSecret ? 'a file that may hold secrets' : found;
}

/** A file, or its beginning. A string says why there is none. */
async function readFrom({ path, size }: NamedFile, maxChars: number): Promise<FileText | string> {
  if (size === 0) return { text: '', isWhole: true, isLineCut: false };
  if (maxChars < size && maxChars < LEAST_TOKENS * CHARS_PER_TOKEN) return NO_ROOM;
  try {
    const part = await readTextPart(path, { maxChars });
    return part ? asFileText(part) : 'not a text';
  } catch (err) {
    return whyUnreadable(err);
  }
}

/**
 * The message with the files behind it that it names and that it does not have yet. When their texts are longer together
 * than the model takes, the short ones go along whole and the long ones share what is left. Which files only stand there by
 * name, and why, is in the message too.
 */
export async function withMentionedFiles(
  message: MessageToSend,
  { folder, mayRead, roomFor, attach, isOwnAgent, isElsewhere = false }: MentionedFilesOptions,
): Promise<MessageToSend> {
  const { text, files: along, outputs } = sentParts(message.content);
  // It can be sent once more, and name other files now.
  const isThere = (name: string): boolean =>
    message.attachments.some((file) => file.id.startsWith(NAMED_FILE) && file.name === attachedAs(name));
  const given = along.filter(({ name, isAttached }) => !isAttached || isThere(name));
  const attachedNames = new Set(given.flatMap(({ name, isAttached }) => (isAttached ? [attachedAs(name)] : [])));
  const attachments = message.attachments.filter(({ id, name }) => !id.startsWith(NAMED_FILE) || attachedNames.has(name));

  const isGiven = new Set(given.map(({ name }) => name));
  const looked = new Map<string, Awaited<ReturnType<typeof find>>>();
  const files = new Map<string, NamedFile & { readonly name: string }>();
  const missing = new Map<string, string>();
  const pace = new Pace();
  for (const { names } of eachMention(text)) {
    let why: readonly [name: string, why: string] | undefined;
    for (const name of names) {
      if (pace.isDue()) await pace.rest();
      if (!looked.has(name)) looked.set(name, isGiven.has(name) ? undefined : await find(folder, name));
      const found = looked.get(name);
      if (typeof found === 'object') {
        const known = files.get(found.path);
        if (!known) files.set(found.path, { ...found, name });
        else if (known.name !== name) missing.set(name, sameFileAs(known.name));
      }
      if (typeof found === 'object' || isGiven.has(name)) {
        why = undefined;
        break;
      }
      if (found !== undefined) why ??= [name, found];
    }
    if (why) missing.set(...why);
  }

  const texts: (NamedFile & { readonly name: string })[] = [];
  const attached: string[] = [];
  for (const file of files.values()) {
    if (!(await mayRead(file.name))) {
      missing.set(file.name, "the permission level doesn't let the agent read it by itself");
      continue;
    }
    try {
      const kind = file.size > 0 ? asAttachment(file.name, file.path) : undefined;
      if (kind) {
        attachments.push(await attach(kind, file.path, attachments));
        attached.push(fileAttached(file.name));
      } else texts.push(file);
    } catch (err) {
      missing.set(file.name, whyUnreadable(err));
    }
  }

  const all = texts.length === 0 ? 0 : await roomFor(texts.reduce((bytes, { size }) => bytes + size, 0));
  // Attached files that are not to be looked at take the other half with their texts.
  const forTexts = isOwnAgent && attachments.some((file) => !isPictureOrPdf(file)) ? all / 2 : all;
  const room = texts.length === 0 ? 0 : Math.max(forTexts / 2, forTexts - await doInSteps(countTokens(message.content)));
  const shares = sharesOf(texts.map(({ size }) => size), room * CHARS_PER_TOKEN);
  const read: (FileText | string)[] = [];
  for (const [i, file] of texts.entries()) read.push(await readFrom(file, shares[i]!));
  const blocks = withinRoom(read, room).flatMap((shown, i) => {
    const { name } = texts[i]!;
    if (typeof shown === 'string' || (!shown.isWhole && tokensOfText(shown.text) < LEAST_TOKENS)) {
      missing.set(name, typeof shown === 'string' ? shown : NO_ROOM);
      return [];
    }
    if (shown.isWhole) return fileInMessage(name, shown.text);
    const part = partShown(shown);
    const rest = isElsewhere ? "The rest is on the user's computer, out of reach of your tools."
      : isOwnAgent ? `\`read\` gives more of it from ${part.next} on.` : 'The rest is in the file.';
    return fileInMessage(name, `${shown.text}\n[These are only ${part.shown}. ${rest}]`, true);
  });
  const behind = [...[...missing].map(([name, why]) => fileLeftOut(name, why)), ...attached, ...blocks];
  if (behind.length === 0 && given.length === along.length) return { content: message.content, attachments };
  const before = given.length === along.length ? [message.content] : [...outputs, { block: text }, ...given].map(({ block }) => block);
  return { content: [...before, ...behind].join('\n\n'), attachments };
}
