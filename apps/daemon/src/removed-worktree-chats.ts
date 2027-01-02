/** What becomes of the chats that work in a worktree when GoodVibes removes it: they go on in the folder of their project. */
import { randomUUID } from 'node:crypto';
import type { EventSink } from '@goodvibes/kernel';
import { isPathAtOrInside, resolvePathThroughSymlinks } from '@goodvibes/sandbox';
import { withKeyedLock } from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import { leftOff } from './resume-message-text.ts';

/** The chats that work in this folder. To be asked while it is there. */
export function chatsIn(sink: EventSink, folder: string): string[] {
  const place = resolvePathThroughSymlinks(folder);
  return sink.listSessions().flatMap(({ id, worktreePath }) => (
    worktreePath !== undefined && isPathAtOrInside(resolvePathThroughSymlinks(worktreePath), place) ? [id] : []
  ));
}

/** The names of those of these chats that are at work, such as an agent or a copy of the chat a worktree was made for. */
export const atWorkOf = ({ sink, engine }: Pick<DaemonContext, 'sink' | 'engine'>, sessionIds: readonly string[]): string[] => sessionIds.flatMap((id) => {
  const session = sink.getSession(id);
  return session && leftOff(engine, session).stillToCome ? [session.title] : [];
});

/** Throws when one of these chats is at work. */
export function assertNobodyAtWork(ctx: Pick<DaemonContext, 'sink' | 'engine'>, sessionIds: readonly string[], worktree: string): void {
  const atWork = atWorkOf(ctx, sessionIds).map((title) => `"${title}"`);
  if (atWork.length > 0) throw new Error(`${atWork.join(', ')} ${atWork.length === 1 ? 'is' : 'are'} still at work in its worktree, so that stays: ${worktree}`);
}

/** Without this a chat would have a folder that isn't there any more. It says so, and so does the agent's next message. */
export async function goOnInProject(
  { sink, engine, sessionMutationLocks, textsForNextMessage, idleDriverSessions, activeDriverSessions }: Pick<
    DaemonContext, 'sink' | 'engine' | 'sessionMutationLocks' | 'textsForNextMessage' | 'idleDriverSessions' | 'activeDriverSessions'
  >,
  sessionIds: readonly string[],
  because: string,
): Promise<void> {
  for (const sessionId of sessionIds) {
    await withKeyedLock(sessionMutationLocks, sessionId, async () => {
      const session = sink.getSession(sessionId);
      const folder = session && sink.getProject(session.projectId)?.path;
      if (session?.worktreePath === undefined || folder === undefined) return;
      engine.leaveWorktree(sessionId);
      engine.addNote({
        sessionId, id: `worktree_gone_${randomUUID()}`, tone: 'plain',
        text: `The worktree this chat worked in was deleted, because ${because}. The chat goes on in the folder of the project: ${folder}`,
      });
      textsForNextMessage.add(sessionId, [`The worktree you worked in, ${session.worktreePath}, was deleted, because ${because}. From now on you work in the folder of the project: ${folder}`]);
      // An outside program is left as it is: the next message starts what the chat needs then.
      if (activeDriverSessions.get(sessionId)?.session.driverId === 'native') await idleDriverSessions.closeOf(sessionId);
    });
  }
}
