/** Which chats are pinned or archived. Up to 4.4.0 each browser kept that for itself; the service takes it over from there once. */
import { useEffect, useMemo, useState } from 'react';
import { placeChat, type GoodVibesClient, type ProgramRpcCall } from '@goodvibes/client-runtime';
import type { SessionRecord } from '@goodvibes/contracts';
import { safeGetLocalStorage, safeSetLocalStorage } from '../lib/safe-browser.ts';
import { quietly } from '../lib/step-up-rpc.ts';

type Place = 'pinned' | 'archived';

const keyOf = (place: Place): string => `gv_${place}_sessions`;

/** What still stands in this browser: of an older service, or of a computer that wasn't connected since. */
function keptIn(place: Place): ReadonlySet<string> {
  try {
    return new Set(JSON.parse(safeGetLocalStorage(keyOf(place)) ?? '[]') as string[]);
  } catch {
    return new Set();
  }
}

export interface ChatPlaces {
  readonly pinned: ReadonlySet<string>;
  readonly archived: ReadonlySet<string>;
  readonly toggle: (place: Place, sessionId: string) => Promise<void>;
}

/** @param client nothing while it isn't connected */
export function useChatPlaces(sessions: readonly SessionRecord[], call: ProgramRpcCall, client: GoodVibesClient | null): ChatPlaces {
  const [kept, setKept] = useState(() => ({ pinned: keptIn('pinned'), archived: keptIn('archived') }));
  const { pinned, archived, waiting } = useMemo(() => {
    const idsOf = (isIn: (session: SessionRecord) => boolean | undefined): ReadonlySet<string> => new Set(sessions.filter(isIn).map(({ id }) => id));
    return {
      pinned: idsOf((s) => s.pinned ?? kept.pinned.has(s.id)),
      archived: idsOf((s) => s.archived ?? kept.archived.has(s.id)),
      waiting: idsOf(({ id }) => kept.pinned.has(id) || kept.archived.has(id)),
    };
  }, [sessions, kept]);

  const forget = (place: Place, sessionId: string): void => {
    // Another window may have taken others out since
    const ids = [...keptIn(place)].filter((id) => id !== sessionId);
    safeSetLocalStorage(keyOf(place), JSON.stringify(ids));
    setKept((now) => ({ ...now, [place]: new Set(ids) }));
  };

  const isWaiting = waiting.size > 0;
  useEffect(() => {
    if (!client || !isWaiting) return undefined;
    let isOver = false;
    void (async () => {
      for (const id of waiting) {
        const places = (['pinned', 'archived'] as const).filter((place) => kept[place].has(id));
        await placeChat(quietly(client), id, Object.fromEntries(places.map((place) => [place, true])));
        if (isOver) return;
        for (const place of places) forget(place, id);
      }
    })().catch(() => { /* They are sent again with the next connection */ });
    return () => { isOver = true; };
  }, [client, isWaiting]);

  return {
    pinned,
    archived,
    toggle: async (place, sessionId) => {
      await placeChat(call, sessionId, { [place]: !(place === 'pinned' ? pinned : archived).has(sessionId) });
      if (kept[place].has(sessionId)) forget(place, sessionId);
    },
  };
}
