/** Notifications a window shows by itself, without a push. */
import type { ApprovalRecord } from '@goodvibes/contracts';
import { getAppBasePath, invokeTauri, isTauriDesktop } from './desktop-bridge.ts';
import { getPushOwnerScope } from './push-scope.ts';
import { shownInWindows } from './shown-here.ts';

/** One with the same `tag` as another takes its place. */
export async function showNote(title: string, options: NotificationOptions): Promise<void> {
  // On Android a page can't show one itself.
  const worker = await navigator.serviceWorker?.getRegistration();
  if (worker?.active) await worker.showNotification(title, options);
  else new Notification(title, options);
}

/**
 * Tells of an approval, unless a window on that computer has the focus: each of its pages says how many there are. All windows
 * hear of it, and the browser as well when it gets a push. Together they show one notification.
 * @param scope the computer that asks
 */
export async function tellOfApproval({ id, sessionId, summary }: ApprovalRecord, scope: string | null): Promise<void> {
  if (document.hasFocus() || (await shownInWindows()).some((shown) => shown.hasFocus && shown.scope === scope)) return;
  const title = 'GoodVibes Asks for Your Approval';
  const tag = `approval-${id}`;
  if (isTauriDesktop()) {
    const route = `#/work?approvalId=${encodeURIComponent(id)}`;
    await invokeTauri<void>('send_notification', { note: { title, body: summary, tag, sessionId, route } });
    return;
  }
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  const icon = `${getAppBasePath()}/icon-192.png`;
  const pushScope = getPushOwnerScope();
  await showNote(title, {
    body: summary,
    tag,
    icon,
    badge: icon,
    data: {
      kind: 'approval',
      approvalId: id,
      sessionId,
      ...(scope ? { hostScope: scope } : {}),
      // Pushes come from one computer only. What is pressed here is for the one the window was on.
      ...(scope && (!pushScope || pushScope === scope) ? {} : { fromPage: true }),
    },
    actions: [{ action: 'look', title: 'Look at It' }, { action: 'deny', title: 'Deny' }],
  } as NotificationOptions);
}
