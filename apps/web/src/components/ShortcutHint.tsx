import { useTouch } from '../lib/touch-keyboard.ts';

/** The key that does the same as the button beside it, on devices that have it. */
export function ShortcutHint({ children }: { readonly children: string }) {
  return useTouch() ? null : <kbd className="gv-kbd">{children}</kbd>;
}
