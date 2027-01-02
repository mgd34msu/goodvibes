import { createHash } from 'node:crypto';
import { CHECKPOINT_IS_GONE, type CheckpointRecord } from '@goodvibes/contracts';
import { isAtOrIn, type FoldersOfChat, type KeepSafetyCheckpoints } from '@goodvibes/vcs-git';
import type { EventSink } from '@goodvibes/kernel';
import type { DaemonContext } from './daemon-context.ts';

/** While it was about to go back to a checkpoint. */
export const CHAT_IS_DELETED = 'This chat was deleted meanwhile, so the files stay as they are.';

/** Puts what is saved before a restore into the checkpoints of the session, from where it can be restored. */
export function keepInSession(
  { sink, live }: { readonly sink: EventSink; readonly live: { readonly daemonStopped: boolean } },
  sessionId: string,
): KeepSafetyCheckpoints {
  return (checkpoints) => {
    if (live.daemonStopped || sink.isClosed()) throw new Error('GoodVibes is stopping.');
    if (!sink.getSession(sessionId)) throw new Error(CHAT_IS_DELETED);
    sink.commit(checkpoints.map((checkpoint) => ({ event: { type: 'checkpoint.created' as const, checkpoint }, sessionId })));
  };
}

/** Tells the user that what a reply changes in a folder can't be undone, once for a session and reason. */
export function sayWithoutCheckpoint(
  { engine, live }: Pick<DaemonContext, 'engine' | 'live'>,
  { sessionId, dir, error, signal }: { readonly sessionId: string; readonly dir: string; readonly error: unknown; readonly signal: AbortSignal },
): void {
  if (signal.aborted || live.daemonStopped) return;
  const reason = (error instanceof Error ? error.message : String(error)).trim();
  // The same reason names another temporary folder or other sizes each time.
  const id = createHash('sha256').update(JSON.stringify([dir, reason.replace(/gv-[\w-]+|\d+/g, '')])).digest('hex').slice(0, 24);
  try {
    engine.addNote({
      sessionId: engine.userSessionOf(sessionId),
      id: `no_checkpoint_${id}`,
      tone: 'error',
      text: `No checkpoint of ${dir} could be made before this reply, so what it changes there can't be undone from here. ${reason}`,
    });
  } catch {
    // The session has been deleted meanwhile.
  }
}

/** A checkpoint to go back to. Whether it is gone is known once `CheckpointLists` has looked. */
export function checkpointOf(sink: EventSink, sessionId: string, isIt: (checkpoint: CheckpointRecord) => boolean): CheckpointRecord {
  const found = sink.listAllCheckpoints(sessionId).find(({ checkpoint }) => isIt(checkpoint));
  if (!found) throw new Error('This chat has no such checkpoint.');
  if (found.gone) throw new Error(CHECKPOINT_IS_GONE);
  return found.checkpoint;
}

/** The folders of a chat that stay as they are when those in `back` go back, without the ones that are known to be `gone`. */
export function foldersNotHeld({ inGit, others }: FoldersOfChat, back: readonly { readonly cwd: string }[], gone: readonly string[]): string[] {
  const known = [...back.map(({ cwd }) => cwd), ...gone];
  return [...inGit.map(({ cwd }) => cwd), ...others.map(({ folder }) => folder)]
    .filter((folder) => !isAtOrIn(folder, known) && !known.some((other) => isAtOrIn(other, [folder])));
}

/** The checkpoints made together with this one, one for each folder. `gone` are the folders whose checkpoint Git no longer has. */
export function checkpointsMadeWith(sink: EventSink, checkpoint: CheckpointRecord): { readonly checkpoints: readonly CheckpointRecord[]; readonly gone: readonly string[] } {
  if (!checkpoint.groupId) return { checkpoints: [checkpoint], gone: [] };
  // Up to 4.4.0, what several restores had saved could be in one group: those of one restore are close together.
  const distance = (other: CheckpointRecord): number => Math.abs(other.createdAt - checkpoint.createdAt);
  const byFolder = new Map([[checkpoint.repoPath, checkpoint]]);
  for (const other of sink.listCheckpointsByGroup(checkpoint.sessionId, checkpoint.groupId)) {
    const known = byFolder.get(other.repoPath);
    if (!known || distance(other) < distance(known)) byFolder.set(other.repoPath, other);
  }
  const listed = new Set(sink.listCheckpoints(checkpoint.sessionId).map(({ id }) => id));
  const all = [...byFolder.values()];
  return {
    checkpoints: all.filter(({ id }) => listed.has(id)),
    gone: all.flatMap(({ id, repoPath }) => (listed.has(id) ? [] : repoPath ?? [])),
  };
}
