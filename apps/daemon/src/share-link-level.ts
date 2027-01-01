/**
 * What came into a room through a share link is answered at no more than a level of its own. The chat of the agent has that
 * level while it works on such a message and on what goes on by itself from it, and its own again in between and after that.
 */
import { randomUUID } from 'node:crypto';
import { isWrittenByUser, PermissionModeSchema, type AutonomyLevel, type PermissionMode } from '@goodvibes/contracts';
import { readSessionCeiling, reclampSessionCeilingForLiveGlobal, writeSessionCeiling, type SessionCeilingRecord } from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';

/** By the chat, a `LinkLevel`. */
export const LINK_LEVEL_SETTING_PREFIX = 'session.linkLevel.';

interface LinkLevel {
  /** For the message that was written last, and so for what goes on by itself. */
  readonly limit: PermissionMode;
  /** The level the chat gets back when the reply has ended. */
  readonly before?: {
    readonly permissionMode?: PermissionMode | undefined;
    readonly autonomyLevel?: AutonomyLevel | undefined;
    readonly ceiling?: SessionCeilingRecord | undefined;
  } | undefined;
  /** What it was held to for the reply. When it is another one by then, that was chosen since and stays. */
  readonly during?: SessionCeilingRecord | undefined;
}

const LIMITED = 'by-link:';

/** The id of a message whose reply works at this level at most. It goes with the message while that waits. */
export const limitedMessageId = (limit: PermissionMode): string => `${LIMITED}${limit}:${randomUUID()}`;

const limitOf = (messageId: string): PermissionMode | undefined => (messageId.startsWith(LIMITED)
  ? PermissionModeSchema.safeParse(messageId.slice(LIMITED.length).split(':', 1)[0]).data
  : undefined);

const isSame = (a: SessionCeilingRecord | undefined, b: SessionCeilingRecord | undefined): boolean =>
  a?.permissionCeiling === b?.permissionCeiling && a?.autonomyCeiling === b?.autonomyCeiling;

export function keepLinkLevels(daemon: Pick<DaemonContext, 'sink' | 'engine' | 'policy' | 'narrowSessionCeiling'>): void {
  const { sink, engine, policy } = daemon;
  const keyOf = (sessionId: string): string => `${LINK_LEVEL_SETTING_PREFIX}${sessionId}`;
  const levelOf = (sessionId: string): LinkLevel | null => sink.getSetting<LinkLevel | null>(keyOf(sessionId), null);

  const giveBack = (sessionId: string): void => {
    const level = levelOf(sessionId);
    if (!level?.before) return;
    const { limit, before, during } = level;
    sink.setSetting(keyOf(sessionId), { limit } satisfies LinkLevel);
    if (during && !isSame(during, readSessionCeiling(sink, sessionId))) return;
    writeSessionCeiling(sink, sessionId, before.ceiling);
    const { permissionMode: _mode, autonomyLevel: _level, ...rest } = engine.getSessionOverrides(sessionId) ?? {};
    const own = {
      ...rest,
      ...(before.permissionMode === undefined ? {} : { permissionMode: before.permissionMode }),
      ...(before.autonomyLevel === undefined ? {} : { autonomyLevel: before.autonomyLevel }),
    };
    engine.setSessionOverrides(sessionId, Object.keys(own).length > 0 ? own : undefined);
    reclampSessionCeilingForLiveGlobal(sink, engine, policy, sessionId, { allowRestoreToCeiling: true });
  };

  const hold = (sessionId: string, limit: PermissionMode): void => {
    giveBack(sessionId);
    const { permissionMode, autonomyLevel } = engine.getSessionOverrides(sessionId) ?? {};
    const held: LinkLevel = { limit, before: { permissionMode, autonomyLevel, ceiling: readSessionCeiling(sink, sessionId) } };
    sink.setSetting(keyOf(sessionId), held);
    daemon.narrowSessionCeiling(sessionId, undefined, { permissionMode: limit });
    sink.setSetting(keyOf(sessionId), { ...held, during: readSessionCeiling(sink, sessionId) } satisfies LinkLevel);
  };

  const begins = (sessionId: string, messageId: string): void => {
    const known = levelOf(sessionId);
    let limit = limitOf(messageId);
    if (known && limit === undefined) {
      const message = sink.getMessage(messageId);
      if (message && !isWrittenByUser(message)) limit = known.limit;
    }
    if (limit !== undefined) {
      hold(sessionId, limit);
    } else if (known) {
      giveBack(sessionId);
      sink.deleteSetting(keyOf(sessionId));
    }
  };

  sink.subscribe(({ event }) => {
    switch (event.type) {
      case 'turn.started':
        sink.whenAllTold(() => begins(event.sessionId, event.userMessageId));
        break;
      case 'turn.completed':
      case 'turn.cancelled':
      case 'turn.failed':
        if (levelOf(event.sessionId)?.before) sink.whenAllTold(() => giveBack(event.sessionId));
        break;
      case 'session.deleted':
        sink.deleteSetting(keyOf(event.sessionId));
        break;
    }
  });
  // A reply that the end of GoodVibes cut off is over, unless it still goes on.
  for (const sessionId of sink.settingsBelow(LINK_LEVEL_SETTING_PREFIX).keys()) {
    if (!sink.getSession(sessionId)?.activeTurnId) giveBack(sessionId);
  }
}
