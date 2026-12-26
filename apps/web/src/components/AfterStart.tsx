/** What the page needs, but not before it is there. It is loaded once the page has nothing else to do. */
import { useEffect, useState } from 'react';
import { stopWaitingLabel, waitingLine, waitingWork, type GoodVibesClient } from '@goodvibes/client-runtime';
import { X } from 'lucide-react';
import { useClientStore, type ClientStore } from '../lib/client-store.ts';
import { useBegunCommits } from '../lib/folder-commits.ts';
import { useBegunUpdate } from '../lib/update-watch.ts';
import type { Notify } from '../lib/use-client-calls.ts';

/** What takes long, each with a control that ends it. Without a connection the page says so by itself. */
function WaitingCalls({ store }: { readonly store: ClientStore }) {
  const calls = useClientStore(store, (s) => (s.connection === 'connected' ? s.waitingCalls : undefined));
  const [hidden, setHidden] = useState<readonly string[]>([]);
  const [now, setNow] = useState(Date.now);
  const isRunning = calls !== undefined;
  useEffect(() => {
    if (!isRunning) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [isRunning]);
  return waitingWork(calls?.filter(({ callId }) => !hidden.includes(callId))).map((work) => (
    <div key={work.name} className="gv-toast info" role="group" aria-label={work.name || 'Still working'}>
      <span>{waitingLine(work, 'connected', now)}</span>
      <span className="gv-row">
        <button type="button" className="gv-btn" onClick={() => { for (const id of work.callIds) store.getClient()?.stopCall(id); }}>
          {stopWaitingLabel(work)}
        </button>
        <button type="button" className="gv-icon-btn" aria-label="Hide" title="Hide. The work goes on." onClick={() => setHidden([...hidden, ...work.callIds])}>
          <X size={13} />
        </button>
      </span>
    </div>
  ));
}

export function AfterStart({ client, computer, store, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** The computer that is on screen. */
  readonly computer: string;
  readonly store: ClientStore;
  readonly onNotify: Notify;
}) {
  useBegunUpdate(client, onNotify);
  useBegunCommits(client, computer, onNotify);
  return <WaitingCalls store={store} />;
}
