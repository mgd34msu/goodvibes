import { permissionModeToAutonomyLevel, type AutonomyLevel, type PermissionMode } from '@goodvibes/contracts';
import { deleteSessionCeiling, readSessionCeiling, reclampSessionCeilingForLiveGlobal, writeSessionCeiling } from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';

interface OwnLevel {
  readonly permissionMode?: PermissionMode | undefined;
  readonly autonomyLevel?: AutonomyLevel | undefined;
}

type LevelDeps = Pick<DaemonContext, 'sink' | 'engine' | 'policy' | 'narrowSessionCeiling'>;

/** The level a session has of its own, before the general one limits it. */
function ownLevelOf({ sink, engine }: LevelDeps, sessionId: string): OwnLevel {
  const ceiling = readSessionCeiling(sink, sessionId);
  const own = engine.getSessionOverrides(sessionId);
  const permissionMode = ceiling?.permissionCeiling ?? own?.permissionMode;
  return {
    permissionMode,
    autonomyLevel: ceiling?.autonomyCeiling ?? own?.autonomyLevel
      ?? (permissionMode === undefined ? undefined : permissionModeToAutonomyLevel(permissionMode)),
  };
}

const isSameLevel = (a: OwnLevel, b: OwnLevel): boolean =>
  a.permissionMode === b.permissionMode && a.autonomyLevel === b.autonomyLevel;

/**
 * Changes the level of a chat while its reply may be running. Its agents got their level from the chat when they
 * started, so they take over the new one; an agent held to less than the chat goes down with it, but never up.
 */
export function changeLevelOf(deps: LevelDeps, sessionId: string, change: () => void): void {
  const { sink, engine, policy } = deps;
  const before = ownLevelOf(deps, sessionId);
  const agents = sink.agentsOf(sessionId).map((id) => ({
    id,
    follows: engine.getSessionOverrides(id)?.turnInputParty?.party !== 'other' && isSameLevel(ownLevelOf(deps, id), before),
  }));
  change();
  const after = ownLevelOf(deps, sessionId);
  if (isSameLevel(before, after)) return;
  for (const { id, follows } of agents) {
    if (follows) {
      writeSessionCeiling(sink, id, { permissionCeiling: after.permissionMode, autonomyCeiling: after.autonomyLevel });
      const { permissionMode: _mode, autonomyLevel: _level, ...rest } = engine.getSessionOverrides(id) ?? {};
      const next = {
        ...rest,
        ...(after.permissionMode === undefined ? {} : { permissionMode: after.permissionMode }),
        ...(after.autonomyLevel === undefined ? {} : { autonomyLevel: after.autonomyLevel }),
      };
      engine.setSessionOverrides(id, Object.keys(next).length > 0 ? next : undefined);
    } else if (after.permissionMode !== undefined) {
      deps.narrowSessionCeiling(id, sessionId);
    }
    reclampSessionCeilingForLiveGlobal(sink, engine, policy, id, { allowRestoreToCeiling: true });
  }
}

/**
 * Gives a chat with a level of its own the one that was picked in it. False for every other chat, for which the general
 * level counts, and for one a channel writes in: that one runs at the general level up to the one of its channel.
 */
export function pickLevelIn(deps: LevelDeps, sessionId: string, picked: Required<OwnLevel>): boolean {
  const { sink, engine } = deps;
  const session = sink.getSession(sessionId);
  const own = engine.getSessionOverrides(sessionId);
  if (session?.autonomyLevel === undefined || session.status === 'closed' || own?.turnInputParty?.party === 'other') return false;
  changeLevelOf(deps, sessionId, () => {
    engine.setSessionOverrides(sessionId, { ...own, ...picked });
    deleteSessionCeiling(sink, sessionId);
  });
  return true;
}
