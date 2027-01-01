/** What the page needs, but not before it is there. It is loaded once the page has nothing else to do. */
import { useEffect, useState } from 'react';
import { endingLine, loadRelayParts, stopWaitingLabel, waitingLine, waitingWork, type GoodVibesClient } from '@goodvibes/client-runtime';
import { X } from 'lucide-react';
import { useClientStore, type ClientStore } from '../lib/client-store.ts';
import { isLoopbackBrowserOrigin, isTauriDesktop } from '../lib/desktop-bridge.ts';
import { useBegunCommits } from '../lib/folder-commits.ts';
import { keepParts } from '../lib/offline-parts.ts';
import { loadAhead } from '../lib/lazy-part.ts';
import { useBegunUpdate } from '../lib/update-watch.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { PageUpdateNotice } from './PageUpdateNotice.tsx';
import { ToastSpacer } from './ToastSpacer.tsx';
import { RejectedEntries } from './RejectedEntries.tsx';
import { loadSignIn } from './RelayPairForm.tsx';
import { UnsavedTextWarning } from './UnsavedTextWarning.tsx';

/** What takes long, each with a control that ends it. Without a connection the page says so by itself. */
function WaitingCalls({ store, onNotify }: { readonly store: ClientStore; readonly onNotify: Notify }) {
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
    <div key={work.awaits ?? work.name} className="gv-toast info" role="group" aria-label={work.name || 'Still working'}>
      <span>{waitingLine(work, 'connected', now)}</span>
      <span className="gv-row">
        <button
          type="button"
          className="gv-btn"
          onClick={() => {
            const said = store.getClient()?.stopCalls(work.callIds);
            // As whoever made the call says it, so that it stands there once
            if (said) onNotify(said, 'error');
          }}
        >
          {stopWaitingLabel(work)}
        </button>
        <button type="button" className="gv-icon-btn" aria-label="Hide" title="Hide. The work goes on." onClick={() => setHidden([...hidden, ...work.callIds])}>
          <X size={13} />
        </button>
      </span>
    </div>
  ));
}

function Ending({ store }: { readonly store: ClientStore }) {
  const line = useClientStore(store, endingLine);
  return line === undefined ? null : <div className="gv-toast info" role="status"><span>{line}</span></div>;
}

export function DeferredStartup({ client, computer, store, isConnected, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** The computer that is on screen. */
  readonly computer: string;
  readonly store: ClientStore;
  readonly isConnected: boolean;
  readonly onNotify: Notify;
}) {
  useBegunUpdate(client, onNotify);
  useBegunCommits(client, computer, onNotify);
  useEffect(() => {
    void loadAhead(loadRelayParts);
    void loadAhead(loadSignIn);
    // What is typed right after /new is meant for the new chat, so that can't wait for its code
    void loadAhead(() => import('../app/commands-and-palette.ts'));
  }, []);
  useEffect(() => { if (isConnected) keepParts(); }, [isConnected]);
  useEffect(() => {
    if (!client || !isConnected || isTauriDesktop() || isLoopbackBrowserOrigin() || !globalThis.isSecureContext) return;
    const end = new AbortController();
    void import('../lib/preview-places.ts').then(({ keepPlaces }) => keepPlaces(client, end.signal)).catch(() => { /* Where one is needed this browser asks for it. */ });
    return () => end.abort();
  }, [client, isConnected]);
  return (
    <>
      <ToastSpacer />
      <Ending store={store} />
      <WaitingCalls store={store} onNotify={onNotify} />
      <RejectedEntries />
      <UnsavedTextWarning />
      <PageUpdateNotice store={store} isConnected={isConnected} />
    </>
  );
}
