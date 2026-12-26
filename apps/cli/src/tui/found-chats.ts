/** The chats in the list of sessions whose messages hold the typed words. They come page by page, while the list is scrolled. */
import { foundText, searchChats, searchProblem } from '@goodvibes/client-runtime';
import { unrefTimer, type FoundChat } from '@goodvibes/contracts';
import { filterSessionModalEntries, type SessionModalEntry } from './modals.ts';
import { failure } from './modals/notice.ts';
import type { ActiveWorkspaceModal, TuiSessionActions, TuiSessionState } from './tui-state.ts';

const PAGE = 50;
const TYPING_PAUSE_MS = 150;

export type SessionsModal = Extract<ActiveWorkspaceModal, { kind: 'sessions' }>;
type Shown = Pick<SessionsModal, 'sessions' | 'query' | 'found'>;
type Actions = Pick<TuiSessionActions, 'renderNow'>;

export interface FoundInMessages {
  readonly query: string;
  chats: readonly FoundChat[];
  /** How many the service has given of all of them. */
  read: number;
  total: number;
  isReading: boolean;
  problem?: string | undefined;
  readonly ending: AbortController;
}

/** The sessions whose title, model or branch fits, and behind them the ones whose messages do. */
export function shownSessions({ sessions, query, found }: Shown): SessionModalEntry[] {
  const named = filterSessionModalEntries(sessions, query);
  if (!found) return named;
  const chats = new Map(found.chats.map((chat) => [chat.sessionId, chat]));
  const withText = (entry: SessionModalEntry): SessionModalEntry => {
    const chat = chats.get(entry.id);
    return chat && chat.hits > 0 ? { ...entry, matches: foundText(chat), excerpt: chat.excerpt } : entry;
  };
  const known = new Map(sessions.map((entry) => [entry.id, entry]));
  const isNamed = new Set(named.map(({ id }) => id));
  return [
    ...named.map(withText),
    ...found.chats.flatMap(({ sessionId }) => {
      const entry = isNamed.has(sessionId) ? undefined : known.get(sessionId);
      return entry ? [withText(entry)] : [];
    }),
  ];
}

/** Whether the first chats of the search are still to come. */
export const isSearching = ({ found }: Shown): boolean => found !== undefined && found.isReading && found.read === 0;

/** What stands beside the search: how many there are, or that it still runs or failed. */
export function sessionsCount(wm: Shown): string {
  if (wm.found?.problem) return wm.found.problem;
  if (isSearching(wm)) return 'Searching…';
  const count = shownSessions(wm).length;
  const more = wm.found ? wm.found.total - wm.found.read : 0;
  return more > 0 ? `${count} of ${count + more} sessions` : `${count} sessions`;
}

function readPage(tui: TuiSessionState, actions: Actions, wm: SessionsModal, found: FoundInMessages): void {
  const { client, hostGen } = tui;
  found.isReading = true;
  tui.chatSearch = found;
  void searchChats(client, found.query, { offset: found.read, limit: PAGE, signal: found.ending.signal }).then(({ chats, total }) => {
    const known = new Set(found.chats.map(({ sessionId }) => sessionId));
    found.chats = [...found.chats, ...chats.filter(({ sessionId }) => !known.has(sessionId))];
    found.read += chats.length;
    found.total = chats.length > 0 ? total : found.read;
    found.problem = undefined;
  }).catch((err: unknown) => {
    found.problem = failure(searchProblem(err));
  }).finally(() => {
    found.isReading = false;
    if (!tui.closed && tui.hostGen === hostGen && tui.activeWorkspaceModal === wm && wm.found === found) actions.renderNow();
  });
}

/** After the words were changed: looks for them in the messages, once nothing was typed for a moment. */
export function searchMessages(tui: TuiSessionState, actions: Actions, wm: SessionsModal): void {
  const query = wm.query.trim();
  if (query === wm.found?.query) return;
  const found: FoundInMessages | undefined = query
    ? { query, chats: [], read: 0, total: 0, isReading: true, ending: new AbortController() }
    : undefined;
  wm.found = found;
  if (!found) return;
  unrefTimer(setTimeout(() => {
    if (!tui.closed && tui.activeWorkspaceModal === wm && wm.found === found) readPage(tui, actions, wm, found);
  }, TYPING_PAUSE_MS));
}

/** Once the list was closed or its words were changed, the service needn't go on with the search. */
export function endLeftSearch(tui: Pick<TuiSessionState, 'chatSearch' | 'activeWorkspaceModal'>): void {
  const { chatSearch, activeWorkspaceModal: wm } = tui;
  if (!chatSearch || (wm?.kind === 'sessions' && wm.found === chatSearch)) return;
  chatSearch.ending.abort();
  tui.chatSearch = undefined;
}

/** Reads the next page once the selection is near the end of what is there. */
export function readMoreFound(tui: TuiSessionState, actions: Actions, wm: SessionsModal): void {
  const { found } = wm;
  if (!found || found.isReading || found.read >= found.total) return;
  if (wm.selectedIndex >= shownSessions(wm).length - PAGE / 2) readPage(tui, actions, wm, found);
}
