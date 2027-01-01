/** Notifications a window shows by itself, without a push. */
import type { ApprovalRecord } from '@goodvibes/contracts';
import { BROWSER_ASKS_TITLE, type BrowserAsksNote } from '@goodvibes/contracts/browser-view';
import { BANK_ASKS_TITLE, type BankAsksNote } from '@goodvibes/contracts/purchases';
import { getAppBasePath, invokeTauri, isTauriDesktop } from './desktop-bridge.ts';
import { getPushOwnerScope } from './push-scope.ts';
import { shownInWindows } from './visible-chats.ts';

/** One with the same `tag` as another takes its place. */
export async function showNote(title: string, options: NotificationOptions): Promise<void> {
  // On Android a page can't show one itself.
  const worker = await navigator.serviceWorker?.getRegistration();
  if (worker?.active) await worker.showNotification(title, options);
  else new Notification(title, options);
}

/** All windows hear of it, and the browser as well when it gets a push. Together they show one notification. */
async function tell({ title, body, tag, sessionId, route, data, actions }: {
  readonly title: string;
  readonly body: string;
  /** The one a push about the same has (sw.js). */
  readonly tag: string;
  readonly sessionId: string;
  /** What a window of the desktop app shows when it is pressed. */
  readonly route: string;
  readonly data: Readonly<Record<string, string>>;
  readonly actions?: readonly { readonly action: string; readonly title: string }[] | undefined;
}, scope: string | null): Promise<void> {
  if (isTauriDesktop()) {
    await invokeTauri<void>('send_notification', { note: { title, body, tag, sessionId, route } });
    return;
  }
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  const icon = `${getAppBasePath()}/icon-192.png`;
  const pushScope = getPushOwnerScope();
  await showNote(title, {
    body,
    tag,
    icon,
    badge: icon,
    data: {
      ...data,
      sessionId,
      ...(scope ? { hostScope: scope } : {}),
      // Pushes come from one computer only. What is pressed here is for the one the window was on.
      ...(scope && (!pushScope || pushScope === scope) ? {} : { fromPage: true }),
    },
    ...(actions ? { actions } : {}),
  } as NotificationOptions);
}

/**
 * Tells of an approval, unless a window on that computer has the focus: each of its pages says how many there are.
 * @param scope the computer that asks
 */
export async function tellOfApproval({ id, sessionId, summary }: ApprovalRecord, scope: string | null): Promise<void> {
  if (document.hasFocus() || (await shownInWindows()).some((shown) => shown.hasFocus && shown.scope === scope)) return;
  await tell({
    title: 'GoodVibes Asks for Your Approval',
    body: summary,
    tag: `approval-${id}`,
    sessionId,
    route: `#/work?approvalId=${encodeURIComponent(id)}`,
    data: { kind: 'approval', approvalId: id },
    actions: [{ action: 'look', title: 'Look at It' }, { action: 'deny', title: 'Deny' }],
  }, scope);
}

/**
 * Tells that the user's bank checks a payment, or that an agent needs them in the browser, unless they have that chat in
 * front of them. The window they are in says it itself.
 * @param eventId what all windows have heard it by
 */
export async function tellOfNeed(asks: BankAsksNote | BrowserAsksNote, eventId: string, scope: string | null, sayHere: (text: string) => void): Promise<void> {
  const { sessionId, text } = asks;
  const isBank = 'windowId' in asks;
  const seen = (await shownInWindows()).filter((shown) => shown.hasFocus && shown.scope === scope);
  if (seen.some((shown) => shown.sessionId === sessionId)) return;
  if (document.hasFocus()) sayHere(text);
  else if (seen.length === 0) {
    await tell({
      title: isBank ? BANK_ASKS_TITLE : BROWSER_ASKS_TITLE,
      body: text,
      // The desktop app shows each only once.
      tag: !isTauriDesktop() ? `needs-input-${sessionId}` : isBank ? `bank-${asks.windowId}` : `browser-${eventId}`,
      sessionId,
      route: `#/session/${encodeURIComponent(sessionId)}`,
      data: { kind: 'needs-input' },
    }, scope);
  }
}
