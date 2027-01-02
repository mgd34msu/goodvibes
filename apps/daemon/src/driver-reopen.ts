import { createHash } from 'node:crypto';
import type { CheckpointRecord, MessageRecord } from '@goodvibes/contracts';
import {
  MAX_KEPT_TURNS,
  type DriverAttachedSize,
  type DriverBackgroundWork,
  type DriverOpenCall,
  type DriverResumeState,
  type DriverTurnPoint,
  type KnownPosition,
} from '@goodvibes/driver-core';
import type { EventSink } from '@goodvibes/kernel';
import { isSummaryOf } from './conversation-summary.ts';

/** What a driver session was started with that decides whether its conversation may be reopened. */
export interface DriverConversationScope {
  /** Where the program keeps the conversation. Missing in those from before that was noted. */
  readonly place?: string | undefined;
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
  /** What stands before that, and the program hasn't been told of: the assistant wrote it by itself beside a reply. */
  readonly untold?: readonly string[] | undefined;
  /** The summaries that stand in the chat for what the program still has whole: with one of them there, it begins a new conversation. */
  readonly summaries?: readonly string[] | undefined;
  /** The summaries it began with itself. */
  readonly begunWith?: readonly string[] | undefined;
  /** One of those was taken back, so the program has less than the chat and begins a new conversation. */
  readonly lacksMessages?: boolean | undefined;
  /** The last message of each turn in `resume.turns`, by the message the turn began with. */
  readonly turnEnds: Readonly<Record<string, string>>;
}

/** A call that goes on in the program of one session, and has a row in a copy of that session as well. */
export interface CopiedCall extends DriverConversationScope, DriverOpenCall {
  readonly turnId: string;
  /** The session whose program goes on with it. It can be deleted meanwhile. */
  readonly ownerId: string;
  /** As `programKey` names it. */
  readonly program: string;
  /** What the program calls its conversation; undefined where nobody can say later how the call ended. */
  readonly conversationId: string | undefined;
}

interface CopiedCallRow {
  readonly turn_id: string;
  readonly call_id: string;
  readonly native_id: string | null;
  readonly owner_id: string;
  readonly program: string;
  readonly conversation_id: string | null;
  readonly place: string | null;
  readonly cwd: string;
  readonly is_non_owner: number;
}

/** In place of the newest message the program has, when all it has was said before the first one here. */
const NOT_TOLD = '';

/**
 * How far a stored conversation and the transcript agree. After a rewind, or on another branch, the
 * program has to go back to before the turn `rewindTo` began. `undefined`: they share nothing.
 */
export function sharedPart(
  earlier: ReopenableConversation,
  messages: readonly MessageRecord[],
): { readonly lastMessageId: string; readonly rewindTo?: string | undefined } | undefined {
  const inTranscript = new Set(messages.map((m) => m.id));
  if (earlier.lacksMessages || earlier.summaries?.some((id) => inTranscript.has(id))) return undefined;
  if (earlier.lastMessageId === NOT_TOLD || inTranscript.has(earlier.lastMessageId)) return { lastMessageId: earlier.lastMessageId };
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

/** How far GoodVibes has the program's conversation. One from before that was noted it has up to its last message. */
export function knownPosition({ known }: DriverResumeState, lastMessage: MessageRecord | undefined): KnownPosition | undefined {
  return known ?? (lastMessage && { at: lastMessage.updatedAt });
}

/** Whether the program still has the conversation where it keeps them now. */
export function hasConversation(place: string | undefined, earlier: DriverConversationScope): boolean {
  return earlier.place === undefined || place === undefined || earlier.place === place;
}

/** Mode, model, reasoning and MCP servers may differ; everything listed here must be the same. */
export function resumeFor(
  earlier: ReopenableConversation | undefined,
  next: DriverConversationScope,
): DriverResumeState | undefined {
  if (!earlier || earlier.cwd !== next.cwd || earlier.isNonOwner !== next.isNonOwner) return undefined;
  return hasConversation(next.place, earlier) ? earlier.resume : undefined;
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
    const { place, cwd, isNonOwner, instructionsHash: hash } = row;
    const sessionId = resume?.['sessionId'];
    const totalCostUsd = resume?.['totalCostUsd'];
    const headId = resume?.['headId'];
    const title = resume?.['title'];
    const mode = resume?.['mode'];
    const attached = parseAttached(resume?.['attached']);
    const known = parseKnown(resume?.['known']);
    const work = Array.isArray(resume?.['backgroundWork']) ? resume['backgroundWork'].flatMap(parseWork) : [];
    const turns = Array.isArray(resume?.['turns']) ? resume['turns'].flatMap(parseTurn) : [];
    const untold = Array.isArray(row['untold']) ? row['untold'].filter((id) => typeof id === 'string') : [];
    const summaries = Array.isArray(row['summaries']) ? row['summaries'].filter((id) => typeof id === 'string') : [];
    const begunWith = Array.isArray(row['begunWith']) ? row['begunWith'].filter((id) => typeof id === 'string') : [];
    const openCalls = Array.isArray(resume?.['openCalls']) ? resume['openCalls'].flatMap(parseOpenCall) : [];
    if (typeof cwd !== 'string' || typeof hash !== 'string' || typeof sessionId !== 'string') return undefined;
    return {
      ...(typeof place === 'string' ? { place } : {}),
      cwd,
      isNonOwner: isNonOwner === true,
      instructionsHash: hash,
      ...(row['isWorkStopped'] === true ? { isWorkStopped: true } : {}),
      ...(untold.length > 0 ? { untold } : {}),
      ...(summaries.length > 0 ? { summaries } : {}),
      ...(begunWith.length > 0 ? { begunWith } : {}),
      ...(row['lacksMessages'] === true ? { lacksMessages: true } : {}),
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
        ...(typeof resume?.['hasModel'] === 'boolean' ? { hasModel: resume['hasModel'] } : {}),
        ...(attached ? { attached } : {}),
        ...(known ? { known } : {}),
        ...(work.length > 0 ? { backgroundWork: work } : {}),
        ...(resume?.['stoppedOnFailure'] === true ? { stoppedOnFailure: true } : {}),
        ...(openCalls.length > 0 ? { openCalls } : {}),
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

function parseKnown(value: unknown): KnownPosition | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { lastId, at, open } = value as Record<string, unknown>;
  if (typeof at !== 'number') return undefined;
  const { marks, from } = (open ?? {}) as Record<string, unknown>;
  const place = parseKnown(from);
  const isOpen = Array.isArray(marks) && marks.length > 0 && marks.every((mark) => typeof mark === 'string');
  return { at, ...(typeof lastId === 'string' ? { lastId } : {}), ...(isOpen && place ? { open: { marks, from: place } } : {}) };
}

function parseWork(value: unknown): DriverBackgroundWork[] {
  if (!value || typeof value !== 'object') return [];
  const { id, kind, label } = value as Record<string, unknown>;
  const isKnown = kind === 'shell' || kind === 'monitor' || kind === 'subagent' || kind === 'task';
  return typeof id === 'string' && typeof label === 'string' && isKnown ? [{ id, kind, label }] : [];
}

function parseOpenCall(value: unknown): DriverOpenCall[] {
  if (!value || typeof value !== 'object') return [];
  const { callId, nativeId } = value as Record<string, unknown>;
  return typeof callId === 'string' ? [{ callId, ...(typeof nativeId === 'string' ? { nativeId } : {}) }] : [];
}

function parseTurn(value: unknown): DriverTurnPoint[] {
  if (!value || typeof value !== 'object') return [];
  const { messageId, nativeId, writtenIds } = value as Record<string, unknown>;
  if (typeof messageId !== 'string' || typeof nativeId !== 'string') return [];
  const written = Array.isArray(writtenIds) ? writtenIds.filter((id) => typeof id === 'string') : [];
  return [{ messageId, nativeId, ...(written.length > 0 ? { writtenIds: written } : {}) }];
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
        sink.db.query('DELETE FROM daemon_copied_calls WHERE session_id = ?').run(event.sessionId);
        this.unclaim(event.sessionId);
      }
    });
  }

  /** The session that goes on, or once went on, in one of a program's conversations. */
  sessionOf(program: string, nativeId: string): string | undefined {
    return this.sink.db
      .query<{ session_id: string }, [string, string]>(
        `SELECT session_id FROM daemon_program_conversations
         WHERE program = ? AND native_id = ? AND session_id IN (SELECT id FROM sessions)`,
      )
      .get(program, nativeId)?.session_id;
  }

  /**
   * Keeps a conversation the program had already for a session that is only now being stored. It fails
   * when the conversation belongs to another one.
   */
  claim(sessionId: string, program: string, nativeId: string): void {
    this.sink.db
      .query('INSERT INTO daemon_program_conversations (program, native_id, session_id) VALUES (?, ?, ?)')
      .run(program, nativeId, sessionId);
  }

  /** Conversations claimed for sessions that are not there: all of them, or this one of a program. */
  claimedForNone(program?: string, nativeId?: string): readonly string[] {
    return this.sink.db
      .query<{ session_id: string }, [string | null, string | null]>(
        `SELECT DISTINCT session_id FROM daemon_program_conversations
         WHERE (?1 IS NULL OR (program = ?1 AND native_id = ?2)) AND session_id NOT IN (SELECT id FROM sessions)`,
      )
      .all(program ?? null, nativeId ?? null)
      .map((row) => row.session_id);
  }

  unclaim(sessionId: string): void {
    this.sink.db.query('DELETE FROM daemon_program_conversations WHERE session_id = ?').run(sessionId);
  }

  /** The session goes on in the conversation claimed for it. Call in the transaction that adds the session. */
  takeOver(
    sessionId: string,
    program: string,
    taken: Pick<DriverConversationScope, 'place' | 'cwd'> & {
      readonly nativeId: string;
      readonly title: string;
      /** None when the program does not tell what was said in it. */
      readonly lastMessageId: string | undefined;
      readonly known: KnownPosition | undefined;
    },
  ): void {
    const { nativeId, title, lastMessageId, known, ...where } = taken;
    this.set(sessionId, program, {
      ...where,
      isNonOwner: false,
      // It has none of GoodVibes' instructions yet; they go to it with the first message.
      instructionsHash: '',
      resume: { sessionId: nativeId, title, known, hasModel: false },
      lastMessageId: lastMessageId ?? NOT_TOLD,
    }, undefined);
  }

  /** The session had a model until now. A conversation kept by 4.7.1 does not say whether one was set in it. */
  hadModel(sessionId: string, program: string): void {
    this.sink.db
      .query(
        `UPDATE daemon_driver_conversations SET conversation_json = json_set(conversation_json, '$.resume.hasModel', json('true'))
         WHERE session_id = ? AND program = ? AND json_type(conversation_json, '$.resume.hasModel') IS NULL`,
      )
      .run(sessionId, program);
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

  /** What the programs call their conversations: those of one session, or of all. */
  programIds(sessionId?: string): ReadonlyArray<{ readonly sessionId: string; readonly program: string; readonly conversation: string | null }> {
    return this.sink.db
      .query<{ sessionId: string; program: string; conversation: string | null }, [string | null]>(
        `SELECT session_id AS sessionId, program, json_extract(conversation_json, '$.resume.sessionId') AS conversation
         FROM daemon_driver_conversations WHERE ?1 IS NULL OR session_id = ?1`,
      )
      .all(sessionId ?? null);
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

  /** What the program left in the background is not taken up again by itself: with the next message it hears that it is gone. */
  stopWork(sessionId: string, lastMessageId: string): void {
    this.sink.db
      .query("UPDATE daemon_driver_conversations SET conversation_json = json_set(conversation_json, '$.isWorkStopped', json('true')) WHERE session_id = ? AND last_message_id = ?")
      .run(sessionId, lastMessageId);
  }

  /** `newEnds`: the last message of the turns that have come or gone on, by the message each began with. */
  set(
    sessionId: string,
    program: string,
    conversation: Omit<ReopenableConversation, 'turnEnds'>,
    newEnds: Readonly<Record<string, string>> | undefined,
  ): void {
    const { lastMessageId, resume, ...scope } = conversation;
    const turns = (resume.turns ?? []).slice(-MAX_KEPT_TURNS).map(({ messageId, nativeId, writtenIds }) => (
      { messageId, nativeId, ...(writtenIds?.length ? { writtenIds } : {}) }
    ));
    const known = turns.length > 0 ? this.get(sessionId, program)?.turnEnds : undefined;
    const turnEnds: Record<string, string> = {};
    for (const { messageId } of turns) {
      const end = newEnds?.[messageId] ?? known?.[messageId];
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
    this.sink.db
      .query('INSERT OR IGNORE INTO daemon_program_conversations (program, native_id, session_id) VALUES (?, ?, ?)')
      .run(program, resume.sessionId, sessionId);
  }

  /** The chat was shortened and the program was not. Its conversation counts again once the summary is taken back. */
  shortenedWithout(sessionId: string, program: string, summaryId: string): void {
    const earlier = this.get(sessionId, program);
    if (!earlier) return;
    const { turnEnds: _kept, ...conversation } = earlier;
    this.set(sessionId, program, { ...conversation, summaries: [...(earlier.summaries ?? []), summaryId] }, undefined);
  }

  /** What these summaries stood for is in the chat again. A program whose conversation began with one of them has never read it. */
  summariesTakenBack(sessionId: string, snapshotIds: readonly string[]): void {
    for (const { program } of this.programIds(sessionId)) {
      const earlier = this.get(sessionId, program);
      if (!earlier?.begunWith?.some((id) => snapshotIds.some((snapshotId) => isSummaryOf(id, snapshotId)))) continue;
      const { turnEnds: _kept, ...conversation } = earlier;
      this.set(sessionId, program, { ...conversation, lacksMessages: true }, undefined);
    }
  }

  delete(sessionId: string, program: string): void {
    this.sink.db.query('DELETE FROM daemon_driver_conversations WHERE session_id = ? AND program = ?').run(sessionId, program);
  }

  /** The conversations of a session that were left with calls whose end is still to be told. */
  withOpenCalls(sessionId: string): ReadonlyArray<{ readonly program: string; readonly conversation: ReopenableConversation }> {
    return this.sink.db
      .query<{ program: string; conversation_json: string; last_message_id: string }, [string]>(
        `SELECT program, conversation_json, last_message_id FROM daemon_driver_conversations
         WHERE session_id = ? AND json_array_length(conversation_json, '$.resume.openCalls') > 0`,
      )
      .all(sessionId)
      .flatMap((row) => {
        const conversation = parseConversation(row.conversation_json, row.last_message_id);
        return conversation ? [{ program: row.program, conversation }] : [];
      });
  }

  /** The end of these calls was told: the program is not asked for it any more. */
  endCalls(sessionId: string, program: string, callIds: readonly string[]): void {
    const left = this.get(sessionId, program);
    if (!left?.resume.openCalls?.some(({ callId }) => callIds.includes(callId))) return;
    const { turnEnds: _same, resume, ...kept } = left;
    const openCalls = resume.openCalls?.filter(({ callId }) => !callIds.includes(callId));
    this.set(sessionId, program, { ...kept, resume: { ...resume, openCalls } }, undefined);
  }

  /** Keeps which calls of the copy `sessionId` go on in the program of another session. */
  addCopiedCalls(sessionId: string, calls: readonly CopiedCall[]): void {
    const add = this.sink.db.query(
      `INSERT OR REPLACE INTO daemon_copied_calls
         (session_id, turn_id, call_id, native_id, owner_id, program, conversation_id, place, cwd, is_non_owner)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.sink.db.transaction(() => {
      for (const { turnId, callId, nativeId, ownerId, program, conversationId, place, cwd, isNonOwner } of calls) {
        add.run(sessionId, turnId, callId, nativeId ?? null, ownerId, program, conversationId ?? null, place ?? null, cwd, isNonOwner ? 1 : 0);
      }
    })();
  }

  /** What `addCopiedCalls` kept for this copy. */
  copiedCalls(sessionId: string): readonly CopiedCall[] {
    return this.sink.db
      .query<CopiedCallRow, [string]>('SELECT * FROM daemon_copied_calls WHERE session_id = ?')
      .all(sessionId)
      .map((row) => ({
        turnId: row.turn_id,
        callId: row.call_id,
        nativeId: row.native_id ?? undefined,
        ownerId: row.owner_id,
        program: row.program,
        conversationId: row.conversation_id ?? undefined,
        place: row.place ?? undefined,
        cwd: row.cwd,
        isNonOwner: row.is_non_owner === 1,
      }));
  }

  /** The copies that have a row for this call of a session's program. */
  copiesWith(ownerId: string, program: string, callId: string): ReadonlyArray<{ readonly sessionId: string; readonly turnId: string }> {
    return this.sink.db
      .query<{ sessionId: string; turnId: string }, [string, string, string]>(
        'SELECT session_id AS sessionId, turn_id AS turnId FROM daemon_copied_calls WHERE owner_id = ? AND call_id = ? AND program = ?',
      )
      .all(ownerId, callId, program);
  }

  dropCopiedCall(sessionId: string, turnId: string, callId: string): void {
    this.sink.db.query('DELETE FROM daemon_copied_calls WHERE session_id = ? AND turn_id = ? AND call_id = ?').run(sessionId, turnId, callId);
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

/**
 * The checkpoint that has the files as they were before everything after the first `count` messages: of the turn that begins
 * there, or of the message in which its reply goes on. `elsewhere` are the turns of agents on other machines.
 */
export function checkpointAfter(
  messages: readonly MessageRecord[], count: number, elsewhere: ReadonlySet<string>,
): { readonly turnId: string; readonly messageId?: string } | undefined {
  const isReply = ({ role, unasked }: MessageRecord): boolean => role === 'assistant' && !unasked;
  const begun = new Set(messages.slice(0, count).flatMap((m) => (isReply(m) ? m.turnId ?? [] : [])));
  // What was written to a reply stands before the message that has it go on.
  const next = messages.slice(count).find((m) => m.turnId !== undefined && !elsewhere.has(m.turnId) && (isReply(m) || !begun.has(m.turnId)));
  if (next?.turnId === undefined) return undefined;
  return { turnId: next.turnId, ...(begun.has(next.turnId) ? { messageId: next.id } : {}) };
}

/**
 * What going back takes out: the last `turns` turns, or everything since a checkpoint was made. That is nothing after the
 * last turn, as for what is saved before a restore. `isWithinReply`: the first of them goes only in part.
 */
export function turnsToTakeBack(
  messages: readonly MessageRecord[],
  back: { readonly turns: number } | Pick<CheckpointRecord, 'turnId' | 'messageId' | 'createdAt'>,
): { readonly keepUpTo: string | null; readonly turns: number; readonly isWithinReply?: boolean } | undefined {
  let first = 'turns' in back || back.turnId === undefined || back.messageId !== undefined ? -1 : messages.findIndex((m) => m.turnId === back.turnId);
  const part = 'turns' in back || back.messageId === undefined ? -1 : messages.findIndex((m) => m.id === back.messageId);
  if (part >= 0) {
    // With what the user has written to the reply there.
    first = part;
    while (messages[first - 1]?.role === 'user' && messages[first - 1]?.turnId === messages[part]!.turnId) first -= 1;
    return { keepUpTo: messages[first - 1]?.id ?? null, turns: Math.max(1, turnPrompts(messages.slice(first)).length), isWithinReply: true };
  }
  if (first < 0) {
    const prompt = 'turns' in back
      ? firstPromptOfLastTurns(messages, back.turns)
      : turnPrompts(messages).find((m) => m.createdAt > back.createdAt)?.id;
    first = messages.findIndex((m) => m.id === prompt);
  }
  if (first < 0) return undefined;
  return { keepUpTo: messages[first - 1]?.id ?? null, turns: Math.max(1, turnPrompts(messages.slice(first)).length) };
}
