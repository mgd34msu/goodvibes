/** The dev servers of the connected computer, looked for again and again while the preview is shown. */
import { useEffect, useRef, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { PreviewTargetRecord } from '@goodvibes/contracts';
import { unwrapStepUpRawClient } from './step-up-rpc.ts';

const LOOK_EVERY_MS = 3_000;

interface Seen {
  readonly client: GoodVibesClient;
  readonly servers: readonly PreviewTargetRecord[];
}

interface Listed {
  readonly targets: readonly PreviewTargetRecord[];
}

export interface DevServers {
  /** Undefined until the first look is done. */
  readonly servers: readonly PreviewTargetRecord[] | undefined;
  readonly isFailed: boolean;
  /** The one that is shown. It stays when it ends, until the person looks again or chooses another one. */
  readonly current: PreviewTargetRecord | undefined;
  /** Whether it has run since it is shown, so that its page is there. */
  readonly hasPage: boolean;
  readonly choose: (url: string) => void;
  /** Before the page is loaded again: what has ended has no other one to load. */
  readonly leavePage: () => void;
  readonly lookAgain: () => Promise<void>;
}

/** @param known the list in the state of the app: another one whenever the service tells of a change */
export function useDevServers({ client, known, chosenUrl, isShown, isConnected }: {
  readonly client: GoodVibesClient;
  readonly known: readonly PreviewTargetRecord[];
  readonly chosenUrl: string;
  readonly isShown: boolean;
  readonly isConnected: boolean;
}): DevServers {
  const [seen, setSeen] = useState<Seen>();
  const [isFailed, setFailed] = useState(false);
  const servers = isShown && seen?.client === client ? seen.servers : undefined;

  const shown = useRef<PreviewTargetRecord>(undefined);
  const before = shown.current;
  const current = servers?.find(({ id }) => id === before?.id)
    // Found by its port and then registered under a name
    ?? servers?.find(({ port }) => port === before?.port)
    ?? servers?.find(({ url }) => url === chosenUrl)
    ?? servers?.find(({ alive }) => alive)
    ?? servers?.[0];
  shown.current = current;
  const pageOf = useRef<string>(undefined);
  if (current?.alive) pageOf.current = current.url;
  else if (pageOf.current !== current?.url) pageOf.current = undefined;

  const latest = useRef(client);
  latest.current = client;
  const take = (from: GoodVibesClient, { targets }: Listed, isAnew: boolean): void => {
    if (latest.current !== from) return;
    const now = targets.filter(({ url }) => /^https?:\/\//i.test(url));
    const was = shown.current;
    // One that was found by its port leaves the list when it ends. Its page stays, with what is typed there.
    if (!isAnew && was?.id.startsWith('prev_port_') && !now.some(({ id, port }) => id === was.id || port === was.port)) {
      now.push({ ...was, alive: false });
    }
    setFailed(false);
    setSeen((last) => (last?.client === from && JSON.stringify(last.servers) === JSON.stringify(now) ? last : { client: from, servers: now }));
  };

  useEffect(() => {
    if (!isShown) {
      setSeen(undefined);
      return undefined;
    }
    if (!isConnected) return undefined;
    let isOver = false;
    let isAsking = false;
    const look = async (): Promise<void> => {
      if (isAsking || document.hidden) return;
      isAsking = true;
      try {
        const listed = await unwrapStepUpRawClient(client).call<Listed>('preview.list', {}, { isShown: true });
        if (!isOver) take(client, listed, false);
      } catch {
        if (!isOver) setFailed(true);
      } finally {
        isAsking = false;
      }
    };
    const lookNow = (): void => void look();
    lookNow();
    const timer = setInterval(lookNow, LOOK_EVERY_MS);
    document.addEventListener('visibilitychange', lookNow);
    return () => {
      isOver = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', lookNow);
    };
  }, [client, isConnected, isShown, known]);

  const draw = (): void => setSeen((last) => last && { ...last });
  return {
    servers,
    isFailed,
    current,
    hasPage: current !== undefined && pageOf.current === current.url,
    choose: (url) => {
      shown.current = servers?.find((one) => one.url === url);
      draw();
    },
    leavePage: () => {
      if (current?.alive) return;
      pageOf.current = undefined;
      draw();
    },
    lookAgain: async () => take(client, await client.call<Listed>('preview.scan', {}), true),
  };
}
