/** The pages that agents have open in the browser. The web app shows them; here is the way to it, and the one back to the agent. */
import { isUnknownMethod, whyNotDone } from '@goodvibes/client-runtime';
import {
  aboutBrowser, askedWithoutBrowser, browserPath, browsersOf, isAskedInBrowser, type ChatsBrowser,
} from '@goodvibes/client-runtime/browsed-chats';
import type { SessionRecord } from '@goodvibes/contracts';
import type { BrowsedChat, BrowserHandedBack } from '@goodvibes/contracts/browser-view';
import { webUiUrl } from '../web-address.ts';
import type { Line } from './cell-grid.ts';
import { openWithDesktop } from './full-table.ts';
import { howToChoose, offeredRows, type OfferedLook } from './offered-rows.ts';
import type { TuiSessionState } from './tui-state.ts';

const NONE: readonly BrowsedChat[] = [];

export class OpenBrowsers {
  private chats = NONE;
  private turn = 0;
  private last: { readonly of: readonly unknown[]; readonly here: readonly ChatsBrowser[] } | undefined;

  /** To be called at the start, whenever a page was opened, closed or taken over, and when the service is back. */
  read({ client, deps }: TuiSessionState, renderNow: () => void): void {
    this.turn += 1;
    const { turn } = this;
    // With limited rights nobody sees the pages, and an agent that works over SSH has none.
    if (deps.sshActive || client.getState().rights !== undefined) return;
    void client.call<{ readonly chats?: readonly BrowsedChat[] }>('browser.view.chats', {}, { isRepeatable: true }).then(({ chats = NONE }) => {
      if (turn !== this.turn) return;
      this.chats = chats;
      renderNow();
    }).catch((err: unknown) => {
      // The browser was switched off, and its pages were closed with it.
      if (turn !== this.turn || !isUnknownMethod(err)) return;
      this.clear();
      renderNow();
    });
  }

  /** Also for when the window goes to another machine. */
  clear(): void {
    this.turn += 1;
    this.chats = NONE;
  }

  /** Those of a chat and of the agents that work for it. */
  of(sessions: readonly SessionRecord[], id: string): readonly ChatsBrowser[] {
    const of = [this.chats, sessions, id];
    if (!this.last || of.some((each, at) => each !== this.last?.of[at])) this.last = { of, here: browsersOf(this.chats, sessions, id) };
    return this.last.here;
  }
}

const browsersHere = (s: TuiSessionState): readonly ChatsBrowser[] => s.openBrowsers.of(s.client.getState().sessions, s.activeSessionId);

/** The rows that lead to the pages, for below the steps that used them. */
export function browserStepRows(s: TuiSessionState, look: OfferedLook): readonly Line[] {
  return browsersHere(s).filter((each) => aboutBrowser(each) === undefined).flatMap(({ sessionId: chat, agent }) => {
    const text = `Show the browser${agent === undefined ? '' : ` of the agent "${agent}"`}`;
    return offeredRows({ replyId: `browser-step:${chat}`, reason: text, chat }, look)(text, 'browser');
  });
}

/** What stands at the end of the chat: that an agent can't go on without the user in the browser, or that the user has it. */
export function browserRows(s: TuiSessionState, look: OfferedLook, key: string): readonly Line[] {
  const { rights, messagesBySession } = s.client.getState();
  const asked = askedWithoutBrowser(rights, messagesBySession[s.activeSessionId]);
  if (asked !== undefined) return offeredRows({ replyId: `browser:${s.activeSessionId}`, reason: asked }, look)(asked);
  return browsersHere(s).flatMap((each) => {
    const about = aboutBrowser(each);
    if (!about) return [];
    const { text, isAsked, canShow, canHandBack } = about;
    const rowsOf = offeredRows({ replyId: `browser:${each.sessionId}`, reason: text, chat: each.sessionId }, look);
    const ways = Number(canShow) + Number(canHandBack);
    return [
      ...rowsOf(text),
      ...(canShow ? rowsOf(isAsked ? 'Open the browser' : 'Show the browser', 'browser') : []),
      ...(canHandBack ? rowsOf('Hand it back', 'hand-back') : []),
      ...(ways === 0 ? [] : rowsOf(howToChoose(ways, key))),
    ];
  });
}

/** What the header says of the browser, and whose the click there shows. A page that can't be reached can't be shown. */
export function browserInHeader(s: TuiSessionState): { readonly text: string; readonly needsUser: boolean; readonly chat: string } | undefined {
  const here = browsersHere(s).filter(({ away }) => away === undefined);
  const asked = here.find(isAskedInBrowser);
  if (asked) return { text: 'The browser needs you', needsUser: true, chat: asked.sessionId };
  const taken = here.find(({ takenOverAt }) => takenOverAt !== undefined);
  if (taken) return { text: 'You have the browser', needsUser: false, chat: taken.sessionId };
  const shown = here.find(({ agent }) => agent === undefined) ?? here[0];
  return shown && { text: 'Browser', needsUser: false, chat: shown.sessionId };
}

/** Lets the agent have the browser again. */
export function handBackBrowser(s: TuiSessionState, chat: string, say: (text: string) => void): void {
  s.client.call<BrowserHandedBack>('browser.view.handBack', { chat }, { isRepeatable: true }).then(({ note }) => {
    if (note !== undefined && !s.closed) say(note);
  }).catch((err: unknown) => {
    if (!s.closed) say(whyNotDone('The browser was not handed back', err));
  });
}

/** Opens the chat in the web app of this service, with the pages beside it. */
export function openBrowserView({ client, activeSessionId, deps, cwd }: TuiSessionState, chat: string, say: (text: string) => void): void {
  const route = client.getActiveRoute();
  if (!route || route.kind === 'relay' || !route.httpBaseUrl) {
    say('The web app can\'t be opened over the relay. Open this chat on your phone, or in the web app of the computer GoodVibes runs on');
    return;
  }
  const url = `${webUiUrl(route.httpBaseUrl)}${browserPath(activeSessionId, chat)}`;
  say(deps.openFile?.(url) ?? openWithDesktop(url, cwd) ? 'It opens in the web app' : `No web browser could be opened here. The address is ${url}`);
}
