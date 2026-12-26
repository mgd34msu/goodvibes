/**
 * What goes with an agent or a workflow step to another machine: what the sessions it goes on from had read from
 * outside, whose words it works on, and whether anybody is there to answer it. The same rules hold for it there as here.
 */
import {
  AutonomyLevelSchema, firstChars, PermissionModeSchema, permissionModeToAutonomyLevel, ReasoningEffortSchema, type PermissionMode,
} from '@goodvibes/contracts';
import type { SessionReplicaSnapshot } from '@goodvibes/mod-cluster';
import type { WorkflowStepRunContext } from '@goodvibes/mod-workflows';
import type { ConversationExposure } from '@goodvibes/policy';
import { z } from 'zod';
import { intersectAutonomyLevels, intersectPermissionModes, readSessionCeiling } from './auth-principals.ts';
import type { ClusterBridgeDaemonPort } from './cluster-bridges.ts';
import { workflowSources } from './workflow-sources.ts';

/** Much longer than the name of a place, and short enough that the names never keep an agent from being sent. */
const MAX_ORIGIN_CHARS = 2_048;

export const StartedFromSchema = z.object({
  exposure: z.array(z.object({ surface: z.string(), origin: z.string() })),
  turnInputParty: z.object({ party: z.enum(['owner', 'other']), who: z.string().optional() }).optional(),
  isTriggerOrigin: z.boolean(),
  isInteractiveOwner: z.boolean(),
  /** The level a step would have on the machine that sends it; an agent has it beside this. */
  level: z.object({ permissionMode: PermissionModeSchema, autonomyLevel: AutonomyLevelSchema }).optional(),
  /** The chosen effort and instructions of the session it goes on from. */
  reasoningEffort: ReasoningEffortSchema.optional().catch(undefined),
  systemPrompt: z.string().optional(),
  /** The texts that were read, when they can't come after it. */
  texts: z.object({
    sources: z.array(z.object({ surface: z.string(), origin: z.string(), text: z.string() })),
    incomplete: z.boolean(),
  }).optional(),
});
export type StartedFrom = z.infer<typeof StartedFromSchema>;

export type ReadTexts = Pick<SessionReplicaSnapshot['taintLedger'], 'sources' | 'incomplete'>;
type SessionOverrides = ReturnType<ClusterBridgeDaemonPort['engine']['getSessionOverrides']>;

const chosenIn = (overrides: SessionOverrides): Pick<StartedFrom, 'reasoningEffort' | 'systemPrompt'> => ({
  ...(overrides?.reasoningEffort ? { reasoningEffort: ReasoningEffortSchema.safeParse(overrides.reasoningEffort).data } : {}),
  ...(overrides?.systemPrompt ? { systemPrompt: overrides.systemPrompt } : {}),
});

const placesOf = (exposures: readonly ConversationExposure[]): StartedFrom['exposure'] =>
  exposures.map(({ surface, origin }) => ({ surface, origin: firstChars(origin, MAX_ORIGIN_CHARS) }));

/** `sessionId` stands here for the agent, and has taken over what the session that started it had read. */
export function startedFrom(daemon: ClusterBridgeDaemonPort, sessionId: string, parentSessionId: string | undefined): StartedFrom {
  const own = daemon.engine.getSessionOverrides(sessionId);
  return {
    exposure: placesOf(daemon.exposure.get(sessionId)),
    ...(own?.turnInputParty ? { turnInputParty: own.turnInputParty } : {}),
    ...chosenIn(own),
    isTriggerOrigin: daemon.isTriggerOrigin(sessionId),
    isInteractiveOwner: parentSessionId !== undefined && daemon.engine.isSessionInteractiveOwner(parentSessionId),
  };
}

/** The sessions a step goes on from, which has none here for itself. */
function sessionsBefore(daemon: ClusterBridgeDaemonPort, context: WorkflowStepRunContext): { readonly ids: readonly string[]; readonly hasReadOutside: boolean } {
  const { stepSessionIds, hasReadOutside } = workflowSources(daemon.sink, context.runId, context);
  const caller = context.callerSessionId?.trim();
  return { ids: [...new Set([...(caller ? [caller] : []), ...stepSessionIds])], hasReadOutside };
}

/** What a workflow step would go on from here. */
export function stepStartedFrom(daemon: ClusterBridgeDaemonPort, context: WorkflowStepRunContext): StartedFrom {
  const { engine, sink, policy } = daemon;
  const { ids, hasReadOutside } = sessionsBefore(daemon, context);
  const places = new Map(ids.flatMap((id) => daemon.exposure.get(id)).map((entry) => [`${entry.surface}\0${entry.origin}`, entry]));
  let permissionMode = policy.clampPermissionMode(sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'));
  let autonomyLevel = policy.clampAutonomyLevel(sink.getAutonomyLevel());
  let chosen: ReturnType<typeof chosenIn> = {};
  for (const id of ids) {
    const ceiling = readSessionCeiling(sink, id);
    const own = engine.getSessionOverrides(id);
    chosen = { ...chosenIn(own), ...chosen };
    const mode = ceiling?.permissionCeiling ?? own?.permissionMode;
    const level = ceiling?.autonomyCeiling ?? own?.autonomyLevel ?? (mode ? permissionModeToAutonomyLevel(mode) : undefined);
    if (mode) permissionMode = intersectPermissionModes(permissionMode, mode);
    if (level) autonomyLevel = intersectAutonomyLevels(autonomyLevel, level);
  }
  const turnInputParty = ids.map((id) => engine.getSessionOverrides(id)?.turnInputParty).find((party) => party?.party === 'other');
  const caller = context.callerSessionId;
  return {
    exposure: places.size === 0 && hasReadOutside
      ? [{ surface: 'mcp', origin: `workflow:${context.runId}:inherited` }]
      : placesOf([...places.values()]),
    ...(turnInputParty ? { turnInputParty } : {}),
    ...chosen,
    isTriggerOrigin: true,
    isInteractiveOwner: !caller || !daemon.isTriggerOrigin(caller) || engine.isSessionInteractiveOwner(caller),
    level: { permissionMode, autonomyLevel },
  };
}

/** The texts themselves that a step's sessions before it have read. */
export function stepReadTexts(daemon: ClusterBridgeDaemonPort, context: WorkflowStepRunContext): ReadTexts {
  const { taintLedger } = daemon.policy;
  const { ids } = sessionsBefore(daemon, context);
  const sources = new Map(ids.flatMap((id) => taintLedger.getSources(id)).map((source) => [source.id, source]));
  return { sources: [...sources.values()], incomplete: ids.some((id) => taintLedger.isIncomplete(id)) };
}

/** The newest of them that fit into so many bytes of a request. */
export function textsWithin({ sources, incomplete }: ReadTexts, bytes: number): NonNullable<StartedFrom['texts']> {
  const kept: { surface: string; origin: string; text: string }[] = [];
  let left = bytes;
  for (const { surface, origin, text } of sources.toReversed()) {
    left -= Buffer.byteLength(JSON.stringify({ surface, origin, text }), 'utf8') + 1;
    if (left < 0) break;
    kept.unshift({ surface, origin, text });
  }
  return { sources: kept, incomplete: incomplete || kept.length < sources.length };
}

/** Holds the session on this machine to it, before the work begins. */
export function holdToStartedFrom(
  daemon: Pick<ClusterBridgeDaemonPort, 'exposure' | 'engine' | 'policy' | 'markTriggerOrigin' | 'narrowSessionCeiling'>,
  sessionId: string,
  { exposure, isTriggerOrigin, isInteractiveOwner, turnInputParty, level, reasoningEffort, systemPrompt, texts }: StartedFrom,
): void {
  for (const { surface, origin } of exposure) daemon.exposure.record(sessionId, surface, origin);
  if (texts) keepReadTexts(daemon, sessionId, texts);
  if (isTriggerOrigin) daemon.markTriggerOrigin(sessionId);
  if (isInteractiveOwner) daemon.engine.setSessionInteractiveOwner(sessionId, true);
  if (turnInputParty || level || reasoningEffort || systemPrompt) {
    daemon.narrowSessionCeiling(sessionId, undefined, { ...level, turnInputParty, reasoningEffort, systemPrompt });
  }
}

/** Keeps the texts themselves, which come after the work, for its session on this machine. */
export function keepReadTexts(
  daemon: Pick<ClusterBridgeDaemonPort, 'policy'>,
  sessionId: string,
  { sources, incomplete }: ReadTexts | NonNullable<StartedFrom['texts']>,
): void {
  for (const { surface, origin, text } of sources) daemon.policy.taintLedger.recordRead(sessionId, surface, origin, text);
  if (incomplete) daemon.policy.taintLedger.recordRead(sessionId, 'mcp', '', '', { isPartial: true });
}
