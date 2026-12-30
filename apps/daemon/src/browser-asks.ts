/**
 * What an agent or a look asks the user to do in the browser. Its reply waits for them, as for the answer to a card, so that
 * it isn't done before, and they are told of it on their devices, in the apps, and in the chat of the assistant.
 */
import { ASSISTANT_CHAT_ID } from '@goodvibes/contracts';
import { BROWSER_ASKS_TITLE } from '@goodvibes/contracts/browser-view';
import type { DaemonChannelBridge } from './daemon-channel-bridge.ts';
import type { DaemonContext } from './daemon-context.ts';

type Daemon = Pick<DaemonContext, 'auth' | 'clusterBridges' | 'engine' | 'fleet' | 'live' | 'sink' | 'worksByItself'>;

/** The chat in which the user finds the button that opens the page. */
function chatWithButton({ engine, live }: Daemon, sessionId: string): string {
  return live.assistantHandoff?.whoAsks(sessionId) === undefined ? engine.userSessionOf(sessionId) : ASSISTANT_CHAT_ID;
}

function tellUser(daemon: Daemon, push: DaemonChannelBridge['dispatchScopedPush'], sessionId: string, request: string): void {
  const chat = chatWithButton(daemon, sessionId);
  const title = daemon.sink.getSession(sessionId)?.title;
  const text = `${title ? `The agent "${title}"` : 'An agent'} asks you to use the browser: ${request}`;
  daemon.auth.broadcastCustomEvent({ type: 'browser.asked', sessionId: chat, text }, { adminOnly: true });
  push({ title: BROWSER_ASKS_TITLE, body: text, data: { kind: 'needs-input', sessionId: chat }, about: `browser:${sessionId}`, requiredAnyScopes: ['admin'] });
}

async function waitForUser(daemon: Daemon, sessionId: string, request: string, wait: () => Promise<string>): Promise<string> {
  const { engine, fleet, live, sink } = daemon;
  const setStatus = (from: 'running' | 'waiting_approval', status: 'running' | 'waiting_approval'): void => {
    const session = sink.getSession(sessionId);
    if (!session?.activeTurnId || session.status !== from) return;
    sink.commit([{ sessionId, event: { type: 'session.updated', session: { ...session, status, updatedAt: Date.now() } } }]);
  };
  const nodes = (): string[] => fleet.listNodes(false).filter((node) => node.sessionId === sessionId).map(({ id }) => id);
  setStatus('running', 'waiting_approval');
  for (const id of nodes()) fleet.setAttention(id, { reason: 'approval', detail: request });
  let isOver: (() => void) | undefined;
  try {
    return await engine.whileOthersWork(sessionId, () => {
      const answer = wait();
      // Only now does the browser say when it was asked, and by that the machines know it for the same request.
      isOver = live.assistantWork?.askInBrowser(sessionId, request);
      return answer;
    });
  } finally {
    if (!live.daemonStopped && !sink.isClosed()) {
      isOver?.();
      // Something else it does at the same time may wait for an answer to a card.
      if (!sink.listApprovals(true).some((card) => card.sessionId === sessionId)) {
        for (const id of nodes()) fleet.clearAttention(id);
        setStatus('waiting_approval', 'running');
      }
    }
  }
}

/** Undefined for a chat with the user: nothing waits for its reply, which tells them itself what they are asked. */
export function whileAskedInBrowser(
  daemon: Daemon, push: DaemonChannelBridge['dispatchScopedPush'], sessionId: string, request: string, wait: () => Promise<string>,
): Promise<string> | undefined {
  if (!daemon.worksByItself(sessionId) && daemon.clusterBridges?.jobStateOf(sessionId) !== 'open') return undefined;
  tellUser(daemon, push, sessionId, request);
  return waitForUser(daemon, sessionId, request, wait);
}
