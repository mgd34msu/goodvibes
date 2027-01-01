import type { ApprovalScope } from '@goodvibes/contracts';
import { isOnScreen } from './keyboard-shortcut-guards.ts';
import { APPROVAL_HOTKEY_GRACE_MS } from './keypress-guard.ts';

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
  /** The answers the card offers; a key for any other one does nothing. */
  readonly scopes?: readonly ApprovalScope[] | undefined;
}

export function mapApprovalHotkey(key: string, scopes?: readonly ApprovalScope[]): ApprovalHotkeyDecision | null {
  if (key === 'n') return { action: 'deny', scope: 'once' };
  const scope = key === 'y' ? 'once' : key === 'a' ? 'session' : key === 'w' ? 'workspace' : undefined;
  if (!scope || (scopes && !scopes.includes(scope))) return null;
  return { action: 'approve', scope };
}

export function evaluateApprovalHotkey(input: ApprovalHotkeyGuardInput): ApprovalHotkeyDecision | null {
  if (input.repeat || input.isComposing || input.keyCode === 229) return null;
  if (input.ctrlKey || input.metaKey || input.altKey || input.shiftKey) return null;
  if (input.inFlight) return null;
  if (input.hasBlockingOverlay || input.focusOrTargetBlocked) return null;
  if (!input.documentVisible || !input.cardVisible) return null;
  const graceMs = input.graceMs ?? APPROVAL_HOTKEY_GRACE_MS;
  if (input.shownAt <= 0 || input.now - input.shownAt < graceMs) return null;
  return mapApprovalHotkey(input.key, input.scopes);
}

const BLOCKING_CONTAINER_SELECTOR =
  '.gv-inspector, .gv-sidebar, .gv-account-menu, .gv-slash-popup, [role="listbox"], [role="menu"], [role="dialog"], [role="alertdialog"], [aria-modal="true"]';

const BLOCKING_OVERLAY_SELECTOR =
  '.gv-modal-backdrop, .gv-slash-popup, [role="listbox"], [role="dialog"], [role="alertdialog"], [role="menu"], [aria-modal="true"]';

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

function isVisibleOverlayElement(el: Element | null | undefined): boolean {
  if (!el) return false;
  const htmlEl = el as HTMLElement;
  if (htmlEl.hidden) return false;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    try {
      const style = window.getComputedStyle(htmlEl);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    } catch {
      // Ignore synthetic DOM computed style errors
    }
  }
  if (typeof htmlEl.getBoundingClientRect === 'function') {
    const rect = htmlEl.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }
  return true;
}

export function hasBlockingApprovalOverlay(doc: Document | null | undefined): boolean {
  if (!doc || typeof doc.querySelector !== 'function') return false;
  if (isOnScreen(BLOCKING_OVERLAY_SELECTOR, doc)) return true;
  const mobileBackdrop = doc.querySelector('.gv-mobile-backdrop');
  if (mobileBackdrop && isVisibleOverlayElement(mobileBackdrop)) return true;
  return false;
}

export interface ApprovalVisibilityInputs {
  readonly viewportVisible: boolean;
  readonly documentVisible: boolean;
  readonly windowFocused: boolean;
  readonly hasBlockingOverlay: boolean;
}

export interface ApprovalVisibilityState {
  readonly visible: boolean;
  readonly shownAt: number;
}

/**
 * Determine whether an approval card is actually visible and unobstructed to the operator
 * (in viewport, foreground tab, focused window, and not behind any modal/dialog/menu).
 */
export function isApprovalEffectivelyVisible(inputs: ApprovalVisibilityInputs): boolean {
  return (
    inputs.viewportVisible
    && inputs.documentVisible
    && inputs.windowFocused
    && !inputs.hasBlockingOverlay
  );
}

/**
 * Advance the approval visibility + arrival grace-window state machine:
 * - Any transition into obscured/background/unfocused state clears `shownAt` to `0`.
 * - Becoming effectively visible starts a fresh grace window at `now`.
 * - Staying continuously visible preserves the existing `shownAt`.
 */
export function nextApprovalVisibilityState(
  prev: ApprovalVisibilityState,
  inputs: ApprovalVisibilityInputs,
  now: number,
): ApprovalVisibilityState {
  if (!isApprovalEffectivelyVisible(inputs)) {
    return { visible: false, shownAt: 0 };
  }
  if (!prev.visible || prev.shownAt <= 0) {
    return { visible: true, shownAt: now };
  }
  return prev;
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

  // Detect occlusion by fixed sibling layers (e.g. narrow-viewport .gv-sidebar, .gv-inspector,
  // .gv-mobile-backdrop, or floating popups) via hit-testing the visible center of the card.
  const ownerDoc = card.ownerDocument;
  if (ownerDoc && typeof ownerDoc.elementFromPoint === 'function') {
    const centerX = Math.floor((visibleLeft + visibleRight) / 2);
    const centerY = Math.floor((visibleTop + visibleBottom) / 2);
    const hit = ownerDoc.elementFromPoint(centerX, centerY);
    if (
      hit
      && hit !== card
      && !(typeof card.contains === 'function' && card.contains(hit))
      && !(typeof hit.contains === 'function' && hit.contains(card))
    ) {
      return false;
    }
  }
  return true;
}

export interface RafVisibilityScheduler {
  readonly schedule: () => void;
  readonly cancel: () => void;
}

/**
 * Coalesces bursts of `MutationObserver` DOM changes into at most one `requestAnimationFrame`
 * layout/visibility measurement per frame while still allowing synchronous fail-closed checks
 * on actual keydown events.
 */
export function createRafVisibilityScheduler(onFrame: () => void): RafVisibilityScheduler {
  let rafId: number | null = null;
  let scheduled = false;

  const cancel = (): void => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
    scheduled = false;
  };

  const schedule = (): void => {
    if (scheduled) return;
    if (typeof requestAnimationFrame !== 'function') {
      onFrame();
      return;
    }
    scheduled = true;
    rafId = requestAnimationFrame(() => {
      rafId = null;
      scheduled = false;
      onFrame();
    });
  };

  return { schedule, cancel };
}
