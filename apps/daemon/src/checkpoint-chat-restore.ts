/** Going back to a checkpoint with a chat, by whichever call it is asked for. */
import { noSuchChat, whyNotIdle, type CheckpointRecord } from '@goodvibes/contracts';
import type { KeepSafetyCheckpoints } from '@goodvibes/vcs-git';
import { assertStillHere, hasGoneElsewhere } from './assistant-chat-calls.ts';
import type { DaemonContext } from './daemon-context.ts';
import { firstPromptOfLastTurns, turnsToTakeBack } from './driver-reopen.ts';
import { CHAT_IS_DELETED, keepInSession } from './safety-checkpoints.ts';

/** What every way of putting the files back is given. */
export interface PutBackOptions {
  readonly requireOsContainment: () => boolean;
  readonly keepSafetyCheckpoints: KeepSafetyCheckpoints;
  /** Missing when only the files go back. */
  readonly rollbackDriver?: (() => Promise<boolean>) | undefined;
}

export interface WayBack<T> {
  readonly checkpoint: CheckpointRecord;
  readonly putBack: (options: PutBackOptions) => Promise<T>;
}

/**
 * Why a chat whose files are back can't go back too, in a sentence without its period. The files are what they were asked to
 * be, so none of this is a failure.
 */
export function whyOnlyFiles(sink: DaemonContext['sink'], sessionId: string, isEnding = sink.isClosed()): string | undefined {
  if (isEnding) return 'GoodVibes ended before the chat went back too. Go back once more when it runs again';
  return sink.getSession(sessionId) ? undefined : 'This chat was deleted meanwhile';
}

/**
 * Puts the files of a checkpoint back and then takes out what the chat holds since, with no reply of the chat in between:
 * one that would begin meanwhile begins afterwards. `find` looks for the checkpoint and its folders. Call it with the lock
 * of the session.
 */
export async function goBackInChat<T extends { readonly driverRolledBack: boolean }>(
  daemon: Pick<DaemonContext, 'engine' | 'sink' | 'live' | 'policy' | 'registry' | 'activeDriverSessions' | 'idleDriverSessions' | 'nativeDriver' | 'assistantMachines'>,
  sessionId: string,
  asked: { readonly rollbackTurns?: number | undefined; readonly forceFilesystemOnly?: boolean | undefined },
  find: () => Promise<WayBack<T>>,
): Promise<T & { readonly onlyFiles?: string; readonly removedMessages?: number; readonly keptMessages?: number }> {
  const { engine, sink, policy, registry, activeDriverSessions, idleDriverSessions, nativeDriver } = daemon;
  assertStillHere(daemon, sessionId);
  return engine.whileNoTurnBegins(sessionId, async () => {
    const chat = sink.getSession(sessionId);
    if (!chat) throw noSuchChat();
    if (chat.status !== 'idle' || chat.activeTurnId) throw new Error(whyNotIdle(chat));
    const { checkpoint, putBack } = await find().catch((err: unknown) => {
      // Its checkpoints go with it, so they would be said to be missing.
      throw sink.isClosed() || sink.getSession(sessionId) ? err : new Error(CHAT_IS_DELETED);
    });
    const messages = sink.listMessages(sessionId);
    const takenBack = asked.forceFilesystemOnly
      ? undefined
      : turnsToTakeBack(messages, asked.rollbackTurns === undefined ? checkpoint : { turns: asked.rollbackTurns });
    // Undefined when only the files go back.
    const turns = asked.forceFilesystemOnly ? undefined : takenBack?.turns ?? asked.rollbackTurns;
    const restored = await putBack({
      requireOsContainment: () => policy.requiresOsContainment(),
      keepSafetyCheckpoints: keepInSession(daemon, sessionId),
      // A program goes back by whole turns.
      ...(turns === undefined || takenBack?.isWithinReply ? {} : {
        rollbackDriver: async () => (
          await activeDriverSessions.get(sessionId)?.session.rollback?.(turns, firstPromptOfLastTurns(messages, turns)) ?? false),
      }),
    }).finally(() => registry.listChanged('git'));
    if (turns !== undefined && !restored.driverRolledBack) {
      await idleDriverSessions.closeOf(sessionId);
      await nativeDriver?.evictSession(sessionId).catch(() => {});
    }
    return { restored, takenBack };
  }, ({ restored, takenBack }) => {
    const onlyFiles = takenBack || !sink.isClosed() ? whyOnlyFiles(sink, sessionId) : undefined;
    if (onlyFiles) return { ...restored, onlyFiles };
    if (!takenBack) return restored;
    if (hasGoneElsewhere(daemon, sessionId)) return { ...restored, onlyFiles: 'Your assistant went to another computer before its chat went back too' };
    const shown = sink.listMessages(sessionId).length;
    const removedMessages = engine.takeBackTo(sessionId, takenBack.keepUpTo);
    // Another branch of the chat goes through these.
    const keptMessages = shown - sink.listMessages(sessionId).length - removedMessages;
    const program = restored.driverRolledBack ? activeDriverSessions.get(sessionId) : undefined;
    if (program) {
      program.seenThrough = sink.lastMessage(sessionId)?.id;
      idleDriverSessions.remember(sessionId, program);
    }
    return { ...restored, removedMessages, ...(keptMessages > 0 ? { keptMessages } : {}) };
  });
}
