/** What was said and done in a turn of Codex, in the form GoodVibes keeps its own replies in. */
import { readFile, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import type { AttachmentRecord } from '@goodvibes/contracts';
import { readDataUrl, storedAttachment, type StoredMessages } from '@goodvibes/driver-core';
import { hasRoom, type Pace } from '@goodvibes/sandbox';
import { REPORT_BEGINNING } from './ended-work.ts';
import { list, record, words, type Fields } from './fields.ts';
import { records, time } from './thread-turns.ts';
import { codexItemLabel, codexItemOutcome, codexItemOutput, isCodexWorkItem } from './tool-display.ts';

/** What an editor puts in front of a request ends with this line. */
const EDITOR_REQUEST = '## My request for Codex:';

/** A request without what an editor put in front of it. */
export function asTyped(sent: string): string {
  const at = sent.indexOf(EDITOR_REQUEST);
  return at < 0 ? sent : sent.slice(at + EDITOR_REQUEST.length).trim();
}

export async function putTurn(said: StoredMessages, turn: Fields, cwd: string, pace: Pace): Promise<void> {
  const startedAt = time(turn['startedAt']);
  const completedAt = time(turn['completedAt']);
  const items = records(turn['items']);
  // Codex can go back to a turn, but not to a message that was added to its reply.
  let nativeId = String(turn['id']);
  for (const [i, item] of items.entries()) {
    // Codex keeps no times for the single items.
    const at = i === items.length - 1 ? completedAt ?? startedAt : startedAt;
    const type = String(item['type'] ?? '');
    if (type === 'userMessage') {
      await putRequest(said, item, startedAt, nativeId);
      nativeId = `${String(turn['id'])} ${i}`;
    } else if (type === 'agentMessage' || type === 'plan') said.text(String(item['text'] ?? ''), at);
    else if (type === 'reasoning') said.thinking(reasoningOf(item), at);
    else if (isCodexWorkItem(type)) putWork(said, `${String(turn['id'])}:${String(item['id'])}`, item, cwd, at);
    if (pace.isDue()) await pace.rest();
  }
  if (turn['status'] === 'interrupted') said.stopped();
  if (turn['status'] === 'failed') {
    said.failed(words(record(turn['error'])?.['message']) ?? 'Codex could not answer and did not say why.', completedAt);
  }
}

function reasoningOf(item: Fields): string {
  const paragraphs = (value: unknown): string => list(value).filter((part) => typeof part === 'string').join('\n\n');
  return paragraphs(item['summary']) || paragraphs(item['content']);
}

function putWork(said: StoredMessages, callId: string, item: Fields, cwd: string, at: number | undefined): void {
  said.call({ callId, toolName: String(item['type']), label: codexItemLabel(item, cwd) }, at);
  const { status, durationMs } = item;
  if (status === 'inProgress') return;
  said.result(callId, {
    status: status === 'failed' ? 'error' : status === 'declined' ? 'cancelled' : 'done',
    ...codexItemOutcome(item),
    output: codexItemOutput(item, cwd),
    ...(typeof durationMs === 'number' ? { tookMs: durationMs } : {}),
  }, undefined);
}

async function putRequest(said: StoredMessages, item: Fields, at: number | undefined, nativeId: string): Promise<void> {
  const parts = records(item['content']);
  const text = parts.flatMap((part) => (part['type'] === 'text' ? words(part['text']) ?? [] : [])).join('\n');
  if (text.startsWith(REPORT_BEGINNING)) return;
  const attached: AttachmentRecord[] = [];
  for (const [i, part] of parts.entries()) {
    const picture = await pictureIn(part, `${String(item['id'])}-${i}`);
    if (picture) attached.push(picture);
  }
  said.user(asTyped(text), at, attached, nativeId);
}

const PICTURE_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
};

/** A picture the user sent. One that was only a file is there as long as the file is. */
async function pictureIn(part: Fields, id: string): Promise<AttachmentRecord | undefined> {
  if (part['type'] === 'image') {
    const read = readDataUrl(String(part['url'] ?? ''));
    return read && storedAttachment(id, 'picture', read.mimeType, read.dataBase64);
  }
  const path = part['type'] === 'localImage' ? words(part['path']) : undefined;
  const type = path ? PICTURE_TYPES[extname(path).toLowerCase()] : undefined;
  if (!path || !type) return undefined;
  try {
    // Twice: the file and its text for the conversation.
    if (!hasRoom((await stat(path)).size * 2)) return undefined;
    return storedAttachment(id, basename(path), type, (await readFile(path)).toString('base64'));
  } catch {
    return undefined;
  }
}
