export interface ModalStackEntry {
  readonly seq: number;
  readonly priority: number;
  readonly getBackdrop: () => HTMLElement | null;
  readonly getDialog: () => HTMLElement | null;
  readonly getOnEscape: () => (() => void) | undefined;
}

export const modalStack: ModalStackEntry[] = [];

/** Returns `true` when at least one modal is currently registered in the focus-trap stack. */
export function hasOpenModal(): boolean {
  return modalStack.length > 0;
}
