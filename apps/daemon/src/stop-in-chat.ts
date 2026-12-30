import type { DaemonContext } from './daemon-context.ts';

/**
 * Stops what is at work in a chat on this machine; with a `turnId` only when it is that reply, or the one that goes on with
 * it. Gives whether there was something to stop.
 */
export async function stopInChat(
  { programActivities, engine, cutOffWork }: Pick<DaemonContext, 'programActivities' | 'engine' | 'cutOffWork'>,
  sessionId: string,
  asked: string | undefined,
): Promise<boolean> {
  let isIt = asked === undefined;
  // One that was cut off goes on as another one, which may have begun before the one who stops it has heard of that.
  for (let turnId = asked; turnId !== undefined && !isIt; turnId = isIt ? undefined : await cutOffWork.turnAfter(sessionId, turnId)) {
    isIt = programActivities.isReplying(sessionId, turnId) || engine.isCutOffByPause(sessionId, turnId);
  }
  // A program can take some seconds to end; the session shows it until then.
  return isIt && programActivities.stop(sessionId).cancelled;
}
