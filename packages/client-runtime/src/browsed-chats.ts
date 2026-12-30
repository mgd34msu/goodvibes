/** Which pages of the browser belong to a chat, and what the apps say of them. */
import type { BrowsedChat } from '@goodvibes/contracts/browser-view';
import type { SessionRecord } from '@goodvibes/contracts';

export interface ChatsBrowser extends BrowsedChat {
  /** What the agent is called, when it isn't the one of the chat itself but one that this has started. */
  readonly agent?: string | undefined;
}

const NONE: readonly ChatsBrowser[] = [];

/** Of all chats with open pages, the one with the ID and those of the agents that work for it. */
export function browsersOf(chats: readonly BrowsedChat[], sessions: readonly SessionRecord[], id: string | undefined): readonly ChatsBrowser[] {
  if (id === undefined || chats.length === 0) return NONE;
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const startedBy = (session: SessionRecord | undefined): string | undefined => (session?.agent ? session.parentSessionId : undefined);
  const mine = chats.flatMap((chat): readonly ChatsBrowser[] => {
    if (chat.sessionId === id) return [chat];
    const agent = byId.get(chat.sessionId);
    const seen = new Set<string>();
    for (let at = startedBy(agent); at !== undefined && !seen.has(at); at = startedBy(byId.get(at))) {
      if (at === id) return [{ ...chat, agent: agent?.title }];
      seen.add(at);
    }
    return [];
  });
  return mine.length > 0 ? mine : NONE;
}

/** The agent can't go on without the user, who isn't there yet. */
export const isAskedInBrowser = ({ asks, takenOverAt }: BrowsedChat): boolean => asks !== undefined && takenOverAt === undefined;

/** Who has the browser, at the beginning of a sentence. */
export const theAgent = (agent: string | undefined): string => (agent === undefined ? 'The agent' : `The agent "${agent}"`);

export const askedInBrowser = ({ agent, asks = '' }: ChatsBrowser): string => `${theAgent(agent)} asks you: ${asks}`;

export const haveBrowser = ({ agent }: ChatsBrowser): string => `You have the browser${agent === undefined ? '' : ` of the agent "${agent}"`}. The agent waits with its next step in it until you hand it back.`;

/** The part of an address of the web app that opens a chat with the browser beside it. */
export const browserPath = (chat: string, browser: string): string => `/#/session/${encodeURIComponent(chat)}?browser=${encodeURIComponent(browser)}`;
