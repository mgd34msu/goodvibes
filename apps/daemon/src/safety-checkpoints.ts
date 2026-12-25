import type { CheckpointRecord } from '@goodvibes/contracts';
import type { KeepSafetyCheckpoints } from '@goodvibes/vcs-git';
import type { EventSink } from '@goodvibes/kernel';

/** Puts what is saved before a restore into the checkpoints of the session, from where it can be restored. */
export function keepInSession(
  { sink, live }: { readonly sink: EventSink; readonly live: { readonly daemonStopped: boolean } },
  sessionId: string,
): KeepSafetyCheckpoints {
  return (checkpoints) => {
    if (live.daemonStopped || sink.isClosed()) throw new Error('Daemon is shutting down');
    if (!sink.getSession(sessionId)) throw new Error(`Session "${sessionId}" was deleted`);
    sink.commit(checkpoints.map((checkpoint) => ({ event: { type: 'checkpoint.created' as const, checkpoint }, sessionId })));
  };
}

/** The checkpoints made together with this one, one for each folder. */
export function checkpointsMadeWith(sink: EventSink, checkpoint: CheckpointRecord): readonly CheckpointRecord[] {
  if (!checkpoint.groupId) return [checkpoint];
  // Up to 4.4.0, what several restores had saved could be in one group: those of one restore are close together.
  const distance = (other: CheckpointRecord): number => Math.abs(other.createdAt - checkpoint.createdAt);
  const byFolder = new Map([[checkpoint.repoPath, checkpoint]]);
  for (const other of sink.listCheckpointsByGroup(checkpoint.sessionId, checkpoint.groupId)) {
    const known = byFolder.get(other.repoPath);
    if (!known || distance(other) < distance(known)) byFolder.set(other.repoPath, other);
  }
  return [...byFolder.values()];
}
