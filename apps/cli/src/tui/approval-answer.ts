/** Answers an approval card: with a key, a click, or the reason why something is denied. */
import { approvalChoices, approvedText, scopeText, unofferedApprovalText, whyNotDone } from '@goodvibes/client-runtime';
import type { ApprovalRecord, ApprovalScope } from '@goodvibes/contracts';
import { PRESS_AGAIN_MS } from './keypress-guard.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Shown = Pick<TuiSessionActions, 'renderNow' | 'setTransientStatus'>;

const ASKED_AGAIN_MS = 5_000;

/** How long the answer of a key holds. The keys that deny have none. */
const SCOPE_OF_KEY: Readonly<Partial<Record<string, ApprovalScope>>> = { y: 'once', a: 'session', w: 'workspace', A: 'always' };

/** Whether a key answers this card. A message may begin with a capital: that is an answer only where the card offers it. */
export const answersCard = (card: ApprovalRecord, key: string): boolean =>
  (key === 'A' ? approvalChoices(card).includes('always') : key === 'N' ? card.takesWhy !== undefined : key === 'n' || key in SCOPE_OF_KEY);

/** Sends the answer; false when it didn't arrive. */
export async function sendCardAnswer(
  tui: TuiSessionState,
  { renderNow, setTransientStatus }: Shown,
  card: ApprovalRecord,
  answer: { readonly approved: boolean; readonly scope?: ApprovalScope | undefined; readonly reason?: string | undefined },
): Promise<boolean> {
  const { hostGen } = tui;
  const isOfOther = card.id === tui.openedCardId;
  const isLeft = (): boolean => tui.closed || tui.hostGen !== hostGen;
  tui.pendingApprovalScopeConfirm = null;
  tui.denialFor = undefined;
  tui.resolvingApprovalIds.add(card.id);
  renderNow();
  try {
    const { approved, scope = 'once', reason } = answer;
    const res = await tui.client.call<{ scope?: ApprovalScope }>('approval.resolve', { approvalId: card.id, approved, scope, ...(reason ? { reason } : {}) });
    if (!isLeft()) setTransientStatus(approved ? approvedText(res?.scope, isOfOther) : reason ? 'Denied, and the agent reads why' : 'Denied');
    return true;
  } catch (err) {
    if (!isLeft()) setTransientStatus(whyNotDone("Your answer didn't arrive", err));
    return false;
  } finally {
    if (tui.hostGen === hostGen) {
      tui.resolvingApprovalIds.delete(card.id);
      renderNow();
    }
  }
}

/** What a key on a card does, pressed or clicked. An answer that lasts is given twice. */
export function answerCard(tui: TuiSessionState, actions: Shown, card: ApprovalRecord, key: string, isClick = false): void {
  const wanted = SCOPE_OF_KEY[key];
  if (wanted && !approvalChoices(card).includes(wanted)) {
    actions.setTransientStatus(unofferedApprovalText(card, wanted));
    return;
  }
  if (wanted && wanted !== 'once') {
    const now = Date.now();
    const armed = tui.pendingApprovalScopeConfirm;
    if (armed?.approvalId !== card.id || armed.scope !== wanted || now > armed.expiresAt) {
      tui.pendingApprovalScopeConfirm = { approvalId: card.id, scope: wanted, armedAt: now, expiresAt: now + ASKED_AGAIN_MS };
      actions.setTransientStatus(
        `${isClick ? 'Click' : 'Press'} "${key}" again within 5s to approve ${card.toolName} ${scopeText(wanted, card.id === tui.openedCardId)} (Esc to leave it)`,
        ASKED_AGAIN_MS,
      );
      if (!isClick) tui.onePress.spend(PRESS_AGAIN_MS);
      return;
    }
    if (now - armed.armedAt < PRESS_AGAIN_MS) return;
  }
  if (!isClick) tui.onePress.spend();
  if (key === 'N') {
    tui.pendingApprovalScopeConfirm = null;
    tui.denialFor = card.id;
    actions.renderNow();
    return;
  }
  void sendCardAnswer(tui, actions, card, { approved: key !== 'n', scope: wanted });
}
