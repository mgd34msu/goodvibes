/** The event streams of this page. All tabs share one connection for them, which `shared-streams.ts` sees to once one is needed. */
import type { EventStreams } from '@goodvibes/client-runtime';

const moves = new Set<() => void>();

export const eventStreams: EventStreams = {
  open: async (url, init) => {
    const shared = await import('./shared-streams.ts').catch(() => undefined);
    return shared ? shared.openSharedStream(url, init) : fetch(url, init);
  },
  onMove: (move) => {
    moves.add(move);
    return () => { moves.delete(move); };
  },
};

/** Another tab holds the connection from now on. */
export function moveStreams(): void {
  for (const move of [...moves]) move();
}
