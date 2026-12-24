import {
  autonomyLevelToPermissionMode,
  getAutonomyLevelSpec,
  permissionModeToAutonomyLevel,
  type AutonomyLevel,
  type PermissionMode,
} from '@goodvibes/contracts';
import type { EventSink } from '@goodvibes/kernel';
import {
  intersectAutonomyLevels,
  intersectPermissionModes,
  readSessionCeiling,
  writeSessionCeiling,
} from './auth-principals.ts';

/**
 * Monotonically intersect a channel session's persisted ceiling row strictly downward
 * against newly requested `permissionMode` / `autonomyLevel` overrides (falling back to any
 * prior materialized override when a legacy channel session had no ceiling row yet).
 */
export function intersectAndWriteNonOwnerSessionCeiling(
  sink: EventSink,
  sessionId: string,
  input: {
    readonly effectiveMode?: PermissionMode | undefined;
    readonly effectiveAutonomy?: AutonomyLevel | undefined;
    readonly previousMode?: PermissionMode | undefined;
    readonly previousAutonomy?: AutonomyLevel | undefined;
  },
): void {
  const existingCeiling = readSessionCeiling(sink, sessionId);
  const basePerm = existingCeiling?.permissionCeiling ?? input.previousMode;
  const baseAutonomy = existingCeiling?.autonomyCeiling ?? input.previousAutonomy;
  const nextPermCeiling =
    input.effectiveMode !== undefined
      ? (basePerm !== undefined ? intersectPermissionModes(basePerm, input.effectiveMode) : input.effectiveMode)
      : basePerm;
  let nextAutonomyCeiling =
    input.effectiveAutonomy !== undefined
      ? (baseAutonomy !== undefined ? intersectAutonomyLevels(baseAutonomy, input.effectiveAutonomy) : input.effectiveAutonomy)
      : baseAutonomy;
  if (
    nextPermCeiling !== undefined
    && nextAutonomyCeiling !== undefined
    && autonomyLevelToPermissionMode(nextAutonomyCeiling) !== nextPermCeiling
  ) {
    const modeAutonomy = permissionModeToAutonomyLevel(nextPermCeiling);
    if (getAutonomyLevelSpec(modeAutonomy).index < getAutonomyLevelSpec(nextAutonomyCeiling).index) {
      nextAutonomyCeiling = modeAutonomy;
    }
  }
  if (nextPermCeiling !== undefined || nextAutonomyCeiling !== undefined) {
    writeSessionCeiling(sink, sessionId, {
      ...(nextPermCeiling !== undefined ? { permissionCeiling: nextPermCeiling } : {}),
      ...(nextAutonomyCeiling !== undefined ? { autonomyCeiling: nextAutonomyCeiling } : {}),
    });
  }
}
