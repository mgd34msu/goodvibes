/** The call goes on while another chat or page is open, and stands there as a line. It is over when GoodVibes on another computer is opened. */
import { Suspense, useEffect } from 'react';
import type { ClientStore } from '../lib/client-store.ts';
import { lazy } from '../lib/lazy-part.ts';
import { callNow, useCallNow } from '../lib/voice/call-now.ts';

const CallBar = lazy(() => import('./CallPanel.tsx').then((m) => ({ default: m.CallBar })));

export function CallElsewhere({ store, shownChatId, onOpen }: {
  readonly store: ClientStore;
  readonly shownChatId: string | undefined;
  readonly onOpen: (sessionId: string) => void;
}) {
  const call = useCallNow();
  useEffect(() => () => callNow()?.end(), []);
  if (!call || call.sessionId === shownChatId) return null;
  return <Suspense fallback={null}><CallBar call={call} store={store} onOpen={() => onOpen(call.sessionId)} /></Suspense>;
}
