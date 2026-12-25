/**
 * What goes with an agent to another machine: what the session that started it had read from outside, whose
 * words it works on, and whether anybody is there to answer it. The same rules hold for it there as here.
 */
import type { SessionReplicaSnapshot } from '@goodvibes/mod-cluster';
import { z } from 'zod';
import type { ClusterBridgeDaemonPort } from './cluster-bridges.ts';

/** Much longer than the name of a place, and short enough that the names never keep an agent from being sent. */
const MAX_ORIGIN_CHARS = 2_048;

export const StartedFromSchema = z.object({
  exposure: z.array(z.object({ surface: z.string(), origin: z.string() })),
  turnInputParty: z.object({ party: z.enum(['owner', 'other']), who: z.string().optional() }).optional(),
  isTriggerOrigin: z.boolean(),
  isInteractiveOwner: z.boolean(),
});
export type StartedFrom = z.infer<typeof StartedFromSchema>;

/** `sessionId` stands here for the agent, and has taken over what the session that started it had read. */
export function startedFrom(daemon: ClusterBridgeDaemonPort, sessionId: string, parentSessionId: string | undefined): StartedFrom {
  const turnInputParty = daemon.engine.getSessionOverrides(sessionId)?.turnInputParty;
  return {
    exposure: daemon.exposure.get(sessionId).map(({ surface, origin }) => ({ surface, origin: origin.slice(0, MAX_ORIGIN_CHARS) })),
    ...(turnInputParty ? { turnInputParty } : {}),
    isTriggerOrigin: daemon.isTriggerOrigin(sessionId),
    isInteractiveOwner: parentSessionId !== undefined && daemon.engine.isSessionInteractiveOwner(parentSessionId),
  };
}

/** Holds the agent's session on this machine to it, before the agent begins. */
export function holdToStartedFrom(daemon: ClusterBridgeDaemonPort, sessionId: string, from: StartedFrom): void {
  for (const { surface, origin } of from.exposure) daemon.exposure.record(sessionId, surface, origin);
  if (from.isTriggerOrigin) daemon.markTriggerOrigin(sessionId);
  if (from.isInteractiveOwner) daemon.engine.setSessionInteractiveOwner(sessionId, true);
  if (from.turnInputParty) daemon.narrowSessionCeiling(sessionId, undefined, { turnInputParty: from.turnInputParty });
}

/** Keeps the texts themselves, which come after the agent, for its session on this machine. */
export function keepReadTexts(
  daemon: Pick<ClusterBridgeDaemonPort, 'policy'>,
  sessionId: string,
  { sources, incomplete }: SessionReplicaSnapshot['taintLedger'],
): void {
  for (const { surface, origin, text } of sources) daemon.policy.taintLedger.recordRead(sessionId, surface, origin, text);
  if (incomplete) daemon.policy.taintLedger.recordRead(sessionId, 'mcp', '', '', { isPartial: true });
}
