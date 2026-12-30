/** Where the assistant is reached: above the chats, at the top of a phone, and in the head of its chat and its list. */
import { Suspense } from 'react';
import { ListTodo, MessageSquare, Pause, Play, SlidersHorizontal } from 'lucide-react';
import { assistantLine, placeLine } from '@goodvibes/client-runtime';
import type { AssistantState, SessionRecord } from '@goodvibes/contracts';
import { useAssistant, type AssistantHere } from '../lib/assistant-here.ts';
import { useActiveClientStore, useClientStore, type ClientStore } from '../lib/client-store.ts';
import { lazy } from '../lib/lazy-part.ts';
import { AssistantFace, type FaceMood } from './AssistantFace.tsx';

const AssistantCall = lazy(() => import('./AssistantCall.tsx').then((m) => ({ default: m.AssistantCall })));

const isAtWork = (session: SessionRecord | undefined): boolean => session?.status === 'running' || session?.status === 'waiting_approval';

/** Its chat, as far as this window knows it. */
const useItsChat = (store: ClientStore, state: AssistantState | undefined): SessionRecord | undefined =>
  useClientStore(store, ({ sessions }) => state?.chat && sessions.find(({ id }) => id === state.chat?.sessionId));

const moodOf = (state: AssistantState | undefined, isAnswering: boolean): FaceMood =>
  ((state?.needsYou ?? 0) > 0 ? 'needsYou' : isAnswering || (state?.doing.length ?? 0) > 0 ? 'work' : undefined);

const Unread = ({ count, needsUser = false }: { readonly count: number; readonly needsUser?: boolean }) => (count > 0
  ? <span className={`gv-assistant-unread ${needsUser ? 'needs-you' : ''}`} aria-hidden="true">{count > 99 ? '99+' : count}</span>
  : null);

/** For who hears the page read out. */
const placeLabel = (name: string, line: string, unread: number): string =>
  [name, unread > 0 ? `${unread} unread ${unread === 1 ? 'message' : 'messages'}` : '', line].filter(Boolean).join(', ');

type Where = 'sidebar' | 'rail' | 'top';

function Place({ here, store, where, isActive }: { readonly here: AssistantHere; readonly store: ClientStore; readonly where: Where; readonly isActive: boolean }) {
  const { state, name, look, picture, reading, begins } = here;
  const isAnswering = isAtWork(useItsChat(store, state));
  const line = placeLine(state, isAnswering);
  const text = state ? line.text : begins ? 'Set it up' : reading?.isOff ? 'Switched off' : reading?.problem ? 'It could not be loaded' : '';
  const unread = state?.unread ?? 0;
  const mood = moodOf(state, isAnswering);
  const about = { type: 'button', 'aria-label': placeLabel(name, text, unread), 'aria-current': isActive ? 'page' : undefined, onClick: here.open } as const;
  if (where !== 'sidebar') {
    if (where === 'top' && !state?.chat) return null;
    return (
      <button {...about} title={name} className={`${where === 'rail' ? 'gv-nav-item' : 'gv-icon-btn'} gv-assistant-button ${isActive ? 'active' : ''}`}>
        {/* The count stands where the mark for this is, so it takes its color */}
        <AssistantFace look={look} picture={picture} size={where === 'rail' ? 24 : 26} mood={unread > 0 && mood === 'needsYou' ? undefined : mood} />
        <Unread count={unread} needsUser={mood === 'needsYou'} />
      </button>
    );
  }
  return (
    <button {...about} className={`gv-assistant-place ${isActive ? 'active' : ''}`}>
      <AssistantFace look={look} picture={picture} size={34} mood={mood} />
      <span className="gv-assistant-texts">
        <span className="gv-assistant-name gv-truncate">{name}</span>
        {text && <span className={`gv-assistant-last gv-truncate ${line.needsUser ? 'needs-you' : ''}`}>{text}</span>}
      </span>
      <Unread count={unread} />
    </button>
  );
}

/** Its place above the chats, also on the narrow sidebar. */
export function AssistantPlace({ where, isActive }: { readonly where: 'sidebar' | 'rail'; readonly isActive: boolean }) {
  const here = useAssistant();
  const store = useActiveClientStore();
  if (!here || !store) return where === 'sidebar' ? <div className="gv-assistant-room" /> : null;
  return <Place here={here} store={store} where={where} isActive={isActive} />;
}

function Head({ here, store }: { readonly here: AssistantHere; readonly store: ClientStore }) {
  const { state, name, look, picture } = here;
  const isAnswering = isAtWork(useItsChat(store, state));
  const line = state?.chat ? assistantLine(state, isAnswering) : '';
  return (
    <button type="button" className="gv-assistant-who" title={state?.chat ? `Customize ${name}` : name} disabled={!state?.chat} onClick={here.openSettings}>
      <AssistantFace look={look} picture={picture} size={30} mood={moodOf(state, isAnswering)} />
      <span className="gv-assistant-texts">
        <span className="gv-assistant-name gv-truncate">{name}</span>
        {line && <span className="gv-assistant-last gv-truncate">{line}</span>}
      </span>
    </button>
  );
}

/**
 * What of it stands in the bar at the top: in its chat and on its list who it is and what it does right now, in the place
 * of the title, and its tools. Elsewhere, on a phone, the way there.
 */
export function AssistantInBar({ shows, isListOpen = false }: { readonly shows: 'who' | 'tools' | 'place'; readonly isListOpen?: boolean }) {
  const here = useAssistant();
  const store = useActiveClientStore();
  if (!here || !store) return null;
  if (shows === 'who') return <Head here={here} store={store} />;
  if (shows === 'tools') return <Tools here={here} isListOpen={isListOpen} />;
  return <Place here={here} store={store} where="top" isActive={false} />;
}

/** The call with it, its list, its settings and the pause. */
function Tools({ here, isListOpen }: { readonly here: AssistantHere; readonly isListOpen: boolean }) {
  const { state } = here;
  if (!state?.chat) return null;
  const { isPaused, name } = state.settings;
  const list = state.open > 0 ? `List of ${name} (${state.open})` : `List of ${name}`;
  return (
    <>
      <Suspense fallback={null}><AssistantCall here={here} /></Suspense>
      <button
        type="button"
        className="gv-icon-btn"
        title={isListOpen ? 'Back to the chat' : list}
        aria-label={isListOpen ? 'Back to the chat' : list}
        onClick={isListOpen ? here.open : here.openList}
      >
        {isListOpen ? <MessageSquare size={16} /> : <ListTodo size={16} />}
      </button>
      <button
        type="button"
        className="gv-icon-btn"
        title={isPaused ? 'Let it work by itself again' : 'Pause: then it only answers'}
        aria-label={isPaused ? 'Let it work by itself again' : 'Pause'}
        onClick={() => here.change({ isPaused: !isPaused })}
      >
        {isPaused ? <Play size={16} /> : <Pause size={16} />}
      </button>
      <button type="button" className="gv-icon-btn gv-topbar-secondary" title={`Customize ${name}`} aria-label={`Customize ${name}`} onClick={here.openSettings}>
        <SlidersHorizontal size={16} />
      </button>
    </>
  );
}
