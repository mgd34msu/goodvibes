import type { EventSink, SessionEngine } from '@goodvibes/kernel';
import type { ExposureTracker, PolicyGate } from '@goodvibes/policy';
import { reclampSessionCeilingForLiveGlobal } from './auth-principals.ts';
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
  const permissionMode =
    getPrincipalPermissionCeiling(caller)
    ?? (caller.kind === 'device' && !caller.scopes.includes('admin') ? 'jev-decides' : undefined);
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
