import { useEffect, useReducer } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';

/** The time on the computer of the service, anew every second while something is `running`. */
export function useServiceNow(client: Pick<GoodVibesClient, 'serviceNow'> | null | undefined, running = true): number {
  const [, tick] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(tick, 1_000);
    return () => clearInterval(timer);
  }, [running]);
  return client?.serviceNow() ?? Date.now();
}
