/** The list of sessions. Those whose messages hold the typed words come page by page, while the list is scrolled. */
import { foundText, listedChats, placeChat, searchChats, searchProblem, whyNotDone, type ClientRuntimeState } from '@goodvibes/client-runtime';
import { unrefTimer, type FoundChat, type SessionRecord } from '@goodvibes/contracts';
import { opensHere, type Reach } from '../restricted-connection.ts';
import { CHAT_SCREENS, filterSessionModalEntries, type ChatScreen, type SessionModalEntry } from './modals.ts';
import { failure } from './modals/notice.ts';
import type { ActiveWorkspaceModal, TuiSessionActions, TuiSessionState } from './tui-state.ts';

const PAGE = 50;
const TYPING_PAUSE_MS = 150;

export type SessionsModal = Extract<ActiveWorkspaceModal, { kind: 'sessions' }>;
type Shown = Pick<SessionsModal, 'sessions' | 'query' | 'found' | 'isArchive' | 'screens'>;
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

type Known = Pick<ClientRuntimeState, 'sessions' | 'assistantProject' | 'loadedSessions' | 'olderMessagesBySession' | 'messagesBySession' | 'modulesOff' | 'rights'>;

export function sessionEntries(known: Omit<Known, 'modulesOff' | 'rights'>): SessionModalEntry[] {
  const { loadedSessions, olderMessagesBySession, messagesBySession } = known;
  const sessions = listedChats(known);
  const ids = new Set(sessions.map(({ id }) => id));
  /** What each chat was forked from. An agent is no branch of the chat that started it. */
  const forkedFrom = ({ agent, parentSessionId }: SessionRecord): string | undefined => (agent ? undefined : parentSessionId);
  const parents = new Set(sessions.map(forkedFrom));
  return sessions.map((s) => ({
    id: s.id,
    title: s.title,
    driverId: s.driverId,
    model: s.model,
    status: s.status,
    branchName: s.branchName,
    pinned: s.pinned,
    archived: s.archived,
    hasBranches: parents.has(s.id) || ids.has(forkedFrom(s) ?? ''),
    // Known once it was loaded
    messageCount: loadedSessions?.[s.id] ? (olderMessagesBySession?.[s.id] ?? 0) + (messagesBySession[s.id] ?? []).length : undefined,
    updatedAt: s.updatedAt,
  }));
}

/** The screens about chats that open on this connection. */
export const chatScreens = (reach: Reach, isOverSsh: boolean): readonly ChatScreen[] =>
  CHAT_SCREENS.filter((kind) => opensHere(reach, isOverSsh, kind));

/** Shows in the open list what was made, renamed, moved up or deleted since. The selection stays on its session. */
export function followSessions(tui: Pick<TuiSessionState, 'activeWorkspaceModal' | 'deps'>, now: Known, before: Known): void {
  const wm = tui.activeWorkspaceModal;
  if (wm?.kind === 'sessions' && (now.sessions !== before.sessions || now.rights !== before.rights || now.modulesOff !== before.modulesOff)) showNow(tui, wm, now);
}

function showNow(tui: Pick<TuiSessionState, 'deps'>, wm: SessionsModal, now: Known): void {
  const selected = rowId(listRows(wm)[wm.selectedIndex]);
  wm.sessions = sessionEntries(now);
  wm.screens = chatScreens(now, tui.deps.sshActive === true);
  const rows = listRows(wm);
  const at = rows.findIndex((row) => rowId(row) === selected);
  wm.selectedIndex = at >= 0 ? at : Math.max(0, Math.min(wm.selectedIndex, rows.length - 1));
}

/** Goes back to the list from the page of a chat. */
export function showListAgain(tui: TuiSessionState, actions: Actions, wm: SessionsModal): void {
  showNow(tui, wm, tui.client.getState());
  tui.activeWorkspaceModal = wm;
  // Its search was ended when the page came up.
  if (wm.query.trim()) {
    wm.found = undefined;
    searchMessages(tui, actions, wm);
  }
  actions.renderNow();
}

export type ListRow = SessionModalEntry | ChatScreen;

const rowId = (row: ListRow | undefined): string | undefined => (typeof row === 'string' ? row : row?.id);

/** The rows above the chats, each of which leads to another screen. They are there as long as nothing is searched for. */
export const screenRows = ({ query, screens }: Pick<Shown, 'query' | 'screens'>): readonly ChatScreen[] => (query.trim() === '' ? screens : []);

/** What can be chosen in the list. */
export const listRows = (wm: Shown): readonly ListRow[] => [...screenRows(wm), ...shownSessions(wm)];

/** Which row is selected at first: the open chat, or with a search what fits best. */
export function firstRow(wm: Shown, { activeSessionId, assistant }: Pick<TuiSessionState, 'activeSessionId' | 'assistant'>): number {
  if (wm.query.trim() !== '') return 0;
  const open = assistant.chatId === activeSessionId ? 'assistant' : activeSessionId;
  const at = listRows(wm).findIndex((row) => rowId(row) === open);
  return at >= 0 ? at : wm.screens.length;
}

/** How many archived chats there are, as long as the list can show them instead of the others. */
export const archivedToShow = ({ sessions, query, isArchive }: Shown): number | undefined => {
  const count = query.trim() === '' ? sessions.filter(({ archived }) => archived).length : 0;
  return count > 0 || (isArchive && query.trim() === '') ? count : undefined;
};

/** Goes from the chats to the archived ones and back. */
export function showArchive(tui: Pick<TuiSessionState, 'activeSessionId' | 'assistant'>, actions: Actions, wm: SessionsModal, isArchive: boolean): void {
  if (archivedToShow(wm) === undefined) return;
  wm.isArchive = isArchive;
  wm.selectedIndex = firstRow(wm, tui);
  actions.renderNow();
}

/** Pins or archives the selected chat, or takes that back. The list shows it as soon as the service tells of it. */
export function togglePlace(tui: TuiSessionState, actions: Pick<TuiSessionActions, 'setTransientStatus'>, wm: SessionsModal, place: 'pinned' | 'archived'): void {
  const row = listRows(wm)[wm.selectedIndex];
  if (!row || typeof row === 'string') return;
  void placeChat((method, params) => tui.client.call(method, params), row.id, { [place]: !row[place] }).catch((err: unknown) => {
    if (!tui.closed) actions.setTransientStatus(whyNotDone('The chat was not changed', err));
  });
}

/** The pinned chats and then the others, or the archived ones. A search looks through all: what the words are in, and behind it what has them in its messages. */
export function shownSessions({ sessions, query, found, isArchive = false }: Shown): SessionModalEntry[] {
  if (query.trim() === '') {
    return sessions
      .filter(({ archived = false }) => archived === isArchive)
      .sort((a, b) => Number(b.pinned ?? false) - Number(a.pinned ?? false));
  }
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

/** Whether nothing is known of the messages, because the search ended without an answer. */
export const isNotSearched = ({ found }: Shown): boolean => found?.problem !== undefined && found.read === 0;

/** What stands beside the search: how many there are, or that it still runs or failed. */
export function sessionsCount(wm: Shown): string {
  if (wm.found?.problem) return wm.found.problem;
  if (isSearching(wm)) return 'Searching…';
  const count = shownSessions(wm).length;
  const more = wm.found ? wm.found.total - wm.found.read : 0;
  return more > 0 ? `${count} of ${count + more} chats` : `${count} ${count === 1 ? 'chat' : 'chats'}`;
}

function readPage(tui: TuiSessionState, actions: Actions, wm: SessionsModal, found: FoundInMessages): void {
  const { client, hostGen } = tui;
  found.isReading = true;
  found.problem = undefined;
  tui.chatSearch = found;
  void searchChats(client, found.query, { offset: found.read, limit: PAGE, signal: found.ending.signal }).then(({ chats, total }) => {
    const known = new Set(found.chats.map(({ sessionId }) => sessionId));
    found.chats = [...found.chats, ...chats.filter(({ sessionId }) => !known.has(sessionId))];
    found.read += chats.length;
    found.total = chats.length > 0 ? total : found.read;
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

/** Reads the next page once the selection is near the end of what is there, and the first one again when it could not be read. */
export function readMoreFound(tui: TuiSessionState, actions: Actions, wm: SessionsModal): void {
  const { found } = wm;
  if (!found || found.isReading || (found.read >= found.total && !isNotSearched(wm))) return;
  if (wm.selectedIndex >= shownSessions(wm).length - PAGE / 2) readPage(tui, actions, wm, found);
}
