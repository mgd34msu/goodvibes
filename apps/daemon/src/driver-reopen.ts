import { createHash } from 'node:crypto';
import type { MessageRecord } from '@goodvibes/contracts';
import {
  MAX_KEPT_TURNS,
  type DriverAttachedSize,
  type DriverBackgroundWork,
  type DriverResumeState,
  type DriverTurnPoint,
} from '@goodvibes/driver-core';
import type { EventSink } from '@goodvibes/kernel';

/** What a driver session was started with that decides whether its conversation may be reopened. */
export interface DriverConversationScope {
  readonly profileId: string | undefined;
  readonly cwd: string;
  readonly isNonOwner: boolean;
}

export interface ReopenableConversation extends DriverConversationScope {
  readonly resume: DriverResumeState;
  /** The user has stopped `resume.backgroundWork`: the program is told that it is gone, not to go on with it. */
  readonly isWorkStopped?: boolean | undefined;
  /** The instructions the conversation has; newer ones go to it with the next message. */
  readonly instructionsHash: string;
  /** The newest message the program has: once it is gone, the history no longer matches the conversation. */
  readonly lastMessageId: string;
  /** The last message of each turn in `resume.turns`, by the message the turn began with. */
  readonly turnEnds: Readonly<Record<string, string>>;
}

/**
 * How far a stored conversation and the transcript agree. After a rewind, or on another branch, the
 * program has to go back to before the turn `rewindTo` began. `undefined`: they share nothing.
 */
export function sharedPart(
  earlier: ReopenableConversation,
  messages: readonly MessageRecord[],
): { readonly lastMessageId: string; readonly rewindTo?: string | undefined } | undefined {
  const inTranscript = new Set(messages.map((m) => m.id));
  if (inTranscript.has(earlier.lastMessageId)) return { lastMessageId: earlier.lastMessageId };
  const turns = earlier.resume.turns ?? [];
  let lastMessageId: string | undefined;
  for (const { messageId } of turns) {
    const end = earlier.turnEnds[messageId];
    if (!inTranscript.has(messageId) || !end || !inTranscript.has(end)) {
      return lastMessageId === undefined ? undefined : { lastMessageId, rewindTo: messageId };
    }
    lastMessageId = end;
  }
  return undefined;
}

/** Mode, model, reasoning and MCP servers may differ; everything listed here must be the same. */
export function resumeFor(
  earlier: ReopenableConversation | undefined,
  next: DriverConversationScope,
): DriverResumeState | undefined {
  return earlier && earlier.profileId === next.profileId && earlier.cwd === next.cwd && earlier.isNonOwner === next.isNonOwner
    ? earlier.resume
    : undefined;
}

export function instructionsHash(systemPrompt: string | undefined): string {
  return createHash('sha256').update(systemPrompt ?? '').digest('hex');
}

function parseConversation(json: string, lastMessageId: string): ReopenableConversation | undefined {
  try {
    const value: unknown = JSON.parse(json);
    if (!value || typeof value !== 'object') return undefined;
    const row = value as Record<string, unknown>;
    const resume = row['resume'] as Record<string, unknown> | null | undefined;
    const { profileId, cwd, isNonOwner, instructionsHash: hash } = row;
    const sessionId = resume?.['sessionId'];
    const totalCostUsd = resume?.['totalCostUsd'];
    const headId = resume?.['headId'];
    const title = resume?.['title'];
    const mode = resume?.['mode'];
    const attached = parseAttached(resume?.['attached']);
    const work = Array.isArray(resume?.['backgroundWork']) ? resume['backgroundWork'].flatMap(parseWork) : [];
    const turns = Array.isArray(resume?.['turns']) ? resume['turns'].flatMap(parseTurn) : [];
    if (typeof cwd !== 'string' || typeof hash !== 'string' || typeof sessionId !== 'string') return undefined;
    return {
      profileId: typeof profileId === 'string' ? profileId : undefined,
      cwd,
      isNonOwner: isNonOwner === true,
      instructionsHash: hash,
      ...(row['isWorkStopped'] === true ? { isWorkStopped: true } : {}),
      lastMessageId,
      turnEnds: Object.fromEntries(
        Object.entries(row['turnEnds'] ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
      ),
      resume: {
        sessionId,
        turns,
        ...(typeof totalCostUsd === 'number' ? { totalCostUsd } : {}),
        ...(typeof headId === 'string' ? { headId } : {}),
        ...(typeof title === 'string' ? { title } : {}),
        ...(typeof mode === 'string' ? { mode } : {}),
        ...(attached ? { attached } : {}),
        ...(work.length > 0 ? { backgroundWork: work } : {}),
        ...(resume?.['stoppedOnFailure'] === true ? { stoppedOnFailure: true } : {}),
      },
    };
  } catch {
    return undefined;
  }
}

function parseAttached(value: unknown): DriverAttachedSize | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { bytes, pages } = value as Record<string, unknown>;
  return typeof bytes === 'number' && typeof pages === 'number' ? { bytes, pages } : undefined;
}

function parseWork(value: unknown): DriverBackgroundWork[] {
  if (!value || typeof value !== 'object') return [];
  const { id, kind, label } = value as Record<string, unknown>;
  const isKnown = kind === 'shell' || kind === 'monitor' || kind === 'subagent' || kind === 'task';
  return typeof id === 'string' && typeof label === 'string' && isKnown ? [{ id, kind, label }] : [];
}

function parseTurn(value: unknown): DriverTurnPoint[] {
  if (!value || typeof value !== 'object') return [];
  const { messageId, nativeId } = value as Record<string, unknown>;
  return typeof messageId === 'string' && typeof nativeId === 'string' ? [{ messageId, nativeId }] : [];
}

/**
 * The conversations a session has with outside programs, one for each program it has used. They are
 * stored, so that a session goes on where it was after a restart of the daemon, and with a program it
 * comes back to.
 */
export class DriverConversations {
  constructor(private readonly sink: EventSink) {
    sink.subscribe(({ event }) => {
      if (event.type === 'session.deleted' && !sink.isClosed()) {
        sink.db.query('DELETE FROM daemon_driver_conversations WHERE session_id = ?').run(event.sessionId);
      }
    });
  }

  get(sessionId: string, program: string): ReopenableConversation | undefined {
    const row = this.sink.db
      .query<{ conversation_json: string; last_message_id: string }, [string, string]>(
        'SELECT conversation_json, last_message_id FROM daemon_driver_conversations WHERE session_id = ? AND program = ?',
      )
      .get(sessionId, program);
    return row ? parseConversation(row.conversation_json, row.last_message_id) : undefined;
  }

  /** The program whose conversation ends with this message, and that conversation. */
  endingWith(sessionId: string, messageId: string): { readonly program: string; readonly conversation: ReopenableConversation } | undefined {
    const row = this.sink.db
      .query<{ program: string; conversation_json: string }, [string, string]>(
        'SELECT program, conversation_json FROM daemon_driver_conversations WHERE session_id = ? AND last_message_id = ?',
      )
      .get(sessionId, messageId);
    const conversation = row ? parseConversation(row.conversation_json, messageId) : undefined;
    return row && conversation ? { program: row.program, conversation } : undefined;
  }

  /** Conversations whose program was working on something by itself when it was last heard of. */
  withBackgroundWork(): readonly { readonly sessionId: string; readonly lastMessageId: string }[] {
    return this.sink.db
      .query<{ session_id: string; last_message_id: string }, []>(
        "SELECT session_id, last_message_id FROM daemon_driver_conversations WHERE json_array_length(conversation_json, '$.resume.backgroundWork') > 0",
      )
      .all()
      .map((row) => ({ sessionId: row.session_id, lastMessageId: row.last_message_id }));
  }

  /** `lastTurn`: the message the newest turn began with, which `lastMessageId` ends. */
  set(
    sessionId: string,
    program: string,
    conversation: Omit<ReopenableConversation, 'turnEnds'>,
    lastTurn: string | undefined,
  ): void {
    const { lastMessageId, resume, ...scope } = conversation;
    const turns = (resume.turns ?? []).slice(-MAX_KEPT_TURNS).map(({ messageId, nativeId }) => ({ messageId, nativeId }));
    const known = turns.length > 0 ? this.get(sessionId, program)?.turnEnds : undefined;
    const turnEnds: Record<string, string> = {};
    for (const { messageId } of turns) {
      const end = messageId === lastTurn ? lastMessageId : known?.[messageId];
      if (end) turnEnds[messageId] = end;
    }
    const rest = { ...scope, turnEnds, resume: { ...resume, turns } };
    this.sink.db
      .query(
        `INSERT INTO daemon_driver_conversations (session_id, program, conversation_json, last_message_id, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (session_id, program) DO UPDATE SET
           conversation_json = excluded.conversation_json,
           last_message_id = excluded.last_message_id,
           updated_at = excluded.updated_at`,
      )
      .run(sessionId, program, JSON.stringify(rest), lastMessageId, Date.now());
  }

  delete(sessionId: string, program: string): void {
    this.sink.db.query('DELETE FROM daemon_driver_conversations WHERE session_id = ? AND program = ?').run(sessionId, program);
  }
}

/** The prompt each turn began with. Another message of the user in the same turn was sent while it ran. */
function turnPrompts(messages: readonly MessageRecord[]): MessageRecord[] {
  const turns = new Set<string>();
  return messages.filter((m) => {
    if (m.role !== 'user') return false;
    if (m.turnId === undefined) return true;
    if (turns.has(m.turnId)) return false;
    turns.add(m.turnId);
    return true;
  });
}

/** The prompt the last `turns` turns begin with, which is what an external program rewinds to. */
export function firstPromptOfLastTurns(messages: readonly MessageRecord[], turns: number): string | undefined {
  const prompts = turnPrompts(messages);
  return prompts[Math.max(0, prompts.length - turns)]?.id;
}

/** What going back to a checkpoint takes out: everything from its turn on, or the last `turns` turns when its turn is not known. */
export function turnsToTakeBack(
  messages: readonly MessageRecord[],
  checkpoint: { readonly turnId?: string | undefined; readonly turns: number },
): { readonly keepUpTo: string | null; readonly turns: number } | undefined {
  let first = checkpoint.turnId === undefined ? -1 : messages.findIndex((m) => m.turnId === checkpoint.turnId);
  if (first < 0) {
    const prompt = firstPromptOfLastTurns(messages, checkpoint.turns);
    first = messages.findIndex((m) => m.id === prompt);
  }
  if (first < 0) return undefined;
  return { keepUpTo: messages[first - 1]?.id ?? null, turns: Math.max(1, turnPrompts(messages.slice(first)).length) };
}
