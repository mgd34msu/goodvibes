import type { MessageRecord } from '@goodvibes/contracts';
import { isInConversation, shownMessage } from '@goodvibes/contracts/message-files';
import { callIn, partsOf, partTexts, partThinking } from '@goodvibes/contracts/message-parts';
import type { AcpHostHistoryPart } from '@goodvibes/driver-acp';
import { acpToolKind } from './acp-tool-kinds.ts';

/** What a message has in it for an editor, in the order it happened. */
function* partsFor(message: MessageRecord): Generator<AcpHostHistoryPart> {
  const text = shownMessage(message);
  if (message.role !== 'assistant') {
    yield { from: 'user', text };
    return;
  }
  const parts = partsOf(message);
  const texts = partTexts(parts, text);
  const thoughts = partThinking(parts, message.thinking ?? '');
  const calls = new Map(message.tools?.map((call) => [call.callId, callIn(message, call)]));
  for (const part of parts) {
    if (part.kind === 'text') yield { from: 'agent', text: texts.get(part) ?? '' };
    else if (part.kind === 'thinking') yield { from: 'thought', text: thoughts.get(part) ?? '' };
    else if (part.kind === 'tool') {
      const call = calls.get(part.callId);
      if (!call) continue;
      yield {
        from: 'tool',
        // Each turn counts its calls by itself.
        callId: `${message.turnId ?? message.id}:${call.callId}`,
        title: call.label,
        kind: acpToolKind(call.toolName),
        status: call.status === 'done' ? 'completed' : call.status === 'running' ? 'in_progress' : 'failed',
        ...(call.error ? { error: call.error } : {}),
      };
    }
  }
}

/** The messages a chat has already, for an editor that opens it, oldest first. */
export function* historyFor(messages: readonly MessageRecord[]): Generator<AcpHostHistoryPart> {
  let before: AcpHostHistoryPart['from'] | undefined;
  for (const message of messages.filter(isInConversation)) {
    let isFirst = true;
    for (const part of partsFor(message)) {
      if (part.from !== 'tool') {
        if (!part.text.trim()) continue;
        // An editor shows pieces of one kind that follow each other as one message.
        yield isFirst && part.from === before ? { ...part, text: `\n\n${part.text}` } : part;
      } else yield part;
      before = part.from;
      isFirst = false;
    }
  }
}
