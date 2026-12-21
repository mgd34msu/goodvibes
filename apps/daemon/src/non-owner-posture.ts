import {
  autonomyLevelToPermissionMode,
  getAutonomyLevelSpec,
  permissionModeToAutonomyLevel,
  type AutonomyLevel,
  type PermissionMode,
} from '@goodvibes/contracts';
import type { EventSink, SessionEngine } from '@goodvibes/kernel';
import type { ExposureTracker, PolicyGate } from '@goodvibes/policy';
import {
  intersectAutonomyLevels,
  intersectPermissionModes,
  readSessionCeiling,
  reclampSessionCeilingForLiveGlobal,
  writeSessionCeiling,
} from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import {
  getPrincipalPermissionCeiling,
  isNonOwnerTurnPrincipal,
  isPeerPrincipal,
  toPrincipalKey,
  type AuthPrincipal,
} from './principal-isolation.ts';

export interface NonOwnerPostureDeps {
  readonly exposure: Pick<ExposureTracker, 'record'>;
  readonly policy: { readonly taintLedger: Pick<PolicyGate['taintLedger'], 'recordRead'> };
  readonly markPeerExposed: (sessionId: string) => void;
  readonly narrowSessionCeiling: DaemonContext['narrowSessionCeiling'];
}

export interface NonOwnerPostureReclampDeps extends NonOwnerPostureDeps {
  readonly sink: EventSink;
  readonly engine: SessionEngine;
  readonly policy: PolicyGate;
  readonly isPeerExposed: (sessionId: string) => boolean;
}

/**
 * Compute the effective permission ceiling for a calling principal, including the
 * mandatory `'jev-decides'` ceiling fallback for non-admin paired devices.
 */
export function getEffectivePrincipalPermissionCeiling(
  caller: AuthPrincipal | undefined,
): PermissionMode | undefined {
  return (
    getPrincipalPermissionCeiling(caller)
    ?? (caller?.kind === 'device' && !caller.scopes.includes('admin') ? 'jev-decides' : undefined)
  );
}

/**
 * Enforce monotonic non-owner prompt/input security posture on a session whenever a peer link,
 * guest share, OIDC/Cloudflare user, or non-admin paired device injects turn/queue/signal/context
 * input:
 * - Marks `peerExposed` when the caller is a peer link
 * - Records untrusted exposure in `ExposureTracker`
 * - Records untrusted content in `policy.taintLedger`
 * - Clamps session permission ceiling & sets `turnInputParty: { party: 'other', who }`
 *
 * Returns `true` when non-owner posture was applied (`explicitOwnerTurn` MUST be `false`).
 */
export function applyNonOwnerSessionInputPosture(
  deps: NonOwnerPostureDeps,
  sessionId: string,
  caller: AuthPrincipal | undefined,
  surface: string,
  rawText: string,
): boolean {
  if (!caller || (!isPeerPrincipal(caller) && !isNonOwnerTurnPrincipal(caller))) {
    return false;
  }
  const who = toPrincipalKey(caller);
  if (isPeerPrincipal(caller)) {
    deps.markPeerExposed(sessionId);
  }
  const origin = `principal:${who}`;
  deps.exposure.record(sessionId, surface, origin);
  const taintText = rawText.trim().length > 0 ? rawText : `[${surface}]`;
  deps.policy.taintLedger.recordRead(sessionId, 'other', origin, taintText);
  const permissionMode = getEffectivePrincipalPermissionCeiling(caller);
  deps.narrowSessionCeiling(sessionId, undefined, {
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    turnInputParty: { party: 'other', who },
  });
  return true;
}

/**
 * Apply monotonic non-owner posture AND immediately re-clamp materialized session overrides
 * against the live global `permissions.mode` / `autonomy.level`.
 */
export function applyNonOwnerPostureAndReclamp(
  deps: NonOwnerPostureReclampDeps,
  sessionId: string,
  caller: AuthPrincipal | undefined,
  surface: string,
  rawText: string,
): boolean {
  const applied = applyNonOwnerSessionInputPosture(deps, sessionId, caller, surface, rawText);
  if (applied) {
    reclampSessionCeilingForLiveGlobal(
      deps.sink,
      deps.engine,
      deps.policy,
      sessionId,
      deps.isPeerExposed(sessionId),
    );
  }
  return applied;
}

/**
 * Monotonically intersect a non-owner/peer session's persisted ceiling row strictly downward
 * against newly requested `permissionMode` / `autonomyLevel` overrides (falling back to any
 * prior materialized override when a legacy non-owner session had no ceiling row yet).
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
