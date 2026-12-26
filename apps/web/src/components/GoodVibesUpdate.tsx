import { useEffect, useRef, useState } from 'react';
import { Download, RefreshCw } from 'lucide-react';
import {
  beginUpdate,
  lookForUpdate,
  readUpdate,
  versionLine,
  type GoodVibesClient,
  type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import type { UpdateOverview } from '@goodvibes/contracts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError, quietly } from '../lib/step-up-rpc.ts';
import { followBegunUpdate, type Notify } from '../lib/update-watch.ts';

/** The version of GoodVibes on this host, and updating it. */
export function GoodVibesUpdate(props: {
  readonly client: GoodVibesClient | null;
  readonly connected: boolean;
  readonly callWithStepUp: ProgramRpcCall;
  readonly onNotify?: Notify | undefined;
}) {
  const { client, connected, callWithStepUp, onNotify } = props;
  const [overview, setOverview] = useState<UpdateOverview>();
  /** Why the newest version is not known, or why the update did not begin. */
  const [failure, setFailure] = useState<string>();
  const [isAsking, setIsAsking] = useState(false);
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
    const show = async (): Promise<void> => {
      const now = await readUpdate(quietly(client), true);
      if (open.current !== client) return;
      setOverview(now);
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
    // An earlier "the newest" may be wrong by now, and would stay when this look fails.
    setOverview((last) => (last && !last.isNewer ? { installed: last.installed, isNewer: false } : last));
    const found = await lookForUpdate(callWithStepUp, true);
    if (open.current !== host) return;
    setOverview(found);
    onNotify?.(versionLine(found), found.problem ? 'error' : found.isNewer ? 'info' : 'success');
  });
  const update = (): Promise<void> => ask(async (host) => follow(host, await beginUpdate(callWithStepUp)));

  const { job, problem } = overview ?? {};
  const said = failure ?? job?.message ?? problem?.message;
  const isBad = failure !== undefined || (job ? job.status === 'failed' : problem !== undefined);
  const disabled = !client || !connected || isAsking || job?.status === 'running';
  return (
    <div className="gv-row-wrap" style={{ gap: 6, marginBottom: 8 }}>
      {overview && <span style={{ flexBasis: '100%' }}>Version {versionLine({ ...overview, problem: undefined })}</span>}
      <button type="button" className="gv-btn" disabled={disabled} onClick={() => void look()}>
        <RefreshCw size={12} /> Check Updates
      </button>
      {overview?.isNewer && !problem?.isFinal && (
        <button type="button" className="gv-btn gv-btn-accent" disabled={disabled} onClick={() => void update()}>
          <Download size={12} /> {job?.status === 'failed' || problem ? 'Try Again' : 'Update'}
        </button>
      )}
      {said && (
        <span
          role="status"
          className={isBad ? 'gv-text-danger' : 'gv-muted'}
          style={{ flexBasis: '100%', overflowWrap: 'anywhere' }}
        >
          {said}{failure === undefined && job?.status === 'running' ? '…' : ''}
        </span>
      )}
    </div>
  );
}
