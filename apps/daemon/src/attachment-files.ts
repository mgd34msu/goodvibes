/** What the user attached, as files that Claude Code, Codex and other outside programs can open. */
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AttachmentRecord } from '@goodvibes/contracts';
import { officeTextFile } from '@goodvibes/documents/text-file';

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
    if (!attachment.dataBase64) return attachment;
    const bytes = Buffer.from(attachment.dataBase64, 'base64');
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
    const path = join(attachmentFilesDir(dataDir, sessionId), `${hash}-${fileSafe(attachment.name)}`);
    const kept = await stat(path).catch(() => undefined);
    if (kept?.size !== bytes.length) await writeFile(path, bytes, { mode: 0o600 });
    const textPath = await officeTextFile(path);
    return { ...attachment, path, ...(textPath ? { textPath } : {}) };
  }));
}

export async function removeAttachmentFiles(dataDir: string, sessionId: string): Promise<void> {
  await rm(join(dataDir, 'attachments', `s-${fileSafe(sessionId)}`), { recursive: true, force: true });
}
