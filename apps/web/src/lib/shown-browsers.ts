/** Whose browser is shown on this page, and which ones could be. */
import { createContext, useSyncExternalStore } from 'react';
import type { ChatsBrowser } from '@goodvibes/client-runtime/browsed-chats';
import { closeLook, hasTakenOver, shownBefore } from './page-looks.ts';

/** For what is drawn within a chat: the browsers of its agents. None where the user can't see them. */
export const BrowsersHere = createContext<readonly ChatsBrowser[]>([]);

let shown: ReadonlySet<string> = new Set(shownBefore);
const listeners = new Set<() => void>();

function show(next: ReadonlySet<string>): void {
  shown = next;
  for (const tell of listeners) tell();
}

/** Shows the browser of a chat beside it, or beside the chat that started its agent. */
export const showBrowser = (chat: string): void => show(new Set([...[...shown].filter((each) => each !== chat), chat]));
/** One that the user has taken over stays theirs, and the chat goes on saying so. */
export function hideBrowsers(chats: readonly string[]): void {
  for (const chat of chats) if (!hasTakenOver(chat)) closeLook(chat);
  show(new Set([...shown].filter((each) => !chats.includes(each))));
}

const subscribe = (tell: () => void): (() => void) => {
  listeners.add(tell);
  return () => { listeners.delete(tell); };
};

/** In the order in which they were opened. */
export const useShownBrowsers = (): ReadonlySet<string> => useSyncExternalStore(subscribe, () => shown, () => shown);
