import { useEffect, useState } from 'react';
import { Download, RefreshCw } from 'lucide-react';
import { versionLine } from '@goodvibes/client-runtime';
import type { UpdateOverview } from '@goodvibes/contracts';
import { appOnDisk } from '../lib/desktop-app.ts';
import { installAppUpdate, lookForAppUpdate } from '../lib/desktop-app-update.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { tellEnd, type Notify } from '../lib/update-watch.ts';

/** A version, with what is known of the newest one and the button that installs it. */
export function VersionRow(props: {
  readonly name: string;
  readonly overview: UpdateOverview | undefined;
  /** Why the newest version is not known, or why the update did not begin. */
  readonly failure: string | undefined;
  readonly disabled: boolean;
  /** Without it the connection can only see the version. */
  readonly onLook: (() => void) | undefined;
  readonly onUpdate: (() => void) | undefined;
}) {
  const { name, overview, failure, onLook, onUpdate } = props;
  const { job, problem } = overview ?? {};
  const said = failure ?? job?.message ?? problem?.message;
  const isBad = failure !== undefined || (job ? job.status === 'failed' : problem !== undefined);
  const disabled = props.disabled || job?.status === 'running';
  return (
    <div className="gv-row-wrap" style={{ gap: 6, marginBottom: 8 }}>
      {overview && <span style={{ flexBasis: '100%' }}>{name} {versionLine({ ...overview, problem: undefined })}</span>}
      {onLook && (
        <button type="button" className="gv-btn" disabled={disabled} onClick={onLook}>
          <RefreshCw size={12} /> Check Updates
        </button>
      )}
      {onUpdate && overview?.isNewer && !problem?.isFinal && (
        <button type="button" className="gv-btn gv-btn-accent" disabled={disabled} onClick={onUpdate}>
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

export const lookedNotice = (found: UpdateOverview): readonly [message: string, tone: 'info' | 'success' | 'error'] =>
  [versionLine(found), found.problem ? 'error' : found.isNewer ? 'info' : 'success'];

/** An earlier "the newest" may be wrong by now, and would stay when this look fails. */
export const withoutNewest = (last: UpdateOverview | undefined): UpdateOverview | undefined =>
  (last && !last.isNewer ? { installed: last.installed, isNewer: false } : last);

/** The desktop app this page is open in. `hostApp`: the one that the service which is shown updates together with itself. */
export function DesktopAppUpdate({ hostApp, onNotify }: { readonly hostApp?: string | undefined; readonly onNotify?: Notify | undefined }) {
  const [place, setPlace] = useState<string>();
  const [overview, setOverview] = useState<UpdateOverview>();
  const [failure, setFailure] = useState<string>();
  const [isAsking, setIsAsking] = useState(false);
  const isShown = place !== undefined && place !== hostApp;
  useEffect(() => {
    void appOnDisk().then((app) => setPlace(app?.place ?? undefined), () => {});
  }, []);
  useEffect(() => {
    if (!isShown) return undefined;
    let isOver = false;
    // "Check Updates" says why nothing can be found out.
    void lookForAppUpdate(false).then((found) => { if (!isOver) setOverview((last) => last ?? found); }, () => {});
    return () => { isOver = true; };
  }, [isShown]);
  if (!isShown) return null;

  const ask = async (work: () => Promise<void>): Promise<void> => {
    setIsAsking(true);
    setFailure(undefined);
    try {
      await work();
    } catch (err) {
      setFailure(errMsg(err));
      onNotify?.(errMsg(err), 'error');
    } finally {
      setIsAsking(false);
    }
  };
  const look = (): Promise<void> => ask(async () => {
    setOverview(withoutNewest);
    const found = await lookForAppUpdate(true);
    setOverview(found);
    if (found) onNotify?.(...lookedNotice(found));
  });
  const update = (): Promise<void> => ask(async () => {
    const ended = await installAppUpdate(setOverview);
    setOverview(ended);
    if (ended) await tellEnd(ended, onNotify);
  });
  return (
    <VersionRow
      name="Desktop app: version"
      overview={overview}
      failure={failure}
      disabled={isAsking}
      onLook={() => void look()}
      onUpdate={() => void update()}
    />
  );
}
