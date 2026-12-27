/** The files that somebody names with an `@` in a message. */
import { randomUUID } from 'node:crypto';
import { lstatSync, statSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { lastChars, NAMED_FILE, type AttachmentRecord } from '@goodvibes/contracts';
import { isArchive, officeKindOf } from '@goodvibes/documents';
import { mediaTypeOf } from '@goodvibes/documents/picture-types';
import { withSlashes } from '@goodvibes/sandbox';
import { inspectWorkspacePath } from './behind-links.ts';
import { beginningOfFile } from './large-files.ts';

export interface NamedFile {
  /** Its real path. */
  readonly path: string;
  /** Its path from the project on. */
  readonly place: string;
  readonly size: number;
}

const errorCode = (err: unknown): string | undefined => (err as NodeJS.ErrnoException).code;

export function whyUnreadable(err: unknown): string {
  if (['EACCES', 'EPERM'].includes(errorCode(err) ?? '')) return "GoodVibes isn't allowed to read it";
  return err instanceof Error ? err.message : String(err);
}

function isThere(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    return ['EACCES', 'EPERM'].includes(errorCode(err) ?? '');
  }
}

/** The file, or why it can't go along. Undefined when there is nothing with this name, so that the `@` stands for something else. */
export function findNamedFile(folder: string, name: string): NamedFile | string | undefined {
  if (!isThere(resolve(folder, name))) return undefined;
  try {
    const found = inspectWorkspacePath({ workspaceRoot: folder }, name, { requireExisting: true, actionLabel: 'read' });
    if (found.ok) {
      const place = withSlashes(relative(found.matchedRoot, found.fullPath));
      return { path: found.realPath, place, size: statSync(found.realPath).size };
    }
    if (found.reason === 'missing') return undefined;
    if (found.reason === 'symlink') return found.error.replace(`"${name}" `, '').replace(/\.$/, '');
    return found.reason === 'directory' ? 'a folder' : 'not a regular file';
  } catch (err) {
    return err instanceof Error && err.message.includes('escapes ') ? 'outside of the project' : whyUnreadable(err);
  }
}

/** What the attachment is called that a file with this name became. */
export const attachedAs = (name: string): string => lastChars(name, 512);

/** A picture, a PDF or an Office file as an attachment without its content. Undefined for any other file, whose text goes along. */
export function asAttachment(name: string, path: string): AttachmentRecord | undefined {
  const { head, sizeBytes } = beginningOfFile(path);
  const kind = mediaTypeOf(head)
    ?? (/\.pdf$/i.test(name) && head.includes('%PDF-') ? 'application/pdf' : undefined)
    ?? (officeKindOf(name) && isArchive(head) ? Bun.file(name.toLowerCase()).type : undefined);
  return kind === undefined ? undefined : { id: `${NAMED_FILE}${randomUUID()}`, name: attachedAs(name), mimeType: kind, sizeBytes };
}

/** Why a file isn't in the message under a second name. */
export const sameFileAs = (name: string): string => `the same file as ${name}`;
