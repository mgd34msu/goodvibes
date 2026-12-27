/** What an open dialog needs. The page itself starts without it, so what is needed before the first dialog is in the two files it takes this from. */
import { useEffect, useRef, type RefObject } from 'react';
import {
  canTakeFocus,
  FOCUSABLE_SELECTOR,
  focusDialog,
  getTopmostEntry,
  isElementHiddenOrInert,
  modalStack,
  NOTICES_ID,
  stayInModal,
  type ModalStackEntry,
} from './modal-stack-state.ts';

export { renderInModalPortal, useModalPortalTarget } from './body-portal.ts';
export { hasOpenModal } from './modal-stack-state.ts';
export type ModalLayer = 'default' | 'confirm' | 'stepup';

const LAYER_PRIORITY: Record<ModalLayer, number> = {
  default: 0,
  confirm: 1,
  stepup: 2,
};

let modalSeq = 0;
let listenersAttached = false;
let windowEscapeAttached = false;

function setElementInert(el: HTMLElement, inert: boolean): void {
  const inertEl = el as HTMLElement & { inert?: boolean };
  if (inert) {
    inertEl.inert = true;
    el.setAttribute('inert', '');
  } else {
    inertEl.inert = false;
    el.removeAttribute('inert');
  }
}

function isFocusableHostElement(node: unknown): node is HTMLElement {
  if (!node || typeof node !== 'object') return false;
  if (typeof HTMLElement !== 'undefined') return node instanceof HTMLElement;
  return typeof (node as { focus?: unknown }).focus === 'function';
}

function restoreModalFocus(prev: HTMLElement | null): void {
  if (typeof document === 'undefined') return;
  const top = getTopmostEntry();
  if (!top) {
    if (prev && canTakeFocus(prev)) {
      try {
        prev.focus();
      } catch {
        // Ignore unfocusable elements
      }
    }
    return;
  }
  const topDialog = top.getDialog();
  if (
    topDialog
    && topDialog.isConnected
    && prev
    && topDialog.contains(prev)
    && canTakeFocus(prev, topDialog)
  ) {
    try {
      prev.focus();
      return;
    } catch {
      // Fall through to focusing the topmost remaining modal
    }
  }
  stayInModal(top);
}

function isElementFocusable(el: HTMLElement, dialog: HTMLElement): boolean {
  if (!el.isConnected) return false;
  if ('disabled' in el && Boolean((el as HTMLButtonElement).disabled)) return false;
  if (el.getAttribute('tabindex') === '-1') return false;
  return !isElementHiddenOrInert(el, dialog);
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  if (typeof container.querySelectorAll !== 'function') return [];
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return candidates.filter((el) => isElementFocusable(el, container));
}

function focusModalEntry(entry: ModalStackEntry): void {
  if (typeof document === 'undefined') return;
  const dialog = entry.getDialog();
  if (!dialog || !dialog.isConnected) return;
  const active = document.activeElement as HTMLElement | null;
  if (active && dialog.contains(active) && !isElementHiddenOrInert(active, dialog)) {
    return;
  }
  // One that opens by itself may open under a key meant for something else.
  if (dialog.hasAttribute('data-modal-initial-focus')) {
    focusDialog(dialog);
    return;
  }
  const preferred = dialog.querySelector<HTMLElement>('[data-modal-initial-focus]');
  if (preferred && isElementFocusable(preferred, dialog)) {
    preferred.focus();
    return;
  }
  const focusables = getFocusableElements(dialog);
  if (focusables.length > 0) {
    focusables[0]!.focus();
    return;
  }
  focusDialog(dialog);
}

function syncModalInertState(): void {
  if (typeof document === 'undefined') return;
  const rootEl = document.getElementById('root');
  const top = getTopmostEntry();
  if (!top) {
    if (rootEl) setElementInert(rootEl, false);
    return;
  }
  const topBackdrop = top.getBackdrop();
  const topDialog = top.getDialog();
  const topAnchor = topBackdrop ?? topDialog;

  if (rootEl) {
    const topIsInsideRoot = Boolean(topAnchor && rootEl.contains(topAnchor));
    setElementInert(rootEl, !topIsInsideRoot);
  }

  for (const entry of modalStack) {
    const backdrop = entry.getBackdrop() ?? entry.getDialog();
    if (!backdrop) continue;
    if (entry === top) {
      setElementInert(backdrop, false);
    } else if (topAnchor && backdrop !== topAnchor && !backdrop.contains(topAnchor)) {
      setElementInert(backdrop, true);
    }
  }
}

function handleGlobalModalEscape(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || e.defaultPrevented) return;
  const top = getTopmostEntry();
  if (!top) return;
  const dialog = top.getDialog();
  if (!dialog || !dialog.isConnected) return;
  const onEscape = top.getOnEscape();
  if (!onEscape) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  onEscape();
}

function handleGlobalModalKeyDown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    handleGlobalModalEscape(e);
    return;
  }
  if (e.key !== 'Tab') return;
  const top = getTopmostEntry();
  if (!top) return;
  const dialog = top.getDialog();
  if (!dialog || !dialog.isConnected) return;

  const notices = document.getElementById(NOTICES_ID);
  const inDialog = getFocusableElements(dialog);
  const inNotices = notices ? getFocusableElements(notices) : [];
  const first = inDialog[0] ?? inNotices[0];
  const last = inNotices.at(-1) ?? inDialog.at(-1);
  if (!first || !last) {
    e.preventDefault();
    if (!dialog.hasAttribute('tabindex')) {
      dialog.setAttribute('tabindex', '-1');
    }
    dialog.focus();
    return;
  }

  const active = document.activeElement as HTMLElement | null;
  const goTo = (el: HTMLElement): void => {
    e.preventDefault();
    el.focus();
  };

  if (!active || !(dialog.contains(active) || notices?.contains(active))) {
    goTo(e.shiftKey ? last : first);
  } else if (e.shiftKey) {
    if (active === first || active === dialog) goTo(last);
    else if (active === inNotices[0]) goTo(inDialog.at(-1) ?? last);
  } else if (active === last) {
    goTo(first);
  } else if (active === inDialog.at(-1)) {
    goTo(inNotices[0] ?? first);
  }
}

function handleGlobalModalFocusIn(e: FocusEvent): void {
  const top = getTopmostEntry();
  if (!top) return;
  const dialog = top.getDialog();
  if (!dialog || !dialog.isConnected) return;
  const target = e.target as HTMLElement | null;
  if (target && !dialog.contains(target) && !document.getElementById(NOTICES_ID)?.contains(target)) {
    focusModalEntry(top);
  }
}

function ensureGlobalModalListeners(): void {
  if (!listenersAttached && typeof document !== 'undefined') {
    document.addEventListener('keydown', handleGlobalModalKeyDown, true);
    document.addEventListener('focusin', handleGlobalModalFocusIn, true);
    listenersAttached = true;
  }
  if (!windowEscapeAttached && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('keydown', handleGlobalModalEscape, true);
    windowEscapeAttached = true;
  }
}

function maybeDetachGlobalModalListeners(): void {
  if (modalStack.length > 0) return;
  if (listenersAttached && typeof document !== 'undefined') {
    document.removeEventListener('keydown', handleGlobalModalKeyDown, true);
    document.removeEventListener('focusin', handleGlobalModalFocusIn, true);
    listenersAttached = false;
  }
  if (windowEscapeAttached && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    window.removeEventListener('keydown', handleGlobalModalEscape, true);
    windowEscapeAttached = false;
  }
}

/**
 * Returns `true` when `dialogEl` belongs to the currently active topmost modal (or when no modals
 * are registered), so stacked `Escape` listeners only dismiss the topmost dialog.
 */
export function isTopmostModal(dialogEl: HTMLElement | null | undefined): boolean {
  const top = getTopmostEntry();
  if (!top) return true;
  if (!dialogEl) return false;
  return top.getDialog() === dialogEl || top.getBackdrop() === dialogEl;
}

/**
 * Imperatively registers a modal in the focus-trap and `inert` stack.
 * Used internally by `useModalFocusTrap` and directly testable in headless unit tests.
 */
export function registerModalFocusEntry(options: {
  readonly getBackdrop: () => HTMLElement | null;
  readonly getDialog: () => HTMLElement | null;
  readonly layer?: ModalLayer | undefined;
  readonly onEscape?: (() => void) | undefined;
  readonly getOnEscape?: (() => (() => void) | undefined) | undefined;
}): () => void {
  if (typeof document === 'undefined') return () => {};
  const layer = options.layer ?? 'default';
  modalSeq += 1;
  const entry: ModalStackEntry = {
    seq: modalSeq,
    priority: LAYER_PRIORITY[layer],
    getBackdrop: options.getBackdrop,
    getDialog: options.getDialog,
    getOnEscape: options.getOnEscape ?? (() => options.onEscape),
  };
  modalStack.push(entry);
  ensureGlobalModalListeners();
  syncModalInertState();

  const top = getTopmostEntry();
  if (top) {
    focusModalEntry(top);
  }

  return () => {
    const idx = modalStack.indexOf(entry);
    if (idx !== -1) {
      modalStack.splice(idx, 1);
    }
    const backdrop = options.getBackdrop();
    if (backdrop) {
      setElementInert(backdrop, false);
    }
    syncModalInertState();
    maybeDetachGlobalModalListeners();
    const nextTop = getTopmostEntry();
    if (nextTop) {
      stayInModal(nextTop);
    }
  };
}

/**
 * Coordinates modal focus trapping, initial focus placement, `#root` + lower-modal `inert`
 * isolation, and focus restoration across all portaled dialogs in the WebUI.
 */
export function useModalFocusTrap(options: {
  readonly open: boolean;
  readonly backdropRef: RefObject<HTMLElement | null>;
  readonly dialogRef: RefObject<HTMLElement | null>;
  readonly portalTarget: HTMLElement | null;
  readonly layer?: ModalLayer | undefined;
  readonly onEscape?: (() => void) | undefined;
}): void {
  const { open, backdropRef, dialogRef, portalTarget, layer = 'default', onEscape } = options;
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const openSessionRef = useRef(false);
  const onEscapeRef = useRef<(() => void) | undefined>(onEscape);
  onEscapeRef.current = onEscape;

  // Capture previously focused element before DOM commit on closed -> open so even modals
  // with `autoFocus` inputs restore focus to the exact trigger element when dismissed.
  // Never wipe `previousFocusRef` inside effect cleanup so React `<StrictMode>` simulated
  // unmount -> remount preserves the trigger; reset only when `open` becomes `false`.
  if (open && !openSessionRef.current) {
    openSessionRef.current = true;
    if (typeof document !== 'undefined') {
      const active = document.activeElement;
      if (
        isFocusableHostElement(active)
        && !backdropRef.current?.contains(active)
        && !dialogRef.current?.contains(active)
      ) {
        previousFocusRef.current = active;
      }
    }
  }

  useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined;
    return registerModalFocusEntry({
      getBackdrop: () => backdropRef.current,
      getDialog: () => dialogRef.current,
      layer,
      getOnEscape: () => onEscapeRef.current,
    });
  }, [open, portalTarget, layer, backdropRef, dialogRef]);

  // Text is marked by dragging, also past the edge of the dialog. The browser gives such a click to what is around both ends,
  // so the backdrop only hears of one that was beside the dialog all along.
  useEffect(() => {
    const backdrop = backdropRef.current;
    if (!open || !backdrop?.addEventListener) return undefined;
    let isBeside = true;
    const onPress = ({ target, type }: Event): void => { isBeside = target === backdrop && (isBeside || type === 'pointerdown'); };
    const onClick = (e: Event): void => {
      if (e.target === backdrop && !isBeside) e.stopPropagation();
      isBeside = true;
    };
    backdrop.addEventListener('pointerdown', onPress, true);
    backdrop.addEventListener('pointerup', onPress, true);
    backdrop.addEventListener('click', onClick, true);
    return () => {
      backdrop.removeEventListener('pointerdown', onPress, true);
      backdrop.removeEventListener('pointerup', onPress, true);
      backdrop.removeEventListener('click', onClick, true);
    };
  }, [open, portalTarget, backdropRef]);

  // Runs after stack removal & un-inert cleanup above on `open: true -> false` or unmount.
  useEffect(() => {
    if (!open) {
      openSessionRef.current = false;
      previousFocusRef.current = null;
      return undefined;
    }
    if (typeof document !== 'undefined' && !previousFocusRef.current) {
      const active = document.activeElement;
      if (
        isFocusableHostElement(active)
        && !backdropRef.current?.contains(active)
        && !dialogRef.current?.contains(active)
      ) {
        previousFocusRef.current = active;
      }
    }
    return () => {
      restoreModalFocus(previousFocusRef.current);
    };
  }, [open, backdropRef, dialogRef]);
}
