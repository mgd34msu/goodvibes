/** What Muse keeps of a conversation, one item for each message, thought and step, put together to messages. */
import type { AttachmentRecord } from '@goodvibes/contracts';
import { describeTaskList, readTaskList, storedAttachment, type StoredMessages } from '@goodvibes/driver-core';

export type Json = Readonly<Record<string, unknown>>;

export const record = (value: unknown): Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
export const records = (value: unknown): readonly Json[] => (Array.isArray(value) ? value.map(record) : []);
/** The first of these that says something. */
export const words = (...values: readonly unknown[]): string | undefined =>
  values.find((value): value is string => typeof value === 'string' && value.trim() !== '')?.trim();
export const time = (value: unknown): number | undefined => {
  const at = typeof value === 'number' ? value : Date.parse(String(value ?? ''));
  return Number.isFinite(at) && at > 0 ? at : undefined;
};

export function putItem(said: StoredMessages, item: Json, planId: string): void {
  const { kind, status } = item;
  if (item['retracted'] === true) return;
  const at = time(item['recordedAt']);
  if (kind === 'userMessage') {
    const sent = words(item['displayText'], item['text'], textIn(item['content'])) ?? '';
    said.user(sent, at, picturesIn(item), words(item['commandId'], item['itemId']));
  } else if (kind === 'agentMessage' || kind === 'message') {
    said.text(words(item['text'], textIn(item['content'])) ?? '', at);
  } else if (kind === 'reasoning' || kind === 'thinking') {
    said.thinking(words(item['text'], item['summary'], textIn(item['summary'])) ?? '', at);
  } else if (kind === 'toolCall' || kind === 'commandExecution' || kind === 'tool' || kind === 'webSearch') {
    putCall(said, item, planId, at);
  } else if (kind === 'error') {
    said.failed(words(item['message'], item['text'], item['fallbackText']) ?? 'Muse could not answer and did not say why.', at);
  }
  if ((kind === 'agentMessage' || kind === 'toolCall') && (status === 'cancelled' || status === 'interrupted')) said.stopped();
}

const textIn = (content: unknown): string => records(content).flatMap((part) => words(part['text']) ?? []).join('\n');

function picturesIn(item: Json): readonly AttachmentRecord[] {
  return records(item['content']).flatMap((part, i) => (part['type'] === 'image'
    ? storedAttachment(`${String(item['itemId'])}-${i}`, 'picture', String(part['mediaType'] ?? ''), String(part['base64Data'] ?? '')) ?? []
    : []));
}

function putCall(said: StoredMessages, item: Json, planId: string, at: number | undefined): void {
  const { status } = item;
  const toolName = words(item['toolName'], item['tool'], item['name']) ?? String(item['kind']);
  if (toolName === 'write_todos') {
    const steps = readTaskList(record(item['input'])['items'] ?? record(item['input'])['todos'] ?? item['items']);
    const shown = describeTaskList(steps ?? []);
    if (!shown) return;
    said.call({ callId: planId, ...shown.call }, at);
    said.result(planId, { status: 'done', ...shown.result }, undefined);
    return;
  }
  const callId = words(item['itemId'], item['callId']);
  if (!callId) return;
  said.call({ callId, toolName, label: words(item['label'], item['title'], item['commandText'], item['objective'], item['summary']) ?? `Muse ${toolName}` }, at);
  if (status === 'inProgress' || status === 'cancelled' || status === 'interrupted') return;
  const text = words(item['visibleOutput'], item['output'], item['detail'], item['error'], record(item['error'])['message']);
  const isError = status === 'failed' || status === 'declined' || status === 'error' || item['isError'] === true;
  said.result(callId, {
    status: isError ? 'error' : 'done',
    detail: text,
    ...(isError ? { error: text ?? 'Tool error' } : {}),
    ...(text ? { output: { kind: 'text', text } } : {}),
  }, undefined);
}
