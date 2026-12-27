/** Which dialogs are open, and where the keyboard can be in them. What a dialog itself needs is in `modal-portal.ts`, which comes with the first one. */

export interface ModalStackEntry {
  readonly seq: number;
  readonly priority: number;
  readonly getBackdrop: () => HTMLElement | null;
  readonly getDialog: () => HTMLElement | null;
  readonly getOnEscape: () => (() => void) | undefined;
}

export const modalStack: ModalStackEntry[] = [];

/** The notices lie above every dialog and stay in reach while one is open: their controls come after its last one. */
export const NOTICES_ID = 'gv-notices';

export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'iframe',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(', ');

/** Returns `true` when at least one modal is currently registered in the focus-trap stack. */
export function hasOpenModal(): boolean {
  return modalStack.length > 0;
}

export function getTopmostEntry(): ModalStackEntry | null {
  let top: ModalStackEntry | null = null;
  for (const entry of modalStack) {
    if (!top || entry.priority > top.priority || (entry.priority === top.priority && entry.seq > top.seq)) {
      top = entry;
    }
  }
  return top;
}

/** The dialog that lies on top of the others, if one is open. */
export const openDialog = (): HTMLElement | null => getTopmostEntry()?.getDialog() ?? null;

/** Whether this is what lies around an open dialog, where a press closes it. */
export const isAroundDialog = (el: Element): boolean => modalStack.some((entry) => entry.getBackdrop() === el);

export function isElementHiddenOrInert(el: HTMLElement, boundary: HTMLElement | null): boolean {
  let cur: HTMLElement | null = el;
  while (cur && cur !== boundary) {
    if (cur.hidden || cur.hasAttribute('inert') || cur.getAttribute('aria-hidden') === 'true') {
      return true;
    }
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      try {
        const style = window.getComputedStyle(cur);
        if (style.display === 'none' || style.visibility === 'hidden') {
          return true;
        }
      } catch {
        // Ignore computed style failures in synthetic DOMs
      }
    }
    cur = cur.parentElement;
  }
  return false;
}

/** @param boundary the dialog it is in, when what is around that doesn't count */
export function canTakeFocus(el: HTMLElement, boundary: HTMLElement | null = null): boolean {
  if (!el.isConnected) return false;
  if ('disabled' in el && Boolean((el as HTMLButtonElement).disabled)) return false;
  if (typeof el.closest === 'function' && el.closest('[inert]')) return false;
  return !isElementHiddenOrInert(el, boundary);
}

export function focusDialog(dialog: HTMLElement): void {
  if (!dialog.hasAttribute('tabindex')) {
    dialog.setAttribute('tabindex', '-1');
  }
  dialog.focus();
}

/** For a dialog that was open before: none of its controls stands under a key that is pressed now. */
export function stayInModal(entry: ModalStackEntry): void {
  const dialog = entry.getDialog();
  if (dialog?.isConnected && !dialog.contains(document.activeElement)) focusDialog(dialog);
}

/** Puts the focus on that dialog; its first control is one Tab away. */
export function enterOpenDialog(): void {
  const top = getTopmostEntry();
  if (top) stayInModal(top);
}
