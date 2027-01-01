/** Whether a level acts like another one, because no decision model answers. */
import { useEffect, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { AutonomyLevel } from '@goodvibes/contracts';

interface LevelNow {
  readonly decisionModelFails?: boolean;
  readonly fallbackActive?: boolean;
  readonly fallbackReason?: string;
  readonly effectiveLevel?: AutonomyLevel;
}

export interface ModelFailure {
  /** The level that counts meanwhile. */
  readonly actsLike: AutonomyLevel;
  readonly why: string;
  /** One is set and does not answer. Having none set is no fault. */
  readonly isFault: boolean;
}

/** @param sessionId the chat that has this level; the general one is meant without it */
export function useModelFailure({ client, isConnected, level, sessionId }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly level: AutonomyLevel;
  readonly sessionId?: string | undefined;
}): ModelFailure | undefined {
  const [failure, setFailure] = useState<ModelFailure>();
  const asksModel = level === 'medium' || level === 'high';

  useEffect(() => {
    if (!client || !isConnected || !asksModel) return undefined;
    let last = 0;
    const read = (): void => {
      const at = ++last;
      void client.call<LevelNow>('autonomy.get', sessionId ? { sessionId } : {}).then((now) => {
        if (at !== last) return;
        setFailure(now?.fallbackActive && now.fallbackReason && now.effectiveLevel ? { actsLike: now.effectiveLevel, why: now.fallbackReason, isFault: now.decisionModelFails === true } : undefined);
      }, () => {});
    };
    read();
    const unsubscribe = client.subscribeEvents?.(({ event }) => {
      if (event.type === 'settings.updated' || (event.type === 'list.updated' && event.list === 'decisionModel')) read();
    });
    return () => {
      last = -1;
      unsubscribe?.();
    };
  }, [client, isConnected, asksModel, level, sessionId]);

  return asksModel ? failure : undefined;
}
