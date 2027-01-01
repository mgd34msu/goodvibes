import type { GoneChats } from '@goodvibes/client-runtime/deleted-chats';
import type { DaemonContext } from './daemon-context.ts';
import { chatsBeside } from './database-downgrade.ts';

/** For an app that still keeps something of these chats: which of them were deleted here. Those that can come back are not named. */
export function goneChats({ dbPath, sink, usageHistory }: Pick<DaemonContext, 'dbPath' | 'sink' | 'usageHistory'>, sessionIds: readonly string[]): GoneChats {
  const { deleted, unknown } = sink.missingSessions(sessionIds);
  // A deletion before 4.5.0 was forgotten after a while. What the replies used is not, so the chat was here.
  const were = usageHistory.withReplies(unknown);
  const beside = chatsBeside(dbPath, were);
  return { serviceId: sink.serviceId, deleted: [...deleted, ...were.filter((id) => !beside.has(id))] };
}
