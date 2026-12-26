/**
 * The pictures and files the user sent. Of these Muse tells only the type and the size: they lie beside its record of the
 * conversation, each under its checksum, and the record says which message has which.
 */
import { stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { newestIn, storedFile, type SentFile } from '@goodvibes/driver-core';
import { record, records, words, type Json } from './stored-items.ts';

const CHECKSUM = /^[0-9a-f]{64}$/;
/** What Muse calls a part of a message that is a picture or a document, and where in `input-assets` these lie. */
const FOLDERS: Readonly<Record<string, string>> = { asset: 'v1/sha256', document: 'document/v1/sha256' };

export type FilesOf = (message: Json) => Promise<readonly SentFile[]>;

/** Reads the files of these messages, each when it is asked for. `read` is what Muse answers when it is asked for the conversation. */
export async function filesOfMessages(read: Json, messages: readonly Json[]): Promise<FilesOf> {
  const path = words(record(read['session'])['path']);
  const assets = join(dirname(path ?? ''), 'input-assets');
  const hasAssets = path !== undefined && await stat(assets).then((it) => it.isDirectory(), () => false);
  const wanted = new Set(messages.flatMap((message) => (
    hasAssets || records(message['attachments']).length > 0 ? words(message['commandId']) ?? [] : []
  )));
  const sent = new Map<string, readonly Json[]>();
  const note = (line: unknown): string | undefined => {
    const { intent_id: id, refill_blocks: parts } = record(record(line)['payload']);
    if (typeof id !== 'string' || !wanted.delete(id)) return undefined;
    sent.set(id, records(parts).filter((part) => FOLDERS[String(part['kind'])] !== undefined));
    return wanted.size === 0 ? id : undefined;
  };
  // Read from the end, and no further than the first of them.
  if (path && wanted.size > 0) await newestIn(path, '"runtime.user_intent.accepted"', note).catch(() => undefined);

  return async (message) => {
    const files: SentFile[] = [];
    const parts = sent.get(words(message['commandId']) ?? '');
    for (const [i, part] of (parts ?? []).entries()) files.push(await fileOf(part, assets, `${String(message['itemId'])}-${i}`));
    return parts ? files : records(message['attachments']).map(({ name }) => ({ name: words(name) ?? 'picture', lost: 'not kept by the program' }));
  };
}

async function fileOf(part: Json, assets: string, id: string): Promise<SentFile> {
  const kind = String(part['kind']);
  const { digest, media_type: type, name: given } = record(part[kind]);
  const name = words(given) ?? 'picture';
  if (typeof digest !== 'string' || !CHECKSUM.test(digest) || typeof type !== 'string') return { name, lost: 'not kept by the program' };
  return storedFile(id, name, type, join(assets, String(FOLDERS[kind]), digest.slice(0, 2), digest));
}
