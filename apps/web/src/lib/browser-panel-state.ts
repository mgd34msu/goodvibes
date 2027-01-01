/** Whose browser is shown on this page, and where a chat leads to it. */
import { createContext, useSyncExternalStore } from 'react';
import { closeLook, hasTakenOver, shownBefore } from './browser-view-state.ts';

export interface BrowserAtStep {
  /** The last reply that used the browser. */
  readonly messageId: string;
  /** The agent asks the user to go on there. */
  readonly isAsked: boolean;
  /** What is said instead when the page is on a computer that can't be reached. */
  readonly isGone?: string | undefined;
}

/** For what is drawn within a chat, while its agent has a page open that the user can be shown. */
export const BrowserHere = createContext<BrowserAtStep | undefined>(undefined);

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
