/** The files that somebody names with an `@` in a message: their texts go to the agent behind it. */
import { mentionsIn } from '@goodvibes/client-runtime';
import { fileInMessage, fileLeftOut, withoutFileTexts } from '@goodvibes/contracts';
import { Pace } from '@goodvibes/sandbox';
import {
  findNamedFile,
  isSensitiveWorkspaceFilePath,
  readTextPart,
  sameFileAs,
  tokensOfText,
  whyUnreadable,
  type NamedFile,
} from '@goodvibes/tools-core';
import { asFileText, CHARS_PER_TOKEN, partShown, sharesOf, withinRoom, type FileText } from './texts-in-window.ts';

/** A beginning that is shorter says nothing. */
const LEAST_TOKENS = 50;
const NO_ROOM = 'no room left for it in this message';

export interface MentionedFilesOptions {
  /** The folder the agent works in, where the names begin. */
  readonly folder: string;
  /** Whether the agent may read this file without asking for it. */
  readonly mayRead: (name: string) => Promise<boolean>;
  /** How many tokens the texts can take, given how many bytes there are. */
  readonly roomFor: (bytes: number) => Promise<number>;
  /** GoodVibes' own agent has `read` for the rest of a long file. */
  readonly isOwnAgent: boolean;
}

function find(folder: string, name: string): NamedFile | string | undefined {
  const found = findNamedFile(folder, name);
  return typeof found === 'object' && isSensitiveWorkspaceFilePath(found.place) ? 'a file that may hold secrets' : found;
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
 * The message with the files behind it that it names and that it does not have yet. When they are longer together than the
 * model takes, the short ones go along whole and the long ones share what is left. Which files go without their text, and
 * why, stands in the message too.
 */
export async function withMentionedFiles(content: string, { folder, mayRead, roomFor, isOwnAgent }: MentionedFilesOptions): Promise<string> {
  const { text, files: given } = withoutFileTexts(content);
  const isGiven = new Set(given.map(({ name }) => name));
  const looked = new Map<string, ReturnType<typeof find>>();
  const files = new Map<string, NamedFile & { readonly name: string }>();
  const missing = new Map<string, string>();
  const pace = new Pace();
  for (const names of mentionsIn(text)) {
    let why: readonly [name: string, why: string] | undefined;
    for (const name of names) {
      if (pace.isDue()) await pace.rest();
      if (!looked.has(name)) looked.set(name, isGiven.has(name) ? undefined : find(folder, name));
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

  const readable: (NamedFile & { readonly name: string })[] = [];
  for (const file of files.values()) {
    if (await mayRead(file.name)) readable.push(file);
    else missing.set(file.name, "the permission level doesn't let the agent read it by itself");
  }
  if (readable.length === 0 && missing.size === 0) return content;

  const all = await roomFor(readable.reduce((bytes, { size }) => bytes + size, 0));
  const room = Math.max(all / 2, all - tokensOfText(content));
  const shares = sharesOf(readable.map(({ size }) => size), room * CHARS_PER_TOKEN);
  const texts: (FileText | string)[] = [];
  for (const [i, file] of readable.entries()) texts.push(await readFrom(file, shares[i]!));
  const blocks = withinRoom(texts, room).flatMap((shown, i) => {
    const { name } = readable[i]!;
    if (typeof shown === 'string' || (!shown.isWhole && tokensOfText(shown.text) < LEAST_TOKENS)) {
      missing.set(name, typeof shown === 'string' ? shown : NO_ROOM);
      return [];
    }
    if (shown.isWhole) return fileInMessage(name, shown.text);
    const part = partShown(shown);
    const rest = isOwnAgent ? `\`read\` gives more of it from ${part.next} on.` : 'The rest is in the file.';
    return fileInMessage(name, `${shown.text}\n[These are only ${part.shown}. ${rest}]`, true);
  });
  return [content, ...[...missing].map(([name, why]) => fileLeftOut(name, why)), ...blocks].join('\n\n');
}
