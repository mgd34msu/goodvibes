/** Files that are named with `@` in a message: their names while they are typed, and what of them goes to the agent. */
import { mentionsIn, type GoodVibesClient } from '@goodvibes/client-runtime';
import { sentParts, standsInMessage } from '@goodvibes/contracts';
import type { ProjectFiles } from '@goodvibes/daemon';
import { resolvePathThroughSymlinks } from '@goodvibes/sandbox';
import { bytesOfFile } from '@goodvibes/tools-core';
import type { FileToSend } from './send-message.ts';
import { isOnThisComputer } from './session-folder.ts';
import { filesNotice } from './tui-helpers.ts';
import { FILES_OVER_SSH } from './tui/setting-switches.ts';
import { contextWindowOf } from './waiting-note.ts';

/** Up to here nobody has to be asked what the model takes. */
const ALWAYS_FITS_BYTES = 64 * 1024;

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

const base64From = async (path: string, from: number, to: number): Promise<string> => (await bytesOfFile(path, from, to)).toString('base64');

/** The file as it goes out: whole in the message, or read from the disk piece by piece when it is too large for that. */
const toSend = async (file: FileToSend, path: string): Promise<FileToSend> => (standsInMessage(file.sizeBytes, [])
  ? { ...file, dataBase64: await base64From(path, 0, file.sizeBytes) }
  : { ...file, read: (from, to) => base64From(path, from, to) });

/**
 * What goes out for a message that was typed. The service adds the files that are named in it, as it does for the web app.
 * One on another computer doesn't have them, so they go along from here. Without a folder, the tools of the agent work on
 * the computer behind `--ssh`.
 */
export async function withMentionedFiles(
  client: GoodVibesClient,
  sessionId: string,
  text: string,
  folder: string | undefined,
  say: (note: string) => void,
): Promise<{ readonly content: string; readonly attachments: readonly FileToSend[] }> {
  const asTyped = { content: text, attachments: [] };
  if (mentionsIn(text).length === 0) return asTyped;
  if (folder === undefined) {
    say(FILES_OVER_SSH);
    return asTyped;
  }
  if (isOnThisComputer(client)) return asTyped;
  const service = await import('@goodvibes/daemon');
  const paths = new Map<string, string>();
  const { content, attachments } = await service.withMentionedFiles(asTyped, {
    folder,
    mayRead: async () => true,
    roomFor: async (bytes) => service.roomForTexts(bytes > ALWAYS_FITS_BYTES ? await contextWindowOf(client, sessionId) : undefined),
    attach: async (file, path) => {
      paths.set(file.id, path);
      return file;
    },
    isOwnAgent: client.getState().sessions.find(({ id }) => id === sessionId)?.driverId === 'native',
    isElsewhere: true,
  });
  return { content, attachments: await Promise.all(attachments.map((file) => toSend(file, paths.get(file.id)!))) };
}

/**
 * For a terminal that doesn't show the message itself: writes which files it came with and which it only names, as soon
 * as it is in its chat. `isQuiet` leaves out those that went along whole.
 */
export function writeFilesOf(
  client: Pick<GoodVibesClient, 'getState' | 'subscribeState'>,
  sessionId: string,
  messageId: string,
  write: (text: string) => void,
  isQuiet: boolean,
): void {
  let stopLooking = (): void => {};
  const look = (): boolean => {
    const { messagesBySession, queuedBySession } = client.getState();
    const message = [...(messagesBySession[sessionId] ?? []), ...(queuedBySession[sessionId] ?? [])].find(({ id }) => id === messageId);
    if (!message) return false;
    stopLooking();
    const notice = filesNotice(sentParts(message.content).files.filter(({ isCut, missing }) => !isQuiet || isCut || missing !== undefined));
    if (notice) write(`${notice}\n`);
    return true;
  };
  if (!look()) stopLooking = client.subscribeState(look);
}
