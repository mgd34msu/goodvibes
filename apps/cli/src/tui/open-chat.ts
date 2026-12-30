/** Opens the chat a person chose in a list, in the tree of the work or in another screen. */
import { findAgentChat, whyNotDone } from '@goodvibes/client-runtime';
import { sanitizeDisplayText } from './ansi-sanitize.ts';
import { failure } from './modals/notice.ts';
import { PROGRAM_OVER_SSH } from './setting-switches.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

/** After ten seconds the line for everything that takes long says it. */
const UNTIL_SAID_ELSEWHERE_MS = 12_000;

export type OpenChatActions = Pick<TuiSessionActions, 'setSessionId' | 'setTransientStatus' | 'resyncActiveSession'>;

/**
 * Shows another chat, and says why when it can't. One that is loaded already is shown at once and read again behind it,
 * so it opens while GoodVibes can't be reached too. Gives back whether it is shown: 'past' when the person went elsewhere first.
 */
export async function openChat(
  tui: TuiSessionState,
  actions: OpenChatActions,
  chat: { readonly id: string; readonly title: string | undefined },
): Promise<'shown' | 'failed' | 'past'> {
  const { client, hostGen, deps: { sshActive } } = tui;
  const title = chat.title === undefined ? undefined : `"${sanitizeDisplayText(chat.title)}"`;
  const switchGen = ++tui.sessionSwitchGen;
  const isPast = (): boolean => tui.closed || tui.hostGen !== hostGen || tui.sessionSwitchGen !== switchGen;
  const { loadedSessions, sessions } = client.getState();
  const isThere = !sshActive && loadedSessions?.[chat.id] === true && sessions.some(({ id }) => id === chat.id);
  if (!isThere) {
    actions.setTransientStatus(`Opening ${title ?? 'the chat'}…`, UNTIL_SAID_ELSEWHERE_MS);
    try {
      const detail = await client.loadSessionDetail(chat.id);
      if (isPast()) return 'past';
      if (sshActive && detail.session.driverId !== 'native') {
        actions.setTransientStatus(PROGRAM_OVER_SSH);
        return 'failed';
      }
    } catch (err) {
      if (isPast()) return 'past';
      actions.setTransientStatus(whyNotDone(`${title ?? 'The chat'} could not be opened`, err));
      return 'failed';
    }
  }
  actions.setSessionId(chat.id);
  actions.setTransientStatus(`Switched to ${title ?? 'the chat'}`);
  if (isThere) actions.resyncActiveSession();
  return 'shown';
}

/**
 * Goes to the chat of an agent of the assistant, which can be on another machine of the user. `say` says that it is looked
 * for, and why it can't be opened; `leave` closes what it is opened from.
 */
export async function openAssistantsAgent(
  tui: TuiSessionState,
  actions: OpenChatActions,
  id: string,
  { say, leave, isLeft }: { readonly say: (text: string) => void; readonly leave: () => void; readonly isLeft: () => boolean },
): Promise<void> {
  const { client, hostGen, sessionSwitchGen } = tui;
  if (!client.getState().sessions.some((session) => session.id === id && !session.machine)) say('Opening the chat…');
  const isPast = (): boolean => tui.closed || tui.hostGen !== hostGen || tui.sessionSwitchGen !== sessionSwitchGen || isLeft();
  try {
    const sessionId = await findAgentChat(client, id, tui.assistant.state);
    if (isPast()) return;
    leave();
    await openChatOfAgent(tui, actions, sessionId, [...tui.openedFrom, tui.activeSessionId]);
  } catch (err) {
    if (!isPast()) say(failure(err));
  }
}

/** Goes to the chat of an agent, or back from it. `openedFrom` is what Esc goes back through from there. */
export async function openChatOfAgent(tui: TuiSessionState, actions: OpenChatActions, sessionId: string, openedFrom: readonly string[]): Promise<void> {
  const titleOf = (id: string | undefined): string | undefined => tui.client.getState().sessions.find((session) => session.id === id)?.title;
  const outcome = await openChat(tui, actions, { id: sessionId, title: titleOf(sessionId) });
  if (outcome === 'past') return;
  if (outcome === 'failed') {
    // There is nothing to go back to any more.
    if (sessionId === tui.openedFrom.at(-1)) tui.openedFrom.pop();
    return;
  }
  tui.openedFrom.push(...openedFrom);
  const back = openedFrom.at(-1);
  const title = titleOf(sessionId) ?? 'the chat';
  const backTitle = titleOf(back);
  actions.setTransientStatus(back === undefined ? `Back in "${title}"` : `Opened "${title}" · Esc goes back${backTitle ? ` to "${backTitle}"` : ''}`);
}
