import {
  autonomyLevelToPermissionMode,
  CHAT_IS_CLOSED,
  noSuchChat,
  permissionModeToAutonomyLevel,
  type AutonomyLevel,
  type PermissionMode,
} from '@goodvibes/contracts';
import type { SessionEngine } from '@goodvibes/kernel';
import { deleteSessionCeiling, reclampSessionCeilingForLiveGlobal } from './auth-principals.ts';
import { changeLevelOf } from './chat-autonomy-level.ts';
import type { DaemonContext } from './daemon-context.ts';
import { intersectAndWriteNonOwnerSessionCeiling } from './non-owner-session-ceiling.ts';

type Overrides = ReturnType<SessionEngine['getSessionOverrides']>;

interface AskedOverrides {
  readonly permissionMode?: PermissionMode | undefined;
  readonly autonomyLevel?: AutonomyLevel | null | undefined;
  readonly reasoningEffort?: string | null | undefined;
  readonly systemPrompt?: string | null | undefined;
  readonly acpAgentId?: string | null | undefined;
  readonly replace?: boolean | undefined;
  readonly clear?: boolean | undefined;
}

/**
 * Gives a chat a level, a thinking level, instructions or an agent of its own, all in one step. Null takes one away.
 * Neither a running reply nor an external program is stopped: a level counts from the agent's next action, the rest
 * from the next turn (turn-pipeline.ts).
 */
export function setChatOverrides(
  daemon: Pick<DaemonContext, 'sink' | 'engine' | 'policy' | 'narrowSessionCeiling'>,
  sessionId: string,
  asked: AskedOverrides,
): { readonly previous: Overrides; readonly now: Overrides } {
  const { sink, engine, policy } = daemon;
  const existing = sink.getSession(sessionId);
  if (!existing) throw noSuchChat();
  if (existing.status === 'closed') {
    throw new Error(CHAT_IS_CLOSED);
  }
  if (
    !asked.clear
    && asked.permissionMode !== undefined
    && asked.autonomyLevel !== undefined
    && (asked.autonomyLevel === null || autonomyLevelToPermissionMode(asked.autonomyLevel) !== asked.permissionMode)
  ) {
    throw new Error(
      `Conflicting session override: permissionMode="${asked.permissionMode}" does not match autonomyLevel="${asked.autonomyLevel}"`,
    );
  }
  const previous = engine.getSessionOverrides(sessionId);
  const preservedOtherParty =
    previous?.turnInputParty?.party === 'other' ? previous.turnInputParty : undefined;
  const isNonOwnerSession = preservedOtherParty !== undefined;
  changeLevelOf(daemon, sessionId, () => {
    let deletedCeiling = false;
    if (asked.clear) {
      if (isNonOwnerSession) {
        intersectAndWriteNonOwnerSessionCeiling(sink, sessionId, {
          previousMode: previous?.permissionMode,
          previousAutonomy: previous?.autonomyLevel,
        });
      } else {
        deleteSessionCeiling(sink, sessionId);
        deletedCeiling = true;
      }
      engine.setSessionOverrides(
        sessionId,
        preservedOtherParty ? { turnInputParty: preservedOtherParty } : undefined,
      );
    } else {
      const { permissionMode, autonomyLevel, reasoningEffort, systemPrompt, acpAgentId, ...rest } = (asked.replace ? undefined : previous) ?? {};
      const level = asked.autonomyLevel ?? undefined;
      const effectiveMode = asked.permissionMode !== undefined
        ? policy.clampPermissionMode(asked.permissionMode)
        : level && policy.clampPermissionMode(autonomyLevelToPermissionMode(level));
      const effectiveAutonomy = level
        ? policy.clampAutonomyLevel(level)
        : asked.permissionMode && policy.clampAutonomyLevel(permissionModeToAutonomyLevel(asked.permissionMode));
      // null takes away what was chosen before.
      const chosen = <T,>(wanted: T | null | undefined, before: T | undefined): T | undefined => (wanted === undefined ? before : wanted ?? undefined);
      const nextMode = asked.autonomyLevel === null ? undefined : effectiveMode ?? permissionMode;
      const nextLevel = asked.autonomyLevel === null ? undefined : effectiveAutonomy ?? autonomyLevel;
      const nextEffort = chosen<string>(asked.reasoningEffort, reasoningEffort);
      const nextPrompt = chosen(asked.systemPrompt, systemPrompt);
      const nextAgent = chosen(asked.acpAgentId, acpAgentId);
      const next = {
        ...rest,
        ...(preservedOtherParty ? { turnInputParty: preservedOtherParty } : {}),
        ...(nextMode !== undefined ? { permissionMode: nextMode } : {}),
        ...(nextLevel !== undefined ? { autonomyLevel: nextLevel } : {}),
        ...(nextEffort !== undefined ? { reasoningEffort: nextEffort } : {}),
        ...(nextPrompt !== undefined ? { systemPrompt: nextPrompt } : {}),
        ...(nextAgent !== undefined ? { acpAgentId: nextAgent } : {}),
      };
      engine.setSessionOverrides(sessionId, Object.keys(next).length > 0 ? next : undefined);
      // Owner explicit permissionMode/autonomyLevel overrides replace the ceiling, except on a
      // channel session, whose ceiling they only intersect downward (never deleting or widening).
      if ((effectiveMode !== undefined || asked.autonomyLevel === null) && !isNonOwnerSession) {
        deleteSessionCeiling(sink, sessionId);
        deletedCeiling = true;
      } else if (isNonOwnerSession) {
        intersectAndWriteNonOwnerSessionCeiling(sink, sessionId, {
          effectiveMode,
          effectiveAutonomy,
          previousMode: previous?.permissionMode,
          previousAutonomy: previous?.autonomyLevel,
        });
      }
    }
    if (!deletedCeiling) {
      reclampSessionCeilingForLiveGlobal(sink, engine, policy, sessionId);
    }
  });
  return { previous, now: engine.getSessionOverrides(sessionId) };
}
