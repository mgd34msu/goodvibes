/** What Muse keeps of a conversation, one item for each message, thought and step, put together to messages. */
import { describeTaskList, readTaskList, type StoredMessages } from '@goodvibes/driver-core';
import { records, thoughtOf, time, words, type Json } from './fields.ts';
import type { FilesOf } from './stored-files.ts';
import { argumentsOf, isPlan, isStep, keptOutputOf, readKeptOutput, resultOf, stepOf } from './tool-calls.ts';

/** What Muse writes itself when a message has files and no words. */
const ONLY_LABELS = /^(?:\[(?:Image|Document) #\d+\]\s*)+$/;

/** What is asked of Muse beside the items themselves. */
export interface ItemSources {
  readonly filesOf: FilesOf;
  /** Sends one `item/readOutput` for this conversation. */
  readonly readOutput: (params: Json) => Promise<unknown>;
}

export async function putItem(said: StoredMessages, item: Json, planId: string, { filesOf, readOutput }: ItemSources): Promise<void> {
  const { kind, status } = item;
  if (item['retracted'] === true) return;
  const at = time(item['recordedAt']);
  if (kind === 'userMessage') {
    const files = await filesOf(item);
    const sent = words(item['displayText'], item['text'], textIn(item['content'])) ?? '';
    said.user(files.length > 0 && ONLY_LABELS.test(sent) ? '' : sent, at, files, words(item['commandId'], item['itemId']));
  } else if (kind === 'agentMessage' || kind === 'message') {
    said.text(words(item['text'], textIn(item['content'])) ?? '', at);
  } else if (kind === 'reasoning' || kind === 'thinking') {
    said.thinking(thoughtOf(item), at);
  } else if (isStep(kind)) {
    await putStep(said, item, planId, at, readOutput);
  } else if (kind === 'error') {
    said.failed(words(item['message'], item['text'], item['fallbackText']) ?? 'Muse could not answer and did not say why.', at);
  }
  if ((kind === 'agentMessage' || kind === 'toolCall') && (status === 'cancelled' || status === 'interrupted')) said.stopped();
}

const textIn = (content: unknown): string => records(content).flatMap((part) => words(part['text']) ?? []).join('\n');

async function putStep(
  said: StoredMessages,
  item: Json,
  planId: string,
  at: number | undefined,
  readOutput: ItemSources['readOutput'],
): Promise<void> {
  const { toolName, label } = stepOf(item);
  if (isPlan(toolName)) {
    const args = argumentsOf(item);
    const steps = readTaskList(args['items'] ?? args['plan'] ?? args['todos'] ?? item['items']);
    const shown = describeTaskList(steps ?? []);
    if (!shown) return;
    said.call({ callId: planId, ...shown.call }, at);
    said.result(planId, { status: 'done', ...shown.result }, undefined);
    return;
  }
  const callId = words(item['itemId'], item['callId']);
  if (!callId) return;
  said.call({ callId, toolName, label }, at);
  if (item['status'] === 'inProgress') return;
  const kept = keptOutputOf(item);
  said.result(callId, resultOf(item, kept && await readKeptOutput(readOutput, kept)), undefined);
}
