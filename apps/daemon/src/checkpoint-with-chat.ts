/** Going back to a checkpoint with a chat, by whichever call it is asked for. */
import { noSuchChat, whyNotIdle, type CheckpointRecord } from '@goodvibes/contracts';
import type { KeepSafetyCheckpoints } from '@goodvibes/vcs-git';
import type { DaemonContext } from './daemon-context.ts';
import { firstPromptOfLastTurns, turnsToTakeBack } from './driver-reopen.ts';
import { keepInSession } from './safety-checkpoints.ts';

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
 * Puts the files of a checkpoint back and then takes out what the chat holds since, with no reply of the chat in between:
 * one that would begin meanwhile begins afterwards. `find` looks for the checkpoint and its folders. Call it with the lock
 * of the session.
 */
export async function goBackInChat<T extends { readonly driverRolledBack: boolean }>(
  daemon: Pick<DaemonContext, 'engine' | 'sink' | 'live' | 'policy' | 'registry' |'activeDriverSessions' | 'idleDriverSessions' | 'nativeDriver'>,
  sessionId: string,
  asked: { readonly rollbackTurns?: number | undefined; readonly forceFilesystemOnly?: boolean | undefined },
  find: () => Promise<WayBack<T>>,
): Promise<T & { readonly onlyFiles?: string }> {
  const { engine, sink, policy, registry, activeDriverSessions, idleDriverSessions, nativeDriver } = daemon;
  return engine.whileNoTurnBegins(sessionId, async () => {
    const chat = sink.getSession(sessionId);
    if (!chat) throw noSuchChat();
    if (chat.status !== 'idle' || chat.activeTurnId) throw new Error(whyNotIdle(chat));
    const { checkpoint, putBack } = await find();
    const messages = sink.listMessages(sessionId);
    const takenBack = asked.forceFilesystemOnly
      ? undefined
      : turnsToTakeBack(messages, asked.rollbackTurns === undefined ? checkpoint : { turns: asked.rollbackTurns });
    // Undefined when only the files go back.
    const turns = asked.forceFilesystemOnly ? undefined : takenBack?.turns ?? asked.rollbackTurns;
    const restored = await putBack({
      requireOsContainment: () => policy.requiresOsContainment(),
      keepSafetyCheckpoints: keepInSession(daemon, sessionId),
      ...(turns === undefined ? {} : {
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
    // The files are back by now, so none of this is a failure.
    if (takenBack && sink.isClosed()) {
      return { ...restored, onlyFiles: 'GoodVibes ended before the chat went back too. Go back once more when it runs again' };
    }
    if (!sink.isClosed() && !sink.getSession(sessionId)) return { ...restored, onlyFiles: 'This chat was deleted meanwhile' };
    if (!takenBack) return restored;
    sink.rewindSessionMessages(sessionId, takenBack.keepUpTo);
    const program = restored.driverRolledBack ? activeDriverSessions.get(sessionId) : undefined;
    if (program) {
      program.seenThrough = sink.lastMessage(sessionId)?.id;
      idleDriverSessions.remember(sessionId, program);
    }
    return restored;
  });
}
