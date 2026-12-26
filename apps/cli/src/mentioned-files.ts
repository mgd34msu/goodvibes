/** Files that are named with `@` in a message: their names while they are typed, and what of them goes to the agent. */
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { mentionsIn, type GoodVibesClient } from '@goodvibes/client-runtime';
import { fileInMessage, fileLeftOut } from '@goodvibes/contracts';
import type { ProjectFiles } from '@goodvibes/daemon';
import { amountText, newLinesIn, resolvePathThroughSymlinks, shownParts, startSizeOf } from '@goodvibes/sandbox';
import { findNamedFile, sameFileAs, whyUnreadable } from '@goodvibes/tools-core';
import { isOnThisComputer } from './session-folder.ts';
import { stripAllAnsi } from './tui/ansi-sanitize.ts';
import { FILES_OVER_SSH } from './tui/setting-switches.ts';
import { contextWindowOf } from './waiting-note.ts';

/** What goes along of all files together, unless the model takes less. */
const SHOWN_TOGETHER = 400 * 1024;
/** Up to here nobody has to be asked what the model takes. */
const ALWAYS_FITS = 64 * 1024;

/** Control characters, and the ones that turn the direction of a text, must not reach the terminal. */
export const UNSAFE_COMPLETION_CHARS_RE = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;

export interface FilePage {
  /** Paths from the folder; those of folders end with a slash. */
  readonly files: readonly string[];
  /** Missing from a service up to 4.4.0, as are the two after it. */
  readonly total?: number | undefined;
  /** Where the next page begins. */
  readonly next?: number | undefined;
  /** The files are still being looked through. Asked with `wait`, the answer comes when that is done. */
  readonly isListing?: boolean | undefined;
}

type FilesWanted = { readonly query: string; readonly limit: number; readonly offset?: number | undefined; readonly wait?: boolean | undefined };

let ownList: Promise<ProjectFiles> | undefined;
/** For a service on another computer, which doesn't have the files of this one. */
const listHere = (): Promise<ProjectFiles> => ownList ??= import('@goodvibes/daemon').then((service) => new service.ProjectFiles({}));

/** Finds files of a folder on this computer by a part of their path. */
export async function findFilesHere(
  client: GoodVibesClient,
  folder: string,
  { query, limit, offset = 0, wait = false }: FilesWanted,
  signal: AbortSignal,
): Promise<FilePage> {
  const wanted = { query, limit, offset, wait };
  const page = isOnThisComputer(client)
    ? await client.call<FilePage>('workspace.files', { cwd: folder, ...wanted }, { signal })
    : await (await listHere()).find(resolvePathThroughSymlinks(folder), wanted, signal);
  return { ...page, files: page.files.filter((path) => !UNSAFE_COMPLETION_CHARS_RE.test(path)) };
}

const FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** What of a file goes along: up to `shown` bytes. A string says why nothing does. */
function textFrom(path: string, shown: number, canRead: boolean): FileText | string {
  let fd: number | undefined;
  try {
    fd = openSync(path, FLAGS);
    const stats = fstatSync(fd);
    return stats.isFile() ? textOf(fd, stats.size, shown, canRead) ?? 'not a text' : 'not a regular file';
  } catch (err) {
    return whyUnreadable(err);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readAt(fd: number, position: number, length: number): Buffer {
  const bytes = Buffer.allocUnsafe(length);
  let at = 0;
  for (let read = 1; read > 0 && at < length; at += read) read = readSync(fd, bytes, at, length - at, position + at);
  return bytes.subarray(0, at);
}

interface FileText {
  readonly text: string;
  readonly isCut: boolean;
  readonly size: number;
}

/** A file of up to `shown` bytes as it is, of a longer one the beginning and the end. Undefined when it isn't text. */
function textOf(fd: number, size: number, shown: number, canRead: boolean): FileText | undefined {
  if (size <= shown) {
    const all = readAt(fd, 0, size);
    return all.includes(0) ? undefined : { text: all.toString('utf8'), isCut: false, size };
  }
  const startSize = startSizeOf(shown);
  const endSize = shown - startSize;
  const { first, last } = shownParts(readAt(fd, 0, startSize), readAt(fd, size - endSize, endSize));
  if (first.includes(0) || last.includes(0)) return undefined;
  const [start, line] = [first.toString('utf8'), newLinesIn(first) + 1];
  const missing = `${amountText(size - first.length - last.length)} of ${amountText(size)}, from ${start.endsWith('\n') ? '' : 'within '}line ${line} on`;
  const rest = canRead ? 'Read that part from the file itself.' : "The file is on the user's computer, out of reach of your tools.";
  return { text: `${start.replace(/\n$/, '')}\n[Left out here: ${missing}. ${rest}]\n${last.toString('utf8')}`, isCut: true, size };
}

/**
 * A message with the files behind it that are named in it. When they are longer together than `upTo` bytes, the short ones
 * go along whole and the long ones share what is left. `canRead` says whether the agent has access to them itself.
 */
export function expandAtFileMentions(
  prompt: string,
  cwd: string,
  { upTo = SHOWN_TOGETHER, canRead = true }: { readonly upTo?: number | undefined; readonly canRead?: boolean | undefined } = {},
): {
  readonly expanded: string;
  readonly attachedFiles: readonly string[];
  readonly warnings: readonly string[];
  readonly shortened: readonly string[];
} {
  const warnings: string[] = [];
  const shortened: string[] = [];
  const missing: string[] = [];
  const leaveOut = (name: string, why: string): void => {
    warnings.push(`Skipped @${name}: ${why}`);
    missing.push(fileLeftOut(name, why));
  };
  /** By their paths, so that each goes along once. */
  const files = new Map<string, { readonly name: string; readonly size: number }>();
  const seen = new Set<string>();
  for (const names of mentionsIn(prompt)) {
    for (const name of names) {
      if (seen.has(name)) break;
      const found = findNamedFile(cwd, name);
      if (!found) continue;
      seen.add(name);
      const known = typeof found === 'object' ? files.get(found.path) : undefined;
      if (typeof found === 'string' || known) leaveOut(name, known ? sameFileAs(known.name) : String(found));
      else files.set(found.path, { name, size: found.size });
      break;
    }
  }

  const shares = new Map<string, number>();
  let left = upTo;
  for (const [i, [path, { size }]] of [...files].sort(([, a], [, b]) => a.size - b.size).entries()) {
    const share = Math.floor(left / (files.size - i));
    shares.set(path, share);
    left -= Math.min(size, share);
  }

  const attachedFiles: string[] = [];
  const blocks: string[] = [];
  for (const [path, { name }] of files) {
    const read = textFrom(path, shares.get(path) ?? 0, canRead);
    if (typeof read === 'string') {
      leaveOut(name, read);
      continue;
    }
    const { text, isCut, size } = read;
    if (isCut) {
      const rest = canRead ? 'and reads the rest itself' : 'and has no access to the rest, because it works on another computer';
      shortened.push(`@${name} (${amountText(size)}) is too long to go along whole. The agent gets its beginning and its end, ${rest}.`);
    }
    attachedFiles.push(name);
    blocks.push(fileInMessage(name, text));
  }
  return { expanded: [prompt, ...missing, ...blocks].join('\n\n'), attachedFiles, warnings, shortened };
}

/**
 * What the agent gets for a message that was typed. Without a folder, its tools work on the computer behind `--ssh`.
 * `isShown`: the message will be shown with the files it came with and those it only names.
 */
export async function withMentionedFiles(
  client: GoodVibesClient,
  sessionId: string,
  text: string,
  folder: string | undefined,
  say: (note: string) => void,
  isShown: boolean,
): Promise<string> {
  if (folder === undefined) {
    if (mentionsIn(text).length > 0) say(FILES_OVER_SSH);
    return text;
  }
  const canRead = isOnThisComputer(client);
  let result = expandAtFileMentions(text, folder, { canRead });
  if (Buffer.byteLength(result.expanded) > ALWAYS_FITS) {
    // Up to half of what the model takes, at about four characters for each token.
    const upTo = 2 * ((await contextWindowOf(client, sessionId)) ?? Infinity);
    if (upTo < SHOWN_TOGETHER) result = expandAtFileMentions(text, folder, { canRead, upTo });
  }
  for (const note of [...(isShown ? [] : result.warnings), ...result.shortened]) say(stripAllAnsi(note));
  return result.expanded;
}
