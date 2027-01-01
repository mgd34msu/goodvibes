/** The pages that an agent has open in the browser, live. The user can take the browser over, use a page as if it were here, and hand it back. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type FormEvent, type RefObject } from 'react';
import { ArrowLeft, ArrowRight, ClipboardPaste, Keyboard, Maximize2, Minimize2, RotateCw, X } from 'lucide-react';
import { isUnknownMethod, refusalOf, whyNotDone, type GoodVibesClient } from '@goodvibes/client-runtime';
import { theAgent, type AboutBrowser } from '@goodvibes/client-runtime/browsed-chats';
import type { BrowserAct, BrowserState } from '@goodvibes/contracts/browser-view';
import { safeCopyText } from '../lib/copy-text.ts';
import { useIsServiceAway } from '../lib/lazy-part.ts';
import { closeLook, lookAt } from '../lib/browser-view-state.ts';
import { useHoldPage } from '../lib/page-state.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpRequiredError } from '../lib/step-up-rpc.ts';
import { useTouch } from '../lib/touch-keyboard.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { usePress } from '../lib/use-press-action.ts';
import { AS_TYPED } from './FormField.tsx';
import { BrowserDownloads } from './BrowserDownloads.tsx';
import { BrowserQuestions } from './BrowserQuestions.tsx';
import { BrowserStage } from './BrowserStage.tsx';
import '../styles/browser.css';

const CONTROL_GONE = 'You don\'t have the browser any more, so nothing was done. Take over once more to go on.';
/** The chat and the browser both need so much to stand beside each other. */
const ROOM_FOR_BOTH_PX = 760;

/** What of the window the keyboard of a phone leaves free. */
function useSeen(): CSSProperties | undefined {
  const [seen, setSeen] = useState<{ readonly top: number; readonly height: number }>();
  useEffect(() => {
    const { visualViewport } = window;
    if (!visualViewport) return undefined;
    const look = (): void => {
      const { offsetTop, height, scale } = visualViewport;
      // It is made larger with two fingers, which leaves the layout as it is.
      if (scale > 1.01) return;
      setSeen((last) => (last && last.top === offsetTop && last.height === height ? last : { top: offsetTop, height }));
    };
    look();
    visualViewport.addEventListener('resize', look);
    visualViewport.addEventListener('scroll', look);
    return () => {
      visualViewport.removeEventListener('resize', look);
      visualViewport.removeEventListener('scroll', look);
    };
  }, []);
  return seen && ({ '--gv-seen-top': `${seen.top}px`, '--gv-seen-height': `${seen.height}px` } as CSSProperties);
}

/** Whether what is around it is too narrow for the chat and the browser beside each other. */
function useIsTight(box: RefObject<HTMLElement | null>): boolean {
  const [isTight, setTight] = useState(false);
  useLayoutEffect(() => {
    const around = box.current?.parentElement;
    if (!around) return undefined;
    const look = (): void => setTight(around.clientWidth < ROOM_FOR_BOTH_PX);
    look();
    const sizes = new ResizeObserver(look);
    sizes.observe(around);
    return () => sizes.disconnect();
  }, [box]);
  return isTight;
}

function Address({ state, isUsed, onGo }: { readonly state: BrowserState | undefined; readonly isUsed: boolean; readonly onGo: (address: string) => void }) {
  const url = state?.tabs.find(({ pageId }) => pageId === state.pageId)?.url ?? '';
  const [typed, setTyped] = useState<string>();
  useEffect(() => setTyped(undefined), [url]);
  const go = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const address = (typed ?? url).trim();
    if (!isUsed || !address) return;
    onGo(address);
    event.currentTarget.querySelector('input')?.blur();
  };
  return (
    <form className="gv-browser-address" onSubmit={go}>
      <input
        {...AS_TYPED}
        className="gv-input"
        aria-label="Address"
        autoComplete="off"
        inputMode="url"
        enterKeyHint="go"
        value={typed ?? url}
        readOnly={!isUsed}
        // In Safari and the desktop app the click would put the cursor where it was pressed, and what is typed into the old address.
        onMouseDown={(event) => {
          if (!isUsed || document.activeElement === event.currentTarget) return;
          event.preventDefault();
          event.currentTarget.focus();
        }}
        onFocus={(event) => { if (isUsed) event.currentTarget.select(); }}
        onChange={(event) => setTyped(event.target.value)}
        onBlur={() => setTyped(undefined)}
      />
    </form>
  );
}

export function BrowserView({ client, chat, name, away, first, isAlone = false, onClose, onNotify }: {
  readonly client: GoodVibesClient;
  /** The chat whose agent has the pages open. Missing for the pages that no chat has opened. */
  readonly chat: string | undefined;
  /** What the agent is called that has the browser, where it isn't the one of the chat beside it. */
  readonly name?: string | undefined;
  /** What is said of the pages while they are on a computer that can't be reached. */
  readonly away?: AboutBrowser | undefined;
  /** The tab that is shown first. Without one it is that of the agent. */
  readonly first?: string | undefined;
  /** Nothing stands beside it. */
  readonly isAlone?: boolean | undefined;
  readonly onClose: () => void;
  readonly onNotify: Notify;
}) {
  const look = lookAt(client, chat);
  const state = useSyncExternalStore(look.subscribe, () => look.state);
  const problem = useSyncExternalStore(look.subscribe, () => look.problem);
  const isAway = useIsServiceAway();
  const isTouch = useTouch();
  const box = useRef<HTMLElement>(null);
  const typing = useRef<HTMLTextAreaElement>(null);
  const [isLarge, setLarge] = useState(isAlone);
  const [isWriting, setWriting] = useState(false);
  const [pastes, setPastes] = useState(false);
  const { press, isBusy } = usePress(client, onNotify);
  const seen = useSeen();
  const isTight = useIsTight(box);
  const isUsed = !away && state?.control.who === 'here';
  /** Nothing can be done in a page on a computer that can't be reached. */
  const onStage = useMemo(() => (state && away ? { ...state, control: { who: 'agent' as const }, field: undefined } : state), [state, away]);
  // A new version of GoodVibes waits until the user is done with the page.
  useHoldPage(() => look.isInControl && !away);

  useEffect(() => { if (first !== undefined) look.choose(first); }, [look, first]);
  useEffect(() => {
    look.onCopied = (text) => {
      void safeCopyText(text).then((isCopied) => {
        if (!isCopied) onNotify("The browser doesn't let this page copy, so what you copied is not on your clipboard.", 'error');
      });
    };
    look.onFailed = (err) => {
      const isOver = refusalOf(err) === 'NOT_IN_CONTROL' || isStepUpRequiredError(err);
      onNotify(isOver ? CONTROL_GONE : whyNotDone('That was not done in the page', err), isOver ? 'info' : 'error');
    };
    return () => {
      look.onCopied = undefined;
      look.onFailed = undefined;
    };
  }, [look, onNotify]);
  useEffect(() => { if (!isUsed) setPastes(false); }, [isUsed]);

  const close = (): void => {
    closeLook(chat);
    onClose();
  };
  /** Without the browser taken over, a device away from home is asked for the passkey, as with everything else it does. */
  const goes = (act: BrowserAct): void => {
    if (isUsed) look.act(act);
    else press((asking) => look.actOnce(asking, act));
  };
  const paste = async (): Promise<void> => {
    const text = await navigator.clipboard?.readText?.().catch(() => undefined);
    if (text) look.act({ kind: 'paste', text });
    else setPastes(true);
  };
  /** On a phone that would bring up its keyboard. */
  const write = (): void => { if (!isTouch) typing.current?.focus({ preventScroll: true }); };

  const { control, tabs = [], pageId, asks, isLoading, isWithoutPicture } = state ?? {};
  const who = theAgent(name);
  const said = away ? away.text
    : isUsed ? (control?.isAgentWaiting ? `You have the browser. ${who} waits until you hand it back.` : 'You have the browser.')
    : control?.who === 'elsewhere' ? 'You have the browser in another window.'
      : asks !== undefined ? `${who} asks you: ${asks}`
        : chat === undefined && !tabs.some(({ isAgents }) => isAgents) ? 'No agent uses this page right now.' : `${who} has the browser.`;
  const empty = isAway ? 'GoodVibes can\'t be reached at the moment. The page comes back by itself once it can.'
    : isUnknownMethod(problem) ? 'The browser that GoodVibes opens pages in is switched off.'
    : away ? undefined
    : problem !== undefined ? whyNotDone('The page can\'t be shown right now', problem)
      : state === undefined ? undefined
        : tabs.length === 0 ? 'No page is open any more.'
          : isWithoutPicture ? 'This page was read without a browser, so there is no picture of it.' : undefined;
  const isShown = !away && tabs.length > 0 && isWithoutPicture !== true;
  const canMove = !away && !isBusy;

  return (
    <section
      ref={box}
      className="gv-browser"
      aria-label="Browser"
      data-large={isLarge || undefined}
      data-tight={isTight || undefined}
      data-writing={(isTouch && isWriting) || undefined}
      style={seen}
      onFocus={(event) => setWriting(event.target === typing.current)}
      onBlur={(event) => { if (event.target === typing.current) setWriting(false); }}
    >
      <div className="gv-browser-bar">
        <button type="button" className="gv-icon-btn" title="Back" aria-label="Back" disabled={!state?.canGoBack || !canMove} onClick={() => goes({ kind: 'back' })}><ArrowLeft size={15} /></button>
        <button type="button" className="gv-icon-btn" title="Forward" aria-label="Forward" disabled={!state?.canGoForward || !canMove} onClick={() => goes({ kind: 'forward' })}><ArrowRight size={15} /></button>
        <button
          type="button"
          className="gv-icon-btn"
          title={isLoading ? 'Stop loading' : 'Load again'}
          aria-label={isLoading ? 'Stop loading' : 'Load again'}
          disabled={!isShown || isBusy}
          onClick={() => goes({ kind: isLoading ? 'stop' : 'reload' })}
        >
          {isLoading ? <X size={15} /> : <RotateCw size={14} />}
        </button>
        <Address state={state} isUsed={isUsed} onGo={(address) => look.act({ kind: 'go', address })} />
        {!isAlone && (
          <button
            type="button"
            className="gv-icon-btn gv-browser-enlarge"
            title={isLarge ? 'Make smaller' : 'Make larger'}
            aria-label={isLarge ? 'Make smaller' : 'Make larger'}
            onClick={() => setLarge(!isLarge)}
          >
            {isLarge ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
        )}
        <button
          type="button"
          className="gv-icon-btn"
          title={isUsed ? `Close. ${chat === undefined ? 'Agents can use the page' : 'The agent has the browser'} again then` : 'Close'}
          aria-label="Close the browser view"
          onClick={close}
        >
          <X size={16} />
        </button>
      </div>
      {tabs.length > 1 && (
        <div className="gv-tabs gv-browser-tabs" role="tablist" aria-label="Pages">
          {tabs.map((tab) => (
            <span key={tab.pageId} className="gv-browser-tab">
              <button
                type="button"
                role="tab"
                aria-selected={tab.pageId === pageId}
                className={`gv-tab ${tab.pageId === pageId ? 'active' : ''}`}
                title={tab.isAgents ? `${tab.title || tab.url}\n${who} is at this page.` : tab.title || tab.url}
                onClick={() => look.choose(tab.pageId)}
              >
                {tab.title || tab.url}
              </button>
              {isUsed && (
                <button type="button" className="gv-icon-btn" aria-label={`Close ${tab.title || tab.url}`} onClick={() => look.act({ kind: 'closeTab', pageId: tab.pageId })}>
                  <X size={12} />
                </button>
              )}
            </span>
          ))}
        </div>
      )}
      {(isShown || away) && (
        <div className="gv-browser-who">
          <span role="status">{said}</span>
          <span className="gv-row">
            {!isUsed && !away && (
              <button type="button" className={`gv-btn ${control?.who === 'agent' ? 'gv-btn-accent' : ''}`} disabled={isBusy} onClick={() => press((asking) => look.takeOver(asking))}>
                {control?.who === 'elsewhere' ? 'Use It Here Too' : 'Take Over'}
              </button>
            )}
            {(away ? away.canHandBack : control?.who !== 'agent') && (
              <button type="button" className="gv-btn gv-btn-accent" disabled={isBusy} onClick={() => press((asking) => look.handBack(asking))}>Hand Back</button>
            )}
          </span>
        </div>
      )}
      {isShown && state?.notes && (
        <div className="gv-browser-who">
          <div role="status">{state.notes.map((note) => <div key={note}>{note}</div>)}</div>
        </div>
      )}
      {!away && state?.downloads && <BrowserDownloads client={client} chat={chat} downloads={state.downloads} isOnlyLast onNotify={onNotify} />}
      <BrowserStage look={look} state={onStage} typing={typing}>
        {(placed) => (away ? <div className="gv-browser-over" data-over /> : (
          <>
            <BrowserQuestions look={look} placed={placed} onAnswered={write} onError={(err) => onNotify(errMsg(err), 'error')} />
            {empty !== undefined && !state?.box && !state?.files && <div className="gv-browser-over" data-over><p className="gv-browser-card">{empty}</p></div>}
          </>
        ))}
      </BrowserStage>
      {isUsed && isTouch && !pastes && (
        <div className="gv-browser-hands">
          {/* A press here leaves the keyboard as it is */}
          <button
            type="button"
            className="gv-btn"
            onPointerDown={(event) => event.preventDefault()}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => { if (isWriting) typing.current?.blur(); else typing.current?.focus({ preventScroll: true }); }}
          >
            <Keyboard size={14} /> {isWriting ? 'Hide Keyboard' : 'Keyboard'}
          </button>
          <button
            type="button"
            className="gv-btn"
            onPointerDown={(event) => event.preventDefault()}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => void paste()}
          >
            <ClipboardPaste size={14} /> Paste
          </button>
        </div>
      )}
      {pastes && (
        <form
          className="gv-browser-paste"
          onSubmit={(event) => {
            event.preventDefault();
            const text = new FormData(event.currentTarget).get('text');
            if (typeof text === 'string' && text) look.act({ kind: 'paste', text });
            setPastes(false);
          }}
        >
          <textarea {...AS_TYPED} autoFocus className="gv-input" name="text" rows={1} data-kept aria-label="Text for the page" placeholder="Paste it here" />
          <button type="submit" className="gv-btn gv-btn-accent">Paste</button>
          <button type="button" className="gv-btn" onClick={() => setPastes(false)}>Cancel</button>
        </form>
      )}
    </section>
  );
}
