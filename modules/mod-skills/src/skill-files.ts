/** What the agent reads of a skill: its text and the files beside it, part by part, and where its commands find them. */
import { isUtf8 } from 'node:buffer';
import { closeSync, fstatSync, read } from 'node:fs';
import { promisify } from 'node:util';
import { fileSizeText, fileText } from '@goodvibes/contracts';
import { filesBelow, openFolder, TO_READ, wholeCharacters, type HeldFolder } from '@goodvibes/sandbox';

const readBytes = promisify(read);

/** So much of a file is looked at to tell a text from other files. */
const TOLD_BY_BYTES = 64 * 1024;
/** No character of a text has more bytes. */
const LONGEST_CHARACTER = 4;
/** So many files are named with the text of a skill. */
const NAMED_FILES = 100;

export interface PartWanted {
  /** The byte to begin with. */
  readonly from: number;
  /** How many bytes the answer may have. */
  readonly maxBytes: number;
}

export interface SkillAnswer {
  readonly output: string;
  readonly isError?: boolean;
  /** What it is, in a few words. */
  readonly detail?: string;
}

/** The folder of a skill as commands have it. */
export interface CopiedFolder {
  readonly path: string;
  /** What can't be read, and so is missing in it. */
  readonly leftOut: readonly string[];
}

export interface SkillFolder {
  /** Its real path. */
  readonly path: string;
  /** Puts it where the commands of the session find it. `undefined` where nothing can be put. */
  readonly forCommands: () => Promise<CopiedFolder | undefined>;
  readonly signal?: AbortSignal | undefined;
}

/** How the bytes of a text become characters. */
interface Writing {
  /** Every character begins at a multiple of it. */
  readonly unit: 1 | 2;
  /** How much of these bytes is whole characters. */
  readonly whole: (bytes: Buffer) => number;
  readonly decode: (bytes: Buffer) => string;
}

interface TextSource extends Writing {
  readonly size: number;
  readonly read: (from: number, to: number) => Promise<Buffer>;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err)).replace(/\.?$/, '.');
const codeOf = (err: unknown): string => (err instanceof Error && 'code' in err ? String(err.code) : '');

const UTF8: Writing = { unit: 1, whole: wholeCharacters, decode: (bytes) => bytes.toString('utf8') };

function utf16(name: 'utf-16le' | 'utf-16be'): Writing {
  return {
    unit: 2,
    whole: (bytes) => {
      const even = bytes.length - (bytes.length % 2);
      if (even === 0) return 0;
      const last = name === 'utf-16le' ? bytes.readUInt16LE(even - 2) : bytes.readUInt16BE(even - 2);
      // The first half of a character that has two.
      return last >= 0xd800 && last <= 0xdbff ? even - 2 : even;
    },
    decode: (bytes) => new TextDecoder(name).decode(bytes),
  };
}

/** How the text is written in a file that begins like this. `undefined` when it holds something else. */
function writingOf(head: Buffer, size: number): Writing | undefined {
  const name = head[0] === 0xff && head[1] === 0xfe ? 'utf-16le' : head[0] === 0xfe && head[1] === 0xff ? 'utf-16be' : undefined;
  if (name) {
    const writing = utf16(name);
    return writing.decode(head).includes('\0') ? undefined : writing;
  }
  const whole = head.length < size ? head.subarray(0, wholeCharacters(head)) : head;
  if (fileText(whole) === undefined) return undefined;
  // Older Windows programs write one byte for each letter.
  return isUtf8(whole) ? UTF8 : { ...UTF8, decode: (bytes) => fileText(bytes) ?? UTF8.decode(bytes) };
}

/** A part of a text, which begins and ends between two characters, with what there is to say of it. */
async function partOf(source: TextSource, { from, maxBytes }: PartWanted): Promise<{ readonly output: string; readonly said?: string }> {
  const { size, unit, whole, decode } = source;
  const note = (which: string, next: number): string => (next < size
    ? `\n\n[Truncated skill content: ${which} (cap ${maxBytes} bytes). Read on with \`from: ${next}\`.]`
    : `\n\n[This is the end: ${which}.]`);
  const bytesSaid = (start: number, end: number): string => `bytes ${start} to ${end} of ${size}`;
  const noteBytes = from === 0 && size <= maxBytes ? 0 : Buffer.byteLength(note(bytesSaid(size, size), size - 1));
  // At least one character, or reading on would never end.
  const room = Math.max(maxBytes > noteBytes ? maxBytes - noteBytes : maxBytes, LONGEST_CHARACTER);
  const before = unit === 2 ? from % 2 : Math.min(from, LONGEST_CHARACTER - 1);
  const around = await source.read(from - before, from + room);
  // The character that `from` lies in the middle of comes whole.
  const start = unit === 2 ? 0 : whole(around.subarray(0, before));
  const first = from - before + start;
  const bytes = around.subarray(start, start + room);
  const part = first + bytes.length < size ? bytes.subarray(0, whole(bytes)) : bytes;
  const end = first + part.length;
  if (first === 0 && end === size) return { output: decode(part) };
  const which = bytesSaid(first, end);
  return { output: `${decode(part)}${note(which, end)}`, said: which };
}

async function answerOf(source: TextSource, wanted: PartWanted, name: string): Promise<SkillAnswer> {
  if (source.size === 0) return { output: `(${name} is empty)`, detail: name };
  if (wanted.from >= source.size) return { output: `${name} has only ${source.size} bytes, so nothing comes from byte ${wanted.from} on.`, isError: true };
  const { output, said } = await partOf(source, wanted);
  return { output, detail: said === undefined ? name : `${name} (truncated: ${said})` };
}

/** Where commands find the folder or something in it, as sentences. */
async function placeSaid({ forCommands, signal }: SkillFolder, say: (folder: CopiedFolder) => string): Promise<string> {
  try {
    const copied = await forCommands();
    return copied ? say(copied) : '';
  } catch (err) {
    if (signal?.aborted) throw err;
    return `The files of the skill can't be put where commands find them: ${messageOf(err)}`;
  }
}

/** The files of a skill beside its text, or those below one of its folders. */
async function namesIn(top: HeldFolder, signal: AbortSignal | undefined, below = ''): Promise<readonly string[]> {
  const names: string[] = [];
  for await (const { path, kind } of filesBelow(top, (name) => name === '.git', signal)) {
    if (kind === 'empty folder' || (below ? !path.startsWith(`${below}/`) : /^SKILL\.md$/i.test(path))) continue;
    names.push(`${path}${kind === 'link' ? ' (a link)' : kind === 'closed folder' ? '/ (closed)' : ''}`);
  }
  return names;
}

function listed(names: readonly string[]): string {
  const more = names.length - NAMED_FILES;
  return [...names.slice(0, NAMED_FILES).map((name) => `- ${name}`), ...(more > 0 ? [`- … and ${more} more`] : [])].join('\n');
}

/** The text of a skill. With its beginning come the names of its files. */
export async function readSkillText(name: string, content: string, folder: SkillFolder | undefined, wanted: PartWanted): Promise<SkillAnswer> {
  const bytes = Buffer.from(content);
  const answer = await answerOf({ ...UTF8, size: bytes.length, read: async (from, to) => bytes.subarray(from, to) }, wanted, name);
  if (!folder || wanted.from > 0) return answer;
  const { path, signal } = folder;
  let names: readonly string[];
  try {
    const top = openFolder(path);
    try {
      names = await namesIn(top, signal);
    } finally {
      top.close();
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    return { ...answer, output: `${answer.output}\n\n[The files beside this text can't be listed: ${messageOf(err)}]` };
  }
  if (names.length === 0) return answer;
  const place = await placeSaid(folder, (copy) => [
    `Commands find this folder at "${copy.path}". Paths in the text above begin there.`,
    ...(copy.leftOut.length > 0 ? [`What GoodVibes may not read is missing there: ${copy.leftOut.join(', ')}.`] : []),
  ].join(' '));
  return { ...answer, output: `${answer.output}\n\n[Files of this skill, to be read with \`file\`:\n${listed(names)}${place && `\n${place}`}]` };
}

const failed = (...sentences: readonly string[]): SkillAnswer => ({ output: sentences.filter(Boolean).join(' '), isError: true });

/** What there is to say of an opened file of a skill, or a part of its text. */
async function readOpened(fd: number, name: string, wanted: PartWanted, findIt: () => Promise<string>): Promise<SkillAnswer> {
  const opened = fstatSync(fd);
  const readPart = async (from: number, to: number): Promise<Buffer> => {
    const { buffer, bytesRead } = await readBytes(fd, Buffer.allocUnsafe(to - from), 0, to - from, from);
    return buffer.subarray(0, bytesRead);
  };
  const writing = opened.isFile() ? writingOf(await readPart(0, TOLD_BY_BYTES), opened.size) : undefined;
  if (!writing) return failed(`${name} (${fileSizeText(opened.size)}) holds no text that can be read.`, await findIt());
  const answer = await answerOf({ ...writing, size: opened.size, read: readPart }, wanted, name);
  if (answer.isError || wanted.from > 0) return answer;
  const place = await findIt();
  return { ...answer, output: `${answer.output}${place && `\n\n[${place}]`}` };
}

/** Where a link leads. `undefined`: it is none. */
function targetOf(folder: HeldFolder, name: string): string | undefined {
  try {
    return folder.target(name).toString();
  } catch {
    return undefined;
  }
}

/** A file of a skill by its path in the folder. No link is followed, and nothing outside of the folder can be named. */
export async function readSkillFile(name: string, file: string, folder: SkillFolder | undefined, wanted: PartWanted): Promise<SkillAnswer> {
  if (!folder) return failed(`Skill "${name}" is only a text and has no files. Read it without \`file\`.`);
  const parts = file.split('/').filter((part) => part !== '' && part !== '.');
  const path = parts.join('/');
  const last = parts.at(-1);
  if (file.startsWith('/') || last === undefined || parts.includes('..')) {
    return failed(`"${file}" is not a path in the folder of skill "${name}". Give it as it stands in the list of its files, such as "scripts/run.sh".`);
  }
  const findIt = (): Promise<string> => placeSaid(folder, (copy) => `Commands find it at "${copy.path}/${path}".`);
  const top = openFolder(folder.path);
  let [around, depth] = [top, 0];
  try {
    const others = async (below = ''): Promise<string> => {
      const names = await namesIn(top, folder.signal, below);
      return names.length > 0 ? `These are there:\n${listed(names)}` : 'There are none.';
    };
    const noSuch = async (): Promise<SkillAnswer> => failed(`Skill "${name}" has no file "${path}".`, await others());
    if (parts.includes('.git')) return await noSuch();
    let fd: number;
    try {
      for (; depth < parts.length - 1; depth += 1) {
        const above = around;
        around = above.folder(parts[depth] ?? '');
        if (above !== top) above.close();
      }
      fd = around.open(last, TO_READ);
    } catch (err) {
      const code = codeOf(err);
      if (code === 'ENOENT') return await noSuch();
      if (code !== 'ELOOP' && code !== 'ENOTDIR') return failed(`"${path}" can't be read: ${messageOf(err)}`);
      const target = targetOf(around, parts[depth] ?? '');
      if (target === undefined) return await noSuch();
      return failed(`"${parts.slice(0, depth + 1).join('/')}" is a link to "${target}", and links aren't followed here.`, await findIt());
    }
    try {
      if (fstatSync(fd).isDirectory()) return failed(`"${path}" is a folder.`, await others(path));
      return await readOpened(fd, `${name}: ${path}`, wanted, findIt);
    } finally {
      closeSync(fd);
    }
  } finally {
    if (around !== top) around.close();
    top.close();
  }
}
