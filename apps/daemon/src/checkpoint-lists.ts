/**
 * Which checkpoints of a chat Git still has. Only the newest ones, and those the user has kept, go on having a name, and Git
 * clears away what has none when it tidies up, by itself or when the user or an agent tells it to. Until then they can be
 * gone back to as well.
 */
import type { CheckpointRecord } from '@goodvibes/contracts';
import { rest } from '@goodvibes/sandbox';
import { findCommits } from '@goodvibes/vcs-git';
import { withKeyedLock } from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';

export class CheckpointLists {
  /** One look at a time at each chat, so that what was seen last is what counts. */
  private readonly looking = new Map<string, Promise<void>>();

  constructor(private readonly daemon: DaemonContext) {}

  /** The chat was opened. Nobody waits for this: the apps are told when their list is another one. */
  lookLater(sessionId: string): void {
    void rest().then(() => this.look(sessionId)).catch(() => {});
  }

  /** Brings the list of a chat up to date. What can't be told now stays as it is, as in a folder that isn't there. */
  look(sessionId: string): Promise<void> {
    return withKeyedLock(this.looking, sessionId, async () => {
      const { sink, execution } = this.daemon;
      if (this.isOver()) return;
      const byFolder = new Map<string | undefined, CheckpointRecord[]>();
      for (const { checkpoint, gone } of sink.listAllCheckpoints(sessionId)) {
        if (gone === 'broken') continue;
        const { repoPath } = checkpoint;
        const others = byFolder.get(repoPath);
        if (others) others.push(checkpoint);
        else byFolder.set(repoPath, [checkpoint]);
      }
      if (byFolder.size === 0) return;
      const chat = byFolder.has(undefined) ? execution?.getSessionWorkspaceContext(sessionId) : undefined;
      const foldersOfChat = chat ? [chat.primaryCwd, ...chat.additionalWorkspaceRoots] : [];
      const isInGit = new Map<string, boolean>();
      await Promise.all([...byFolder].map(async ([folder, checkpoints]) => {
        // One that names no folder is of one of the folders of the chat.
        const found = await Promise.all((folder === undefined ? foldersOfChat : [folder]).map((path) => this.find(path, checkpoints)));
        for (const { id, commitSha } of checkpoints) {
          if (found.some((commits) => commits?.has(commitSha))) isInGit.set(id, true);
          else if (found.length > 0 && !found.includes(undefined)) isInGit.set(id, false);
        }
      }));
      if (!this.isOver()) sink.noteCheckpoints(sessionId, isInGit);
    });
  }

  private find(folder: string, checkpoints: readonly CheckpointRecord[]): Promise<ReadonlySet<string> | undefined> {
    const { policy, daemonShutdownAbort } = this.daemon;
    return findCommits(folder, checkpoints.map(({ commitSha }) => commitSha), {
      requireOsContainment: () => policy.requiresOsContainment(),
      signal: daemonShutdownAbort.signal,
    }).catch(() => undefined);
  }

  private isOver(): boolean {
    return this.daemon.live.daemonStopped || this.daemon.sink.isClosed();
  }
}
