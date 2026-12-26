/**
 * What the user sent, where Muse tells only a part of it: the type and the size of a picture or file, and the beginning of a
 * long message. Its record of the conversation has the whole message and says which files belong to it. The files lie
 * beside it, each under its checksum.
 */
import { stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { newestIn, storedFile, type SentFile } from '@goodvibes/driver-core';
import { record, records, words, type Json } from './fields.ts';
import type { ReadText } from './tool-calls.ts';

const CHECKSUM = /^[0-9a-f]{64}$/;
/** What Muse calls a part of a message that is a picture or a document, and where in `input-assets` these lie. */
const FOLDERS: Readonly<Record<string, string>> = { asset: 'v1/sha256', document: 'document/v1/sha256' };

export interface SentMessages {
  readonly filesOf: (message: Json) => Promise<readonly SentFile[]>;
  /** All of a message that begins like this one, which Muse has cut off. */
  readonly wholeOf: (message: Json, shown: string) => ReadText | undefined;
}

/** Reads the files of these messages, each when it is asked for. `read` is what Muse answers when it is asked for the conversation. */
export async function sentIn(read: Json, messages: readonly Json[]): Promise<SentMessages> {
  const path = words(record(read['session'])['path']);
  const assets = join(dirname(path ?? ''), 'input-assets');
  const hasAssets = path !== undefined && await stat(assets).then((it) => it.isDirectory(), () => false);
  const wanted = new Set(messages.flatMap((message) => (
    hasAssets || message['truncated'] === true || records(message['attachments']).length > 0 ? words(message['commandId']) ?? [] : []
  )));
  const sent = new Map<string, readonly Json[]>();
  const note = (line: unknown): string | undefined => {
    const { intent_id: id, refill_blocks: parts } = record(record(line)['payload']);
    if (typeof id !== 'string' || !wanted.delete(id)) return undefined;
    sent.set(id, records(parts));
    return wanted.size === 0 ? id : undefined;
  };
  // Read from the end, and no further than the first of them.
  if (path && wanted.size > 0) await newestIn(path, '"runtime.user_intent.accepted"', note).catch(() => undefined);
  const partsOf = (message: Json): readonly Json[] | undefined => sent.get(words(message['commandId']) ?? '');

  return {
    filesOf: async (message) => {
      const files: SentFile[] = [];
      const parts = partsOf(message)?.filter((part) => FOLDERS[String(part['kind'])] !== undefined);
      for (const [i, part] of (parts ?? []).entries()) files.push(await fileOf(part, assets, `${String(message['itemId'])}-${i}`));
      return parts ? files : records(message['attachments']).map(({ name }) => ({ name: words(name) ?? 'picture', lost: 'not kept by the program' }));
    },
    wholeOf: (message, shown) => {
      const text = (partsOf(message) ?? []).flatMap((part) => (typeof part['text'] === 'string' ? part['text'] : [])).join('\n').trim();
      return text.startsWith(shown.replace(/…$/, '')) ? { text, isWhole: true } : undefined;
    },
  };
}

async function fileOf(part: Json, assets: string, id: string): Promise<SentFile> {
  const kind = String(part['kind']);
  const { digest, media_type: type, name: given } = record(part[kind]);
  const name = words(given) ?? 'picture';
  if (typeof digest !== 'string' || !CHECKSUM.test(digest) || typeof type !== 'string') return { name, lost: 'not kept by the program' };
  return storedFile(id, name, type, join(assets, String(FOLDERS[kind]), digest.slice(0, 2), digest));
}
