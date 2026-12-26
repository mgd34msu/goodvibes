/** Opens the chat a person chose in a list, in the tree of the work or in another screen. */
import { whyNotDone } from '@goodvibes/client-runtime';
import { sanitizeDisplayText } from './ansi-sanitize.ts';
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
