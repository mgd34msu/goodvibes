/**
 * The pictures and files the user sent. Of these Muse tells only the type and the size: they lie beside its record of the
 * conversation, each under its checksum, and the record says which message has which.
 */
import { readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AttachmentRecord } from '@goodvibes/contracts';
import { newestIn, storedAttachment } from '@goodvibes/driver-core';
import { hasRoom } from '@goodvibes/sandbox';
import { record, records, words, type Json } from './stored-items.ts';

const CHECKSUM = /^[0-9a-f]{64}$/;
/** What Muse calls a part of a message that is a picture or a document, and where in `input-assets` these lie. */
const FOLDERS: Readonly<Record<string, string>> = { asset: 'v1/sha256', document: 'document/v1/sha256' };

export type FilesOf = (message: Json) => Promise<readonly AttachmentRecord[]>;

/** Reads the files of these messages, each when it is asked for. `read` is what Muse answers when it is asked for the conversation. */
export async function filesOfMessages(read: Json, messages: readonly Json[]): Promise<FilesOf> {
  const path = words(record(read['session'])['path']);
  const folder = path && join(dirname(path), 'input-assets');
  if (!path || !folder || !(await stat(folder).then((it) => it.isDirectory(), () => false))) return () => Promise.resolve([]);

  const wanted = new Set(messages.flatMap((message) => words(message['commandId']) ?? []));
  const sent = new Map<string, readonly Json[]>();
  // Read from the end, and no further than the first of them.
  const note = (line: unknown): string | undefined => {
    const { intent_id: id, refill_blocks: parts } = record(record(line)['payload']);
    if (typeof id !== 'string' || !wanted.delete(id)) return undefined;
    sent.set(id, records(parts));
    return wanted.size === 0 ? id : undefined;
  };
  if (wanted.size > 0) await newestIn(path, '"runtime.user_intent.accepted"', note).catch(() => undefined);

  return async (message) => {
    const files: AttachmentRecord[] = [];
    for (const [i, part] of (sent.get(words(message['commandId']) ?? '') ?? []).entries()) {
      const file = await fileOf(part, folder, `${String(message['itemId'])}-${i}`);
      if (file) files.push(file);
    }
    return files;
  };
}

async function fileOf(part: Json, assets: string, id: string): Promise<AttachmentRecord | undefined> {
  const kind = String(part['kind']);
  const folder = FOLDERS[kind];
  const { digest, media_type: type, name } = record(part[kind]);
  if (!folder || typeof digest !== 'string' || !CHECKSUM.test(digest) || typeof type !== 'string') return undefined;
  const path = join(assets, folder, digest.slice(0, 2), digest);
  try {
    // Twice: the file and its text for the conversation.
    if (!hasRoom((await stat(path)).size * 2)) return undefined;
    return storedAttachment(id, words(name) ?? 'picture', type, (await readFile(path)).toString('base64'));
  } catch {
    return undefined;
  }
}
