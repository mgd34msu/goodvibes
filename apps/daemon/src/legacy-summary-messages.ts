import { AttachmentRecordSchema, firstChars, type AttachmentRecord, type MessageRecord, type ToolActivitySummary } from '@goodvibes/contracts';
import type { CompactableMessage, CompactionSnapshot } from '@goodvibes/driver-native';

type ToolStatus = 'done' | 'error' | 'cancelled';

const MAX_RESULT_CHARS = 2_000;

function attachmentsOf(raw: readonly unknown[] | undefined): AttachmentRecord[] | undefined {
  const valid = (raw ?? []).flatMap((item) => {
    const parsed = AttachmentRecordSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
  return valid.length > 0 ? valid : undefined;
}

/**
 * Of a summary by version 4.3.0 or older only what the model had before is kept, so the messages of the chat are made of
 * that. `shown` are those of now: they still know what some of the calls were.
 */
export function messagesOfModel(summary: CompactionSnapshot, model: readonly CompactableMessage[], shown: readonly MessageRecord[]): MessageRecord[] {
  const { snapshotId, sessionId, timestamp } = summary;
  const known = new Map(shown.flatMap((m) => m.tools ?? []).map((t) => [t.callId, t]));
  const calls = new Set(model.flatMap((m) => (m.role === 'assistant' ? m.toolCalls ?? [] : [])).map(({ id }) => id));
  const results = new Map(model.flatMap((m) => (m.role === 'tool' && m.toolCallId ? [[m.toolCallId, m] as const] : [])));
  const statusOf = (callId: string, isError: boolean, text: string | undefined): ToolStatus => {
    const before = known.get(callId)?.status;
    if (isError) {
      return before === 'cancelled' || /^(?:Error:\s*)?(?:Denied:|Turn aborted(?:\b|$))/i.test(text?.trim() ?? '') ? 'cancelled' : 'error';
    }
    return before === 'cancelled' || before === 'error' ? before : 'done';
  };
  const activity = (callId: string, toolName: string, label: string, at: number, text: string | undefined, isError: boolean): ToolActivitySummary => {
    const status = statusOf(callId, isError, text);
    return { callId, toolName, status, label, ...(text === undefined ? {} : status === 'done' ? { detail: text } : { error: text }), startedAt: at, finishedAt: at };
  };
  // The result of a call stands with the call. One whose call is not there stands by itself.
  const messages = model.filter((m) => m.role !== 'system' && !(m.role === 'tool' && m.toolCallId && calls.has(m.toolCallId)));
  return messages.map((m, i): MessageRecord => {
    // They come before everything that was written since the summary.
    const at = timestamp - messages.length + i;
    const attachments = attachmentsOf(m.attachments);
    const callId = m.toolCallId ?? `tool_${i}`;
    const tools = m.role === 'tool'
      ? [activity(callId, m.toolName ?? 'tool_result', m.toolName || `Tool result (${callId})`, at, firstChars(m.content, MAX_RESULT_CHARS), Boolean(m.isError))]
      : m.role === 'assistant'
        ? (m.toolCalls ?? []).map(({ id, name }) => {
          const result = results.get(id);
          return activity(id, name, known.get(id)?.label ?? name, at, result && firstChars(result.content, MAX_RESULT_CHARS), Boolean(result?.isError));
        })
        : [];
    return {
      id: `restored_${snapshotId}_${i}`,
      sessionId,
      role: m.role === 'tool' ? 'system' : m.role,
      content: m.content,
      deliveryState: 'sent',
      ...(attachments && m.role !== 'tool' ? { attachments } : {}),
      ...(tools.length > 0 ? { tools } : {}),
      createdAt: at,
      updatedAt: at,
    };
  });
}
