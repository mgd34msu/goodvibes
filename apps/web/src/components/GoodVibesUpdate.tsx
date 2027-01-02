import { useEffect, useRef, useState } from 'react';
import {
  beginUpdate,
  lookForUpdate,
  readUpdate,
  type GoodVibesClient,
  type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import type { UpdateOverview } from '@goodvibes/contracts';
import { THIS_COMPUTER, useHostsView } from '../lib/desktop-hosts.ts';
import { mayDoEverything, useRights } from '../lib/rights.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError, quietly } from '../lib/step-up-rpc.ts';
import { followBegunUpdate, type Notify } from '../lib/update-watch.ts';
import { DesktopAppUpdate, lookedNotice, VersionRow, withoutNewest } from './DesktopAppUpdate.tsx';

/** The version of GoodVibes on this host, and updating it. In the desktop app also the version of that, when it is another one. */
export function GoodVibesUpdate(props: {
  readonly client: GoodVibesClient | null;
  readonly connected: boolean;
  readonly callWithStepUp: ProgramRpcCall;
  readonly onNotify?: Notify | undefined;
}) {
  const { client, connected, callWithStepUp, onNotify } = props;
  const { shownId } = useHostsView();
  const isEverythingHere = mayDoEverything(useRights());
  const [overview, setOverview] = useState<UpdateOverview>();
  const [failure, setFailure] = useState<string>();
  const [isAsking, setIsAsking] = useState(false);
  /** Whether the host has said what it knows of itself, or can't. */
  const [isRead, setIsRead] = useState(false);
  /** The host as it is open now; an answer of an earlier one is dropped. */
  const open = useRef<GoodVibesClient | null>(null);

  const follow = (host: GoodVibesClient, begun: UpdateOverview): Promise<void> =>
    followBegunUpdate(host, begun, (next) => { if (open.current === host) setOverview(next); }, onNotify);

  useEffect(() => {
    if (!client) return undefined;
    open.current = client;
    setOverview(undefined);
    setFailure(undefined);
    setIsAsking(false);
    setIsRead(false);
    const show = async (): Promise<void> => {
      const now = await readUpdate(quietly(client), true).catch((err: unknown) => {
        if (open.current === client) setIsRead(true);
        throw err;
      });
      if (open.current !== client) return;
      setOverview(now);
      setIsRead(true);
      if (now.job?.status === 'running') await follow(client, now);
      const found = await lookForUpdate(quietly(client), false);
      if (open.current === client) setOverview(found);
    };
    // "Check Updates" says why nothing can be found out.
    void show().catch(() => {});
    return () => { open.current = null; };
  }, [client]);

  const ask = async (work: (host: GoodVibesClient) => Promise<void>): Promise<void> => {
    if (!client) return;
    setIsAsking(true);
    setFailure(undefined);
    try {
      await work(client);
    } catch (err) {
      if (open.current !== client || isStepUpCancelledError(err)) return;
      setFailure(errMsg(err));
      onNotify?.(errMsg(err), 'error');
    } finally {
      if (open.current === client) setIsAsking(false);
    }
  };

  const look = (): Promise<void> => ask(async (host) => {
    setOverview(withoutNewest);
    const found = await lookForUpdate(callWithStepUp, true);
    if (open.current !== host) return;
    setOverview(found);
    onNotify?.(...lookedNotice(found));
  });
  const update = (): Promise<void> => ask(async (host) => follow(host, await beginUpdate(callWithStepUp)));

  return (
    <>
      <VersionRow
        name="Version"
        overview={overview}
        failure={failure}
        disabled={!client || !connected || isAsking}
        onLook={isEverythingHere ? () => void look() : undefined}
        onUpdate={isEverythingHere ? () => void update() : undefined}
      />
      {(isRead || !client) && <DesktopAppUpdate hostApp={shownId === THIS_COMPUTER ? overview?.desktopApp : undefined} onNotify={onNotify} />}
    </>
  );
}
