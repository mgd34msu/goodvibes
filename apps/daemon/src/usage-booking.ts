/** What requests to a model have used, noted for the chat they were made for: its figures and the usage history have it from there. */
import type { DriverId } from '@goodvibes/contracts';
import type { DriverTurnUsage } from '@goodvibes/driver-core';
import type { DaemonContext } from './daemon-context.ts';

/** Counts what a turn has used, or a program or a summary outside any turn. The answer is the id of the record. */
export function bookUsage(
  daemon: Pick<DaemonContext, 'sink' | 'usageHistory' | 'activeDriverSessions' | 'resolveSessionCwd'>,
  sessionId: string,
  driverId: DriverId,
  model: string,
  { byModel, ...said }: DriverTurnUsage,
): string | undefined {
  const { sink, usageHistory, activeDriverSessions, resolveSessionCwd } = daemon;
  if (byModel) {
    for (const part of byModel) bookUsage(daemon, sessionId, driverId, part.model ?? model, part);
    return undefined;
  }
  const usage = { ...said, ...usageHistory.costOf(said) };
  if (sink.isClosed() || !(usage.inputTokens > 0 || usage.outputTokens > 0 || (usage.costUsd ?? 0) > 0)) return undefined;
  const entry = activeDriverSessions.get(sessionId);
  const program = driverId !== 'native' && entry?.session.driverId === driverId ? entry : undefined;
  try {
    return usageHistory.record({
      ...usage,
      sessionId,
      driverId,
      agent: program?.acpAgentId,
      conversation: program?.session.resumeState?.()?.sessionId,
      folder: resolveSessionCwd(sessionId),
      model,
    });
  } catch {
    return undefined;
  }
}
