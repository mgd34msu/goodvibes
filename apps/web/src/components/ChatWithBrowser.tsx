/** A chat, and beside it the pages that its agent has open in the browser. */
import { Suspense, useEffect, useMemo, useState, type ComponentProps } from 'react';
import { aboutBrowser, askedWithoutBrowser, browsersOf, isAskedInBrowser, pageWasOn, type ChatsBrowser } from '@goodvibes/client-runtime/browsed-chats';
import { usesBrowser, type BrowsedChat } from '@goodvibes/contracts/browser-view';
import { useClientStore, type ClientStore } from '../lib/client-store.ts';
import { lazy } from '../lib/lazy-part.ts';
import { useReadingByItself, useReadings } from '../lib/use-readings.ts';
import { mayDoEverything } from '../lib/rights.ts';
import { BrowserHere, hideBrowsers, showBrowser, useShownBrowsers } from '../lib/browser-panel-state.ts';
import { usePress } from '../lib/use-press-action.ts';
import { ChatView } from './ChatView.tsx';
import '../styles/chat-browser.css';

const BrowserView = lazy(() => import('./BrowserView.tsx').then((m) => ({ default: m.BrowserView })));

const NOBODY: readonly BrowsedChat[] = [];
const isSameList = (a: readonly ChatsBrowser[], b: readonly ChatsBrowser[]): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

type ChatProps = Omit<ComponentProps<typeof ChatView>, 'clientStore'> & { readonly clientStore: ClientStore };

/** Says above the chat that its agent has pages open, what it asks the user to do there, or that the user has the browser. */
function BrowserLines({ browsers, client, onNotify }: { readonly browsers: readonly ChatsBrowser[] } & Pick<ChatProps, 'client' | 'onNotify'>) {
  const { press, isBusy } = usePress(client, onNotify);
  const plain = browsers.filter((each) => aboutBrowser(each) === undefined);
  return (
    <div className="gv-browser-lines">
      {browsers.map((each) => {
        const { sessionId } = each;
        const about = aboutBrowser(each);
        return about && (
          <div key={sessionId} className="gv-row-between" role="status">
            <span>{about.text}</span>
            <span className="gv-row">
              {about.canShow && (
                <button type="button" className={`gv-btn ${about.isAsked ? 'gv-btn-accent' : ''}`} onClick={() => showBrowser(sessionId)}>
                  {about.isAsked ? 'Open the Browser' : 'Show'}
                </button>
              )}
              {about.canHandBack && (
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={isBusy}
                  onClick={() => press((asking) => asking.call('browser.view.handBack', { chat: sessionId }, { isRepeatable: true }))}
                >
                  Hand Back
                </button>
              )}
            </span>
          </div>
        );
      })}
      {plain.length > 0 && (
        <div className="gv-row-between">
          <span className="gv-muted">Browser</span>
          <span className="gv-row-wrap gv-browser-pages">
            {plain.map(({ sessionId, agent, title }) => (
              <button key={sessionId} type="button" className="gv-btn" title="Show the page" onClick={() => showBrowser(sessionId)}>
                <span className="gv-truncate">{agent === undefined ? '' : `${agent}: `}{title || 'Show the Page'}</span>
              </button>
            ))}
          </span>
        </div>
      )}
    </div>
  );
}

export function ChatWithBrowser(props: ChatProps) {
  const { client, clientStore, activeSession, onNotify } = props;
  const id = activeSession?.id;
  const [chats, setChats] = useState(NOBODY);
  const isConnected = useClientStore(clientStore, ({ connection }) => connection === 'connected');
  const changes = useClientStore(clientStore, ({ listChanges }) => listChanges?.browser);
  const seesPages = useClientStore(clientStore, ({ rights }) => mayDoEverything(rights));
  const { readings, read } = useReadings(client);
  useReadingByItself(client, isConnected && seesPages, changes, (why) => {
    void read<{ readonly chats: readonly BrowsedChat[] }>('chats', 'browser.view.chats', {}, (answer) => setChats(answer.chats), why);
  });
  // The module that brings it is switched off, and its pages are closed with it.
  const isOff = readings['chats']?.isOff === true || !seesPages;
  useEffect(() => { if (isOff) setChats(NOBODY); }, [isOff]);
  const browsers = useClientStore(clientStore, ({ sessions }) => browsersOf(chats, sessions, id), isSameList);
  const askedWithout = useClientStore(clientStore, ({ rights, messagesBySession }) => askedWithoutBrowser(rights, id === undefined ? undefined : messagesBySession[id]));

  const shown = useShownBrowsers();
  const own = browsers.find(({ sessionId }) => sessionId === id);
  const lastUse = useClientStore(clientStore, ({ messagesBySession }) => (own === undefined ? undefined
    : messagesBySession[own.sessionId]?.findLast(({ tools }) => tools?.some(({ toolName }) => usesBrowser(toolName)))?.id));
  const isAsked = own !== undefined && isAskedInBrowser(own);
  const isGone = own?.away && pageWasOn(own.away);
  const leadsThere = lastUse !== undefined && (isGone !== undefined || !shown.has(id ?? ''));
  const atStep = useMemo(() => (leadsThere ? { messageId: lastUse, isAsked, isGone } : undefined), [leadsThere, lastUse, isAsked, isGone]);
  // One that was opened stays when its last page is closed, as the agent may open another.
  const [known, setKnown] = useState<ReadonlyMap<string, { readonly under: string; readonly agent?: string | undefined }>>(new Map());
  useEffect(() => {
    if (id === undefined || browsers.length === 0) return;
    setKnown((before) => {
      const isKnown = browsers.every(({ sessionId, agent }) => before.get(sessionId)?.under === id && before.get(sessionId)?.agent === agent);
      return isKnown ? before : new Map([...before, ...browsers.map(({ sessionId, agent }) => [sessionId, { under: id, agent }] as const)]);
    });
  }, [browsers, id]);
  const opened = [...shown].filter((chat) => chat === id || known.get(chat)?.under === id);
  const open = opened.at(-1);
  const isOpen = open !== undefined && client !== null && seesPages;
  const others = isOpen ? browsers.filter(({ sessionId }) => sessionId !== open) : browsers;
  const inView = browsers.find(({ sessionId, away }) => sessionId === open && away);
  const away = useMemo(() => inView && aboutBrowser(inView), [inView]);

  return (
    <BrowserHere.Provider value={atStep}>
      <div className="gv-chat-browser" data-open={isOpen || undefined}>
        <div className="gv-chat-side">
          {askedWithout !== undefined && <div className="gv-browser-lines"><div role="status">{askedWithout}</div></div>}
          {others.length > 0 && <BrowserLines browsers={others} client={client} onNotify={onNotify} />}
          <ChatView {...props} />
        </div>
        {isOpen && (
          <Suspense fallback={null}>
            <BrowserView
              key={open}
              client={client}
              chat={open}
              name={open === id ? undefined : known.get(open)?.agent}
              away={away}
              onClose={() => hideBrowsers(opened)}
              onNotify={onNotify}
            />
          </Suspense>
        )}
      </div>
    </BrowserHere.Provider>
  );
}
