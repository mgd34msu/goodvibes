/** The agent's tools to put a memory right and to take one out. */
import { z } from 'zod';
import { ledSoOnly, withoutMiddle, type ModuleToolRegistration } from '@goodvibes/contracts';
import type { MemoryClass, MemoryRecord, MemoryStore } from './index.ts';

/** What the chat that calls may do with the memories. */
export interface MemoryChat {
  readonly sessionId: string;
  readonly projectId: string | undefined;
  /** It is led by messages from a channel. */
  readonly isLedFromChannel: boolean;
  /** Text from outside may be in what it writes. */
  readonly holdsOutsideText: boolean;
}

export interface MemoryChangePort {
  readonly store: () => Pick<MemoryStore, 'get' | 'save' | 'delete' | 'keep'>;
  readonly chatOf: (sessionId: string | undefined) => MemoryChat;
  readonly isVisible: (record: MemoryRecord, sessionId: string) => boolean;
  /** Who else than the user and their agent wrote it. */
  readonly outsideWriterOf: (record: MemoryRecord) => string | undefined;
  readonly makeVectors: (record: MemoryRecord) => Promise<void>;
  /** What a memory can hold, as `memory_save` takes it. */
  readonly parts: Readonly<Record<'title' | 'tags' | 'cls', z.ZodTypeAny>>;
}

/** Of a memory that was deleted, so that it can be saved again from the chat. */
const MAX_SHOWN_CHARS = 4_000;

type Found = { readonly record: MemoryRecord; readonly problem?: undefined } | { readonly record?: undefined; readonly problem: string };

function find({ store, isVisible }: MemoryChangePort, chat: MemoryChat, asked: string): Found {
  const id = asked.trim();
  if (chat.isLedFromChannel && !chat.projectId) return { problem: ledSoOnly('change the memories of its project, and it has no project') };
  const record = store().get(id);
  const isThere = record && (chat.isLedFromChannel
    ? record.scope === 'project' && record.scopeId === chat.projectId
    : isVisible(record, chat.sessionId));
  return isThere ? { record } : { problem: `There is no memory with the id ${id}. memory_search gives the ids.` };
}

export function memoryChangeTools(port: MemoryChangePort): readonly ModuleToolRegistration[] {
  const { parts } = port;
  return [
    {
      name: 'memory_change',
      description: 'Change a saved memory that is wrong, out of date or incomplete, instead of saving a second one. What you leave out stays as it is; content replaces the whole text. memory_search gives the id.',
      riskClass: 'write',
      inputSchema: z.object({
        id: z.string().trim().min(1),
        title: parts.title.optional(),
        content: z.string().trim().min(1).optional(),
        scope: z.enum(['global', 'project']).optional().describe('Let it count everywhere, or in the project of this chat only'),
        tags: parts.tags.optional(),
        cls: parts.cls.optional(),
        isRight: z.literal(true).optional().describe('The user says that it is right, so it needs no review any more'),
      }).refine(({ id: _, ...changes }) => Object.values(changes).some((change) => change !== undefined), 'Say what is to change: title, content, scope, tags, cls or isRight'),
      activityLabel: () => 'Changing a memory',
      execute: async (input, toolCtx) => {
        const { id, title, content, scope, tags, cls, isRight } = input as {
          id: string; title?: string; content?: string; scope?: 'global' | 'project'; tags?: string[]; cls?: MemoryClass; isRight?: true;
        };
        const chat = port.chatOf(toolCtx?.sessionId);
        const { record, problem } = find(port, chat, id);
        if (problem !== undefined) return { output: problem, isError: true };
        if (chat.isLedFromChannel && scope === 'global') return { output: ledSoOnly('change the memories of its project'), isError: true };
        if (scope === 'project' && !chat.projectId) return { output: 'This chat has no project that the memory could belong to.', isError: true };
        if (isRight && [title, content, scope, tags, cls].every((change) => change === undefined)) {
          port.store().keep(record.id);
          return { output: `The memory ${record.id} needs no review any more.`, detail: record.title };
        }

        const place = scope === 'project' ? { scope, scopeId: chat.projectId } : scope === 'global' ? { scope } : { scope: record.scope, scopeId: record.scopeId };
        const hasOtherText = (title !== undefined && title !== record.title) || (content !== undefined && content !== record.content);
        const writer = chat.holdsOutsideText
          ? `exposed-session:${chat.sessionId || 'unknown'}`
          : chat.isLedFromChannel
            ? `non-owner-session:${chat.sessionId || 'unknown'}`
            // Nothing is left of what was written before when both are new.
            : title !== undefined && content !== undefined ? undefined : record.writtenBy;
        const isMarked = chat.holdsOutsideText || chat.isLedFromChannel;
        const changed = port.store().save({
          id: record.id,
          ...place,
          title: title ?? record.title,
          content: content ?? record.content,
          tags: tags ?? record.tags,
          cls: cls ?? record.cls,
          confidence: record.confidence,
          // What was said to be out of date was said of the old text.
          ...(hasOtherText ? {} : { reviewState: record.reviewState, staleReason: record.staleReason }),
          provenance: [...record.provenance, ...(isMarked && chat.sessionId ? [`session:${chat.sessionId}`] : [])],
          writtenBy: writer,
          validFrom: record.validFrom,
          validUntil: record.validUntil,
        });
        if (isRight) port.store().keep(changed.id);
        if (hasOtherText) await port.makeVectors(changed);
        return { output: `Changed the memory ${changed.id}: ${changed.title}`, detail: changed.title };
      },
    },
    {
      name: 'memory_delete',
      description: 'Delete a saved memory that is no longer true or wanted, or that another one says already. memory_search gives the id.',
      riskClass: 'write',
      inputSchema: z.object({ id: z.string().trim().min(1) }),
      activityLabel: () => 'Deleting a memory',
      execute: async (input, toolCtx) => {
        const { record, problem } = find(port, port.chatOf(toolCtx?.sessionId), (input as { id: string }).id);
        if (problem !== undefined) return { output: problem, isError: true };
        port.store().delete(record.id);
        // Text from outside is not brought into the chat by deleting it.
        if (port.outsideWriterOf(record)) return { output: `Deleted the memory ${record.id}.`, detail: record.id };
        return { output: `Deleted the memory "${record.title}". It said:\n${withoutMiddle(record.content, MAX_SHOWN_CHARS)}`, detail: record.title };
      },
    },
  ];
}
