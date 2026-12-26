/** What a session that moves to another computer has read from outside, and how much it may do. */
import {
  firstChars,
  MAX_HANDOFF_ORIGIN_CHARS,
  type HandoffContextEdit,
  type HandoffSecurityState,
} from '@goodvibes/contracts';
import type { ContextEditEntry } from '@goodvibes/driver-native';
import { redactExportText, type ExportRedactionContext } from '@goodvibes/redaction';
import { linkSessionLimit, readSessionCeiling, type AuthPrincipal } from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import { isOwnWordsExposure } from './daemon-migrations.ts';

export function toHandoffContextEdits(
  edits: readonly ContextEditEntry[] | undefined,
  exportCtx: ExportRedactionContext,
): HandoffContextEdit[] {
  if (!edits || edits.length === 0) return [];
  return edits.map((e, idx) => ({
    type: 'context_edit' as const,
    editId: e.editId,
    ...(e.targetMessageId !== undefined ? { targetMessageId: e.targetMessageId } : {}),
    ...(e.targetIndex !== undefined ? { targetIndex: e.targetIndex } : {}),
    operation: e.operation,
    ...(e.replacementContent !== undefined
      ? { replacementContent: redactExportText(e.replacementContent, exportCtx) }
      : {}),
    ...(e.reason !== undefined ? { reason: redactExportText(e.reason, exportCtx) } : {}),
    createdAt: e.createdAt,
    sequence: e.sequence ?? idx,
  }));
}

/** The messages left out of what the model gets, by the ids they have here. */
export function fromHandoffContextEdits(edits: readonly HandoffContextEdit[], idHere: (messageId: string) => string | undefined): ContextEditEntry[] {
  return edits.flatMap((e, i): ContextEditEntry[] => {
    const targetMessageId = e.targetMessageId === undefined ? undefined : idHere(e.targetMessageId);
    if (e.targetMessageId !== undefined && targetMessageId === undefined) return [];
    return [{
      type: 'context_edit' as const,
      editId: e.editId,
      ...(targetMessageId !== undefined ? { targetMessageId } : {}),
      ...(e.targetIndex !== undefined ? { targetIndex: e.targetIndex } : {}),
      operation: e.operation,
      ...(e.replacementContent !== undefined ? { replacementContent: e.replacementContent } : {}),
      ...(e.reason !== undefined ? { reason: e.reason } : {}),
      createdAt: e.createdAt,
      sequence: e.sequence ?? i,
    }];
  });
}

/**
 * Settle a session that moved here from another machine. What it had read before stays outside text;
 * the conversation itself is the user's own. It runs at this machine's level, limited by the level it
 * was held to before and by the one picked for the machine link it arrived over.
 */
export function applyArrivedSecurity(
  daemon: Pick<DaemonContext, 'exposure' | 'narrowSessionCeiling' | 'live'>,
  sessionId: string,
  security: HandoffSecurityState | undefined,
  caller: AuthPrincipal | undefined,
  parentSessionId?: string,
): void {
  for (const prior of security?.exposure ?? []) {
    if (isOwnWordsExposure(prior.surface, prior.origin)) continue;
    daemon.exposure.record(sessionId, 'mcp', `handoff-v2-prior:${prior.wholeOrigin ?? prior.origin}`);
  }
  const mode = security?.permissionCeiling;
  const level = security?.autonomyCeiling;
  daemon.narrowSessionCeiling(sessionId, parentSessionId, {
    ...(mode ? { permissionMode: mode } : {}),
    ...(level ? { autonomyLevel: level } : {}),
  });
  daemon.narrowSessionCeiling(sessionId, undefined, linkSessionLimit(daemon.live.peerLinksStore, caller));
}

export function collectSecurityStateForSession(
  daemon: DaemonContext,
  sessionId: string,
): HandoffSecurityState {
  const exposures = daemon.exposure.get(sessionId).map(({ surface, origin, at }) => {
    const sent = firstChars(origin, MAX_HANDOFF_ORIGIN_CHARS) || 'unknown';
    return { surface, origin: sent, ...(sent === origin ? {} : { wholeOrigin: origin }), at };
  });
  const hasTaint = daemon.policy.taintLedger.hasSources(sessionId);
  const taintIncomplete = daemon.policy.taintLedger.isIncomplete(sessionId);
  const ceiling = readSessionCeiling(daemon.sink, sessionId);
  const overrides = daemon.engine.getSessionOverrides(sessionId);
  // A level the user set on the session moves along, as it does for a fork
  const permissionCeiling = ceiling?.permissionCeiling ?? overrides?.permissionMode;
  const autonomyCeiling = ceiling?.autonomyCeiling ?? overrides?.autonomyLevel;
  const turnInputParty = overrides?.turnInputParty?.party === 'other'
    ? {
        party: 'other' as const,
        ...(overrides.turnInputParty.who ? { who: overrides.turnInputParty.who } : {}),
      }
    : { party: 'owner' as const };
  return {
    exposure: exposures,
    tainted: hasTaint || daemon.exposure.isExposed(sessionId),
    taintIncomplete,
    ...(permissionCeiling ? { permissionCeiling } : {}),
    ...(autonomyCeiling ? { autonomyCeiling } : {}),
    turnInputParty,
  };
}
