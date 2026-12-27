import type { GoneChats } from '@goodvibes/client-runtime/deleted-chats';
import type { DaemonContext } from './daemon-context.ts';
import { chatsBeside } from './kept-database.ts';

/** For an app that still keeps something of these chats: which of them are gone here. Those that can come back are not. */
export function goneChats({ dbPath, sink, usageHistory }: Pick<DaemonContext, 'dbPath' | 'sink' | 'usageHistory'>, sessionIds: readonly string[]): GoneChats {
  const { deleted, unknown } = sink.missingSessions(sessionIds);
  const beside = chatsBeside(dbPath, unknown);
  const lost = unknown.filter((id) => !beside.has(id));
  // A deletion before 4.5.0 was forgotten after a while. What the replies used is not, so the chat was here.
  const were = new Set(usageHistory.withReplies(lost));
  return { serviceId: sink.serviceId, deleted: [...deleted, ...were], unknown: lost.filter((id) => !were.has(id)) };
}
