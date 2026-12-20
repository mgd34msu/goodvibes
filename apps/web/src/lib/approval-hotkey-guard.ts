export const APPROVAL_HOTKEY_GRACE_MS = 600;

export type ApprovalHotkeyDecision =
  | { readonly action: 'approve'; readonly scope: 'once' | 'session' | 'workspace' }
  | { readonly action: 'deny'; readonly scope: 'once' };

export interface ApprovalHotkeyGuardInput {
  readonly key: string;
  readonly keyCode?: number | undefined;
  readonly repeat?: boolean | undefined;
  readonly isComposing?: boolean | undefined;
  readonly ctrlKey?: boolean | undefined;
  readonly metaKey?: boolean | undefined;
  readonly altKey?: boolean | undefined;
  readonly shiftKey?: boolean | undefined;
  readonly inFlight: boolean;
  readonly hasBlockingOverlay: boolean;
  readonly focusOrTargetBlocked: boolean;
  readonly documentVisible: boolean;
  readonly cardVisible: boolean;
  readonly shownAt: number;
  readonly now: number;
  readonly graceMs?: number | undefined;
}

export function mapApprovalHotkey(key: string): ApprovalHotkeyDecision | null {
  if (key === 'y') return { action: 'approve', scope: 'once' };
  if (key === 'a') return { action: 'approve', scope: 'session' };
  if (key === 'w') return { action: 'approve', scope: 'workspace' };
  if (key === 'n') return { action: 'deny', scope: 'once' };
  return null;
}

export function evaluateApprovalHotkey(input: ApprovalHotkeyGuardInput): ApprovalHotkeyDecision | null {
  if (input.repeat || input.isComposing || input.keyCode === 229) return null;
  if (input.ctrlKey || input.metaKey || input.altKey || input.shiftKey) return null;
  if (input.inFlight) return null;
  if (input.hasBlockingOverlay || input.focusOrTargetBlocked) return null;
  if (!input.documentVisible || !input.cardVisible) return null;
  const graceMs = input.graceMs ?? APPROVAL_HOTKEY_GRACE_MS;
  if (input.shownAt <= 0 || input.now - input.shownAt < graceMs) return null;
  return mapApprovalHotkey(input.key);
}

const BLOCKING_CONTAINER_SELECTOR =
  '.gv-inspector, .gv-account-menu, [role="menu"], [role="dialog"], [role="alertdialog"], [aria-modal="true"]';

const BLOCKING_OVERLAY_SELECTOR =
  '.gv-modal-backdrop, [role="dialog"], [role="alertdialog"], [role="menu"], [aria-modal="true"]';

export function isApprovalHotkeyTargetBlocked(el: Element | null | undefined): boolean {
  if (!el) return false;
  const htmlEl = el as HTMLElement;
  const tag = htmlEl.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || htmlEl.isContentEditable) {
    return true;
  }
  if (typeof htmlEl.closest === 'function' && htmlEl.closest(BLOCKING_CONTAINER_SELECTOR)) {
    return true;
  }
  return false;
}

export function hasBlockingApprovalOverlay(doc: Document | null | undefined): boolean {
  if (!doc || typeof doc.querySelector !== 'function') return false;
  return Boolean(doc.querySelector(BLOCKING_OVERLAY_SELECTOR));
}

export function isApprovalCardVisibleInViewport(
  card: HTMLElement | null | undefined,
  viewport?: { readonly width: number; readonly height: number } | undefined,
): boolean {
  if (!card || typeof card.getBoundingClientRect !== 'function') return false;
  const rect = card.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const vw = viewport?.width ?? (typeof window !== 'undefined' ? window.innerWidth : 0);
  const vh = viewport?.height ?? (typeof window !== 'undefined' ? window.innerHeight : 0);
  if (vw <= 0 || vh <= 0) return false;

  // Require at least 50% of the card height (or 32px for tall cards) to be inside the viewport
  const visibleTop = Math.max(0, rect.top);
  const visibleBottom = Math.min(vh, rect.bottom);
  const visibleLeft = Math.max(0, rect.left);
  const visibleRight = Math.min(vw, rect.right);
  const visHeight = visibleBottom - visibleTop;
  const visWidth = visibleRight - visibleLeft;
  if (visWidth <= 0 || visHeight < Math.min(rect.height * 0.5, 32)) return false;

  // Also verify visibility within its nearest scroll container (e.g. `.gv-approval-tray`)
  const tray = typeof card.closest === 'function' ? card.closest('.gv-approval-tray, .gv-chat-scroll') : null;
  if (tray && typeof tray.getBoundingClientRect === 'function') {
    const trayRect = tray.getBoundingClientRect();
    const trayVisHeight = Math.min(trayRect.bottom, rect.bottom) - Math.max(trayRect.top, rect.top);
    if (trayVisHeight < Math.min(rect.height * 0.5, 32)) return false;
  }
  return true;
}
