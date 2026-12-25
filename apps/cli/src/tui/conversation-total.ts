import { conversationTotal } from '@goodvibes/client-runtime/usage-history';
import type { ConversationUsage } from '@goodvibes/contracts/usage';
import { isTurnRunning, type TuiSessionState } from './tui-state.ts';

const shownSession = (tui: TuiSessionState): string => `${tui.hostGen} ${tui.activeSessionId}`;

/** What the session on screen used since it began, as far as it was asked for. */
export const shownConversationTotal = (tui: TuiSessionState): string | undefined => tui.conversationTotals.known.get(shownSession(tui));

/** Asks for it when a session is shown, and again after every reply. */
export function loadConversationTotal(tui: TuiSessionState, renderNow: () => void): void {
  const { conversationTotals: totals } = tui;
  const st = tui.client.getState();
  if (isTurnRunning(tui)) totals.askedFor = undefined;
  const session = shownSession(tui);
  if (isTurnRunning(tui) || totals.askedFor === session || st.connection !== 'connected' || !st.messagesBySession[tui.activeSessionId]?.length) return;
  totals.askedFor = session;
  void tui.client.call<ConversationUsage>('usage.conversation', { sessionId: tui.activeSessionId }).then((usage) => {
    const total = conversationTotal(usage);
    if (tui.closed || !total || totals.known.get(session) === total.short) return;
    totals.known.set(session, total.short);
    renderNow();
  }).catch(() => {
    // Without an answer there is nothing to show here; the usage screen tells what is wrong.
  });
}
