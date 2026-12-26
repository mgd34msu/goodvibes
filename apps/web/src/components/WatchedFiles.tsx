/** How much a watcher watches, and what in its folder it can't watch. */
import { useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';

interface NotWatched {
  readonly path: string;
  readonly why: string;
}

/** What `watchers.list` tells of it. A service up to 4.4.0 tells none of it. */
export interface WatcherExtent {
  readonly files?: number;
  /** It is looked through for the first time. */
  readonly isReading?: boolean;
  /** So many of its folders have no watch of the system. */
  readonly lookedThrough?: number;
  readonly notWatched?: readonly NotWatched[];
  readonly notWatchedCount?: number;
}

const number = (count: number): string => count.toLocaleString();

export function WatchedFiles({ client, id, folder, extent, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly id: string;
  /** The project or folder it was made in. Paths are shown from there. */
  readonly folder: string | undefined;
  readonly extent: WatcherExtent;
  readonly onNotify: Notify;
}) {
  const { files, isReading, lookedThrough = 0, notWatched = [], notWatchedCount = 0 } = extent;
  /** All of them until now, once somebody has asked for more than the first. */
  const [more, setMore] = useState<readonly NotWatched[]>();
  const { run } = useClientCalls(client, onNotify, () => setMore(undefined));
  if (files === undefined) return null;
  const shown = more ?? notWatched;
  const showMore = (): Promise<boolean> => run(
    (c) => c.call<{ readonly notWatched: readonly NotWatched[] }>('watchers.notWatched', { id, offset: more?.length ?? 0 }),
    (page) => setMore([...(more ?? []), ...page.notWatched]),
  );
  return (
    <div className="gv-muted" style={{ fontSize: 11, overflowWrap: 'anywhere' }}>
      <div>{isReading ? `The folder is being read, ${number(files)} files so far` : `${number(files)} ${files === 1 ? 'file' : 'files'}`}</div>
      {lookedThrough > 0 && (
        <div>
          The system has no room for more watches, so {number(lookedThrough)} of its folders {lookedThrough === 1 ? 'is' : 'are'} looked through every 10 seconds instead, or less often when that takes long.
        </div>
      )}
      {notWatchedCount > 0 && (
        <>
          <div>Not watched:</div>
          {shown.map(({ path, why }) => (
            <div key={path}><code>{folder !== undefined && path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : path}</code> ({why})</div>
          ))}
          {shown.length < notWatchedCount && (
            <button type="button" className="gv-btn" onClick={() => void showMore()}>Show more of the {number(notWatchedCount)}</button>
          )}
        </>
      )}
    </div>
  );
}
