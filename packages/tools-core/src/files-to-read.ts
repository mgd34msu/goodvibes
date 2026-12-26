/** Files that tools read: where a path leads, and the file there, held open so that it stays the one that was found. */
import { closeSync, fstatSync, read, realpathSync, type Stats } from 'node:fs';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import type { FoundFile, OpenedFile } from '@goodvibes/contracts';
import { detectBubblewrapPath, isPathAtOrInside, openInPlace, temporaryPath } from '@goodvibes/sandbox';
import { inspectWorkspacePath } from './behind-links.ts';
import { isNoAccessError } from './file-search.ts';
import { ATTACHMENT_PATH, resolveToolContainment, type ToolExecutionContext } from './index.ts';
import { resolveWorkspaceRoots, type PlaceOfFile } from './multi-workspace.ts';
import { inspectSessionFile } from './session-files.ts';

type ReadingContext = Omit<ToolExecutionContext, 'signal'>;

export interface FileOfConversation extends FoundFile {
  /** Its path on this computer. */
  readonly path: () => Promise<string>;
}

/** What the tools of modules need to know of a session to read its files. */
export interface SessionFiles {
  /** What decides where a path of the session leads, for a call that is only described yet. */
  readonly contextOf: (sessionId: string) => Pick<ToolExecutionContext, 'additionalWorkspaceRoots' | 'readOnlyWorkspaceRoots' | 'isSandboxOff'>;
  /** A file attached to its conversation, as it was given. */
  readonly attached: (sessionId: string, idAndName: string) => FileOfConversation | undefined;
}

export const throughLink = (label: string, action: string): string => `"${label}" traverses or targets a symbolic link; refusing to ${action} through symlinks.`;

/** Without the call to the system and the path it was made with. */
export const notOpened = (label: string, err: unknown): string => `Unable to open "${label}": ${err instanceof Error ? err.message.replace(/, \w+ '[^]*'$/, '') : String(err)}`;

export const notFound = (label: string): string => `File not found: "${label}". Use \`glob\` to locate the exact path in the workspace.`;

export const notAttached =(path: string): string => `Nothing with the path "${path}" is attached to this conversation.`;

/**
 * A file or folder a path of the workspace leads to, or one the session's commands made in their temporary folder,
 * `sessionFolder`. `folder`: the real path of a folder.
 */
export function inspectReadPath(ctx: ReadingContext, path: string, sessionFolder: string | undefined): ReturnType<typeof inspectWorkspacePath> {
  if (sessionFolder) {
    const tmp = join(sessionFolder, 'tmp');
    const isInWorkspace = resolveWorkspaceRoots(ctx).allRoots.some((root) => isPathAtOrInside(path, root));
    const isTmpItsOwn = !isInWorkspace && path.startsWith('/tmp/') && resolveToolContainment(ctx).useSandbox && detectBubblewrapPath() !== null;
    const name = [tmp, temporaryPath(sessionFolder), '$TMPDIR', '${TMPDIR}', ...(isTmpItsOwn ? ['/tmp'] : [])].find((one) => path.startsWith(`${one}/`));
    if (name !== undefined) {
      const below = path.slice(name.length + 1);
      const found = inspectSessionFile(tmp, below, path);
      return found.ok || found.reason !== 'directory' ? found : { ...found, folder: join(realpathSync(tmp), below) };
    }
  }
  return inspectWorkspacePath(ctx, path, { requireExisting: true, actionLabel: 'read' });
}

type OpenedToRead =
  | { readonly ok: true; readonly fd: number; readonly stat: Stats }
  | { readonly ok: false; readonly reason: 'missing' | 'symlink' | 'directory' | 'not-regular-file' | 'io'; readonly error: string };

/** `at` is where the file was found. A command can have put a link there since, or a folder on the way. */
export function openRegularFile(at: PlaceOfFile, label: string, action = 'read'): OpenedToRead {
  let fd: number;
  try {
    fd = openInPlace(at.fullPath, at.realPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { ok: false, reason: 'missing', error: notFound(label) };
    }
    if (code === 'ELOOP') return { ok: false, reason: 'symlink', error: throughLink(label, action) };
    if (code === 'EISDIR') return { ok: false, reason: 'directory', error: `"${label}" is a directory, not a file.` };
    return { ok: false, reason: 'io', error: notOpened(label, err) };
  }
  let isTaken = false;
  try {
    const stat = fstatSync(fd);
    if (stat.isDirectory()) return { ok: false, reason: 'directory', error: `"${label}" is a directory, not a file.` };
    if (!stat.isFile()) return { ok: false, reason: 'not-regular-file', error: `"${label}" is not a regular file.` };
    isTaken = true;
    return { ok: true, fd, stat };
  } finally {
    if (!isTaken) closeSync(fd);
  }
}

const readPiece = promisify(read);

async function readAt(fd: number, from: number, to: number): Promise<Uint8Array> {
  const bytes = Buffer.allocUnsafe(to - from);
  let length = 0;
  for (let isEnd = false; !isEnd && length < bytes.length;) {
    const { bytesRead } = await readPiece(fd, bytes, length, bytes.length - length, from + length);
    length += bytesRead;
    isEnd = bytesRead === 0;
  }
  return bytes.subarray(0, length);
}

/** Opens a file for a tool of a module, by a path as `read` takes it. */
export async function openForTool(
  ctx: ReadingContext, path: string, sessionFolder: string | undefined, files: SessionFiles | undefined,
): Promise<OpenedFile | { readonly error: string }> {
  let place: PlaceOfFile;
  let name = basename(path);
  if (path.startsWith(ATTACHMENT_PATH)) {
    const attached = files?.attached(ctx.sessionId, path.slice(ATTACHMENT_PATH.length));
    if (!attached) return { error: notAttached(path) };
    const realPath = await attached.path();
    place = { fullPath: realPath, realPath };
    name = attached.name;
  } else {
    try {
      const inspected = inspectReadPath(ctx, path, sessionFolder);
      if (!inspected.ok) return { error: inspected.error };
      place = inspected;
    } catch (err) {
      if (!isNoAccessError(err)) throw err;
      return { error: notOpened(path, err) };
    }
  }
  const opened = openRegularFile(place, path);
  if (!opened.ok) return { error: opened.error };
  const { fd, stat } = opened;
  return { name, sizeBytes: stat.size, read: (from, to) => readAt(fd, from, to), close: () => closeSync(fd) };
}

/** The file such a path leads to, for what is said of a call before it runs. */
export function findForTool(ctx: ReadingContext, path: string, sessionFolder: string | undefined, files: SessionFiles | undefined): FoundFile | undefined {
  if (path.startsWith(ATTACHMENT_PATH)) return files?.attached(ctx.sessionId, path.slice(ATTACHMENT_PATH.length));
  try {
    const inspected = inspectReadPath(ctx, path, sessionFolder);
    return inspected.ok && inspected.stat ? { name: path, sizeBytes: Number(inspected.stat.size) } : undefined;
  } catch {
    // Why it can't be opened is said when the tool runs.
    return undefined;
  }
}
