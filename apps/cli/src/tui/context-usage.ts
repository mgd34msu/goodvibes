/** How much of its model's window a conversation with GoodVibes' own agent takes, as the service counts it. */
import { getActiveSession, isTurnRunning, type TuiSessionState } from './tui-state.ts';

export interface ContextUse {
  readonly sessionId: string;
  /** The model that answers, also when the session has none of its own. Nothing when none was chosen anywhere. */
  readonly model?: string | undefined;
  readonly contextWindow: number;
  /** What the next request takes, with the descriptions of the tools. */
  readonly usedTokens: number;
  readonly toolTokens: number;
}

/** What is known about the session on screen. */
export function shownContextUse(s: TuiSessionState): ContextUse | undefined {
  return s.contextUse?.sessionId === s.activeSessionId && getActiveSession(s).driverId === 'native' ? s.contextUse : undefined;
}

/** Ask again once the conversation or its model has changed, one request at a time. */
export function loadContextUse(s: TuiSessionState, renderNow: () => void): void {
  const session = getActiveSession(s);
  const { connection, messagesBySession } = s.client.getState();
  if (session.driverId !== 'native' || connection !== 'connected' || s.isContextUseLoading) return;
  const sessionId = s.activeSessionId;
  const messages = messagesBySession[sessionId] ?? [];
  const last = messages.at(-1);
  const state = [s.hostGen, sessionId, session.model, messages.length, last?.id, last?.tools?.length, isTurnRunning(s)].join('|');
  if (state === s.contextUseOf) return;
  s.contextUseOf = state;
  s.isContextUseLoading = true;
  void s.client.call<Partial<Omit<ContextUse, 'sessionId'>>>('session.contextUse', { sessionId })
    .then(({ model, contextWindow, usedTokens, toolTokens }) => {
      if (contextWindow !== undefined && usedTokens !== undefined && toolTokens !== undefined) {
        s.contextUse = { sessionId, model, contextWindow, usedTokens, toolTokens };
      }
    })
    .catch(() => {})
    .finally(() => {
      s.isContextUseLoading = false;
      if (!s.closed) renderNow();
    });
}
