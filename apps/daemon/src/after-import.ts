/**
 * The first start of a home that came here in a backup. What its sessions had under way or waiting then may have been
 * done where the backup comes from, so none of it goes on by itself: the session says what there was.
 */
import { MAX_SESSION_NOTE_CHARS } from '@goodvibes/contracts';
import { bringsResult } from '@goodvibes/driver-core';
import { importedHome, type EventSink, type SessionEngine } from '@goodvibes/kernel';
import { CUT_OFF_BY_BACKUP_SETTING } from '@goodvibes/secrets';
import type { DriverConversations } from './driver-reopen.ts';
import { BEGUN_SETTING } from './shared-chats.ts';

/** Room for the first line and for what is said about files. */
const TEXT_CHARS = MAX_SESSION_NOTE_CHARS - 4_096;

function piecesOf(text: string): string[] {
  const pieces: string[] = [];
  for (let at = 0; at < text.length;) {
    let end = Math.min(at + TEXT_CHARS, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end -= 1;
    pieces.push(text.slice(at, end));
    at = end;
  }
  return pieces;
}

/** Call once, before anything of the sessions goes on. */
export function settleAfterImport(
  sink: EventSink,
  engine: Pick<SessionEngine, 'addNote' | 'deleteQueuedMessage'>,
  conversations: Pick<DriverConversations, 'withBackgroundWork' | 'endingWith' | 'stopWork'>,
  isPaused: (sessionId: string) => boolean,
): void {
  const imported = importedHome(sink.db);
  if (!imported || !sink.hasSetting(CUT_OFF_BY_BACKUP_SETTING)) return;
  const { isClone } = imported;
  const say = (sessionId: string, id: string, text: string): void => {
    engine.addNote({ sessionId, id: `backup_${id}`, text, tone: 'plain' });
  };
  // What a paused session goes on with is for the user, who resumes it.
  const isOpen = (sessionId: string): boolean => {
    const session = sink.getSession(sessionId);
    return session !== undefined && session.status !== 'closed' && !isPaused(sessionId);
  };

  for (const sessionId of sink.getSetting<readonly string[]>(CUT_OFF_BY_BACKUP_SETTING, [])) {
    if (!isOpen(sessionId)) continue;
    say(sessionId, `reply_${sessionId}_${imported.at}`, isClone
      ? 'The agent was at work here when the backup was made. It goes on with that where the backup comes from, not here. Send a message and the agent goes on here too.'
      : 'The agent was at work here when the backup was made. It may have finished that since, so it does not go on by itself. Send a message and the agent goes on.');
  }

  // In a clone also what lies ahead: it happens where the backup comes from.
  for (const { id, sessionId } of sink.listDueSuspensions(isClone ? Number.MAX_SAFE_INTEGER : imported.at)) {
    if (!isOpen(sessionId)) continue;
    sink.resumeSuspension(id, { resumedBy: 'manual' });
    say(sessionId, id, isClone
      ? 'The agent was to go on here by itself. It does so where the backup comes from, not here. Send a message and the agent goes on here too.'
      : 'The agent was to go on here by itself. It may have done so since the backup was made, so it does not do it now. Send a message and the agent goes on.');
  }

  for (const { sessionId, lastMessageId } of conversations.withBackgroundWork()) {
    const conversation = conversations.endingWith(sessionId, lastMessageId)?.conversation;
    const work = conversation?.isWorkStopped ? [] : conversation?.resume.backgroundWork?.filter(bringsResult) ?? [];
    conversations.stopWork(sessionId, lastMessageId);
    if (work.length === 0 || !isOpen(sessionId)) continue;
    say(sessionId, `work_${lastMessageId}`, `When the backup was made, this was at work in the background: ${work.map(({ label }) => `"${label}"`).join(', ')}. ${isClone
      ? 'It goes on where the backup comes from, not here.'
      : 'It may have finished since, so it is not begun again by itself.'} Send a message if it is to be done here.`);
  }

  for (const { id: sessionId, status } of sink.listSessions()) {
    if (status !== 'idle' || !isOpen(sessionId)) continue;
    for (const message of sink.listQueued(sessionId)) {
      // What the program showed by itself is not carried out; the session says that it is missing.
      if (message.ownTurn?.isHeld) continue;
      const files = message.attachments?.map(({ name }) => `"${name}"`).join(', ');
      const [first = '', ...others] = piecesOf(message.content);
      sink.db.transaction(() => {
        say(sessionId, message.id, [
          isClone
            ? 'This message was still waiting when the backup was made. It is carried out where the backup comes from, not here. Send it again if it is to be done here too:'
            : 'This message was still waiting when the backup was made. It may have been carried out since, so that does not happen by itself now. Send it again if it still has to be done:',
          first,
          ...(files ? [`With it: ${files}`] : []),
        ].join('\n\n'));
        others.forEach((text, i) => say(sessionId, `${message.id}_${i + 2}`, text));
        engine.deleteQueuedMessage(sessionId, message.id);
      })();
    }
  }
  // The replies that other machines had begun by then: they say again what they are at when they are linked.
  sink.deleteSetting(BEGUN_SETTING);
  sink.deleteSetting(CUT_OFF_BY_BACKUP_SETTING);
}
